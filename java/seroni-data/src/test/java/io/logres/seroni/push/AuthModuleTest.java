package io.logres.seroni.push;

import static io.logres.seroni.push.TestNode.ACME;
import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.auth.Auth;
import io.logres.seroni.auth.FieldOptions;
import io.logres.seroni.auth.MemorySessionStore;
import io.logres.seroni.auth.PermissionMapper;
import io.logres.seroni.auth.SessionStore;
import io.logres.seroni.auth.TestFieldDevice;
import io.logres.seroni.auth.TestOidcProvider;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.Context;
import io.logres.seroni.database.PostgresFixture;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

/** Subscribes authenticated by the real auth module: bearer, field token with DPoP, session with its CSRF rule. */
class AuthModuleTest {

  static final String ORIGIN = "https://app.example";

  static PostgresFixture pg;

  @TempDir Path dir;
  TestClock clock;
  TestOidcProvider provider;
  MemorySessionStore sessionStore;
  TestNode n;
  TestFieldDevice device;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stop() {
    pg.close();
  }

  @BeforeEach
  void start() throws Exception {
    pg.reset();
    clock = new TestClock(TestNode.BEGIN);
    provider = TestOidcProvider.start(clock);
    provider.client("app-client", "", ORIGIN + "/auth/callback");
    sessionStore = MemorySessionStore.create(clock);
    n =
        TestNode.start(
            pg,
            dir,
            TestNode.Config.defaults()
                .withClock(clock)
                .withEnv(
                    "AUTH_ISSUER", provider.issuer().toString(),
                    "AUTH_CLIENT_ID", "app-client",
                    "AUTH_PUBLIC_BASE_URL", ORIGIN,
                    "AUTH_COOKIE_KEYS", "k1:" + Base64.getUrlEncoder().withoutPadding().encodeToString("k".repeat(32).getBytes(StandardCharsets.UTF_8)))
                .withExtra(
                    fw -> Auth.declare(fw, true, true),
                    (boot, http, push) -> {
                      Auth.Service auth =
                          Auth.builder(boot)
                              .application(new ApplicationCode("test"))
                              .fieldWorkers(FieldOptions.builder().build())
                              .sessions(sessionStore)
                              .permissions(PermissionMapper.byRole(Map.of("test:viewer", Set.of("test:order:view"))))
                              .build()
                              .mount(http);
                      push.authenticate(PushAuth.authModule(auth.resolver()));
                    })
                .withPush(b -> b.topic("test:field-worker:{principal}:jobs")));
    device = TestFieldDevice.create(clock);
  }

  @AfterEach
  void close() {
    n.close();
    provider.close();
  }

  String[] field(TestFieldDevice d) {
    TestNode.Answer probe =
        n.call(
            "POST",
            "/push/subscriptions",
            TestNode.subscribeBody(List.of("test:public"), List.of()),
            "Authorization",
            "DPoP x",
            "DPoP",
            "y");
    String nonce =
        TestFieldDevice.nonceFrom(
            probe.response().headers().firstValue("DPoP-Nonce").orElseThrow());
    String token =
        provider.fieldToken(
            "test",
            d.jkt(),
            Map.of(
                "sub", "fwu_W1",
                "client_id", "clt_acme",
                "client_identifier", "acme",
                "device_id", "fwd_TEST",
                "device_mode", "PERSONAL",
                "sid", "fws_TEST"));
    String proof = d.proof("POST", ORIGIN + "/push/subscriptions", nonce, token);
    return new String[] {"Authorization", "DPoP " + token, "DPoP", proof};
  }

  String sessionCookie() {
    Instant now = clock.instant();
    String handle =
        sessionStore.create(
            SessionStore.SESSION,
            """
            {"v":1,"principal":{"id":"prn_1","kind":"USER","name":"Test User","email":"prn_1@example.test"},\
            "tier":"CLIENT","homeClient":"clt_1","clients":["clt_1:acme"],"applications":["*"],\
            "roles":["test:viewer"],"authTime":"%s","createdAt":"%s","lastSeenAt":"%s","absoluteExpiresAt":"%s"}"""
                .formatted(now, now, now, now.plus(Duration.ofHours(8))),
            now.plus(Duration.ofMinutes(30)));
    return "__Host-fw_session=" + handle;
  }

  @Test
  void aFieldWorkerSubscribesWithItsTokenAndDPoP() throws Exception {
    TestNode.Answer a =
        n.call(
            "POST",
            "/push/subscriptions",
            TestNode.subscribeBody(List.of("test:field-worker:fwu_W1:jobs", "test:field-worker:fwu_W2:jobs"), List.of()),
            field(device));
    assertThat(a.status()).as(a.body()).isEqualTo(200);
    JsonNode m = a.json();
    assertThat(HttpTest.granted(m)).isEqualTo("test:field-worker:fwu_W1:jobs");
    assertThat(HttpTest.denials(m)).isEqualTo("test:field-worker:fwu_W2:jobs=TOPIC_FORBIDDEN");
    assertThat(m.path("expiresAt").asString()).as("the field token's expiry").isEqualTo(TestNode.BEGIN.plus(Duration.ofMinutes(10)).toString());
    String token = m.path("streamToken").asString();
    StreamTokens.Valid claims = (StreamTokens.Valid) n.pushes.tokens().verify(token, clock.instant());
    Subscription sub = claims.claims().subscription();
    assertThat(sub.client()).isEqualTo("acme");
    assertThat(sub.principal()).isEqualTo("fwu_W1");
    assertThat(sub.device()).isEqualTo("fwd_TEST");
    assertThat(sub.session()).isEqualTo("fws_TEST");
    Sse c = n.listen(token, null);
    c.greeting();
    n.publish(ACME, "test:field-worker:fwu_W1:jobs", "job.assigned", Map.of("jobId", "job_1"));
    assertThat(Sse.idOf(c.next())).isEqualTo(1);
    // the platform revokes the login family: the stream ends with auth-expired
    n.pushes.endStreams(Holder.of("", "", "fws_TEST"));
    assertThat(c.next()).isEqualTo("event: auth-expired\ndata: {}\n\n");
    assertThat(c.ends(Duration.ofSeconds(10))).isTrue();
  }

  @Test
  void aTicketBoundToTheDeviceKey() throws Exception {
    String ticket = n.pushes.ticketWith(Context.of(ACME), new Pushes.TicketOptions(device.jkt(), null), "test:order:{id}");
    String body = TestNode.subscribeBody(List.of("test:order:1"), List.of(ticket));
    TestNode.Answer ok = n.call("POST", "/push/subscriptions", body, field(device));
    assertThat(ok.status()).as("the device that holds the key: %s", ok.body()).isEqualTo(200);
    assertThat(HttpTest.granted(ok.json())).isEqualTo("test:order:1");
    TestNode.Answer another = n.call("POST", "/push/subscriptions", body, field(TestFieldDevice.create(clock)));
    assertThat(another.status()).as("another device: %s", another.body()).isEqualTo(403);
    assertThat(another.code()).isEqualTo("NO_TOPICS");
    assertThat(n.call("POST", "/push/subscriptions", body).status()).as("no credentials, no proof").isEqualTo(401);
  }

  @Test
  void aSessionAndABearerTokenThroughTheAuthModule() throws Exception {
    String cookie = sessionCookie();
    String body = TestNode.subscribeBody(List.of("test:order:1"), List.of());
    TestNode.Answer session = n.call("POST", "/push/subscriptions", body, "Cookie", cookie, "Sec-Fetch-Site", "same-origin");
    assertThat(session.status()).as(session.body()).isEqualTo(200);
    assertThat(HttpTest.granted(session.json())).isEqualTo("test:order:1");
    TestNode.Answer cross = n.call("POST", "/push/subscriptions", body, "Cookie", cookie, "Sec-Fetch-Site", "cross-site");
    assertThat(cross.status()).as("a cross-site subscribe with the session: %s", cross.body()).isEqualTo(403);
    assertThat(n.call("POST", "/push/subscriptions", body, "Authorization", "Bearer not-a-token").status()).as("a bad bearer token").isEqualTo(401);
    String ticket = n.pushes.ticket(Context.of(ACME), "test:order:{id}");
    String withTicket = TestNode.subscribeBody(List.of("test:order:1"), List.of(ticket));
    assertThat(n.call("POST", "/push/subscriptions", withTicket, "Authorization", "Bearer not-a-token").status())
        .as("a bad bearer token with a good ticket")
        .isEqualTo(401);
    assertThat(n.call("POST", "/push/subscriptions", withTicket).status()).as("a ticket alone").isEqualTo(200);
  }
}
