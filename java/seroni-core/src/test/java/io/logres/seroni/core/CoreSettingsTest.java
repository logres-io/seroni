package io.logres.seroni.core;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.metrics.Metrics;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * The core's service settings are configuration (config-and-code contract, section 3.1): {@code
 * app.shutdown.drain}, {@code app.health.*} and {@code app.metrics.*}, with their defaults, ranges
 * and environment variables.
 */
class CoreSettingsTest {

  @TempDir Path dir;

  private App createApp(Map<String, String> env) {
    return App.create("core-settings", AppOptions.builder().configDirectory(dir).environment(env).build());
  }

  private App createApp() {
    return createApp(Map.of());
  }

  private void file(String text) throws IOException {
    Files.writeString(dir.resolve(".env"), text);
  }

  private static StartupException failure(App app) {
    Throwable t = catchThrowable(() -> app.startAction(b -> {}));
    assertThat(t).isInstanceOf(StartupException.class);
    return (StartupException) t;
  }

  private static long series(Metrics metrics, String name) {
    return metrics.snapshot().families().stream()
        .filter(f -> f.name().equals(name))
        .mapToLong(f -> f.samples().size())
        .sum();
  }

  @Test
  void defaults() {
    try (Running<?> running = createApp().startAction(b -> {})) {
      assertThat(running.shutdownDrain()).isEqualTo(Duration.ofSeconds(10));
      assertThat(running.metrics().readable()).isTrue();
      var counter = running.metrics().counter("demo_total", "a demo", "k");
      for (int i = 0; i < 1001; i++) {
        counter.labels("v" + i).inc();
      }
      assertThat(series(running.metrics(), "demo_total")).isEqualTo(1000);
    }
  }

  @Test
  void theDefaultHealthTimeoutIsTwoSeconds() {
    try (Running<?> running =
        createApp()
            .startAction(b -> b.health().add("hang", () -> Thread.sleep(Duration.ofSeconds(30))))) {
      long t0 = System.nanoTime();
      HealthReport report = running.health().check();
      Duration took = Duration.ofNanos(System.nanoTime() - t0);
      assertThat(report.results().get("hang")).isInstanceOf(HealthResult.TimedOut.class);
      assertThat(took).isGreaterThanOrEqualTo(Duration.ofMillis(1900)).isLessThan(Duration.ofSeconds(10));
    }
  }

  @Test
  void everyNameInAFileIsReadAndNoneFailsAsRemoved() throws IOException {
    file(
        """
        APP_SHUTDOWN_DRAIN=5s
        APP_HEALTH_TIMEOUT=1s
        APP_HEALTH_CRITICAL=a
        APP_HEALTH_INFORMATIONAL=b
        APP_METRICS_DRIVER=noop
        APP_METRICS_MAX_SERIES=10
        """);
    try (Running<?> running = createApp().startAction(b -> {})) {
      assertThat(running.shutdownDrain()).isEqualTo(Duration.ofSeconds(5));
      assertThat(running.metrics().readable()).isFalse();
    }
  }

  @Test
  void theEnvironmentVariablesAreTheOldNames() {
    try (Running<?> running =
        createApp(Map.of("APP_SHUTDOWN_DRAIN", "250ms", "APP_METRICS_DRIVER", "noop", "APP_HEALTH_TIMEOUT", "100ms"))
            .startAction(b -> b.health().add("hang", () -> Thread.sleep(Duration.ofSeconds(30))))) {
      assertThat(running.shutdownDrain()).isEqualTo(Duration.ofMillis(250));
      assertThat(running.metrics().readable()).isFalse();
      long t0 = System.nanoTime();
      assertThat(running.health().check().results().get("hang")).isInstanceOf(HealthResult.TimedOut.class);
      assertThat(Duration.ofNanos(System.nanoTime() - t0)).isLessThan(Duration.ofMillis(1500));
    }
  }

  @Test
  void maxSeriesBoundsAFamily() {
    try (Running<?> running = createApp(Map.of("APP_METRICS_MAX_SERIES", "2")).startAction(b -> {})) {
      Metrics metrics = running.metrics();
      var counter = metrics.counter("demo_total", "a demo", "k");
      counter.labels("a").inc();
      counter.labels("b").inc();
      counter.labels("c").inc();
      assertThat(series(metrics, "demo_total")).isEqualTo(2);
    }
  }

  @Test
  void maxSeriesRange() {
    createApp(Map.of("APP_METRICS_MAX_SERIES", "1")).startAction(b -> {}).close();
    createApp(Map.of("APP_METRICS_MAX_SERIES", "100000")).startAction(b -> {}).close();
    for (String bad : new String[] {"0", "100001"}) {
      StartupException e = failure(createApp(Map.of("APP_METRICS_MAX_SERIES", bad)));
      assertThat(e.problems()).singleElement().satisfies(p -> {
        assertThat(p.module()).isEqualTo("core");
        assertThat(p.key()).isEqualTo("app.metrics.max-series");
        assertThat(p.message()).contains("1 to 100000");
      });
    }
  }

  @Test
  void anUnknownMetricsDriverFailsStartUp() {
    StartupException e = failure(createApp(Map.of("APP_METRICS_DRIVER", "prometheus")));
    assertThat(e.problems()).singleElement().satisfies(p -> assertThat(p.key()).isEqualTo("app.metrics.driver"));
  }

  @Test
  void theHealthOverridesComeFromConfiguration() throws IOException {
    file("APP_HEALTH_CRITICAL=platform\nAPP_HEALTH_INFORMATIONAL=cache, typo\n");
    try (Running<?> running =
        createApp()
            .startAction(
                b -> {
                  b.health().add("platform", () -> {}, Criticality.INFORMATIONAL);
                  b.health().add("cache", () -> {});
                })) {
      assertThat(running.health().criticality("platform")).isEqualTo(Criticality.CRITICAL);
      assertThat(running.health().criticality("cache")).isEqualTo(Criticality.INFORMATIONAL);
      assertThat(running.health().unmatchedOverrides()).containsExactly("typo");
    }
  }
}
