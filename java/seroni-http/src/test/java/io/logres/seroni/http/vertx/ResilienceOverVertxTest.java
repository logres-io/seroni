package io.logres.seroni.http.vertx;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.core.Running;
import io.logres.seroni.core.Unavailability;
import io.logres.seroni.http.Http;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.concurrency.ConcurrencyLimit;
import io.logres.seroni.http.concurrency.ConcurrencyLimiter;
import io.logres.seroni.http.concurrency.ConcurrencyPolicy;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** The resilience contract over a real server: sections 1.8 and 2.5, and the drain of section 2.2. */
class ResilienceOverVertxTest {

  @TempDir Path dir;

  private final HttpClient client = HttpClient.newHttpClient();

  private CompletableFuture<HttpResponse<String>> send(Running<Http.Server> app, String method, String path) {
    return client.sendAsync(
        HttpRequest.newBuilder(URI.create(Apps.url(app, path))).method(method, HttpRequest.BodyPublishers.noBody()).build(),
        HttpResponse.BodyHandlers.ofString());
  }

  private HttpResponse<String> get(Running<Http.Server> app, String path) throws Exception {
    return send(app, "GET", path).get(10, TimeUnit.SECONDS);
  }

  private static void await(java.util.function.BooleanSupplier condition) throws InterruptedException {
    long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
    while (!condition.getAsBoolean()) {
      if (System.nanoTime() > deadline) {
        throw new AssertionError("timed out");
      }
      Thread.sleep(5);
    }
  }

  @Test
  void healthAndMetricsAnswerWhileAGlobalConcurrencyLimiterIsFull() throws Exception {
    ConcurrencyLimiter limiter = ConcurrencyLimiter.create("api", ConcurrencyPolicy.withoutQueue(1));
    CountDownLatch entered = new CountDownLatch(1);
    CountDownLatch release = new CountDownLatch(1);
    try (var app =
        Apps.start(
            dir,
            Apps.env("HTTP_METRICS_ENABLED", "true"),
            r -> {
              r.use(ConcurrencyLimit.by(limiter).build());
              r.get("/slow", req -> {
                entered.countDown();
                release.await();
                return Response.text(200, "done");
              });
            })) {
      CompletableFuture<HttpResponse<String>> slow = send(app, "GET", "/slow");
      assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();

      HttpResponse<String> refused = get(app, "/slow");
      assertThat(refused.statusCode()).as("the limiter is full").isEqualTo(503);
      assertThat(refused.body()).contains("OVERLOADED");
      assertThat(refused.headers().firstValue("retry-after")).hasValue("1");
      assertThat(get(app, "/health/live").statusCode()).isEqualTo(200);
      assertThat(get(app, "/health/ready").statusCode()).isEqualTo(200);
      assertThat(send(app, "HEAD", "/health/live").get(10, TimeUnit.SECONDS).statusCode()).isEqualTo(200);
      assertThat(get(app, "/metrics").statusCode()).isEqualTo(200);

      release.countDown();
      assertThat(slow.get(10, TimeUnit.SECONDS).statusCode()).isEqualTo(200);
    }
  }

  @Test
  void queuedRequestsAreAnsweredTheDrains503WhenShutdownBeginsAndTheDrainDoesNotWaitForThem() throws Exception {
    ConcurrencyLimiter limiter = ConcurrencyLimiter.create("api", new ConcurrencyPolicy(1, 2, Duration.ofSeconds(30)));
    CountDownLatch entered = new CountDownLatch(1);
    CountDownLatch release = new CountDownLatch(1);
    Running<Http.Server> app =
        Apps.start(
            dir,
            Apps.env("HTTP_SHUTDOWN_GRACE", "20s"),
            r -> {
              r.use(ConcurrencyLimit.by(limiter).build());
              r.get("/slow", req -> {
                entered.countDown();
                release.await();
                return Response.text(200, "done");
              });
            });
    CompletableFuture<HttpResponse<String>> holder = send(app, "GET", "/slow");
    assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
    CompletableFuture<HttpResponse<String>> queued1 = send(app, "GET", "/slow");
    CompletableFuture<HttpResponse<String>> queued2 = send(app, "GET", "/slow");
    await(() -> limiter.queued() == 2);

    Thread closer = Thread.ofPlatform().start(app::close);

    for (CompletableFuture<HttpResponse<String>> q : java.util.List.of(queued1, queued2)) {
      HttpResponse<String> r = q.get(10, TimeUnit.SECONDS);
      assertThat(r.statusCode()).isEqualTo(503);
      assertThat(r.body()).isEqualTo("{\"error\":\"UNAVAILABLE\",\"message\":\"the server is shutting down\"}");
    }
    assertThat(holder.isDone()).as("the running request is not cut off").isFalse();
    release.countDown();
    assertThat(holder.get(10, TimeUnit.SECONDS).statusCode()).isEqualTo(200);
    closer.join(10_000);
    assertThat(closer.isAlive()).isFalse();
    assertThat(limiter.queued()).isZero();
    assertThat(limiter.inFlight()).isZero();
  }

  /** A failure a module's detector says means "a service is unavailable". */
  static final class DownstreamDown extends RuntimeException {
    private static final long serialVersionUID = 1L;

    DownstreamDown() {
      super("downstream down");
    }
  }

  @Test
  void aDetectorRegisteredInBootMakesAnUncaughtFailure503WithRetryAfter() throws Exception {
    try (var app =
        Apps.start(
            dir,
            Apps.env(),
            r -> {
              r.get("/down", req -> {
                throw new DownstreamDown();
              });
              r.get("/bug", req -> {
                throw new IllegalStateException("a bug");
              });
            },
            (boot, http) ->
                boot.unavailability()
                    .add(t -> t instanceof DownstreamDown ? new Unavailability.Result(Duration.ofMillis(1200)) : null))) {
      HttpResponse<String> down = get(app, "/down");
      assertThat(down.statusCode()).isEqualTo(503);
      assertThat(down.body()).isEqualTo("{\"error\":\"UNAVAILABLE\",\"message\":\"a service this request needs is unavailable\"}");
      assertThat(down.headers().firstValue("retry-after")).hasValue("2");
      HttpResponse<String> bug = get(app, "/bug");
      assertThat(bug.statusCode()).isEqualTo(500);
      assertThat(bug.body()).contains("INTERNAL");
      assertThat(Map.copyOf(bug.headers().map())).doesNotContainKey("retry-after");
    }
  }
}
