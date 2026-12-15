package io.logres.seroni.core;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalStateException;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.config.Setting;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class AppLifecycleTest {

  @TempDir Path dir;

  private final List<String> log = Collections.synchronizedList(new ArrayList<>());

  record Alpha(String name) {}

  record Beta(Alpha alpha) {}

  record Gamma(Beta beta) {}

  /** A resource that records its closing. */
  class Closing implements AutoCloseable {
    private final String name;

    Closing(String name) {
      this.name = name;
    }

    @Override
    public void close() {
      log.add("close " + name);
    }
  }

  private App createApp() {
    return createApp(Map.of());
  }

  private App createApp(Map<String, String> env) {
    return App.create("demo", AppOptions.builder().configDirectory(dir).environment(env).build());
  }

  private static StartupException failure(App app, App.BuildAction build) {
    Throwable t = org.assertj.core.api.Assertions.catchThrowable(() -> app.startAction(build));
    assertThat(t).isInstanceOf(StartupException.class);
    return (StartupException) t;
  }

  private static StartupException failure(App app) {
    return failure(app, b -> {});
  }

  // ---- the happy path ---------------------------------------------------------------------

  @Test
  void declaresBuildsStartsServesInOrderAndRecordsModuleIds() {
    App app = createApp();
    app.module("a");
    app.module("b");
    try (Running<Gamma> running =
        app.start(
            b -> {
              log.add("build");
              Alpha alpha = new Alpha("alpha");
              Beta beta = new Beta(alpha);
              Gamma gamma = new Gamma(beta);
              b.onStarted("a", () -> log.add("started a"));
              b.onStarted("b", () -> log.add("started b"));
              b.onServe("http", () -> log.add("serve"));
              return gamma;
            })) {
      assertThat(log).containsExactly("build", "started a", "started b", "serve");
      assertThat(running.services().beta().alpha().name()).isEqualTo("alpha");
      assertThat(running.moduleIds()).containsExactly("core", "a", "b");
    }
  }

  @Test
  void builtInServicesAreAvailableOnBoot() {
    App app = createApp();
    app.module("m");
    try (Running<Boot> running = app.start(b -> b)) {
      Boot b = running.services();
      assertThat(b.config()).isSameAs(running.config());
      assertThat(b.clock()).isNotNull();
      assertThat(b.monotonicClock()).isNotNull();
      assertThat(b.ids()).isSameAs(running.ids());
      assertThat(b.metrics()).isSameAs(running.metrics());
      assertThat(b.tracer()).isSameAs(running.tracer());
      assertThat(b.health()).isSameAs(running.health());
      assertThat(b.background()).isNotNull();
      assertThat(b.unavailability()).isNotNull();
    }
  }

  @Test
  void contributionsAreCollectedInDeclarationOrder() {
    App app = createApp();
    app.module("a").contribute(String.class, "from-a");
    app.module("b").contribute(String.class, "from-b");
    try (Running<Alpha> running =
        app.start(b -> new Alpha(String.join(",", b.contributions(String.class))))) {
      assertThat(running.services().name()).isEqualTo("from-a,from-b");
    }
  }

  @Test
  void declaredSettingsAreReadAfterStartUp() throws IOException {
    Files.writeString(dir.resolve("application.yaml"), "my:\n  port: 8080\n");
    App app = createApp();
    Setting<Integer> port = app.module("m").declare(Setting.integer("my.port"));
    try (Running<?> running = app.startAction(b -> {})) {
      assertThat(running.config().get(port)).isEqualTo(8080);
    }
  }

  @Test
  void declarationMethodsAreRejectedAfterStart() {
    App app = createApp();
    Declarer d = app.module("m");
    try (Running<?> running = app.startAction(b -> {})) {
      assertThatIllegalStateException().isThrownBy(() -> app.module("x"));
      assertThatIllegalStateException().isThrownBy(() -> d.declare(Setting.string("a.b")));
      assertThatIllegalStateException().isThrownBy(() -> d.claimComponent("a"));
      assertThatIllegalStateException().isThrownBy(() -> d.contribute(String.class, "x"));
    }
  }

  // ---- start-up failures ------------------------------------------------------------------

  @Test
  void duplicateModuleIdFails() {
    App app = createApp();
    app.module("a");
    app.module("a");
    StartupException e = failure(app);
    assertThat(e.problems()).hasSize(1);
    assertThat(e.getMessage()).contains("duplicate module id").contains("'a'");
  }

  @Test
  void moduleNamedCoreCollidesWithTheBuiltInModule() {
    App app = createApp();
    app.module("core");
    assertThat(failure(app).getMessage()).contains("duplicate module id");
  }

  @Test
  void invalidModuleIdFails() {
    App app = createApp();
    app.module("Bad_Id");
    assertThat(failure(app).getMessage()).contains("[a-z][a-z0-9-]*");
  }

  @Test
  void invalidAppNameFails() {
    App app = App.create("Bad_App", AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
    assertThat(failure(app).getMessage()).contains("[a-z][a-z0-9-]*");
  }

  @Test
  void configErrorFailsBeforeBuildRuns() {
    AtomicInteger built = new AtomicInteger();
    App app = createApp();
    app.module("a").declare(Setting.string("a.needed").asRequired());
    StartupException e = failure(app, b -> built.incrementAndGet());
    assertThat(e.getMessage()).contains("module 'a'").contains("a.needed");
    assertThat(built).hasValue(0);
  }

  @Test
  void duplicateSettingDeclarationFails() {
    App app = createApp();
    app.module("a").declare(Setting.string("x.y"));
    app.module("b").declare(Setting.string("x.y"));
    StartupException e = failure(app);
    assertThat(e.getMessage()).contains("declared twice").contains("module 'b'");
  }

  @Test
  void settingsSharingAnEnvironmentVariableFailStartUpNamingBothModules() {
    App app = createApp();
    app.module("a").declare(Setting.string("x.y-z"));
    app.module("b").declare(Setting.string("x.y_z"));
    StartupException e = failure(app);
    assertThat(e.getMessage())
        .contains("module 'b'")
        .contains("module 'a'")
        .contains("X_Y_Z")
        .contains("x.y-z")
        .contains("x.y_z");
  }

  @Test
  void exceptionsFromBuildStartedAndServeAreReported() {
    StartupException e1 =
        failure(
            createApp(),
            b -> {
              throw new IOException("build boom");
            });
    assertThat(e1.getMessage()).contains("build boom");
    assertThat(e1.getSuppressed()).hasSize(1);

    StartupException e2 =
        failure(
            createApp(),
            b ->
                b.onStarted(
                    "s",
                    () -> {
                      throw new IllegalStateException("started boom");
                    }));
    assertThat(e2.getMessage()).contains("started failed").contains("started boom");

    StartupException e3 =
        failure(
            createApp(),
            b ->
                b.onServe(
                    "http",
                    () -> {
                      throw new IllegalStateException("serve boom");
                    }));
    assertThat(e3.getMessage()).contains("serve failed").contains("serve boom");
  }

  @Test
  void aStartupExceptionOrRecordedProblemsFromBuildAreReportedIndividually() {
    StartupException e1 =
        failure(
            createApp(),
            b -> {
              throw new StartupException(
                  List.of(Problem.of("x", "k1", "first problem"), Problem.of("y", "k2", "second problem")));
            });
    assertThat(e1.problems()).extracting(Problem::message).containsExactly("first problem", "second problem");
    assertThat(e1.problems()).extracting(Problem::module).containsExactly("x", "y");

    StartupException e2 =
        failure(
            createApp(),
            b -> {
              b.problem("x", "k1", "recorded one");
              b.problem("y", "k2", "recorded two");
            });
    assertThat(e2.problems()).extracting(Problem::message).containsExactly("recorded one", "recorded two");
    assertThat(e2.problems()).extracting(Problem::module).containsExactly("x", "y");
  }

  @Test
  void failedBuildClosesRegisteredResourcesLastFirst() {
    failure(
        createApp(),
        b -> {
          b.onClose("a", new Closing("a"));
          b.onClose("b", new Closing("b"));
          throw new IllegalStateException("fail");
        });
    assertThat(log).containsExactly("close b", "close a");
  }

  @Test
  void failedStartedClosesResourcesAndRunsShutdownInReverseAndSkipsServe() {
    StartupException e =
        failure(
            createApp(),
            b -> {
              b.onClose("a", new Closing("a"));
              b.onShutdown("a", () -> log.add("shutdown a"));
              b.onShutdown("b", () -> log.add("shutdown b"));
              b.onStarted("a", () -> log.add("started a"));
              b.onStarted(
                  "b",
                  () -> {
                    throw new IllegalStateException("started b failed");
                  });
              b.onServe("http", () -> log.add("serve"));
            });
    assertThat(e.getMessage()).contains("module 'b'").contains("started failed");
    assertThat(log).containsExactly("started a", "shutdown b", "shutdown a", "close a");
  }

  @Test
  void failedServeRunsStopServingAndShutdownInReverse() {
    StartupException e =
        failure(
            createApp(),
            b -> {
              b.onClose("db", new Closing("db"));
              b.onStopServing("http", () -> log.add("stop-serving http"));
              b.onStarted("init", () -> log.add("started"));
              b.onServe("a", () -> log.add("serve a"));
              b.onServe(
                  "b",
                  () -> {
                    throw new IllegalStateException("port busy");
                  });
            });
    assertThat(e.getMessage()).contains("serve failed").contains("port busy");
    assertThat(log).containsExactly("started", "serve a", "stop-serving http", "close db");
  }

  // ---- shutdown ---------------------------------------------------------------------------

  @Test
  void shutdownRunsStopServingInReverseThenShutdownAndCloseInReverse() {
    Running<?> running =
        createApp()
            .startAction(
                b -> {
                  b.onClose("b", new Closing("b"));
                  b.onClose("a", new Closing("a"));
                  b.onShutdown("s1", () -> log.add("shutdown 1"));
                  b.onShutdown("s2", () -> log.add("shutdown 2"));
                  b.onStopServing("http1", () -> log.add("stop 1"));
                  b.onStopServing("http2", () -> log.add("stop 2"));
                });
    running.close();
    assertThat(log)
        .containsExactly("stop 2", "stop 1", "shutdown 2", "shutdown 1", "close a", "close b");
  }

  @Test
  void closeIsIdempotent() {
    Running<?> running =
        createApp()
            .startAction(
                b -> {
                  b.onClose("a", new Closing("a"));
                  b.onShutdown("s", () -> log.add("shutdown"));
                });
    running.close();
    running.close();
    assertThat(log).containsExactly("shutdown", "close a");
  }

  @Test
  void aFailingShutdownStepDoesNotStopTheRest() {
    Running<?> running =
        createApp()
            .startAction(
                b -> {
                  b.onClose("a", new Closing("a"));
                  b.onShutdown("a", () -> log.add("shutdown a"));
                  b.onShutdown(
                      "b",
                      () -> {
                        throw new IllegalStateException("bad");
                      });
                });
    running.close();
    assertThat(log).containsExactly("shutdown a", "close a");
  }

  @Test
  void aShutdownStepThatOverrunsTheDrainIsInterruptedAndTheNextRuns() throws Exception {
    CountDownLatch interrupted = new CountDownLatch(1);
    Running<?> running =
        createApp(Map.of("APP_SHUTDOWN_DRAIN", "100ms"))
            .startAction(
                b -> {
                  b.onShutdown("fast", () -> log.add("fast done"));
                  // slow is registered last, so it shuts down first.
                  b.onShutdown(
                      "slow",
                      () -> {
                        try {
                          Thread.sleep(Duration.ofSeconds(30));
                        } catch (InterruptedException e) {
                          interrupted.countDown();
                          throw e;
                        }
                      });
                });
    long t0 = System.nanoTime();
    running.close();
    assertThat(Duration.ofNanos(System.nanoTime() - t0)).isLessThan(Duration.ofSeconds(5));
    assertThat(interrupted.await(5, TimeUnit.SECONDS)).isTrue();
    assertThat(log).containsExactly("fast done");
  }

  @Test
  void shutdownHookIsInstalledOnRequestAndRemovedOnClose() {
    App app =
        App.create(
            "hook-test",
            AppOptions.builder().configDirectory(dir).environment(Map.of()).shutdownHook(true).build());
    Running<?> running = app.startAction(b -> {});
    running.close(); // must not leave the hook behind or throw
    running.close();
  }

  // ---- health -----------------------------------------------------------------------------

  @Test
  void healthReportsUpDownAndTimedOut() {
    try (Running<?> running =
        createApp(Map.of("APP_HEALTH_TIMEOUT", "200ms"))
            .startAction(
                b -> {
                  b.health().add("ok", () -> {});
                  b.health()
                      .add(
                          "bad",
                          () -> {
                            throw new IllegalStateException("broken");
                          });
                  b.health().add("hang", () -> Thread.sleep(Duration.ofSeconds(30)));
                })) {
      HealthReport report = running.health().check();
      assertThat(report.results().keySet()).containsExactly("ok", "bad", "hang");
      assertThat(report.results().get("ok")).isInstanceOf(HealthResult.Up.class);
      assertThat(report.results().get("bad"))
          .isEqualTo(new HealthResult.Down("IllegalStateException: broken"));
      assertThat(report.results().get("hang")).isInstanceOf(HealthResult.TimedOut.class);
      assertThat(report.isUp()).isFalse();
    }
  }

  @Test
  void healthWithNoChecksIsUp() {
    try (Running<?> running = createApp().startAction(b -> {})) {
      assertThat(running.health().check().isUp()).isTrue();
    }
  }

  @Test
  void duplicateHealthCheckNameIsRejected() {
    try (Running<?> running = createApp().startAction(b -> {})) {
      running.health().add("x", () -> {});
      assertThatThrownBy(() -> running.health().add("x", () -> {}))
          .isInstanceOf(IllegalArgumentException.class);
    }
  }

  @Test
  void anInformationalCheckThatIsDownIsReportedButTheAppStaysReady() {
    try (Running<?> running =
        createApp()
            .startAction(
                b -> {
                  b.health().add("db", () -> {});
                  b.health()
                      .add(
                          "platform",
                          () -> {
                            throw new IllegalStateException("unreachable");
                          },
                          Criticality.INFORMATIONAL);
                })) {
      HealthReport report = running.health().check();
      assertThat(report.results().get("platform"))
          .isEqualTo(new HealthResult.Down("IllegalStateException: unreachable"));
      assertThat(report.isUp()).isFalse();
      assertThat(report.isReady()).isTrue();
      assertThat(report.informational()).containsExactly("platform");
      assertThat(report.criticality("platform")).isEqualTo(Criticality.INFORMATIONAL);
      assertThat(report.criticality("db")).isEqualTo(Criticality.CRITICAL);
    }
  }

  @Test
  void aCriticalCheckThatIsDownOrTimesOutMakesTheAppNotReady() {
    try (Running<?> running =
        createApp(Map.of("APP_HEALTH_TIMEOUT", "200ms"))
            .startAction(
                b -> {
                  b.health().add("info", () -> {}, Criticality.INFORMATIONAL);
                  b.health().add("hang", () -> Thread.sleep(Duration.ofSeconds(30)));
                })) {
      HealthReport report = running.health().check();
      assertThat(report.results().get("hang")).isInstanceOf(HealthResult.TimedOut.class);
      assertThat(report.isReady()).isFalse();
    }
  }

  @Test
  void configurationOverridesTheCriticalityAskedFor() {
    try (Running<?> running =
        createApp(Map.of("APP_HEALTH_CRITICAL", "platform", "APP_HEALTH_INFORMATIONAL", "cache"))
            .startAction(
                b -> {
                  b.health().add("platform", () -> {}, Criticality.INFORMATIONAL);
                  b.health().add("cache", () -> {});
                  b.health().add("other", () -> {});
                })) {
      assertThat(running.health().criticality("platform")).isEqualTo(Criticality.CRITICAL);
      assertThat(running.health().criticality("cache")).isEqualTo(Criticality.INFORMATIONAL);
      assertThat(running.health().criticality("other")).isEqualTo(Criticality.CRITICAL);
      assertThat(running.health().criticality("missing")).isNull();
      assertThat(running.health().check().informational()).containsExactly("cache");
    }
  }

  @Test
  void aCheckNamedInBothOverrideListsFailsStartUp() {
    StartupException e =
        failure(createApp(Map.of("APP_HEALTH_CRITICAL", "a,b", "APP_HEALTH_INFORMATIONAL", "b")));
    assertThat(e.problems()).hasSize(1);
    assertThat(e.problems().get(0).key()).isEqualTo("app.health.informational");
    assertThat(e.problems().get(0).message()).contains("'b'");
  }

  @Test
  void overrideNamesThatMatchNoCheckAreReportedNotFatal() {
    try (Running<?> running =
        createApp(Map.of("APP_HEALTH_INFORMATIONAL", "typo,x"))
            .startAction(b -> b.health().add("x", () -> {}))) {
      assertThat(running.health().unmatchedOverrides()).containsExactly("typo");
      assertThat(running.health().criticality("x")).isEqualTo(Criticality.INFORMATIONAL);
    }
  }
}
