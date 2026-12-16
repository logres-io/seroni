package io.logres.seroni.httpclient.module;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.catchThrowable;

import com.sun.net.httpserver.HttpServer;
import io.logres.seroni.config.Config;
import io.logres.seroni.config.Secret;
import io.logres.seroni.config.Setting;
import io.logres.seroni.config.SettingStatus;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.core.App;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.httpclient.Auth;
import io.logres.seroni.httpclient.ClientCredentials;
import io.logres.seroni.httpclient.HttpClients;
import io.logres.seroni.httpclient.RetryPolicy;
import io.logres.seroni.httpclient.ServiceClient;
import io.logres.seroni.httpclient.ServiceOptions;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.MetricsSnapshot;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** The adapter: programmatic clients, engine settings, Context propagation, metrics (http-client contract, section 5). */
class HttpClientModuleTest {

  @TempDir Path dir;

  HttpServer server;
  final List<Map<String, String>> seen = Collections.synchronizedList(new ArrayList<>());

  @BeforeEach
  void start() throws IOException {
    server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
    server.createContext(
        "/",
        exchange -> {
          String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
          seen.add(
              Map.of(
                  "path", exchange.getRequestURI().getRawPath(),
                  "correlation", String.valueOf(exchange.getRequestHeaders().getFirst("X-Correlation-Id")),
                  "authorization", String.valueOf(exchange.getRequestHeaders().getFirst("Authorization")),
                  "apiKey", String.valueOf(exchange.getRequestHeaders().getFirst("X-Api-Key")),
                  "client", String.valueOf(exchange.getRequestHeaders().getFirst("X-FlowCatalyst-Client")),
                  "body", body));
          byte[] answer =
              exchange.getRequestURI().getPath().equals("/oauth/token")
                  ? "{\"access_token\":\"tok\",\"expires_in\":300}".getBytes(StandardCharsets.UTF_8)
                  : "{\"ok\":true}".getBytes(StandardCharsets.UTF_8);
          exchange.getResponseHeaders().add("Content-Type", "application/json");
          exchange.sendResponseHeaders(200, answer.length);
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

  Running<ServiceClients> start(String yaml, Map<String, String> env) throws IOException {
    Files.writeString(dir.resolve("application.yaml"), yaml);
    App fw = App.create("test", AppOptions.builder().configDirectory(dir).environment(env).build());
    ServiceClients.declare(fw);
    return fw.start(ServiceClients::build);
  }

  StartupException failure(String yaml, Map<String, String> env) {
    Throwable t = catchThrowable(() -> start(yaml, env).close());
    assertThat(t).isInstanceOf(StartupException.class);
    return (StartupException) t;
  }

  static String settingValue(Config config, String key) {
    return config.statuses().stream()
        .filter(s -> s.key().equals(key))
        .findFirst()
        .map(SettingStatus::value)
        .orElseThrow(() -> new AssertionError("no setting " + key));
  }

  @Test
  void aRegisteredClientSendsTheCorrelationIdAndIsMeasured() throws IOException {
    try (var app = start("", Map.of())) {
      ServiceClients clients = app.services();
      clients.register(
          ServiceOptions.builder("billing", URI.create(base() + "/api"))
              .requestTimeout(Duration.ofSeconds(5))
              .retry(RetryPolicy.defaults().withMaxAttempts(2).withBackoff(Duration.ofMillis(1), Duration.ofMillis(5)))
              .build());
      Context ctx = Context.of(new ClientId("acme")).withCorrelationId(new CorrelationId("corr-7"));
      ServiceClient billing = clients.get("billing", ctx);
      assertThat(billing.get("/invoices/{id}").pathParam("id", "i1").send().status()).isEqualTo(200);
      assertThat(seen.get(0))
          .containsEntry("path", "/api/invoices/i1")
          .containsEntry("correlation", "corr-7")
          .containsEntry("client", "null"); // the client id is not sent to other services
      assertThat(clients.get("billing").get("/x").send().status()).isEqualTo(200);
      assertThat(seen.get(1)).containsEntry("correlation", "null");

      double count = 0;
      for (MetricsSnapshot.Family f : app.metrics().snapshot().families()) {
        if (f.name().equals("fw_http_client_requests_total")) {
          for (MetricsSnapshot.Sample s : f.samples()) {
            if (s.labelValues().equals(List.of("billing", "GET", "200"))) {
              count = s.value();
            }
          }
        }
      }
      assertThat(count).isEqualTo(2.0);
    }
  }

  @Test
  void builderBuildsTheRegistryToo() throws IOException {
    Files.writeString(dir.resolve("application.yaml"), "");
    App fw = App.create("test", AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
    ServiceClients.declare(fw);
    try (var app = fw.start(boot -> ServiceClients.builder(boot).build())) {
      ServiceClient c = app.services().register(opts("ping", base()));
      assertThat(c.get("/x").send().status()).isEqualTo(200);
    }
  }

  static final Setting<URI> PLATFORM_URL = Setting.uri("demo.platform.base-url").asRequired();
  static final Setting<URI> PLATFORM_TOKEN_URL = Setting.uri("demo.platform.token-url").asRequired();
  static final Setting<String> PLATFORM_CLIENT_ID = Setting.string("demo.platform.client-id").asRequired();
  static final Setting<Secret> PLATFORM_CLIENT_SECRET = Setting.secret("demo.platform.client-secret").asRequired();

  @Test
  void urlAndCredentialsComeFromAppDeclaredSettings() throws IOException {
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        demo:
          platform:
            base-url: %1$s
            token-url: %1$s/oauth/token
            client-id: orders-service
        """
            .formatted(base()));
    App fw =
        App.create(
            "test",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(Map.of("DEMO_PLATFORM_CLIENT_SECRET", "env-secret"))
                .build());
    ServiceClients.declare(fw);
    var demo = fw.module("demo");
    demo.declare(PLATFORM_URL);
    demo.declare(PLATFORM_TOKEN_URL);
    demo.declare(PLATFORM_CLIENT_ID);
    demo.declare(PLATFORM_CLIENT_SECRET);
    try (var app =
        fw.start(
            boot -> {
              ServiceClients clients = ServiceClients.build(boot);
              Secret secret = boot.config().get(PLATFORM_CLIENT_SECRET);
              ClientCredentials cc =
                  ClientCredentials.builder(
                          boot.config().get(PLATFORM_TOKEN_URL),
                          boot.config().get(PLATFORM_CLIENT_ID),
                          secret::reveal)
                      .scope("api")
                      .build();
              clients.register(
                  ServiceOptions.builder("platform", boot.config().get(PLATFORM_URL))
                      .auth(Auth.clientCredentials(cc))
                      .build());
              return clients;
            })) {
      app.services().get("platform").get("/api/me").send();
      assertThat(seen.get(0)).containsEntry("path", "/oauth/token");
      assertThat(seen.get(0).get("body")).contains("client_secret=env-secret").contains("scope=api");
      assertThat(seen.get(1)).containsEntry("authorization", "Bearer tok");
    }
  }

  @Test
  void eachAuthStrategyWorksWhenRegisteredProgrammatically() throws IOException {
    try (var app = start("", Map.of())) {
      ServiceClients clients = app.services();
      clients.register(ServiceOptions.builder("b", URI.create(base())).auth(Auth.bearer(() -> "t-1")).build());
      clients.register(ServiceOptions.builder("u", URI.create(base())).auth(Auth.basic("ann", () -> "pw")).build());
      clients.register(
          ServiceOptions.builder("h", URI.create(base())).auth(Auth.header("X-Api-Key", () -> "k-1")).build());
      clients.get("b").get("/1").send();
      clients.get("u").get("/2").send();
      clients.get("h").get("/3").send();
      assertThat(seen.get(0)).containsEntry("authorization", "Bearer t-1");
      assertThat(seen.get(1).get("authorization")).startsWith("Basic ");
      assertThat(seen.get(2)).containsEntry("apiKey", "k-1");
    }
  }

  @Test
  void theRequestTimeoutFromCodeApplies() throws IOException {
    server.createContext(
        "/slow",
        exchange -> {
          try {
            Thread.sleep(3000);
          } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
          }
          exchange.sendResponseHeaders(204, -1);
          exchange.close();
        });
    try (var app = start("", Map.of())) {
      app.services()
          .register(
              ServiceOptions.builder("s", URI.create(base()))
                  .requestTimeout(Duration.ofMillis(200))
                  .retry(RetryPolicy.none())
                  .build());
      long t0 = System.nanoTime();
      Throwable t = catchThrowable(() -> app.services().get("s").get("/slow").send());
      assertThat(t).isNotNull();
      assertThat(Duration.ofNanos(System.nanoTime() - t0)).isLessThan(Duration.ofMillis(2000));
    }
  }

  @Test
  void theRetryPolicyFromCodeDecidesTheAttempts() throws IOException {
    AtomicInteger hits = new AtomicInteger();
    server.createContext(
        "/busy",
        exchange -> {
          hits.incrementAndGet();
          exchange.sendResponseHeaders(503, -1);
          exchange.close();
        });
    try (var app = start("", Map.of())) {
      ServiceClients clients = app.services();
      clients.register(ServiceOptions.builder("once", URI.create(base())).retry(RetryPolicy.none()).build());
      clients.register(
          ServiceOptions.builder("twice", URI.create(base()))
              .retry(RetryPolicy.defaults().withMaxAttempts(2).withBackoff(Duration.ofMillis(1), Duration.ofMillis(2)))
              .build());
      assertThat(clients.get("once").get("/busy").send().status()).isEqualTo(503);
      assertThat(hits).hasValue(1);
      hits.set(0);
      assertThat(clients.get("twice").get("/busy").send().status()).isEqualTo(503);
      assertThat(hits).hasValue(2);
    }
  }

  @Test
  void theEngineSettingsAreConfigurationWithTheirDefaults() throws IOException {
    try (var app = start("", Map.of())) {
      assertThat(settingValue(app.config(), "http-client.event-loops")).isEqualTo("2");
      assertThat(settingValue(app.config(), "http-client.max-connections-per-host")).isEqualTo("50");
    }
  }

  @Test
  void theEngineSettingsComeFromAFileAndTheEnvironmentOverridesIt() throws IOException {
    String yaml = "http-client:\n  event-loops: 4\n  max-connections-per-host: 7\n";
    try (var app = start(yaml, Map.of())) {
      assertThat(settingValue(app.config(), "http-client.event-loops")).isEqualTo("4");
      assertThat(settingValue(app.config(), "http-client.max-connections-per-host")).isEqualTo("7");
    }
    try (var app = start(yaml, Map.of("HTTP_CLIENT_EVENT_LOOPS", "8", "HTTP_CLIENT_MAX_CONNECTIONS_PER_HOST", "9"))) {
      assertThat(settingValue(app.config(), "http-client.event-loops")).isEqualTo("8");
      assertThat(settingValue(app.config(), "http-client.max-connections-per-host")).isEqualTo("9");
    }
  }

  @Test
  void theEngineSettingsAcceptTheirLimits() throws IOException {
    try (var app = start("http-client: { event-loops: 1, max-connections-per-host: 1 }\n", Map.of())) {
      assertThat(settingValue(app.config(), "http-client.event-loops")).isEqualTo("1");
      assertThat(settingValue(app.config(), "http-client.max-connections-per-host")).isEqualTo("1");
    }
    try (var app = start("http-client: { event-loops: 64, max-connections-per-host: 1000 }\n", Map.of())) {
      assertThat(settingValue(app.config(), "http-client.event-loops")).isEqualTo("64");
      assertThat(settingValue(app.config(), "http-client.max-connections-per-host")).isEqualTo("1000");
    }
  }

  @Test
  void anEngineSettingOutOfRangeFailsStartUpNamingTheKeyAndWhereItCameFrom() {
    for (String bad : new String[] {"0", "65", "-1"}) {
      StartupException e = failure("", Map.of("HTTP_CLIENT_EVENT_LOOPS", bad));
      assertThat(e.problems()).singleElement().satisfies(p -> {
        assertThat(p.key()).isEqualTo("http-client.event-loops");
        assertThat(p.source()).isEqualTo("environment variable HTTP_CLIENT_EVENT_LOOPS");
        assertThat(p.message()).contains("1 to 64").contains(bad);
      });
    }
    for (String bad : new String[] {"0", "1001"}) {
      StartupException e = failure("http-client:\n  max-connections-per-host: " + bad + "\n", Map.of());
      assertThat(e.problems()).singleElement().satisfies(p -> {
        assertThat(p.key()).isEqualTo("http-client.max-connections-per-host");
        assertThat(p.message()).contains("1 to 1000").contains(bad);
      });
    }
    // both wrong: both reported
    assertThat(failure("http-client: { event-loops: 0, max-connections-per-host: 0 }\n", Map.of()).problems())
        .hasSize(2);
  }

  @Test
  void aMisspeltHttpClientKeyFailsAsUnknownUnderClaimedComponent() {
    StartupException e = failure("http-client:\n  event-loop: 3\n", Map.of());
    assertThat(e.problems()).extracting(Problem::key).containsExactly("http-client.event-loop");
    assertThat(e.getMessage()).doesNotContain("moved to code").contains("unknown key");
  }

  @Test
  void httpClientsSectionInYamlFailsStartUpAsRemoved() {
    StartupException e =
        failure(
            """
            http-clients:
              default: x
              instances:
                x:
                  base-url: %s
                  request-timeout: 5s
                  auth: { token: t }
            """
                .formatted(base()),
            Map.of());
    assertThat(e.problems())
        .extracting(Problem::key)
        .containsExactlyInAnyOrder(
            "http-clients.default",
            "http-clients.instances.x.base-url",
            "http-clients.instances.x.request-timeout",
            "http-clients.instances.x.auth.token");
    assertThat(e.problems())
        .allSatisfy(
            p ->
                assertThat(p.message())
                    .startsWith("moved to code: ")
                    .contains("ServiceClients.register(ServiceOptions)")
                    .contains("/framework/core/config/#migrating-older-configuration"));
  }

  @Test
  void clientsBuiltInCodeCanBeRegisteredAndAreMeasured() throws IOException {
    try (var app = start("", Map.of())) {
      ServiceClients clients = app.services();
      ServiceClient own =
          clients.register(
              ServiceOptions.builder("own", URI.create(base())).auth(Auth.bearer(() -> "platform-token")).build());
      own.get("/ping").send();
      assertThat(seen.get(0)).containsEntry("authorization", "Bearer platform-token");
      assertThat(clients.names()).containsExactly("own");
      assertThat(clients.get("own")).isSameAs(own);
      assertThatIllegalArgumentException()
          .isThrownBy(() -> clients.register(ServiceOptions.builder("own", URI.create(base())).build()));
      assertThatIllegalArgumentException().isThrownBy(() -> clients.get("missing"));
    }
  }

  /** The service label values that have a series in the client metrics. */
  static java.util.Set<String> measuredServices(Running<?> app) {
    java.util.Set<String> out = new java.util.TreeSet<>();
    for (MetricsSnapshot.Family f : app.metrics().snapshot().families()) {
      if (f.name().equals("fw_http_client_requests_total") || f.name().equals("fw_http_client_request_duration_seconds")) {
        f.samples().forEach(s -> out.add(s.labelValues().get(0)));
      }
    }
    return out;
  }

  /** The service label values that have a series in any client metric, circuit breaker included. */
  static java.util.Set<String> everySeries(Running<?> app) {
    java.util.Set<String> out = new java.util.TreeSet<>();
    for (MetricsSnapshot.Family f : app.metrics().snapshot().families()) {
      if (f.name().startsWith("fw_http_client_")) {
        f.samples().forEach(s -> out.add(s.labelValues().get(0)));
      }
    }
    return out;
  }

  static ServiceOptions opts(String name, String base) {
    return ServiceOptions.builder(name, URI.create(base)).build();
  }

  @Test
  void anyRegisteredClientCanBeRemovedWithItsMetrics() throws IOException {
    try (var app = start("", Map.of())) {
      ServiceClients clients = app.services();
      ServiceClient billing = clients.register(opts("billing", base()));
      billing.get("/x").send();
      ServiceClient route = clients.register(opts("route-v1", base()));
      route.get("/x").send();
      assertThat(measuredServices(app)).containsExactly("billing", "route-v1");

      assertThat(clients.unregister("route-v1")).isTrue();
      assertThat(clients.unregister("route-v1")).isFalse();
      assertThat(clients.names()).containsExactly("billing");
      assertThatIllegalArgumentException().isThrownBy(() -> clients.get("route-v1"));
      assertThat(measuredServices(app)).containsExactly("billing");
      // a held reference still works, is no longer measured, and leaves no series behind
      assertThat(route.get("/x").send().status()).isEqualTo(200);
      assertThat(measuredServices(app)).containsExactly("billing");
      // the name is free again
      clients.register(opts("route-v1", base())).get("/x").send();
      assertThat(measuredServices(app)).containsExactly("billing", "route-v1");
      // every client is registered the same way, so any client can be replaced or removed
      ServiceClient replaced = clients.replace(opts("billing", base()));
      assertThat(replaced).isNotSameAs(billing);
      assertThat(clients.unregister("billing")).isTrue();
    }
  }

  @Test
  void replaceSwapsTheClientAndStartsFreshMetrics() throws IOException {
    try (var app = start("", Map.of())) {
      ServiceClients clients = app.services();
      ServiceClient first = clients.replace(opts("route", base()));
      first.get("/x").send();
      ServiceClient second = clients.replace(opts("route", base()));
      assertThat(second).isNotSameAs(first);
      assertThat(clients.get("route")).isSameAs(second);
      assertThat(clients.names()).containsExactly("route");
      assertThat(measuredServices(app)).isEmpty();
      first.get("/x").send(); // the replaced client is no longer measured
      assertThat(measuredServices(app)).isEmpty();
      second.get("/x").send();
      assertThat(measuredServices(app)).containsExactly("route");
    }
  }

  @Test
  void aRegistryBuiltWithoutAnAppRegistersMeasuresAndUnregisters() throws IOException {
    Metrics metrics = Metrics.memory(1000, MonotonicClock.system());
    ServiceClients clients = ServiceClients.create(HttpClients.create(), metrics);
    try (ServiceClients.Registration r = clients.registerScoped(opts("tmp", base()))) {
      r.client().get("/x").send();
      assertThat(clients.names()).containsExactly("tmp");
      assertThat(metrics.snapshot().families().stream().anyMatch(f -> f.name().startsWith("fw_http_client_")))
          .isTrue();
    }
    assertThat(clients.names()).isEmpty();
    assertThat(metrics.snapshot().families().stream().flatMap(f -> f.samples().stream())).isEmpty();
  }

  @Test
  void aScopedRegistrationUnregistersOnCloseOnlyWhileItIsStillTheCurrentClient() throws IOException {
    try (var app = start("", Map.of())) {
      ServiceClients clients = app.services();
      try (ServiceClients.Registration r = clients.registerScoped(opts("tmp", base()))) {
        r.client().get("/x").send();
        assertThat(clients.names()).containsExactly("tmp");
        assertThatIllegalArgumentException().isThrownBy(() -> clients.registerScoped(opts("tmp", base())));
      }
      assertThat(clients.names()).isEmpty();
      assertThat(measuredServices(app)).isEmpty();

      ServiceClients.Registration old = clients.registerScoped(opts("tmp", base()));
      ServiceClient newer = clients.replace(opts("tmp", base()));
      old.close(); // must not remove the replacement
      assertThat(clients.get("tmp")).isSameAs(newer);
      old.close();
    }
  }

  @Test
  void concurrentRegisterUseAndRemoveLeaveNoClientsAndNoMeters() throws Exception {
    try (var app = start("", Map.of())) {
      ServiceClients clients = app.services();
      int threads = 8;
      int rounds = 25;
      CountDownLatch go = new CountDownLatch(1);
      AtomicInteger failures = new AtomicInteger();
      List<Thread> workers = new ArrayList<>();
      for (int t = 0; t < threads; t++) {
        String name = "route-" + (t % 2); // pairs of threads fight over the same name
        workers.add(
            Thread.ofVirtual()
                .start(
                    () -> {
                      try {
                        go.await();
                        for (int i = 0; i < rounds; i++) {
                          ServiceClient c = clients.replace(opts(name, base()));
                          c.get("/x").send();
                          clients.unregister(name);
                          c.get("/x").send(); // a removed client still in use
                        }
                      } catch (Exception e) {
                        failures.incrementAndGet();
                      }
                    }));
      }
      go.countDown();
      for (Thread w : workers) {
        w.join();
      }
      assertThat(failures).hasValue(0);
      clients.unregister("route-0");
      clients.unregister("route-1");
      assertThat(clients.names()).isEmpty();
      assertThat(measuredServices(app)).isEmpty();
      assertThat(everySeries(app)).as("circuit series go too").isEmpty();
    }
  }

  @Test
  void theEngineIsClosedAtShutdown() throws IOException {
    ServiceClient client;
    try (var app = start("", Map.of())) {
      client = app.services().register(opts("a", base()));
      assertThat(client.get("/x").send().status()).isEqualTo(200);
    }
    Throwable t = catchThrowable(() -> client.get("/x").send());
    assertThat(t).isInstanceOf(IllegalStateException.class).hasMessage("the HTTP client engine is closed");
  }
}
