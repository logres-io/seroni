package io.logres.seroni.objectstore;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.assertThatIllegalStateException;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Background;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Function;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class ObjectStoresTest {

  @TempDir Path dir;

  record Started(ObjectStores stores, Background background) {}

  private App createApp(Map<String, String> env) {
    App app =
        App.create("objectstore-test", AppOptions.builder().configDirectory(dir).environment(env).build());
    ObjectStores.declare(app);
    return app;
  }

  private Running<Started> start(Function<Boot, ObjectStores> build, Map<String, String> env) {
    return createApp(env).start(b -> new Started(build.apply(b), b.background()));
  }

  @Test
  void storesAreNamedInCodeAndKeepSeparateValues() {
    try (Running<Started> running =
        start(
            b ->
                ObjectStores.builder(b)
                    .store("one", ObjectStoreFactories.memory())
                    .store("two", ObjectStoreFactories.memory())
                    .defaultStore("two")
                    .build(),
            Map.of())) {
      ObjectStores stores = running.services().stores();
      assertThat(stores.names()).containsExactly("one", "two");
      stores.get("one").put("k", new byte[] {1});
      assertThat(stores.get("two").get("k")).isEmpty();
      assertThat(stores.defaultInstance()).isSameAs(stores.get("two"));
      assertThat(stores.get("one").name()).isEqualTo("one");
    }
  }

  @Test
  void aSingleStoreIsTheDefaultAndSeveralNeedOne() {
    try (Running<Started> running =
        start(b -> ObjectStores.builder(b).store("only", ObjectStoreFactories.memory()).build(), Map.of())) {
      assertThat(running.services().stores().defaultInstance().name()).isEqualTo("only");
    }
    try (Running<?> running =
        createApp(Map.of())
            .startAction(
                b -> {
                  assertThatIllegalArgumentException()
                      .isThrownBy(
                          () ->
                              ObjectStores.builder(b)
                                  .store("a", ObjectStoreFactories.memory())
                                  .store("b", ObjectStoreFactories.memory())
                                  .build())
                      .withMessageContaining("defaultStore");
                  assertThatIllegalArgumentException()
                      .isThrownBy(
                          () -> ObjectStores.builder(b).store("Bad Name", ObjectStoreFactories.memory()));
                  assertThatIllegalArgumentException()
                      .isThrownBy(
                          () ->
                              ObjectStores.builder(b)
                                  .store("a", ObjectStoreFactories.memory())
                                  .store("a", ObjectStoreFactories.memory()));
                })) {
      assertThat(running.name()).isEqualTo("objectstore-test");
    }
    try (Running<Started> running = start(b -> ObjectStores.builder(b).build(), Map.of())) {
      assertThatIllegalStateException().isThrownBy(() -> running.services().stores().defaultInstance());
      assertThatIllegalArgumentException()
          .isThrownBy(() -> running.services().stores().get("x"))
          .withMessageContaining("(none)");
    }
  }

  @Test
  void theFolderDriverStartsWhenLocalOrTestAndRefusesElsewhere() throws IOException {
    Path folder = dir.resolve("objects");
    Function<Boot, ObjectStores> build =
        b -> ObjectStores.builder(b).store("f", ObjectStoreFactories.folder(folder)).build();
    for (Map<String, String> ok :
        java.util.List.of(Map.<String, String>of(), Map.of("APP_ENV", "local"), Map.of("APP_ENV", "test"))) {
      try (Running<Started> running = start(build, ok)) {
        running.services().stores().get("f").put("a/b", new byte[] {7});
        assertThat(Files.readAllBytes(folder.resolve("a/b"))).containsExactly(7);
      }
    }
    for (String env : new String[] {"prod", "staging", "np", "production"}) {
      Throwable t = catchThrowable(() -> start(build, Map.of("APP_ENV", env)).close());
      assertThat(t).isInstanceOf(StartupException.class);
      assertThat(t.getMessage()).contains("object store 'f'").contains("local or test").contains(env);
    }
  }

  @Test
  void aStoreThatIsAutoCloseableIsClosedWhenTheApplicationStops() {
    AtomicBoolean closed = new AtomicBoolean();
    class Closing implements ObjectStore, AutoCloseable {
      @Override
      public String name() { return "c"; }
      @Override
      public void put(String key, byte[] content) {}
      @Override
      public java.util.Optional<byte[]> get(String key) { return java.util.Optional.empty(); }
      @Override
      public void delete(String key) {}
      @Override
      public void close() { closed.set(true); }
    }
    try (Running<Started> running =
        start(b -> ObjectStores.builder(b).storeFactory("c", (n, bt) -> new Closing()).build(), Map.of())) {
      assertThat(closed).isFalse();
    }
    assertThat(closed).isTrue();
  }

  @Test
  void aFactoryFailureNamesTheStoreAndEarlierStoresAreClosed() {
    AtomicBoolean closed = new AtomicBoolean();
    class Closing implements ObjectStore, AutoCloseable {
      @Override
      public String name() { return "good"; }
      @Override
      public void put(String key, byte[] content) {}
      @Override
      public java.util.Optional<byte[]> get(String key) { return java.util.Optional.empty(); }
      @Override
      public void delete(String key) {}
      @Override
      public void close() { closed.set(true); }
    }
    Function<Boot, ObjectStores> build =
        b ->
            ObjectStores.builder(b)
                .storeFactory("good", (n, bt) -> new Closing())
                .storeFactory("bad", (n, bt) -> { throw new IllegalStateException("no bucket"); })
                .defaultStore("good")
                .build();
    Throwable t = catchThrowable(() -> start(build, Map.of()).close());
    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(t.getMessage()).contains("object store 'bad'").contains("no bucket");
    assertThat(closed).isTrue();
  }

  @Test
  void aLeftoverConfigKeyFailsStartup() throws IOException {
    Files.writeString(dir.resolve("application.yaml"), "object-stores:\n  x: 1\n");
    Throwable t =
        catchThrowable(
            () ->
                start(b -> ObjectStores.builder(b).store("m", ObjectStoreFactories.memory()).build(), Map.of())
                    .close());
    assertThat(t).isInstanceOf(StartupException.class);
  }

  @Test
  void relativeFolderAndBadLimitsAreRefusedWhenBuilt() {
    assertThatIllegalArgumentException().isThrownBy(() -> ObjectStoreFactories.folder(Path.of("relative/dir")));
    assertThatIllegalArgumentException().isThrownBy(() -> ObjectStoreFactories.memory().withMaxBytes(0));
  }

  @Test
  void theCleanupLoopAbortsUploadsOlderThanTheMaxAgeFirstAtStartup() throws Exception {
    Path folder = dir.resolve("objects");
    // two uploads as any implementation of the contract leaves them (section 16.1)
    Path old = folder.resolve(".uploads/" + "0".repeat(32));
    Path fresh = folder.resolve(".uploads/" + "1".repeat(32));
    for (Path p : java.util.List.of(old, fresh)) {
      Files.createDirectories(p);
      Files.write(p.resolve("1"), new byte[] {1});
    }
    long now = java.time.Instant.now().getEpochSecond();
    Files.writeString(old.resolve("meta"), "a/b\napplication/octet-stream\n" + (now - 25 * 3600) + "\n");
    Files.writeString(fresh.resolve("meta"), "a/c\napplication/octet-stream\n" + (now - 3600) + "\n");
    try (Running<Started> running =
        start(
            b -> ObjectStores.builder(b).store("f", ObjectStoreFactories.folder(folder)).build(),
            Map.of("APP_ENV", "test"))) {
      assertThat(running.services().background().names()).contains(ObjectStores.CLEANUP_LOOP);
      long until = System.nanoTime() + java.util.concurrent.TimeUnit.SECONDS.toNanos(10);
      while (Files.exists(old) && System.nanoTime() < until) {
        Thread.sleep(50);
      }
      assertThat(old).doesNotExist();
      assertThat(fresh.resolve("meta")).exists();
    }
  }

  @Test
  void storesThatSignElsewhereNeedNoneOfTheSettings() {
    ObjectStore plain =
        new ObjectStore() {
          @Override
          public String name() { return "p"; }
          @Override
          public void put(String key, byte[] content) {}
          @Override
          public java.util.Optional<byte[]> get(String key) { return java.util.Optional.empty(); }
          @Override
          public void delete(String key) {}
        };
    try (Running<Started> running =
        start(b -> ObjectStores.builder(b).store("p", plain).build(), Map.of("APP_ENV", "prod"))) {
      ObjectStores stores = running.services().stores();
      assertThat(stores.verifySignedRequest("GET", "p", "v=1")).isInstanceOf(SignedUrlCheck.Invalid.class);
      assertThat(running.services().background().names()).doesNotContain(ObjectStores.CLEANUP_LOOP);
    }
  }
}
