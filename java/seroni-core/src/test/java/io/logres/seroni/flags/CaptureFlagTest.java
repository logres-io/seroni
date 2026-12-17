package io.logres.seroni.flags;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.ContextPlacement;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.flags.FlagDefinition.Governance;
import io.logres.seroni.flags.FlagDefinition.Lifecycle;
import io.logres.seroni.metrics.MetricsSnapshot;
import io.logres.seroni.trace.CollectingExporter;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Origin;
import io.logres.seroni.trace.Span;
import java.nio.file.Path;
import java.time.InstantSource;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * The {@code tracing-capture} flag keeps every trace of the client it is on for (tracing contract,
 * section 7): the port of {@code go/flags/capture_test.go}.
 */
final class CaptureFlagTest {

  private static final BoolFlag FLAG_LOCATING = BoolFlag.of("locating.enabled", false);

  @TempDir Path dir;

  private static double gauge(Running<?> running, String name) {
    for (MetricsSnapshot.Family f : running.metrics().snapshot().families()) {
      if (f.name().equals(name) && f.samples().size() == 1) {
        return f.samples().get(0).value();
      }
    }
    return -1;
  }

  /** One piece of work for a client: a root span the framework places the client's Context beside. */
  private static void work(Running<?> running, String client) {
    Span root = running.tracer().root(Kind.SERVER, "GET /orders " + client, Origin.none());
    root.run(() -> ContextPlacement.place(Context.of(new ClientId(client))));
    root.end();
  }

  @Test
  void theCaptureFlagKeepsEveryTraceOfTheClientItIsOnFor() {
    CollectingExporter exporter = new CollectingExporter();
    FakeFlags fake = new FakeFlags(InstantSource.system());
    App app =
        App.create(
            "capture-demo",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(Map.of("APP_ENV", "test", "TRACING_SAMPLE_RATIO", "0"))
                .traceExporter(exporter)
                .build());
    Flags.Declared declared = Flags.declare(app).flag(FLAG_LOCATING);

    try (Running<Flags> running = app.start(b -> Flags.build(b, declared, Flags.memory(fake)))) {
      Flags flags = running.services();
      assertThat(flags.definitions())
          .as("the flags capability adds its own flag after the application's")
          .extracting(FlagDefinition::key)
          .containsExactly("locating.enabled", "tracing-capture");

      work(running, "acme"); // off: nothing is kept at a share of zero
      assertThat(gauge(running, "fw_tracing_capture_clients")).isZero();
      assertThat(gauge(running, "fw_tracing_capture_all")).isZero();

      fake.setBoolForClient(Flags.TRACING_CAPTURE, new ClientId("acme"), true);
      flags.refresh();
      work(running, "acme");
      work(running, "globex");
      assertThat(gauge(running, "fw_tracing_capture_clients")).isEqualTo(1);
      assertThat(gauge(running, "fw_tracing_capture_all")).isZero();

      fake.setBool(Flags.TRACING_CAPTURE, true); // for every client
      flags.refresh();
      work(running, "initech");
      assertThat(gauge(running, "fw_tracing_capture_all")).isEqualTo(1);

      fake.kill(Flags.TRACING_CAPTURE.key(), true); // killed: off for all, whatever is stored
      flags.refresh();
      work(running, "umbrella");
      assertThat(gauge(running, "fw_tracing_capture_clients")).isZero();
      assertThat(gauge(running, "fw_tracing_capture_all")).isZero();
    }

    assertThat(exporter.names())
        .as("acme once the switch was on, and initech once it was on for all")
        .containsExactly("GET /orders acme", "GET /orders initech");
  }

  @Test
  void theCaptureFlagIsTheFrameworksOwn() {
    FlagDefinition def = Flags.TRACING_CAPTURE.definition();
    assertThat(def.defaultBool()).as("off by default").isFalse();
    assertThat(def.governance()).isEqualTo(Governance.OPERATORS_ONLY);
    assertThat(def.lifecycle()).isEqualTo(Lifecycle.PERMANENT);
    assertThat(def.exposeToClient()).as("never exposed to a client").isFalse();
    assertThat(def.reviewAfter()).as("no expiry").isNull();
    assertThatThrownBy(
            () ->
                Flags.declare(App.create("capture-own", AppOptions.builder().environment(Map.of()).build()))
                    .flag(BoolFlag.of("tracing-capture", true)))
        .as("an application declared tracing-capture itself")
        .isInstanceOf(IllegalArgumentException.class)
        .hasMessageContaining("tracing-capture")
        .hasMessageContaining("the framework's own flag");
  }
}
