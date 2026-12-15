package io.logres.seroni.auth.redis;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.auth.MutableClock;
import io.logres.seroni.auth.SessionHandles;
import io.logres.seroni.auth.SessionStore;
import io.logres.seroni.auth.SessionStoreContract;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.redis.RedisConnection;
import io.logres.seroni.redis.RedisConnections;
import io.logres.seroni.redis.RedisFixture;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;

/** The store contract on a real Redis, and what only this driver does: hashed keys and a TTL. */
class RedisSessionStoreTest extends SessionStoreContract {

  static RedisFixture redis;
  static Running<RedisConnections> app;
  static RedisConnection connection;

  @BeforeAll
  static void startRedis() throws Exception {
    redis = RedisFixture.start();
    Path dir = Files.createTempDirectory("auth-redis");
    Files.writeString(dir.resolve("application.yaml"), "redis:\n  instances:\n    main: { url: \"" + redis.url() + "\" }\n");
    App fw = App.create("redis", AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
    RedisConnections.declare(fw);
    app = fw.start(RedisConnections::build);
    connection = app.services().defaultInstance();
  }

  @AfterAll
  static void stop() {
    app.close();
    redis.close();
  }

  @Override
  protected SessionStore newStore(MutableClock clock) {
    connection.client().flushAll();
    return RedisSessionStore.create(connection, clock);
  }

  @Test
  void keysHoldTheHashOfTheHandleAndExpireOnTheServerToo() {
    String handle = store.create(SessionStore.SESSION, "{}", clock.instant().plus(Duration.ofMinutes(5)));
    assertThat(connection.client().exists("fw:sess:session:" + handle)).isFalse();
    String key = "fw:sess:session:" + SessionHandles.hash(handle);
    assertThat(connection.client().exists(key)).isTrue();
    assertThat(connection.client().pttl(key)).isBetween(1L, Duration.ofMinutes(5).toMillis());
  }
}
