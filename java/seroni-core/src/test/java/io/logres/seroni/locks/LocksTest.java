package io.logres.seroni.locks;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.assertThatIllegalStateException;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.config.Setting;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Map;
import java.util.function.Function;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** {@link Locks}: stores named in code, built linearly during boot (config-and-code 3.4). */
class LocksTest {

  @TempDir Path dir;

  private void yaml(String text) throws IOException {
    Files.writeString(dir.resolve("application.yaml"), text);
  }

  private App createApp(Map<String, String> env) {
    App app = App.create("locks-test", AppOptions.builder().configDirectory(dir).environment(env).build());
    Locks.declare(app);
    return app;
  }

  private Running<Locks> start(Function<Boot, Locks> build) {
    return createApp(Map.of()).start(build::apply);
  }

  private StartupException failure(Function<Boot, Locks> build) {
    Throwable t = catchThrowable(() -> start(build).close());
    assertThat(t).isInstanceOf(StartupException.class);
    return (StartupException) t;
  }

  @Test
  void buildsMemoryStoresAndTheDefault() {
    try (Running<Locks> running =
        start(
            b ->
                Locks.builder()
                    .store("local", Locks.memory(b))
                    .store("other", Locks.memory(b))
                    .defaultStore("local")
                    .build())) {
      Locks locks = running.services();
      assertThat(locks.names()).containsExactly("local", "other");
      LockKey key = LockKey.service("x");
      assertThat(locks.defaultInstance().tryAcquire(key, Duration.ofSeconds(5)))
          .isInstanceOf(AcquireResult.Acquired.class);
      // separate stores do not share state
      assertThat(locks.get("other").tryAcquire(key, Duration.ofSeconds(5)))
          .isInstanceOf(AcquireResult.Acquired.class);
      assertThat(locks.defaultInstance().tryAcquire(key, Duration.ofSeconds(5)))
          .isInstanceOf(AcquireResult.Busy.class);
    }
  }

  @Test
  void aSingleStoreIsTheDefault() {
    try (Running<Locks> running = start(b -> Locks.builder().store("only", Locks.memory(b)).build())) {
      Locks locks = running.services();
      assertThat(locks.defaultInstance()).isSameAs(locks.get("only"));
    }
    try (Running<Locks> running = start(b -> Locks.of(Locks.memory(b)))) {
      Locks locks = running.services();
      assertThat(locks.names()).containsExactly("default");
      assertThat(locks.defaultInstance()).isSameAs(locks.get("default"));
    }
  }

  @Test
  void noStoresIsValidAndGetThrowsNamingNothing() {
    try (Running<Locks> running = start(b -> Locks.builder().build())) {
      Locks locks = running.services();
      assertThat(locks.names()).isEmpty();
      assertThatIllegalArgumentException().isThrownBy(() -> locks.get("x")).withMessageContaining("(none)");
      assertThatIllegalStateException().isThrownBy(locks::defaultInstance);
    }
  }

  @Test
  void severalStoresWithoutADefaultAreRefusedWhenBuilt() {
    try (Running<?> running =
        createApp(Map.of())
            .startAction(
                b -> {
                  Locks.Builder builder = Locks.builder().store("a", Locks.memory(b)).store("b", Locks.memory(b));
                  assertThatIllegalArgumentException()
                      .isThrownBy(builder::build)
                      .withMessageContaining("defaultStore")
                      .withMessageContaining("a, b");
                  assertThatIllegalArgumentException()
                      .isThrownBy(() -> Locks.builder().store("a", Locks.memory(b)).defaultStore("z").build())
                      .withMessageContaining("'z'");
                })) {
      assertThat(running.name()).isEqualTo("locks-test");
    }
  }

  @Test
  void storeNamesAreCheckedAndGivenOnce() {
    try (Running<?> running =
        createApp(Map.of())
            .startAction(
                b -> {
                  Locks.Builder builder = Locks.builder().store("a", Locks.memory(b));
                  assertThatIllegalArgumentException()
                      .isThrownBy(() -> builder.store("a", Locks.memory(b)))
                      .withMessageContaining("already");
                  assertThatIllegalArgumentException().isThrownBy(() -> builder.store("A", Locks.memory(b)));
                  assertThatIllegalArgumentException().isThrownBy(() -> builder.store("a.b", Locks.memory(b)));
                })) {
      assertThat(running.name()).isEqualTo("locks-test");
    }
  }

  @Test
  void aFailingStoreConstructionFailsStartUp() {
    StartupException e =
        failure(
            b -> {
              throw new IllegalStateException("no server");
            });
    assertThat(e.getMessage()).contains("no server");
  }

  static final Setting<Boolean> SHARED = Setting.bool("demo.shared-locks").withDefault(false);

  @Test
  void anApplicationCanConfigureLocksFromItsOwnSettings() {
    App app = createApp(Map.of());
    app.module("demo").declare(SHARED);
    try (Running<Locks> running =
        app.start(
            b -> {
              boolean shared = b.config().get(SHARED);
              LockStore main = Locks.memory(b);
              return Locks.builder().store(shared ? "main-shared" : "main", main).build();
            })) {
      assertThat(running.services().defaultInstance()).isNotNull();
    }
  }

  @Test
  void aLeftoverLocksSectionFailsStartUpNamingTheCode() throws IOException {
    yaml("locks:\n  default: main\n  instances:\n    main: { driver: memory }\n    shared: { driver: redis, connection: default, prefix: \"p:\" }\n");
    StartupException e = failure(b -> Locks.builder().build());
    assertThat(e.problems())
        .extracting(p -> p.key())
        .containsExactlyInAnyOrder(
            "locks.default",
            "locks.instances.main.driver",
            "locks.instances.shared.driver",
            "locks.instances.shared.connection",
            "locks.instances.shared.prefix");
    assertThat(e.getMessage()).contains("moved to code:").contains("store(name,");
  }

  @Test
  void aLeftoverDefaultInTheEnvironmentFailsStartUp() {
    Throwable t =
        catchThrowable(
            () ->
                createApp(Map.of("LOCKS_DEFAULT", "main"))
                    .start(b -> Locks.builder().build())
                    .close());
    assertThat(t).isInstanceOf(StartupException.class).hasMessageContaining("environment variable LOCKS_DEFAULT");
  }
}
