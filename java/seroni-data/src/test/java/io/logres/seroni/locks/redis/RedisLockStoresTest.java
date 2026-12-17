package io.logres.seroni.locks.redis;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.locks.AcquireResult;
import io.logres.seroni.locks.LockKey;
import io.logres.seroni.locks.Locks;
import io.logres.seroni.redis.RedisConnections;
import io.logres.seroni.redis.RedisFixture;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Map;
import java.util.function.BiFunction;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** {@link RedisLockStores}: the redis lock driver chosen in code (config-and-code contract 3.4). */
class RedisLockStoresTest {

  static RedisFixture redis;

  @TempDir Path dir;

  @BeforeAll
  static void startRedis() {
    redis = RedisFixture.start();
  }

  @AfterAll
  static void stopRedis() {
    redis.close();
  }

  record Services(RedisConnections redis, Locks locks) {}

  private Running<Services> start(BiFunction<RedisConnections, Boot, Locks> locksBuilder)
      throws IOException {
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        redis:
          default: one
          instances:
            one: { url: "%s" }
            two: { url: "redis://%s:%d/3" }
        """
            .formatted(redis.url(), redis.host(), redis.port()));
    App fw = App.create("app", AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
    RedisConnections.declare(fw);
    Locks.declare(fw);
    return fw.start(
        b -> {
          RedisConnections conns = RedisConnections.build(b);
          return new Services(conns, locksBuilder.apply(conns, b));
        });
  }

  @Test
  void buildsARedisLockStoreOnTheDefaultConnectionWithTheDefaultPrefix() throws IOException {
    try (Running<Services> app =
        start((r, b) -> Locks.builder().store("shared", RedisLockStores.store(r.defaultInstance(), b)).build())) {
      LockKey key = LockKey.service("m-" + System.nanoTime());
      assertThat(app.services().locks().defaultInstance().tryAcquire(key, Duration.ofSeconds(5)))
          .isInstanceOf(AcquireResult.Acquired.class);
      assertThat(app.services().redis().get("one").client().get("fw:lock:svc:" + key.name())).isNotNull();
    }
  }

  @Test
  void connectionAndPrefixAreChosenInCode() throws IOException {
    try (Running<Services> app =
        start(
            (r, b) ->
                Locks.builder()
                    .store("a", RedisLockStores.store(r.get("one"), "pa:", b))
                    .store("b", RedisLockStores.store(r.get("two"), "pb:", b))
                    .defaultStore("a")
                    .build())) {
      Locks all = app.services().locks();
      LockKey key = LockKey.service("m-" + System.nanoTime());
      assertThat(all.get("a").tryAcquire(key, Duration.ofSeconds(5))).isInstanceOf(AcquireResult.Acquired.class);
      assertThat(all.get("b").tryAcquire(key, Duration.ofSeconds(5))).isInstanceOf(AcquireResult.Acquired.class);
      assertThat(app.services().redis().get("one").client().get("pa:svc:" + key.name())).isNotNull();
      assertThat(app.services().redis().get("two").client().get("pb:svc:" + key.name())).isNotNull();
    }
  }

  @Test
  void anUnknownConnectionIsReportedWithTheStore() {
    Throwable t =
        catchThrowable(
            () ->
                start((r, b) -> Locks.builder().store("a", RedisLockStores.store(r.get("nope"), b)).build())
                    .close());
    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(t.getMessage()).contains("nope");
  }

  @Test
  void thePrefixIsChecked() throws IOException {
    try (Running<Services> app =
        start(
            (r, b) -> {
              assertThatIllegalArgumentException()
                  .isThrownBy(() -> RedisLockStores.store(r.get("one"), " ", b))
                  .withMessageContaining("prefix");
              assertThatIllegalArgumentException()
                  .isThrownBy(() -> RedisLockStores.store(r.get("one"), "p".repeat(101), b))
                  .withMessageContaining("prefix");
              return Locks.builder()
                  .store("ok", RedisLockStores.store(r.get("one"), "p".repeat(100), b))
                  .build();
            })) {
      assertThat(app.services().locks().defaultInstance()).isNotNull();
    }
  }

  @Test
  void theOtherDriversRunBesideRedis() throws IOException {
    try (Running<Services> app =
        start(
            (r, b) ->
                Locks.builder()
                    .store("m", Locks.memory(b))
                    .store("r", RedisLockStores.store(r.defaultInstance(), b))
                    .defaultStore("m")
                    .build())) {
      assertThat(app.services().locks().names()).containsExactly("m", "r");
    }
  }
}
