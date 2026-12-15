package io.logres.seroni.http;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.core.Unavailability;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.MetricsSnapshot;
import java.time.Duration;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

/**
 * Resilience contract section 1.8: a handler's uncaught failure that a registered detector says
 * means "a service is unavailable" is answered 503 UNAVAILABLE with Retry-After; every other
 * failure stays 500 INTERNAL.
 */
class UnavailableMappingTest {

  static final class DownstreamDown extends RuntimeException {
    private static final long serialVersionUID = 1L;
    final transient Duration wait;

    DownstreamDown(Duration wait) {
      super("downstream down");
      this.wait = wait;
    }
  }

  static TestClient client(Metrics metrics, boolean withDetector) {
    Routes routes = new Routes();
    if (withDetector) {
      Unavailability u = Unavailability.create();
      u.add(t -> t instanceof DownstreamDown d ? new Unavailability.Result(d.wait.isNegative() ? null : d.wait) : null);
      routes.unavailability(u);
    }
    routes.get("/wait/{ms}", r -> {
      throw new DownstreamDown(Duration.ofMillis(r.pathLong("ms")));
    });
    routes.get("/unknown", r -> {
      throw new DownstreamDown(Duration.ofMillis(-1));
    });
    routes.get("/wrapped", r -> {
      throw new IllegalStateException("while calling billing", new DownstreamDown(Duration.ofMillis(4200)));
    });
    routes.get("/other", r -> {
      throw new IllegalStateException("a bug");
    });
    return TestClient.of(routes, null, metrics);
  }

  @Test
  void anUnavailableServiceIs503WithRetryAfterRoundedUpAtLeastOne() {
    TestClient c = client(Metrics.noop(), true);
    TestResponse r = c.get("/wait/2500").send();
    assertThat(r.status()).isEqualTo(503);
    assertThat(r.body()).isEqualTo("{\"error\":\"UNAVAILABLE\",\"message\":\"a service this request needs is unavailable\"}");
    assertThat(r.header("Retry-After")).isEqualTo("3");
    assertThat(r.header("X-Correlation-Id")).isNotNull();
    assertThat(c.get("/wait/2000").send().header("Retry-After")).isEqualTo("2");
    assertThat(c.get("/wait/2001").send().header("Retry-After")).isEqualTo("3");
    assertThat(c.get("/wait/1").send().header("Retry-After")).as("at least 1").isEqualTo("1");
    assertThat(c.get("/wait/0").send().header("Retry-After")).isEqualTo("1");
    assertThat(c.get("/unknown").send().header("Retry-After")).as("1 when the wait is unknown").isEqualTo("1");
  }

  @Test
  void aWrappedUnavailableFailureIsFoundInTheCauseChain() {
    TestResponse r = client(Metrics.noop(), true).get("/wrapped").send();
    assertThat(r.status()).isEqualTo(503);
    assertThat(r.header("Retry-After")).isEqualTo("5");
  }

  @Test
  void anyOtherFailureStaysAn500AndWithoutADetectorEverythingIsA500() {
    TestClient c = client(Metrics.noop(), true);
    TestResponse other = c.get("/other").send();
    assertThat(other.status()).isEqualTo(500);
    assertThat(other.body()).isEqualTo("{\"error\":\"INTERNAL\",\"message\":\"internal error\"}");
    assertThat(other.header("Retry-After")).isNull();
    assertThat(client(Metrics.noop(), false).get("/wait/1000").send().status()).isEqualTo(500);
  }

  @Test
  void theAccessLogMetricCountsTheAnswerThatWasSent() {
    Metrics metrics = Metrics.memory(100, MonotonicClock.system());
    TestClient c = client(metrics, true);
    c.get("/wait/1000").send();
    c.get("/other").send();
    AtomicInteger unavailable = new AtomicInteger();
    AtomicInteger internal = new AtomicInteger();
    metrics.snapshot().families().stream()
        .filter(f -> f.name().equals("fw_http_server_requests_total"))
        .flatMap(f -> f.samples().stream())
        .forEach(
            (MetricsSnapshot.Sample s) -> {
              String status = s.labelValues().get(2);
              (status.equals("503") ? unavailable : internal).addAndGet(status.equals("503") || status.equals("500") ? (int) s.value() : 0);
            });
    assertThat(unavailable).hasValue(1);
    assertThat(internal).hasValue(1);
  }

  @Test
  void aDrainSignalRunsEachListenerOnceAndLateOnesAtOnce() {
    DrainSignal signal = new DrainSignal();
    AtomicInteger ran = new AtomicInteger();
    DrainSignal.Subscription cancelled = signal.onBegin(ran::incrementAndGet);
    signal.onBegin(ran::incrementAndGet);
    signal.onBegin(() -> {
      throw new IllegalStateException("a listener that fails does not stop the rest");
    });
    signal.onBegin(ran::incrementAndGet);
    cancelled.cancel();
    assertThat(signal.begun()).isFalse();

    signal.begin();
    signal.begin();

    assertThat(signal.begun()).isTrue();
    assertThat(ran).as("one cancelled, three ran once").hasValue(2);
    signal.onBegin(ran::incrementAndGet);
    assertThat(ran).hasValue(3);
  }

  @Test
  void aRequestNoServerIsDrainingNeverSeesTheDrainBegin() {
    Request bare =
        Request.of(
            new RawRequest(Method.GET, "/x", null, java.util.Map.of(), java.io.InputStream.nullInputStream(), -1, 1024, "HTTP/1.1"));
    assertThat(bare.drain().begun()).isFalse();
  }
}
