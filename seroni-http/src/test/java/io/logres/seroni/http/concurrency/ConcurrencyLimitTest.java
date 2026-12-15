package io.logres.seroni.http.concurrency;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;

import io.logres.seroni.http.Response;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.http.ratelimit.KeyResolvers;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.MetricsSnapshot;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

/** The concurrency limit (resilience contract, sections 2 and 8). */
class ConcurrencyLimitTest {

  final ExecutorService callers = Executors.newVirtualThreadPerTaskExecutor();
  /** Handlers park here until the test opens it. */
  final CountDownLatch gate = new CountDownLatch(1);
  final AtomicInteger running = new AtomicInteger();
  final AtomicInteger peak = new AtomicInteger();
  final List<String> order = Collections.synchronizedList(new ArrayList<>());
  final AtomicLong nanos = new AtomicLong();

  @AfterEach
  void stop() {
    gate.countDown();
    callers.close();
  }

  /** A client whose {@code /work} blocks on the gate and {@code /fast} answers at once. */
  TestClient client(ConcurrencyLimiter limiter, ConcurrencyLimit.Builder... builders) {
    Routes routes = new Routes();
    for (ConcurrencyLimit.Builder b : builders) {
      routes.use(b.build());
    }
    routes.get(
        "/work",
        r -> {
          int now = running.incrementAndGet();
          peak.accumulateAndGet(now, Math::max);
          try {
            String id = r.query("id");
            if (id != null) {
              order.add(id);
            }
            gate.await();
            return Response.ok(Map.of("ok", true));
          } finally {
            running.decrementAndGet();
          }
        });
    routes.get("/fast", r -> Response.ok(Map.of("ok", true)));
    routes.get("/boom", r -> {
      throw new IllegalStateException("handler failed");
    });
    return TestClient.of(routes);
  }

  Future<TestResponse> async(TestClient c, String target) {
    return callers.submit(() -> c.get(target).send());
  }

  Future<TestResponse> async(TestClient c, String target, String tenant) {
    return callers.submit(() -> c.get(target).header("X-Tenant", tenant).send());
  }

  static void await(BooleanSupplier condition) throws InterruptedException {
    long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
    while (!condition.getAsBoolean()) {
      if (System.nanoTime() > deadline) {
        throw new AssertionError("the condition did not hold within 10 s");
      }
      Thread.sleep(2);
    }
  }

  static TestResponse get(Future<TestResponse> f) throws Exception {
    return f.get(10, TimeUnit.SECONDS);
  }

  static ConcurrencyLimiter limiter(int concurrent, int queued, Duration wait) {
    return ConcurrencyLimiter.create("api", new ConcurrencyPolicy(concurrent, queued, wait));
  }

  // ---- admission -----------------------------------------------------------------------------

  @Test
  void maxConcurrentRunMaxQueuedWaitAndTheNextIsOverloadedAtOnce() throws Exception {
    ConcurrencyLimiter l = limiter(2, 3, Duration.ofSeconds(30));
    TestClient c = client(l, ConcurrencyLimit.by(l));
    List<Future<TestResponse>> admitted = new ArrayList<>();
    for (int i = 0; i < 2; i++) {
      admitted.add(async(c, "/work"));
    }
    await(() -> l.inFlight() == 2);
    for (int i = 0; i < 3; i++) {
      admitted.add(async(c, "/work"));
      int expected = i + 1;
      await(() -> l.queued() == expected);
    }
    assertThat(running).as("only the permits run").hasValue(2);

    TestResponse refused = c.get("/work").send(); // returns at once: the queue is full

    assertThat(refused.status()).isEqualTo(503);
    assertThat(refused.body()).isEqualTo("{\"error\":\"OVERLOADED\",\"message\":\"the service is busy, try again shortly\"}");
    assertThat(refused.header("Retry-After")).isEqualTo("1");
    gate.countDown();
    for (Future<TestResponse> f : admitted) {
      assertThat(get(f).status()).isEqualTo(200);
    }
    assertThat(peak).hasValueLessThanOrEqualTo(2);
    assertThat(l.inFlight()).isZero();
    assertThat(l.queued()).isZero();
  }

  @Test
  void aQueuedRequestRunsWhenAPermitFreesInFirstInFirstOutOrder() throws Exception {
    ConcurrencyLimiter l = limiter(1, 5, Duration.ofSeconds(30));
    TestClient c = client(l, ConcurrencyLimit.by(l));
    List<Future<TestResponse>> all = new ArrayList<>();
    all.add(async(c, "/work?id=0"));
    await(() -> l.inFlight() == 1);
    for (int i = 1; i <= 5; i++) {
      all.add(async(c, "/work?id=" + i));
      int expected = i;
      await(() -> l.queued() == expected);
    }
    gate.countDown();
    for (Future<TestResponse> f : all) {
      assertThat(get(f).status()).isEqualTo(200);
    }
    assertThat(order).containsExactly("0", "1", "2", "3", "4", "5");
  }

  @Test
  void aRequestWaitingPastMaxWaitIsAnsweredOverloaded() throws Exception {
    ConcurrencyLimiter l = limiter(1, 1, Duration.ofMillis(100));
    TestClient c = client(l, ConcurrencyLimit.by(l));
    Future<TestResponse> holder = async(c, "/work");
    await(() -> l.inFlight() == 1);

    long start = System.nanoTime();
    TestResponse waited = c.get("/work").send();

    assertThat(waited.status()).isEqualTo(503);
    assertThat(waited.body()).contains("OVERLOADED");
    assertThat(waited.header("Retry-After")).isEqualTo("1");
    assertThat(Duration.ofNanos(System.nanoTime() - start)).isGreaterThanOrEqualTo(Duration.ofMillis(90));
    assertThat(l.queued()).as("it left the queue").isZero();
    gate.countDown();
    assertThat(get(holder).status()).isEqualTo(200);
  }

  @Test
  void withoutAQueueTheSecondRequestIsRefusedAtOnce() throws Exception {
    ConcurrencyLimiter l = ConcurrencyLimiter.create("api", ConcurrencyPolicy.withoutQueue(1));
    TestClient c = client(l, ConcurrencyLimit.by(l));
    Future<TestResponse> holder = async(c, "/work");
    await(() -> l.inFlight() == 1);
    assertThat(c.get("/work").send().status()).isEqualTo(503);
    gate.countDown();
    assertThat(get(holder).status()).isEqualTo(200);
  }

  @Test
  void aKeyAtItsCapGets429WhileOtherKeysStillRun() throws Exception {
    ConcurrencyLimiter l = limiter(4, 4, Duration.ofSeconds(30));
    TestClient c = client(l, ConcurrencyLimit.by(l).perKey(KeyResolvers.header("X-Tenant"), 2));
    List<Future<TestResponse>> held = new ArrayList<>();
    held.add(async(c, "/work", "acme"));
    held.add(async(c, "/work", "acme"));
    await(() -> l.inFlight() == 2);

    TestResponse capped = c.get("/work").header("X-Tenant", "acme").send();

    assertThat(capped.status()).isEqualTo(429);
    assertThat(capped.body()).isEqualTo("{\"error\":\"CONCURRENCY_LIMITED\",\"message\":\"too many concurrent requests\"}");
    assertThat(capped.header("Retry-After")).isEqualTo("1");
    held.add(async(c, "/work", "globex"));
    await(() -> l.inFlight() == 3);
    gate.countDown();
    for (Future<TestResponse> f : held) {
      assertThat(get(f).status()).isEqualTo(200);
    }
    // the key's entry is gone with its requests: it may take its share again
    assertThat(c.get("/fast").header("X-Tenant", "acme").send().status()).isEqualTo(200);
  }

  @Test
  void thePerKeyCapCountsQueuedRequestsToo() throws Exception {
    ConcurrencyLimiter l = limiter(1, 4, Duration.ofSeconds(30));
    TestClient c = client(l, ConcurrencyLimit.by(l).perKey(KeyResolvers.header("X-Tenant"), 2));
    Future<TestResponse> running1 = async(c, "/work", "acme");
    await(() -> l.inFlight() == 1);
    Future<TestResponse> queued1 = async(c, "/work", "acme");
    await(() -> l.queued() == 1);

    assertThat(c.get("/work").header("X-Tenant", "acme").send().status()).as("one running + one queued = 2").isEqualTo(429);
    assertThat(l.queued()).isEqualTo(1);
    gate.countDown();
    assertThat(get(running1).status()).isEqualTo(200);
    assertThat(get(queued1).status()).isEqualTo(200);
  }

  @Test
  void aNullKeySharesOneBucketAndALongKeyIsHashed() throws Exception {
    ConcurrencyLimiter l = limiter(4, 0, Duration.ofSeconds(1));
    TestClient c = client(l, ConcurrencyLimit.by(l).perKey(r -> r.header("X-Tenant"), 1));
    Future<TestResponse> first = async(c, "/work"); // no header: key null, the shared bucket "-"
    await(() -> l.inFlight() == 1);
    assertThat(c.get("/work").send().status()).isEqualTo(429);
    String longKey = "k".repeat(500);
    Future<TestResponse> a = async(c, "/work", longKey);
    await(() -> l.inFlight() == 2);
    assertThat(c.get("/work").header("X-Tenant", longKey).send().status()).as("the same long key shares its hash").isEqualTo(429);
    gate.countDown();
    get(first);
    get(a);
  }

  @Test
  void aThrowingHandlerReleasesItsPermit() throws Exception {
    ConcurrencyLimiter l = ConcurrencyLimiter.create("api", ConcurrencyPolicy.withoutQueue(1));
    TestClient c = client(l, ConcurrencyLimit.by(l));
    for (int i = 0; i < 5; i++) {
      assertThat(c.get("/boom").send().status()).isEqualTo(500);
      assertThat(l.inFlight()).isZero();
    }
    assertThat(c.get("/fast").send().status()).isEqualTo(200);
  }

  @Test
  void aSharedLimiterSharesItsPermitsAcrossRoutes() throws Exception {
    ConcurrencyLimiter l = ConcurrencyLimiter.create("api", ConcurrencyPolicy.withoutQueue(1));
    TestClient c = client(l, ConcurrencyLimit.by(l)); // one middleware, every route
    Future<TestResponse> holder = async(c, "/work");
    await(() -> l.inFlight() == 1);
    assertThat(c.get("/fast").send().status()).isEqualTo(503);
    gate.countDown();
    get(holder);
    assertThat(c.get("/fast").send().status()).isEqualTo(200);
  }

  @Test
  void aQueuedRequestWhoseThreadIsInterruptedLeavesTheQueue() throws Exception {
    Metrics metrics = Metrics.memory(100, nanos::get);
    ConcurrencyLimiter l = limiter(1, 2, Duration.ofSeconds(30));
    TestClient c = client(l, ConcurrencyLimit.by(l).metrics(metrics));
    Future<TestResponse> holder = async(c, "/work");
    await(() -> l.inFlight() == 1);
    Thread queuedThread = Thread.ofVirtual().start(() -> c.get("/fast").send());
    await(() -> l.queued() == 1);

    queuedThread.interrupt();
    queuedThread.join(10_000);

    assertThat(l.queued()).isZero();
    assertThat(counter(metrics, "fw_http_concurrency_rejected_total", "canceled")).isEqualTo(1.0);
    gate.countDown();
    assertThat(get(holder).status()).isEqualTo(200);
    assertThat(l.inFlight()).isZero();
  }

  @Test
  void whenTheDrainBeginsQueuedRequestsGetTheDrainsOwn503() throws Exception {
    ConcurrencyLimiter l = limiter(1, 3, Duration.ofSeconds(30));
    TestClient c = client(l, ConcurrencyLimit.by(l));
    Future<TestResponse> holder = async(c, "/work");
    await(() -> l.inFlight() == 1);
    Future<TestResponse> q1 = async(c, "/fast");
    Future<TestResponse> q2 = async(c, "/fast");
    await(() -> l.queued() == 2);

    c.beginDrain();

    for (Future<TestResponse> f : List.of(q1, q2)) {
      TestResponse r = get(f);
      assertThat(r.status()).isEqualTo(503);
      assertThat(r.body()).isEqualTo("{\"error\":\"UNAVAILABLE\",\"message\":\"the server is shutting down\"}");
      assertThat(r.header("Connection")).isEqualTo("close");
    }
    assertThat(l.queued()).isZero();
    assertThat(l.inFlight()).as("the running request is untouched").isEqualTo(1);
    gate.countDown();
    assertThat(get(holder).status()).isEqualTo(200);
  }

  @Test
  void neverMoreThanMaxConcurrentRunUnderLoadAndEveryRequestIsAccountedFor() throws Exception {
    ConcurrencyLimiter l = limiter(5, 20, Duration.ofSeconds(30));
    Routes routes = new Routes();
    routes.use(ConcurrencyLimit.by(l).build());
    routes.get(
        "/w",
        r -> {
          int now = running.incrementAndGet();
          peak.accumulateAndGet(now, Math::max);
          Thread.sleep(2);
          running.decrementAndGet();
          return Response.ok(Map.of());
        });
    TestClient c = TestClient.of(routes);
    int total = 400;
    AtomicInteger ok = new AtomicInteger();
    AtomicInteger refused = new AtomicInteger();
    List<Future<?>> all = new ArrayList<>();
    for (int i = 0; i < total; i++) {
      all.add(
          callers.submit(
              () -> {
                int status = c.get("/w").send().status();
                (status == 200 ? ok : refused).incrementAndGet();
              }));
    }
    for (Future<?> f : all) {
      f.get(30, TimeUnit.SECONDS);
    }
    assertThat(peak.get()).isLessThanOrEqualTo(5);
    assertThat(ok.get() + refused.get()).isEqualTo(total);
    assertThat(ok.get()).isGreaterThanOrEqualTo(25);
    assertThat(l.inFlight()).isZero();
    assertThat(l.queued()).isZero();
  }

  // ---- metrics and the warning ------------------------------------------------------------------

  @Test
  void metricsCountRunningQueuedRejectedAndWaits() throws Exception {
    Metrics metrics = Metrics.memory(100, nanos::get);
    ConcurrencyLimiter l = limiter(1, 1, Duration.ofSeconds(30));
    TestClient c = client(l, ConcurrencyLimit.by(l).perKey(KeyResolvers.header("X-Tenant"), 2).metrics(metrics));
    Future<TestResponse> holder = async(c, "/work", "a");
    await(() -> l.inFlight() == 1);
    Future<TestResponse> waiting = async(c, "/fast", "a");
    await(() -> l.queued() == 1);
    assertThat(gauge(metrics, "fw_http_concurrency_in_flight")).isEqualTo(1.0);
    assertThat(gauge(metrics, "fw_http_concurrency_queued")).isEqualTo(1.0);

    assertThat(c.get("/fast").header("X-Tenant", "c").send().status()).isEqualTo(503); // queue full
    assertThat(c.get("/work").header("X-Tenant", "a").send().status()).as("a holds its two already").isEqualTo(429);
    gate.countDown();
    get(holder);
    get(waiting);

    assertThat(counter(metrics, "fw_http_concurrency_rejected_total", "queue_full")).isEqualTo(1.0);
    assertThat(counter(metrics, "fw_http_concurrency_rejected_total", "per_key")).isEqualTo(1.0);
    assertThat(counter(metrics, "fw_http_concurrency_rejected_total", "wait_timeout")).isZero();
    assertThat(counter(metrics, "fw_http_concurrency_rejected_total", "canceled")).isZero();
    assertThat(gauge(metrics, "fw_http_concurrency_in_flight")).isZero();
    assertThat(gauge(metrics, "fw_http_concurrency_queued")).isZero();
    MetricsSnapshot.Family waits =
        metrics.snapshot().families().stream().filter(f -> f.name().equals("fw_http_concurrency_wait_seconds")).findFirst().orElseThrow();
    assertThat(waits.samples()).singleElement().satisfies(s -> assertThat(s.labelValues()).containsExactly("api"));
    assertThat(waits.samples().getFirst().cumulativeCounts()).as("one queued request then ran").isNotEmpty();
    assertThat(waits.samples().getFirst().cumulativeCounts().getLast()).isEqualTo(1L);
  }

  @Test
  void theRefusalWarningComesAtOnceThenAtMostOncePerMinuteWithCountsSinceTheLast() {
    ConcurrencyLimiter l = ConcurrencyLimiter.create("api", ConcurrencyPolicy.of(1), nanos::get);
    assertThat(l.refused(ConcurrencyLimiter.Reason.QUEUE_FULL)).as("the first refusal warns").isTrue();
    nanos.addAndGet(Duration.ofSeconds(59).toNanos());
    assertThat(l.refused(ConcurrencyLimiter.Reason.QUEUE_FULL)).isFalse();
    assertThat(l.refused(ConcurrencyLimiter.Reason.PER_KEY)).isFalse();
    nanos.addAndGet(Duration.ofSeconds(1).toNanos());
    assertThat(l.refused(ConcurrencyLimiter.Reason.WAIT_TIMEOUT)).as("a minute after the last warning").isTrue();
    assertThat(l.refused(ConcurrencyLimiter.Reason.QUEUE_FULL)).isFalse();
  }

  @Test
  void namesAndPoliciesAreChecked() {
    assertThatIllegalArgumentException().isThrownBy(() -> ConcurrencyLimiter.create("Api", ConcurrencyPolicy.of(1)));
    assertThatIllegalArgumentException().isThrownBy(() -> ConcurrencyLimiter.create("1api", ConcurrencyPolicy.of(1)));
    assertThatIllegalArgumentException().isThrownBy(() -> ConcurrencyLimiter.create("a".repeat(64), ConcurrencyPolicy.of(1)));
    assertThat(ConcurrencyLimiter.create("a".repeat(63), ConcurrencyPolicy.of(1)).name()).hasSize(63);
    assertThat(ConcurrencyLimiter.create("api_v-2", ConcurrencyPolicy.of(1)).name()).isEqualTo("api_v-2");
    assertThatIllegalArgumentException().isThrownBy(() -> new ConcurrencyPolicy(0, 0, Duration.ofSeconds(1)));
    assertThatIllegalArgumentException().isThrownBy(() -> new ConcurrencyPolicy(100_001, 0, Duration.ofSeconds(1)));
    assertThatIllegalArgumentException().isThrownBy(() -> new ConcurrencyPolicy(1, -1, Duration.ofSeconds(1)));
    assertThatIllegalArgumentException().isThrownBy(() -> new ConcurrencyPolicy(1, 100_001, Duration.ofSeconds(1)));
    assertThatIllegalArgumentException().isThrownBy(() -> new ConcurrencyPolicy(1, 1, Duration.ZERO));
    assertThatIllegalArgumentException().isThrownBy(() -> new ConcurrencyPolicy(1, 1, Duration.ofMillis(60_001)));
    assertThat(new ConcurrencyPolicy(1, 1, Duration.ofMillis(1))).isNotNull();
    assertThat(new ConcurrencyPolicy(1, 1, Duration.ofSeconds(60))).isNotNull();
    assertThat(new ConcurrencyPolicy(1, 0, Duration.ZERO)).as("maxWait is ignored without a queue").isNotNull();
    assertThat(ConcurrencyPolicy.of(7)).isEqualTo(new ConcurrencyPolicy(7, 7, Duration.ofSeconds(1)));
    ConcurrencyLimiter l = ConcurrencyLimiter.create("api", new ConcurrencyPolicy(2, 3, Duration.ofSeconds(1)));
    assertThatIllegalArgumentException().isThrownBy(() -> ConcurrencyLimit.by(l).perKey(r -> "k", 0));
    assertThatIllegalArgumentException().isThrownBy(() -> ConcurrencyLimit.by(l).perKey(r -> "k", 6));
    assertThat(ConcurrencyLimit.by(l).perKey(r -> "k", 5)).isNotNull();
  }

  // ---- helpers ---------------------------------------------------------------------------------

  static double gauge(Metrics metrics, String name) {
    return metrics.snapshot().families().stream()
        .filter(f -> f.name().equals(name))
        .flatMap(f -> f.samples().stream())
        .mapToDouble(MetricsSnapshot.Sample::value)
        .sum();
  }

  static double counter(Metrics metrics, String name, String reason) {
    return metrics.snapshot().families().stream()
        .filter(f -> f.name().equals(name))
        .flatMap(f -> f.samples().stream())
        .filter(s -> s.labelValues().get(1).equals(reason))
        .mapToDouble(MetricsSnapshot.Sample::value)
        .sum();
  }
}
