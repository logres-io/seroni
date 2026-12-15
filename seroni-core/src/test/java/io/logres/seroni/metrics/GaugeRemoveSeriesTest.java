package io.logres.seroni.metrics;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;

import io.logres.seroni.core.MonotonicClock;
import org.junit.jupiter.api.Test;

/** {@link Gauge#removeSeries}: as for counters and timers, a retired label value stops being exported. */
class GaugeRemoveSeriesTest {

  @Test
  void removesEverySeriesOfALabelValueAndDetachesOldHandles() {
    Metrics metrics = Metrics.memory(10, MonotonicClock.system());
    Gauge g = metrics.gauge("app_state", "State by service and zone.", "service", "zone");
    Gauge.Series old = g.labels("a", "z1");
    old.set(2);
    g.labels("a", "z2").set(1);
    g.labels("b", "z1").set(1);

    assertThat(g.removeSeries("service", "a")).isEqualTo(2);
    assertThat(g.removeSeries("service", "a")).isZero();
    assertThat(metrics.snapshot().families().stream().filter(f -> f.name().equals("app_state")).findFirst().orElseThrow().samples())
        .singleElement()
        .satisfies(s -> assertThat(s.labelValues()).containsExactly("b", "z1"));

    old.set(5); // detached: not exported again
    assertThat(metrics.snapshot().families().stream().filter(f -> f.name().equals("app_state")).findFirst().orElseThrow().samples()).hasSize(1);
    g.labels("a", "z1").set(7); // a fresh series
    assertThat(metrics.snapshot().families().stream().filter(f -> f.name().equals("app_state")).findFirst().orElseThrow().samples()).hasSize(2);
    assertThatIllegalArgumentException().isThrownBy(() -> g.removeSeries("nope", "x"));
  }

  @Test
  void aNoopDriverKeepsNoSeries() {
    Gauge g = Metrics.noop().gauge("app_state", "State.", "service");
    g.labels("a").set(1);
    assertThat(g.removeSeries("service", "a")).isZero();
  }
}
