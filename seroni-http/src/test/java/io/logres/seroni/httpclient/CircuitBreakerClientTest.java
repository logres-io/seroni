package io.logres.seroni.httpclient;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.catchThrowableOfType;

import io.logres.seroni.httpclient.FakeServer.Answer;
import java.io.IOException;
import java.net.ServerSocket;
import java.net.URI;
import java.time.Duration;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/** The breaker in the client, against a real local server (resilience contract, sections 1 and 8). */
class CircuitBreakerClientTest {

  /** Trips on 2 failures of 2, open 1 s (doubling to 4 s), one probe, two successes close it. */
  static final CircuitBreakerPolicy SMALL =
      CircuitBreakerPolicy.builder()
          .failureRateThreshold(50)
          .minimumAttempts(2)
          .windowSize(10)
          .windowAge(Duration.ofSeconds(30))
          .openDuration(Duration.ofSeconds(1))
          .maxOpenDuration(Duration.ofSeconds(4))
          .halfOpenProbes(1)
          .successesToClose(2)
          .build();

  FakeServer server;
  HttpClients clients;
  final AtomicLong clock = new AtomicLong(1_000_000_000L);
  final List<String> attempts = Collections.synchronizedList(new ArrayList<>());
  final List<CircuitChange> changes = Collections.synchronizedList(new ArrayList<>());
  final AtomicInteger refusals = new AtomicInteger();

  @BeforeEach
  void start() throws IOException {
    server = FakeServer.start();
    clients = HttpClients.create(new HttpClients.Settings(2, 50, clock::get, InstantSource.system()));
  }

  @AfterEach
  void stop() {
    clients.close();
    server.close();
  }

  void advance(Duration d) {
    clock.addAndGet(d.toNanos());
  }

  ServiceOptions.Builder options(CircuitBreakerPolicy policy) {
    return ServiceOptions.builder("orders", server.base())
        .retry(RetryPolicy.defaults().withBackoff(Duration.ofMillis(1), Duration.ofMillis(2)))
        .circuitBreaker(policy)
        .observer((service, method, path, status, failure, nanos, attempt) -> attempts.add(method + " " + path + " " + (failure == null ? status : failure)))
        .circuitObserver(
            new CircuitObserver() {
              @Override
              public void changed(CircuitChange change) {
                changes.add(change);
              }

              @Override
              public void refused(String service) {
                refusals.incrementAndGet();
              }
            });
  }

  /** Two 500s on a path the client does not retry (POST), which trips {@link #SMALL}. */
  void trip(ServiceClient client) {
    server.on("/boom", Answer.of(500, "{}"));
    client.post("/boom").send();
    client.post("/boom").send();
    assertThat(client.circuit().state()).isEqualTo(CircuitState.OPEN);
  }

  @Test
  void aFailingServiceTripsItAndLaterAttemptsAreRefusedWithoutAConnection() {
    ServiceClient client = clients.service(options(SMALL).build());
    trip(client);
    long before = server.requests().size();

    HttpClientException e = catchThrowableOfType(HttpClientException.class, () -> client.post("/boom").send());

    assertThat(e.kind()).isEqualTo(HttpClientException.Kind.CIRCUIT_OPEN);
    assertThat(e.getMessage()).isEqualTo("orders POST /boom: circuit open");
    assertThat(e.retryAfter()).contains(Duration.ofSeconds(1));
    assertThat(server.requests()).hasSize((int) before);
    assertThat(refusals).hasValue(1);
    assertThat(attempts).as("a refused attempt is not an attempt").hasSize(2);
    assertThat(changes).singleElement().satisfies(c -> {
      assertThat(c.from()).isEqualTo(CircuitState.CLOSED);
      assertThat(c.to()).isEqualTo(CircuitState.OPEN);
      assertThat(c.attempts()).isEqualTo(2);
      assertThat(c.failures()).isEqualTo(2);
      assertThat(c.openFor()).isEqualTo(Duration.ofSeconds(1));
      assertThat(c.reset()).isFalse();
    });
  }

  @Test
  void theWaitShrinksAsTheOpenPeriodRunsAndAFirstAttemptAfterItIsAProbe() {
    ServiceClient client = clients.service(options(SMALL).build());
    trip(client);
    advance(Duration.ofMillis(400));
    HttpClientException e = catchThrowableOfType(HttpClientException.class, () -> client.post("/boom").send());
    assertThat(e.retryAfter()).contains(Duration.ofMillis(600));

    advance(Duration.ofMillis(600));
    server.on("/ok", Answer.of(200, "{}"));
    assertThat(client.post("/ok").send().status()).isEqualTo(200);
    assertThat(client.circuit().state()).isEqualTo(CircuitState.HALF_OPEN);
    assertThat(client.post("/ok").send().status()).isEqualTo(200);
    assertThat(client.circuit().state()).isEqualTo(CircuitState.CLOSED);
    assertThat(changes).extracting(CircuitChange::to).containsExactly(CircuitState.OPEN, CircuitState.HALF_OPEN, CircuitState.CLOSED);
  }

  @Test
  void aFailedProbeReopensItForTwiceAsLong() {
    ServiceClient client = clients.service(options(SMALL).build());
    trip(client);
    advance(Duration.ofSeconds(1));

    assertThat(client.post("/boom").send().status()).isEqualTo(500); // the probe, which fails
    assertThat(client.circuit().state()).isEqualTo(CircuitState.OPEN);
    HttpClientException e = catchThrowableOfType(HttpClientException.class, () -> client.post("/boom").send());
    assertThat(e.retryAfter()).contains(Duration.ofSeconds(2));
  }

  @Test
  void retriesStopAtTheRefusalAndReturnTheLastResponse() {
    // a GET is retried (3 attempts); the 500 is not in retryOnStatuses, so use 503, which is
    ServiceClient client = clients.service(options(SMALL).build());
    server.on("/down", Answer.of(503, "{\"error\":\"X\"}"));

    ClientResponse response = client.get("/down").send();

    // attempt 1 and 2 reached the server (2 failures trip it), the third was refused
    assertThat(response.status()).isEqualTo(503);
    assertThat(server.count("/down")).isEqualTo(2);
    assertThat(client.circuit().state()).isEqualTo(CircuitState.OPEN);
    assertThat(refusals).hasValue(1);
  }

  @Test
  void retriesStopAtTheRefusalAndRethrowTheLastFailure() throws IOException {
    int closedPort;
    try (ServerSocket s = new ServerSocket(0)) {
      closedPort = s.getLocalPort();
    }
    ServiceClient client =
        clients.service(
            ServiceOptions.builder("orders", URI.create("http://127.0.0.1:" + closedPort))
                .retry(RetryPolicy.defaults().withBackoff(Duration.ofMillis(1), Duration.ofMillis(2)))
                .circuitBreaker(SMALL)
                .build());

    HttpClientException e = catchThrowableOfType(HttpClientException.class, () -> client.get("/x").send());

    assertThat(e.kind()).as("the caller sees the service's own failure, not the breaker's").isEqualTo(HttpClientException.Kind.CONNECT);
    assertThat(client.circuit().state()).isEqualTo(CircuitState.OPEN);
    assertThat(catchThrowableOfType(HttpClientException.class, () -> client.get("/x").send()).kind())
        .isEqualTo(HttpClientException.Kind.CIRCUIT_OPEN);
  }

  @Test
  void the401RepeatIsAnAttemptThatAdmittedAndRecorded() {
    ServiceClient client = clients.service(options(SMALL).auth(Auth.bearer(() -> "t", () -> {})).build());
    server.on("/auth", (r, n) -> n == 1 ? Answer.of(401, "{}") : Answer.of(200, "{}"));

    assertThat(client.get("/auth").send().status()).isEqualTo(200);

    assertThat(server.count("/auth")).as("the repeat reached the server").isEqualTo(2);
    assertThat(attempts).containsExactly("GET /auth 401", "GET /auth 200");
  }

  @Test
  void a401RepeatTheBreakerRefusesEndsAsIfAttemptsRanOutAndReturnsThe401() {
    // the callback that runs on the 401 trips the same breaker (as a concurrent caller would), so
    // the repeat's permit is refused and the 401 is what the caller sees
    CircuitBreakerPolicy one = CircuitBreakerPolicy.builder().minimumAttempts(1).windowSize(1).build();
    ServiceClient[] self = new ServiceClient[1];
    self[0] =
        clients.service(
            ServiceOptions.builder("orders", server.base())
                .circuitBreaker(one)
                .auth(Auth.bearer(() -> "t", () -> self[0].post("/boom").send()))
                .build());
    server.on("/needs-auth", Answer.of(401, "{\"e\":1}"));
    server.on("/boom", Answer.of(500, "{}"));

    ClientResponse response = self[0].get("/needs-auth").send();

    assertThat(response.status()).isEqualTo(401);
    assertThat(server.count("/needs-auth")).as("the repeat never reached the server").isEqualTo(1);
    assertThat(self[0].circuit().state()).isEqualTo(CircuitState.OPEN);
  }

  @Test
  void a429IsNeutralAndNeverTripsIt() {
    ServiceClient client = clients.service(options(SMALL).retry(RetryPolicy.none()).build());
    server.on("/slow-down", Answer.of(429, "{}"));
    for (int i = 0; i < 10; i++) {
      assertThat(client.get("/slow-down").send().status()).isEqualTo(429);
    }
    assertThat(client.circuit().state()).isEqualTo(CircuitState.CLOSED);
    assertThat(changes).isEmpty();
  }

  @Test
  void aCallerThatIsInterruptedIsNeutralAndFreesItsProbeSlot() throws Exception {
    ServiceClient client = clients.service(options(SMALL).retry(RetryPolicy.none()).build());
    trip(client);
    advance(Duration.ofSeconds(1));
    server.on("/hang", Answer.of(200, "{}").delayed(5_000));

    Thread caller =
        Thread.ofVirtual()
            .start(
                () -> {
                  try {
                    client.get("/hang").send();
                  } catch (HttpClientException expected) {
                    assertThat(expected.kind()).isEqualTo(HttpClientException.Kind.INTERRUPTED);
                  }
                });
    long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
    while (client.circuit().state() != CircuitState.HALF_OPEN && System.nanoTime() < deadline) {
      Thread.sleep(5);
    }
    while (server.count("/hang") == 0 && System.nanoTime() < deadline) {
      Thread.sleep(5);
    }
    // the probe slot is taken: a second caller is refused with no wait known
    HttpClientException refused = catchThrowableOfType(HttpClientException.class, () -> client.get("/ok").send());
    assertThat(refused.kind()).isEqualTo(HttpClientException.Kind.CIRCUIT_OPEN);
    assertThat(refused.retryAfter()).isEmpty();

    caller.interrupt();
    caller.join(5_000);
    server.on("/ok", Answer.of(200, "{}"));
    // the slot is free again and the breaker is still half-open: not a success, not a failure
    assertThat(client.circuit().state()).isEqualTo(CircuitState.HALF_OPEN);
    assertThat(client.get("/ok").send().status()).isEqualTo(200);
  }

  @Test
  void halfOpenAdmitsOneProbeWhenManyCallersArrive() throws Exception {
    ServiceClient client = clients.service(options(SMALL).retry(RetryPolicy.none()).build());
    trip(client);
    advance(Duration.ofSeconds(1));
    server.on("/probe", Answer.of(200, "{}").delayed(300));
    server.on("/hang", Answer.of(200, "{}"));
    int callers = 12;
    CountDownLatch go = new CountDownLatch(1);
    AtomicInteger refused = new AtomicInteger();
    AtomicInteger answered = new AtomicInteger();
    try (ExecutorService pool = Executors.newVirtualThreadPerTaskExecutor()) {
      List<Future<?>> futures = new ArrayList<>();
      for (int i = 0; i < callers; i++) {
        futures.add(
            pool.submit(
                () -> {
                  go.await();
                  try {
                    client.get("/probe").send();
                    answered.incrementAndGet();
                  } catch (HttpClientException e) {
                    if (e.kind() == HttpClientException.Kind.CIRCUIT_OPEN) {
                      refused.incrementAndGet();
                    }
                  }
                  return null;
                }));
      }
      go.countDown();
      for (Future<?> f : futures) {
        f.get(10, TimeUnit.SECONDS);
      }
    }
    assertThat(server.count("/probe")).as("one caller reached the server").isEqualTo(1);
    assertThat(answered).hasValue(1);
    assertThat(refused).hasValue(callers - 1);
  }

  @Test
  void noneNeverRefuses() {
    ServiceClient client = clients.service(options(CircuitBreakerPolicy.none()).retry(RetryPolicy.none()).build());
    server.on("/boom", Answer.of(500, "{}"));
    for (int i = 0; i < 50; i++) {
      assertThat(client.post("/boom").send().status()).isEqualTo(500);
    }
    assertThat(client.circuit().state()).isEqualTo(CircuitState.CLOSED);
    assertThat(client.circuit().enabled()).isFalse();
    client.circuit().reset(); // does nothing
    assertThat(refusals).hasValue(0);
  }

  @Test
  void theLibraryDefaultIsNoBreaker() {
    ServiceOptions o = ServiceOptions.builder("orders", server.base()).build();
    assertThat(o.circuitBreaker().enabled()).isFalse();
    assertThat(o.circuitBreakerSet()).isFalse();
    assertThat(ServiceOptions.builder("orders", server.base()).circuitBreaker(CircuitBreakerPolicy.none()).build().circuitBreakerSet()).isTrue();
    assertThat(clients.service(o).circuit().enabled()).isFalse();
  }

  @Test
  void resetClosesAnOpenBreakerAndTellsTheObserver() {
    ServiceClient client = clients.service(options(SMALL).build());
    trip(client);
    client.circuit().reset();
    assertThat(client.circuit().state()).isEqualTo(CircuitState.CLOSED);
    assertThat(changes.getLast().reset()).isTrue();
    assertThat(changes.getLast().to()).isEqualTo(CircuitState.CLOSED);
    server.on("/ok", Answer.of(200, "{}"));
    assertThat(client.get("/ok").send().status()).isEqualTo(200);
  }

  @Test
  void aBadPolicyFailsWhenBuilt() {
    assertThatThrownBy(() -> CircuitBreakerPolicy.builder().failureRateThreshold(0).build())
        .isInstanceOf(IllegalArgumentException.class)
        .hasMessageContaining("failureRateThreshold");
  }
}
