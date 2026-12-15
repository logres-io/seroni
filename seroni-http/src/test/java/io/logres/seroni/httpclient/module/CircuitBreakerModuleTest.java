package io.logres.seroni.httpclient.module;

import static org.assertj.core.api.Assertions.assertThat;

import com.sun.net.httpserver.HttpServer;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.HealthReport;
import io.logres.seroni.core.HealthResult;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.Unavailability;
import io.logres.seroni.httpclient.CircuitBreakerPolicy;
import io.logres.seroni.httpclient.CircuitState;
import io.logres.seroni.httpclient.HttpClientException;
import io.logres.seroni.httpclient.RetryPolicy;
import io.logres.seroni.httpclient.ServiceClient;
import io.logres.seroni.httpclient.ServiceOptions;
import io.logres.seroni.metrics.MetricsSnapshot;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** The breaker in the adapter: on by default, metrics, health, series removal, 503 mapping input. */
class CircuitBreakerModuleTest {

  record Services(ServiceClients clients, Unavailability unavailability) {}

  /** Trips after two failures; open for 100 ms (the shortest), one probe, one success closes. */
  static final CircuitBreakerPolicy QUICK =
      CircuitBreakerPolicy.builder()
          .minimumAttempts(2)
          .windowSize(10)
          .openDuration(Duration.ofMillis(100))
          .maxOpenDuration(Duration.ofMillis(100))
          .successesToClose(1)
          .build();

  @TempDir Path dir;

  HttpServer server;
  final AtomicInteger hits = new AtomicInteger();
  volatile int status = 500;

  @BeforeEach
  void start() throws IOException {
    server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
    server.createContext(
        "/",
        exchange -> {
          hits.incrementAndGet();
          exchange.getRequestBody().readAllBytes();
          byte[] answer = "{}".getBytes(StandardCharsets.UTF_8);
          exchange.getResponseHeaders().add("Content-Type", "application/json");
          exchange.sendResponseHeaders(status, answer.length);
          try (OutputStream out = exchange.getResponseBody()) {
            out.write(answer);
          }
        });
    server.start();
  }

  @AfterEach
  void stop() {
    server.stop(0);
  }

  String base() {
    return "http://127.0.0.1:" + server.getAddress().getPort();
  }

  Running<Services> app(Consumer<ServiceClients.Builder> customise, String yaml) throws IOException {
    Files.writeString(dir.resolve("application.yaml"), yaml);
    App fw = App.create("test", AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
    ServiceClients.declare(fw);
    return fw.start(
        boot -> {
          ServiceClients.Builder b = ServiceClients.builder(boot);
          customise.accept(b);
          return new Services(b.build(), boot.unavailability());
        });
  }

  Running<Services> app(String yaml) throws IOException {
    return app(b -> {}, yaml);
  }

  ServiceOptions registered(String name) {
    return ServiceOptions.builder(name, URI.create(base())).retry(RetryPolicy.none()).build();
  }

  static double value(Running<?> app, String family, String service) {
    return app.metrics().snapshot().families().stream()
        .filter(f -> f.name().equals(family))
        .flatMap(f -> f.samples().stream())
        .filter(s -> s.labelValues().get(0).equals(service))
        .mapToDouble(MetricsSnapshot.Sample::value)
        .findFirst()
        .orElse(Double.NaN);
  }

  static HealthResult health(Running<?> app, String name) {
    HealthReport report = app.health().check();
    HealthResult r = report.results().get(name);
    assertThat(r).as("health check " + name).isNotNull();
    return r;
  }

  @Test
  void theBreakerIsOnByDefaultForConfiguredAndRegisteredClientsAndOptOutIsPossible() throws IOException {
    try (var app =
        app(
            b ->
                b.client("billing", HttpClientOptions.defaults())
                    .client("legacy", HttpClientOptions.defaults().withCircuitBreaker(CircuitBreakerPolicy.none())),
            "http-clients:\n  instances:\n    billing: { base-url: " + base() + " }\n    legacy: { base-url: " + base() + " }\n")) {
      ServiceClients clients = app.services().clients();
      assertThat(clients.get("billing").circuit().enabled()).isTrue();
      assertThat(clients.get("billing").options().circuitBreaker()).isEqualTo(CircuitBreakerPolicy.defaults());
      assertThat(clients.get("legacy").circuit().enabled()).isFalse();
      assertThat(clients.register(registered("route")).circuit().enabled()).as("registered: on unless said otherwise").isTrue();
      assertThat(
              clients
                  .register(ServiceOptions.builder("off", URI.create(base())).circuitBreaker(CircuitBreakerPolicy.none()).build())
                  .circuit()
                  .enabled())
          .isFalse();
      // health checks only for clients with a breaker
      assertThat(app.health().check().results()).containsKeys("http-client:billing", "http-client:route");
      assertThat(app.health().check().results()).doesNotContainKeys("http-client:legacy", "http-client:off");
    }
  }

  @Test
  void aTrippedBreakerIsCountedRefusalsAreNotRequestsAndTheHealthCheckIsInformationalAndDown() throws IOException {
    try (var app = app("")) {
      ServiceClients clients = app.services().clients();
      ServiceClient c =
          clients.register(
              ServiceOptions.builder("billing", URI.create(base()))
                  .retry(RetryPolicy.none())
                  .circuitBreaker(CircuitBreakerPolicy.builder().minimumAttempts(2).windowSize(10).build())
                  .build());
      assertThat(value(app, "fw_http_client_circuit_state", "billing")).as("series exist from the start").isZero();
      assertThat(health(app, "http-client:billing")).isInstanceOf(HealthResult.Up.class);

      c.post("/x").send();
      c.post("/x").send();
      assertThat(c.circuit().state()).isEqualTo(CircuitState.OPEN);
      int before = hits.get();
      HttpClientException refused = org.assertj.core.api.Assertions.catchThrowableOfType(HttpClientException.class, () -> c.post("/x").send());
      assertThat(org.assertj.core.api.Assertions.catchThrowable(() -> c.post("/x").send())).isInstanceOf(HttpClientException.class);

      assertThat(refused.kind()).isEqualTo(HttpClientException.Kind.CIRCUIT_OPEN);
      assertThat(hits).as("refusals never reach the server").hasValue(before);
      assertThat(value(app, "fw_http_client_circuit_state", "billing")).isEqualTo(1.0);
      assertThat(value(app, "fw_http_client_circuit_opened_total", "billing")).isEqualTo(1.0);
      assertThat(value(app, "fw_http_client_circuit_rejected_total", "billing")).isEqualTo(2.0);
      // a refused attempt is not an attempt: two requests counted, in the counter and the timer
      double requests =
          app.metrics().snapshot().families().stream()
              .filter(f -> f.name().equals("fw_http_client_requests_total"))
              .flatMap(f -> f.samples().stream())
              .mapToDouble(MetricsSnapshot.Sample::value)
              .sum();
      assertThat(requests).isEqualTo(2.0);
      MetricsSnapshot.Family timer =
          app.metrics().snapshot().families().stream().filter(f -> f.name().equals("fw_http_client_request_duration_seconds")).findFirst().orElseThrow();
      assertThat(timer.samples().getFirst().cumulativeCounts().getLast()).isEqualTo(2L);

      HealthReport report = app.health().check();
      assertThat(report.results().get("http-client:billing")).isEqualTo(new HealthResult.Down("CircuitException: circuit open"));
      assertThat(report.informational()).contains("http-client:billing");
      assertThat(report.isReady()).as("informational: a down breaker never makes the app unready").isTrue();
      assertThat(report.isUp()).isFalse();

      c.circuit().reset();
      assertThat(value(app, "fw_http_client_circuit_state", "billing")).isZero();
      assertThat(health(app, "http-client:billing")).isInstanceOf(HealthResult.Up.class);
    }
  }

  @Test
  void aProbeAfterTheOpenPeriodClosesItAndTheGaugeFollows() throws Exception {
    try (var app = app("")) {
      ServiceClients clients = app.services().clients();
      ServiceClient c = clients.register(ServiceOptions.builder("billing", URI.create(base())).retry(RetryPolicy.none()).circuitBreaker(QUICK).build());
      c.post("/x").send();
      c.post("/x").send();
      assertThat(c.circuit().state()).isEqualTo(CircuitState.OPEN);
      Thread.sleep(150);
      // lazy half-open: still OPEN until an attempt asks; the probe is slow so half-open can be seen
      status = 200;
      assertThat(c.post("/x").send().status()).isEqualTo(200);
      assertThat(c.circuit().state()).isEqualTo(CircuitState.CLOSED);
      assertThat(value(app, "fw_http_client_circuit_state", "billing")).isZero();
      assertThat(value(app, "fw_http_client_circuit_opened_total", "billing")).isEqualTo(1.0);
    }
  }

  @Test
  void unregisterAndReplaceDropTheCircuitSeriesAndTheNameCanComeBack() throws IOException {
    try (var app = app("")) {
      ServiceClients clients = app.services().clients();
      ServiceClient first = clients.register(registered("route"));
      first.post("/x").send();
      assertThat(HttpClientModuleTest.everySeries(app)).containsExactly("route");

      assertThat(clients.unregister("route")).isTrue();
      assertThat(HttpClientModuleTest.everySeries(app)).as("the three circuit series and the request series are gone").isEmpty();
      assertThat(health(app, "http-client:route")).as("Health has no removal: the check stays and reports up").isInstanceOf(HealthResult.Up.class);

      // the same name registers again (the check is not added twice) and is tracked afresh
      ServiceClient second = clients.replace(registered("route"));
      assertThat(HttpClientModuleTest.everySeries(app)).containsExactly("route");
      assertThat(value(app, "fw_http_client_circuit_state", "route")).isZero();
      ServiceClient third = clients.replace(registered("route"));
      assertThat(HttpClientModuleTest.everySeries(app)).containsExactly("route");
      // a held, replaced client no longer feeds the series
      second.post("/x").send();
      second.post("/x").send();
      assertThat(value(app, "fw_http_client_circuit_opened_total", "route")).isZero();
      assertThat(health(app, "http-client:route")).isInstanceOf(HealthResult.Up.class);
      third.post("/x").send();
      third.post("/x").send();
      assertThat(third.circuit().state()).isEqualTo(CircuitState.CLOSED); // default policy needs 10 attempts
      clients.unregister("route");
      assertThat(HttpClientModuleTest.everySeries(app)).isEmpty();
    }
  }

  @Test
  void aScopedRegistrationDropsTheSeriesOnClose() throws IOException {
    try (var app = app("")) {
      ServiceClients clients = app.services().clients();
      try (ServiceClients.Registration r = clients.registerScoped(registered("tmp"))) {
        r.client().post("/x").send();
        assertThat(HttpClientModuleTest.everySeries(app)).containsExactly("tmp");
      }
      assertThat(HttpClientModuleTest.everySeries(app)).isEmpty();
    }
  }

  @Test
  void aRefusalIsRecognisedAsUnavailableThroughTheCoreRegistryWithItsWait() throws IOException {
    try (var app = app("")) {
      Unavailability unavailability = app.services().unavailability();
      HttpClientException open = new HttpClientException(HttpClientException.Kind.CIRCUIT_OPEN, "x POST /y: circuit open", null, Duration.ofMillis(1500));
      Unavailability.Result r = unavailability.find(new RuntimeException("wrapped", new IllegalStateException(open)));
      assertThat(r).isNotNull();
      assertThat(r.retryAfter()).isEqualTo(Duration.ofMillis(1500));
      Unavailability.Result unknown =
          unavailability.find(new HttpClientException(HttpClientException.Kind.CIRCUIT_OPEN, "x POST /y: circuit open", null));
      assertThat(unknown).isNotNull();
      assertThat(unknown.retryAfter()).isNull();
      assertThat(unavailability.find(new HttpClientException(HttpClientException.Kind.CONNECT, "x GET /y: could not connect", null))).isNull();
      assertThat(unavailability.find(new IllegalStateException("other"))).isNull();
    }
  }

  @Test
  void aBadPolicyIsRefusedWhenBuilt() {
    org.assertj.core.api.Assertions.assertThatIllegalArgumentException()
        .isThrownBy(() -> CircuitBreakerPolicy.builder().successesToClose(0).build());
  }
}
