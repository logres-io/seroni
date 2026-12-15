package io.logres.seroni.flowcatalyst;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class SyncCommandTest {

  @TempDir Path dir;

  private FakePlatform platform;

  @BeforeEach
  void startPlatform() {
    platform = FakePlatform.start();
  }

  @AfterEach
  void stopPlatform() {
    platform.close();
  }

  private static Contributor orders() {
    return Contributor.of(
        "orders",
        d ->
            d.eventType("orders:sales:order:placed", "Order placed", null)
                .role("clerk")
                .connection("main", "Main"));
  }

  private App createApp(Map<String, String> env, PrintStream out) {
    App fw =
        App.create(
            "orders",
            AppOptions.builder().configDirectory(dir).environment(env).output(out).build());
    FlowCatalyst.declare(fw);
    orders().declare(fw);
    return fw;
  }

  private record Outcome(int code, String output) {}

  private Outcome run(Map<String, String> env, String... args) {
    ByteArrayOutputStream bytes = new ByteArrayOutputStream();
    String[] full = new String[args.length + 1];
    full[0] = "sync";
    System.arraycopy(args, 0, full, 1, args.length);
    try (PrintStream out = new PrintStream(bytes, true, StandardCharsets.UTF_8)) {
      App.LaunchResult<FlowCatalyst.Service> result =
          createApp(env, out).launch(full, b -> FlowCatalyst.builder(b).build());
      int code = ((App.LaunchResult.Ran<?>) result).exitCode();
      return new Outcome(code, bytes.toString(StandardCharsets.UTF_8));
    }
  }

  @Test
  void noArgumentsApplies() {
    Outcome o = run(Contributor.env(platform));

    assertThat(o.code()).isZero();
    assertThat(platform.syncedResources()).containsExactly("roles", "event-types", "connections");
    assertThat(o.output()).contains("SYNCED").contains("sync complete");
  }

  @Test
  void dryRunReportsWhatWouldBeSentAndSendsNothing() {
    Outcome o = run(Contributor.env(platform), "--dry-run");

    assertThat(o.code()).isZero();
    assertThat(platform.syncRequests()).isEmpty();
    assertThat(o.output()).contains("WOULD_SYNC").contains("clerk").contains("dry run: nothing was sent");
  }

  @Test
  void anUnknownArgumentIsRefusedWithUsage() {
    Outcome o = run(Contributor.env(platform), "--dry-run", "--force");

    assertThat(o.code()).isEqualTo(2);
    assertThat(o.output()).contains("unknown argument: --force").contains("usage: sync [--dry-run]");
    assertThat(platform.syncRequests()).isEmpty();
  }

  @Test
  void aFailedCategoryExitsWithOneAndStillPrintsTheReport() {
    platform.respond("event-types", 500, "{\"error\":\"boom\"}");

    Outcome o = run(Contributor.env(platform));

    assertThat(o.code()).isEqualTo(1);
    assertThat(o.output()).contains("EVENT_TYPES").contains("FAILED").contains("ROLES").contains("sync failed");
    assertThat(platform.syncedResources()).containsExactly("roles", "event-types", "connections");
  }

  @Test
  void disabledExitsWithTwo() {
    Outcome o = run(Map.of("FLOWCATALYST_ENABLED", "false"));

    assertThat(o.code()).isEqualTo(2);
    assertThat(o.output()).contains("disabled");
  }

  @Test
  void launchRunsSyncWithoutBootingAnythingAndTheFirstArgumentSelectsIt() {
    AtomicBoolean started = new AtomicBoolean();
    App.LaunchResult<FlowCatalyst.Service> launch =
        createApp(Contributor.env(platform), System.out)
            .launch(
                new String[] {"sync", "--dry-run"},
                b -> {
                  b.onStarted("probe", () -> started.set(true));
                  return FlowCatalyst.builder(b).build();
                });

    assertThat(launch).isEqualTo(new App.LaunchResult.Ran<>(0));
    assertThat(started).isFalse();
    assertThat(platform.syncRequests()).isEmpty();
  }

  @Test
  void launchApplyTalksToThePlatformThenExits() {
    App.LaunchResult<FlowCatalyst.Service> launch =
        createApp(Contributor.env(platform), System.out)
            .launch(new String[] {"sync"}, b -> FlowCatalyst.builder(b).build());

    assertThat(launch).isEqualTo(new App.LaunchResult.Ran<>(0));
    assertThat(platform.syncedResources()).containsExactly("roles", "event-types", "connections");
  }

  @Test
  void anyOtherCommandStartsTheApplicationNormally() {
    App.LaunchResult<FlowCatalyst.Service> launch =
        createApp(Contributor.env(platform), System.out)
            .launch(new String[] {"serve"}, b -> FlowCatalyst.builder(b).build());

    assertThat(launch).isInstanceOf(App.LaunchResult.Started.class);
    ((App.LaunchResult.Started<?>) launch).running().close();
    assertThat(platform.syncRequests()).isEmpty();
  }
}
