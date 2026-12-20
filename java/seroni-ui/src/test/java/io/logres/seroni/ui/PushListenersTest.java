package io.logres.seroni.ui;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.auth.CsrfGuard;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.App;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.push.Pushes;
import io.logres.seroni.ui.kit.Markup;
import io.logres.seroni.usecase.UseCases;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * The ticket route and the listener helper (server-rendered-ui contract section 21, rules 4 and 6):
 * the signed-in {@code Context}, the topics of this application only, the declared rules applied in
 * the service (the mint applies none), {@code 403 TOPIC_FORBIDDEN} naming no topic, the sessions'
 * guard and {@code no-store}. The checked mint and the API route are tested in {@code seroni-data}
 * ({@code PushTicketRoutesTest}), with the {@code rules} cases of {@code conformance/push/topics.json}.
 */
class PushListenersTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final AtomicInteger NEXT = new AtomicInteger();
  private static volatile PostgresFixture pg;

  private static synchronized PostgresFixture pg() {
    if (pg == null) {
      pg = PostgresFixture.start();
    }
    return pg;
  }

  @AfterAll
  static void stopPostgres() {
    PostgresFixture p = pg;
    if (p != null) {
      p.close();
    }
  }

  /** The tests' resolver: X-Client, X-Principal and X-Permissions (space-separated). */
  private static final io.logres.seroni.http.ContextResolver HEADERS =
      request -> {
        String client = request.header("X-Client");
        if (client == null || client.isEmpty()) {
          throw new HttpException(401, "UNAUTHENTICATED", "sign in");
        }
        Context c = Context.of(new ClientId(client));
        String principal = request.header("X-Principal");
        if (principal != null && !principal.isEmpty()) {
          c = c.withPrincipal(new PrincipalId(principal));
        }
        String permissions = request.header("X-Permissions");
        HashSet<String> held = new HashSet<>();
        if (permissions != null && !permissions.isBlank()) {
          held.addAll(List.of(permissions.trim().split("\\s+")));
        }
        return c.withPermissions(held);
      };

  private static final String GATEWAY = "https://platform.example.com/api";
  private static final String APP_ORIGIN = "https://orders.example.com";

  @TempDir Path dir;
  private Running<Pushes> app;
  private PushListeners listeners;
  private TestClient client;

  /** Starts the application with the rules every test uses; {@code gateway} null is no gateway. */
  private void start(String gateway, boolean withGuard) throws Exception {
    PostgresFixture p = pg();
    String name = "ui_push_" + NEXT.incrementAndGet();
    p.createDatabase(name);
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          default: main
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(p.jdbcUrl(name), p.username(), p.password()));
    // a key for this test, made now: never a literal in the repository
    byte[] seed = new byte[32];
    new SecureRandom().nextBytes(seed);
    Map<String, String> env = new LinkedHashMap<>();
    env.put("APP_ENV", "test");
    env.put("PUSH_TICKET_KEY", "test:" + Base64.getUrlEncoder().withoutPadding().encodeToString(seed));
    App fw =
        App.create(
            "orders",
            AppOptions.builder().configDirectory(dir).environment(env).instantSource(InstantSource.system()).shutdownHook(false).build());
    Databases.declare(fw);
    UseCases.declare(fw);
    Pushes.declare(fw);
    app =
        fw.start(
            b -> {
              Databases dbs = Databases.build(b);
              Database db = dbs.defaultInstance();
              return Pushes.builder(b, db)
                  .application(new ApplicationCode("orders"))
                  .topic("orders:order:{id}", "orders:order:view")
                  .topic("orders:user:{principal}")
                  .topic("orders:client:{client}:news", "orders:news:view")
                  .topic("orders:store:{id}:dock", "orders:dock:view", "orders:store:view")
                  .publicTopic("orders:announcements")
                  .build();
            });
    Views views = Views.builder(UiAssets.load()).pushGateway(gateway).build();
    listeners = PushListeners.builder(views, app.services()).build();
    Routes routes = new Routes("test");
    if (withGuard) {
      // the sessions' guard, which the framework applies to a cookie-authenticated unsafe request
      routes.use(
          (request, next) -> {
            CsrfGuard.forSessions(URI.create(APP_ORIGIN)).check(request);
            return next.handle(request);
          });
    }
    listeners.routes(routes);
    client = TestClient.of(routes, HEADERS);
  }

  @AfterEach
  void close() throws Exception {
    if (app != null) {
      app.close();
    }
  }

  private TestClient.Call post(String body, String client, String principal, String... permissions) {
    return this.client
        .post(listeners.ticketPath())
        .header("X-Client", client)
        .header("X-Principal", principal)
        .header("X-Permissions", String.join(" ", permissions))
        .header("Sec-Fetch-Site", "same-origin")
        .jsonBody(body);
  }

  private static String topics(String... topics) {
    StringBuilder b = new StringBuilder("{\"topics\":[");
    for (int i = 0; i < topics.length; i++) {
      b.append(i == 0 ? "" : ",").append('"').append(topics[i]).append('"');
    }
    return b.append("]}").toString();
  }

  private static JsonNode claims(String ticket) {
    String[] parts = ticket.split("\\.");
    assertThat(parts).hasSize(3);
    return JSON.readTree(new String(Base64.getUrlDecoder().decode(parts[1]), StandardCharsets.UTF_8));
  }

  // ---- the route ------------------------------------------------------------------------------

  @Test
  void aTicketForAllowedTopicsIsNoStoreAndCarriesTheRightClaims() throws Exception {
    start(GATEWAY, false);
    try (LogCapture log = LogCapture.start()) {
      TestResponse r =
          post(topics("orders:order:ord_1", "orders:user:usr_ann", "orders:client:acme:news", "orders:announcements"), "acme", "usr_ann", "orders:order:view", "orders:news:view")
              .send();
      assertThat(r.status()).isEqualTo(200);
      assertThat(r.header("Cache-Control")).isEqualTo("no-store");
      String ticket = r.tree().path("ticket").asString();
      assertThat(r.tree().propertyNames()).containsExactly("ticket");
      JsonNode claims = claims(ticket);
      assertThat(claims.path("client").asString()).isEqualTo("acme");
      assertThat(claims.path("sub").asString()).isEqualTo("usr_ann");
      assertThat(claims.path("topics")).hasSize(4);
      assertThat(claims.path("topics").get(0).asString()).isEqualTo("orders:order:ord_1");
      assertThat(claims.path("exp").asLong() - claims.path("iat").asLong()).isEqualTo(120);
      // the service does not log the ticket it mints
      assertThat(log.text()).doesNotContain(ticket);
    }
  }

  @Test
  void aRequestWithoutAContextIsUnauthorisedAndMintsNothing() throws Exception {
    start(GATEWAY, false);
    TestResponse r = client.post(listeners.ticketPath()).header("Sec-Fetch-Site", "same-origin").jsonBody(topics("orders:announcements")).send();
    assertThat(r.status()).isEqualTo(401);
    assertThat(r.body()).doesNotContain("ticket\":");
  }

  @Test
  void aTopicNoDeclaredRuleAllowsRefusesTheWholeRequestAndNamesNoTopic() throws Exception {
    start(GATEWAY, false);
    String secret = "orders:order:ord_secret";
    // alone: no permission
    TestResponse alone = post(topics(secret), "acme", "usr_ann").send();
    assertThat(alone.status()).isEqualTo(403);
    assertThat(alone.tree().path("error").asString()).isEqualTo("TOPIC_FORBIDDEN");
    assertThat(alone.body()).doesNotContain("ord_secret").doesNotContain("orders:order").doesNotContain("\"ticket\"");
    // among allowed ones: nothing is minted for the others either
    TestResponse among = post(topics("orders:announcements", secret, "orders:user:usr_ann"), "acme", "usr_ann").send();
    assertThat(among.status()).isEqualTo(403);
    assertThat(among.tree().path("error").asString()).isEqualTo("TOPIC_FORBIDDEN");
    assertThat(among.body()).doesNotContain("ord_secret").doesNotContain("\"ticket\"");
    // another principal's topic, another client's, a rule with two permissions of which one is held
    assertThat(post(topics("orders:user:usr_bob"), "acme", "usr_ann").send().status()).isEqualTo(403);
    assertThat(post(topics("orders:client:globex:news"), "acme", "usr_ann", "orders:news:view").send().status()).isEqualTo(403);
    assertThat(post(topics("orders:store:12:dock"), "acme", "usr_ann", "orders:dock:view").send().status()).isEqualTo(403);
    assertThat(post(topics("orders:store:12:dock"), "acme", "usr_ann", "orders:dock:view", "orders:store:view").send().status()).isEqualTo(200);
    // a topic that matches no declared pattern at all
    assertThat(post(topics("orders:undeclared:x"), "acme", "usr_ann", "orders:order:view").send().status()).isEqualTo(403);
  }

  @Test
  void whatIsNotATopicOfThisApplicationIsAValidationError() throws Exception {
    start(GATEWAY, false);
    List<String> many = new ArrayList<>();
    for (int i = 0; i < 101; i++) {
      many.add("orders:announcements");
    }
    String[] bad = {
      "{\"topics\":[\"fulfil:announcements\"]}", // another application's
      "{\"topics\":[\"orders:order:{id}\"]}", // a pattern
      "{\"topics\":[\"orders:*\"]}",
      "{\"topics\":[\"orders\"]}",
      "{\"topics\":[\"orders:\"]}",
      "{\"topics\":[\"ordersx:announcements\"]}",
      "{\"topics\":[\"Orders:announcements\"]}",
      "{\"topics\":[null]}",
      "{\"topics\":[1]}",
      "{\"topics\":[]}",
      "{\"topics\":null}",
      "{}",
      topics(many.toArray(String[]::new)),
      "{\"topics\":[\"orders:announcements\"],\"extra\":1}", // an unknown member
      "{\"topics\":\"orders:announcements\"}",
      "{\"topics\":[\"orders:announcements\"",
      "[]",
      "",
    };
    for (String body : bad) {
      TestResponse r = post(body, "acme", "usr_ann").send();
      assertThat(r.status()).as(body.length() > 80 ? "101 topics" : body).isEqualTo(400);
      assertThat(r.tree().path("error").asString()).isEqualTo("VALIDATION");
      assertThat(r.body()).doesNotContain("\"ticket\"");
    }
    // 100 is the most
    List<String> hundred = many.subList(0, 100);
    assertThat(post(topics(hundred.toArray(String[]::new)), "acme", "usr_ann").send().status()).isEqualTo(200);
    // the refusal repeats no topic of the caller's
    assertThat(post(topics("fulfil:secret-topic"), "acme", "usr_ann").send().body()).doesNotContain("secret-topic");
  }

  @Test
  void aBodyOverSixtyFourKibIsRefused() throws Exception {
    start(GATEWAY, false);
    // a valid request, padded with white space past the limit: only its size refuses it
    String small = topics("orders:announcements");
    assertThat(post(small + " ".repeat(60 * 1024), "acme", "usr_ann").send().status()).isEqualTo(200);
    TestResponse r = post(small + " ".repeat(70 * 1024), "acme", "usr_ann").send();
    assertThat(r.status()).isEqualTo(413);
    assertThat(r.body()).doesNotContain("\"ticket\"");
  }

  @Test
  void theSessionsGuardRefusesACrossOriginPostAndABodyThatIsNotJson() throws Exception {
    start(GATEWAY, true);
    String body = topics("orders:announcements");
    TestClient.Call base = post(body, "acme", "usr_ann");
    assertThat(base.send().status()).isEqualTo(200);
    TestResponse cross =
        client.post(listeners.ticketPath()).header("X-Client", "acme").header("X-Principal", "usr_ann").header("Sec-Fetch-Site", "cross-site").jsonBody(body).send();
    assertThat(cross.status()).isEqualTo(403);
    assertThat(cross.tree().path("error").asString()).isEqualTo("CROSS_ORIGIN_REQUEST");
    assertThat(cross.body()).doesNotContain("\"ticket\"");
    // a foreign Origin without Sec-Fetch-Site; the right Origin passes
    TestResponse foreign =
        client.post(listeners.ticketPath()).header("X-Client", "acme").header("X-Principal", "usr_ann").header("Origin", "https://evil.example.com").jsonBody(body).send();
    assertThat(foreign.status()).isEqualTo(403);
    assertThat(
            client.post(listeners.ticketPath()).header("X-Client", "acme").header("X-Principal", "usr_ann").header("Origin", APP_ORIGIN).jsonBody(body).send().status())
        .isEqualTo(200);
    // a body that is not JSON
    TestResponse form =
        client.post(listeners.ticketPath()).header("X-Client", "acme").header("X-Principal", "usr_ann").header("Sec-Fetch-Site", "same-origin")
            .header("Content-Type", "application/x-www-form-urlencoded").body("topics=orders:announcements").send();
    assertThat(form.status()).isEqualTo(415);
  }

  // ---- the listener helper ------------------------------------------------------------------

  @Test
  void theListenerFollowsTheModulesGatewayAndRendersNothingWithoutOne() throws Exception {
    start(GATEWAY, false);
    assertThat(listeners.enabled()).isTrue();
    assertThat(Markup.render(listeners.listener("board-live", "/orders", "orders:announcements", "orders:user:usr_ann")))
        .isEqualTo(
            "<fc-push id=\"board-live\" hidden data-gateway=\"" + GATEWAY + "\" data-topics=\"orders:announcements orders:user:usr_ann\""
                + " data-ticket-url=\"/ui/push/ticket\" data-event=\"fc-push\" data-refresh-url=\"/orders\""
                + " data-on:fc-push=\"@get(el.dataset.refreshUrl)\"></fc-push>");
    assertThat(Markup.render(listeners.listener("board-live", null, "orders:announcements"))).doesNotContain("data-refresh-url");
    close();
    start(null, false);
    assertThat(listeners.enabled()).isFalse();
    assertThat(Markup.render(listeners.listener("board-live", "/orders", "orders:announcements"))).isEmpty();
  }

  @Test
  void theTicketRouteHangsOffThePrefixOfTheApplication() throws Exception {
    start(GATEWAY, false);
    PushListeners moved = PushListeners.builder(Views.builder(UiAssets.load()).pushGateway(GATEWAY).build(), app.services()).prefix("/app/ui").build();
    assertThat(moved.ticketPath()).isEqualTo("/app/ui/push/ticket");
    Routes routes = new Routes("test");
    moved.routes(routes);
    TestClient c = TestClient.of(routes, HEADERS);
    assertThat(c.post("/app/ui/push/ticket").header("X-Client", "acme").header("X-Principal", "usr_ann").jsonBody(topics("orders:announcements")).send().status()).isEqualTo(200);
    assertThat(Markup.render(moved.listener("l", "/orders", "orders:announcements"))).contains("data-ticket-url=\"/app/ui/push/ticket\"");
  }
}
