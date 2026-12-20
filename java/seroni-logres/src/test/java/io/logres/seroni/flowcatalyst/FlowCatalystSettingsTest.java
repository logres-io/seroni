package io.logres.seroni.flowcatalyst;

import static io.logres.seroni.flowcatalyst.Receiving.NOW;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.Problem;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * The module's settings are service settings, so configuration (config-and-code contract, section
 * 3.5): the defaults, every range bound, the environment variable names, the keys accepted in a
 * file, and a misspelt key under the claimed component.
 */
class FlowCatalystSettingsTest {

  @TempDir Path dir;
  FakePlatform platform;

  @BeforeEach
  void setUp() {
    platform = FakePlatform.start();
  }

  @AfterEach
  void tearDown() {
    platform.close();
  }

  private Running<Receiving.Rig> start(String... env) {
    return Receiving.start(dir, Receiving.env(platform, env), () -> NOW);
  }

  private StartupException failure(String... env) {
    Throwable t = catchThrowable(() -> start(env).close());
    assertThat(t).isInstanceOf(StartupException.class);
    return (StartupException) t;
  }

  @Test
  void theDefaults() {
    try (Running<Receiving.Rig> app = start()) {
      var c = app.config();
      assertThat(c.get(FlowCatalyst.ENABLED)).isTrue();
      assertThat(c.get(FlowCatalyst.TIMEOUT)).isEqualTo(Duration.ofSeconds(30));
      assertThat(c.get(FlowCatalyst.SYNC_ON_BOOT)).isFalse();
      assertThat(c.get(FlowCatalyst.OUTBOX_STALE_AFTER)).isEqualTo(Duration.ofMinutes(5));
      assertThat(c.get(FlowCatalyst.RECEIVERS_ENABLED)).isTrue();
      assertThat(c.get(FlowCatalyst.RECEIVERS_PATH)).isEqualTo("/fc");
      assertThat(c.get(FlowCatalyst.RECEIVERS_REQUIRE_SIGNATURE)).isTrue();
      assertThat(c.get(FlowCatalyst.RECEIVERS_DISPATCH_TIMEOUT)).isEqualTo(Duration.ofSeconds(25));
      assertThat(c.get(FlowCatalyst.RECEIVERS_JOB_TIMEOUT)).isEqualTo(Duration.ofMinutes(10));
      assertThat(c.get(FlowCatalyst.RECEIVERS_JOB_LOCK_LEASE)).isEqualTo(Duration.ofMinutes(10));
      assertThat(c.get(FlowCatalyst.RECEIVERS_COMPLETION_RETRY_DELAY)).isEqualTo(Duration.ofSeconds(1));
      assertThat(c.get(FlowCatalyst.RECEIVERS_ONCE_RETENTION)).isEqualTo(Duration.ofDays(30));
      assertThat(c.get(FlowCatalyst.RECEIVERS_ONCE_PURGE_INTERVAL)).isEqualTo(Duration.ofHours(1));
    }
  }

  @Test
  void everyKeyInAFileIsReadAndNoneFailsAsRemoved() throws IOException {
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        logres:
          enabled: true
          timeout: 10s
          sync: { on-boot: false }
          outbox: { stale-after: 2m }
          receivers:
            enabled: true
            path: /hooks/flowcatalyst
            require-signature: true
            dispatch-timeout: 20s
            job-timeout: 5m
            job-lock-lease: 2m
            completion-retry-delay: 500ms
            once-retention: 7d
            once-purge-interval: 30m
        """);
    try (Running<Receiving.Rig> app = start()) {
      assertThat(app.config().get(FlowCatalyst.TIMEOUT)).isEqualTo(Duration.ofSeconds(10));
      assertThat(app.config().get(FlowCatalyst.RECEIVERS_PATH)).isEqualTo("/hooks/flowcatalyst");
      assertThat(app.config().get(FlowCatalyst.RECEIVERS_ONCE_RETENTION)).isEqualTo(Duration.ofDays(7));
    }
  }

  @Test
  void theEnvironmentVariablesAreTheLogresNames() {
    try (Running<Receiving.Rig> app =
        start(
            "LOGRES_TIMEOUT", "3s",
            "LOGRES_OUTBOX_STALE_AFTER", "1m",
            "LOGRES_RECEIVERS_JOB_LOCK_LEASE", "30s",
            "LOGRES_RECEIVERS_ONCE_PURGE_INTERVAL", "5m")) {
      assertThat(app.config().get(FlowCatalyst.TIMEOUT)).isEqualTo(Duration.ofSeconds(3));
      assertThat(app.config().get(FlowCatalyst.OUTBOX_STALE_AFTER)).isEqualTo(Duration.ofMinutes(1));
      assertThat(app.config().get(FlowCatalyst.RECEIVERS_JOB_LOCK_LEASE)).isEqualTo(Duration.ofSeconds(30));
      assertThat(app.config().get(FlowCatalyst.RECEIVERS_ONCE_PURGE_INTERVAL)).isEqualTo(Duration.ofMinutes(5));
    }
  }

  @Test
  void everyBoundJustInsideStarts() {
    start(
            "LOGRES_TIMEOUT", "1ms",
            "LOGRES_RECEIVERS_DISPATCH_TIMEOUT", "1ms",
            "LOGRES_RECEIVERS_JOB_TIMEOUT", "1ms",
            "LOGRES_RECEIVERS_JOB_LOCK_LEASE", "1s",
            "LOGRES_RECEIVERS_COMPLETION_RETRY_DELAY", "0s",
            "LOGRES_RECEIVERS_ONCE_RETENTION", "1ms",
            "LOGRES_RECEIVERS_ONCE_PURGE_INTERVAL", "1ms")
        .close();
    start(
            "LOGRES_RECEIVERS_JOB_LOCK_LEASE", "24h",
            "LOGRES_RECEIVERS_COMPLETION_RETRY_DELAY", "1m",
            "LOGRES_RECEIVERS_PATH", "/a/b.c~d-e_f")
        .close();
  }

  @Test
  void everyBoundJustOutsideFailsNamingTheKey() {
    String[][] cases = {
      {"LOGRES_TIMEOUT", "0s", "logres.timeout"},
      {"LOGRES_RECEIVERS_DISPATCH_TIMEOUT", "0s", "logres.receivers.dispatch-timeout"},
      {"LOGRES_RECEIVERS_JOB_TIMEOUT", "0s", "logres.receivers.job-timeout"},
      {"LOGRES_RECEIVERS_JOB_LOCK_LEASE", "999ms", "logres.receivers.job-lock-lease"},
      {"LOGRES_RECEIVERS_JOB_LOCK_LEASE", "86400001ms", "logres.receivers.job-lock-lease"},
      {"LOGRES_RECEIVERS_COMPLETION_RETRY_DELAY", "60001ms", "logres.receivers.completion-retry-delay"},
      {"LOGRES_RECEIVERS_ONCE_RETENTION", "0s", "logres.receivers.once-retention"},
      {"LOGRES_RECEIVERS_ONCE_PURGE_INTERVAL", "0s", "logres.receivers.once-purge-interval"},
      {"LOGRES_RECEIVERS_PATH", "/fc/", "logres.receivers.path"},
      {"LOGRES_RECEIVERS_PATH", "/fc/{x}", "logres.receivers.path"},
    };
    for (String[] c : cases) {
      StartupException e = failure(c[0], c[1]);
      assertThat(e.problems()).as(c[0] + "=" + c[1]).extracting(Problem::key).containsExactly(c[2]);
    }
  }

  @Test
  void aMisspeltKeyUnderTheComponentFailsStartUpListingTheKeys() throws IOException {
    Files.writeString(dir.resolve("application.yaml"), "logres:\n  receivers:\n    enabeld: false\n");
    StartupException e = failure();
    assertThat(e.problems()).singleElement().satisfies(p -> {
      assertThat(p.key()).isEqualTo("logres.receivers.enabeld");
      assertThat(p.module()).isEqualTo("flowcatalyst");
      assertThat(p.message()).contains("logres.receivers.enabled");
    });
  }

  @Test
  void receiversOffInAFileMountsNothing() throws IOException {
    Files.writeString(dir.resolve("application.yaml"), "logres:\n  receivers:\n    enabled: false\n");
    try (Running<Receiving.Rig> app = start()) {
      assertThat(Receiving.client(app).post("/fc/dispatch").body("{}").send().status()).isEqualTo(404);
    }
  }

  // ---- the legacy spelling flowcatalyst.* (config-and-code contract, section 8a) ----------------

  @Test
  void aMisspeltKeyUnderTheLegacyComponentFailsStartUpListingTheLegacyKeys() throws IOException {
    Files.writeString(dir.resolve("application.yaml"), "flowcatalyst:\n  receivers:\n    enabeld: false\n");
    StartupException e = failure();
    assertThat(e.problems()).singleElement().satisfies(p -> {
      assertThat(p.key()).isEqualTo("flowcatalyst.receivers.enabeld");
      assertThat(p.module()).isEqualTo("flowcatalyst");
      assertThat(p.message()).contains("legacy component 'flowcatalyst'").contains("flowcatalyst.receivers.enabled");
    });
  }

  @Test
  void aLegacyKeyInAFileIsStillReadAndWarnsOnce() throws IOException {
    Files.writeString(
        dir.resolve("application.yaml"),
        "flowcatalyst:\n  receivers:\n    enabled: false\n    path: /legacy\n");
    try (io.logres.seroni.core.LogCapture log = io.logres.seroni.core.LogCapture.start();
        Running<Receiving.Rig> app = start()) {
      assertThat(app.config().get(FlowCatalyst.RECEIVERS_ENABLED)).isFalse();
      assertThat(app.config().get(FlowCatalyst.RECEIVERS_PATH)).isEqualTo("/legacy");
      assertThat(log.lines("WARN", "legacy spelling")).hasSize(2);
      assertThat(log.lines("flowcatalyst.receivers.path", "logres.receivers.path")).hasSize(1);
    }
  }

  @Test
  void aLegacyEnvironmentVariableIsStillReadAndBeatsTheCanonicalKeyInAFile() throws IOException {
    Files.writeString(dir.resolve("application.yaml"), "logres:\n  timeout: 10s\n");
    try (Running<Receiving.Rig> app = start("FLOWCATALYST_TIMEOUT", "3s")) {
      assertThat(app.config().get(FlowCatalyst.TIMEOUT)).isEqualTo(Duration.ofSeconds(3));
    }
  }

  @Test
  void bothSpellingsInTheEnvironmentFailStartUp() {
    StartupException e = failure("LOGRES_TIMEOUT", "3s", "FLOWCATALYST_TIMEOUT", "3s");
    assertThat(e.problems()).singleElement().satisfies(p -> {
      assertThat(p.key()).isEqualTo("logres.timeout");
      assertThat(p.message()).contains("flowcatalyst.timeout");
    });
  }

  @Test
  void aBadValueUnderTheLegacySpellingIsAProblemUnderTheLogresKey() {
    StartupException e = failure("FLOWCATALYST_TIMEOUT", "0s");
    assertThat(e.problems()).singleElement().satisfies(p -> {
      assertThat(p.key()).isEqualTo("logres.timeout");
      assertThat(p.source()).contains("FLOWCATALYST_TIMEOUT").contains("legacy key flowcatalyst.timeout");
    });
  }
}
