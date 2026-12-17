package io.logres.seroni.auth.redis;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.auth.Auth;
import io.logres.seroni.auth.CookieKeys;
import io.logres.seroni.auth.FieldOptions;
import io.logres.seroni.auth.FieldReplayCache;
import io.logres.seroni.auth.MemorySessionStore;
import io.logres.seroni.auth.MutableClock;
import io.logres.seroni.auth.TestFieldDevice;
import io.logres.seroni.auth.TestOidcProvider;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.redis.RedisConnection;
import io.logres.seroni.redis.RedisConnections;
import io.logres.seroni.redis.RedisFixture;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;

/** The proof replay cache on a real Redis, alone and behind two replicas of an application. */
class RedisFieldReplayCacheTest {

  static final String ORIGIN = "https://app.example";
  static final String KEYS = CookieKeys.generate("k1");

  static RedisFixture redis;
  static Running<RedisConnections> redisApp;
  static RedisConnection connection;

  @BeforeAll
  static void startRedis() throws Exception {
    redis = RedisFixture.start();
    Path dir = Files.createTempDirectory("auth-redis-field");
    Files.writeString(dir.resolve("application.yaml"), "redis:\n  instances:\n    main: { url: \"" + redis.url() + "\" }\n");
    App fw = App.create("redis", AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
    RedisConnections.declare(fw);
    redisApp = fw.start(RedisConnections::build);
    connection = redisApp.services().defaultInstance();
  }

  @AfterAll
  static void stop() {
    redisApp.close();
    redis.close();
  }

  @Test
  void aProofIdIsAcceptedOnceAndRemembersForTheTtl() {
    connection.client().flushAll();
    RedisFieldReplayCache cache = RedisFieldReplayCache.create(connection);
    assertThat(cache.firstUse("jkt1", "a", FieldReplayCache.WINDOW)).isTrue();
    assertThat(cache.firstUse("jkt1", "a", FieldReplayCache.WINDOW)).isFalse();
    assertThat(cache.firstUse("jkt2", "a", FieldReplayCache.WINDOW)).isTrue();
    assertThat(cache.firstUse("jkt1", "b", FieldReplayCache.WINDOW)).isTrue();
    assertThat(connection.client().exists("fw:dpop:jkt1:a")).isTrue();
    assertThat(connection.client().pttl("fw:dpop:jkt1:a")).isBetween(1L, Duration.ofMinutes(11).toMillis());
  }

  @Test
  void aShortTtlLetsTheIdGoAgain() throws Exception {
    connection.client().flushAll();
    RedisFieldReplayCache cache = RedisFieldReplayCache.create(connection);
    assertThat(cache.firstUse("jkt", "x", Duration.ofMillis(50))).isTrue();
    Thread.sleep(120);
    assertThat(cache.firstUse("jkt", "x", Duration.ofMillis(50))).isTrue();
  }

  /** One replica: an application with field workers whose replay cache is the Redis one. */
  private record Replica(Running<?> app, TestClient client) {}

  private Replica replica(Path dir, TestOidcProvider provider, MutableClock clock) {
    Map<String, String> env = new HashMap<>();
    env.put("APP_ENV", "test");
    env.put("AUTH_ISSUER", provider.issuer().toString());
    env.put("AUTH_CLIENT_ID", "app-client");
    env.put("AUTH_PUBLIC_BASE_URL", ORIGIN);
    env.put("AUTH_COOKIE_KEYS", KEYS);
    App fw =
        App.create(
            "app",
            AppOptions.builder().configDirectory(dir).environment(env).instantSource(clock).build());
    Auth.declare(fw, true, true);
    record Services(Routes routes, Auth.Service auth) {}
    Running<Services> running =
        fw.start(
            b -> {
              Routes routes = new Routes(b.config().environment());
              Auth.Service auth =
                  Auth.builder(b)
                      .sessions(MemorySessionStore.create(clock))
                      .application(new ApplicationCode("orders"))
                      .fieldWorkers(
                          FieldOptions.builder()
                              .replayCache(RedisFieldReplayCache.create(connection))
                              .build())
                      .build()
                      .mount(routes);
              routes
                  .forModule("test-routes")
                  .get(
                      "/api/me",
                      request ->
                          Response.ok(Map.of("principal", request.context().principal().toString())),
                      RouteOptions.requiresContext());
              return new Services(routes, auth);
            });
    return new Replica(
        running, TestClient.of(running.services().routes(), running.services().auth().resolver()));
  }

  @Test
  void aProofAcceptedByOneReplicaIsRefusedByTheOther() throws Exception {
    connection.client().flushAll();
    MutableClock clock = new MutableClock(Instant.parse("2026-11-03T12:00:00Z"));
    Path dir = Files.createTempDirectory("auth-redis-field-app");
    try (TestOidcProvider provider = TestOidcProvider.start(clock)) {
      Replica a = replica(dir, provider, clock);
      Replica b = replica(dir, provider, clock);
      try {
        TestFieldDevice device = TestFieldDevice.create(clock);
        String token = provider.fieldToken("orders", device.jkt(), Map.of());
        // both replicas derive the same nonces from the shared cookie keys
        String nonce = nonceOf(a);
        String proof = device.proof("GET", ORIGIN + "/api/me", nonce, token);
        TestResponse first = send(a, token, proof);
        assertThat(first.status()).isEqualTo(200);
        assertThat(first.tree().path("principal").asString()).isEqualTo("fwu_0TESTWORKER");
        TestResponse replay = send(b, token, proof);
        assertThat(replay.status()).isEqualTo(401);
        assertThat(replay.header("WWW-Authenticate")).isEqualTo("DPoP error=\"invalid_token\"");
        // a fresh proof for the same token works on either
        assertThat(send(b, token, device.proof("GET", ORIGIN + "/api/me", nonceOf(b), token)).status()).isEqualTo(200);
      } finally {
        a.app().close();
        b.app().close();
      }
    }
  }

  /** Gets a nonce the way a device does: send without one, read {@code DPoP-Nonce}. */
  private static String nonceOf(Replica replica) {
    TestResponse r = replica.client().get("/api/me").header("Authorization", "DPoP x").header("DPoP", "y").send();
    return TestFieldDevice.nonceFrom(r.header("DPoP-Nonce"));
  }

  private static TestResponse send(Replica replica, String token, String proof) {
    return replica.client().get("/api/me").header("Authorization", "DPoP " + token).header("DPoP", proof).send();
  }
}
