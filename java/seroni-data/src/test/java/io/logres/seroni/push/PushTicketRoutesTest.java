package io.logres.seroni.push;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.http.ContextResolver;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.List;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

/**
 * The checked mint and the ticket route (push contract 6.4a): the tests every implementation
 * carries. The route is {@code POST /api/push/ticket}; the server-rendered UI's route calls the
 * same mint and has its own tests in {@code seroni-ui}.
 */
class PushTicketRoutesTest {

  static PostgresFixture pg;

  @TempDir Path dir;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stop() {
    pg.close();
  }

  @BeforeEach
  void clean() {
    pg.reset();
  }

  /** X-Client, X-Principal and X-Permissions (space separated) are the tests' session. */
  private static final ContextResolver HEADERS =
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

  private static String topics(String... topics) {
    StringBuilder b = new StringBuilder("{\"topics\":[");
    for (int i = 0; i < topics.length; i++) {
      b.append(i == 0 ? "" : ",").append('"').append(topics[i]).append('"');
    }
    return b.append("]}").toString();
  }

  private static TestClient.Call post(TestClient client, String path, String body, String principal, String... permissions) {
    return client
        .post(path)
        .header("X-Client", "acme")
        .header("X-Principal", principal)
        .header("X-Permissions", String.join(" ", permissions))
        .jsonBody(body);
  }

  private static JsonNode claims(String ticket) {
    String[] parts = ticket.split("\\.");
    assertThat(parts).hasSize(3);
    return PushVectorsTest.JSON.readTree(new String(Base64.getUrlDecoder().decode(parts[1]), StandardCharsets.UTF_8));
  }

  private PushApp start() throws Exception {
    return PushApp.start(pg, dir, PushApp.Config.defaults());
  }

  // ---- the checked mint ------------------------------------------------------------------------

  @Test
  void theCheckedMintIssuesOnlyWhenEveryTopicIsAllowed() throws Exception {
    try (PushApp n = start()) {
      Pushes pushes = n.pushes();
      Context ann = Context.of(PushApp.ACME).withPrincipal(new PrincipalId("usr_ann")).withPermissions(java.util.Set.of("test:order:view"));
      assertThat(pushes.checkedTicket(ann, List.of("test:order:1", "test:user:usr_ann", "test:public")))
          .isInstanceOf(Pushes.CheckedTicket.Issued.class);
      // one refused topic among allowed ones refuses all
      assertThat(pushes.checkedTicket(ann, List.of("test:public", "test:user:usr_bob"))).isInstanceOf(Pushes.CheckedTicket.Forbidden.class);
      assertThat(pushes.checkedTicket(ann, List.of("test:undeclared:1"))).isInstanceOf(Pushes.CheckedTicket.Forbidden.class);
      // not well-formed, a pattern, another application's, none
      for (List<String> bad :
          List.<List<String>>of(List.of("test:order:{id}"), List.of("test:*"), List.of("other:public"), List.of("testx:public"), List.of(), List.of("test:"))) {
        assertThat(pushes.checkedTicket(ann, bad)).as(bad.toString()).isInstanceOf(Pushes.CheckedTicket.InvalidTopics.class);
      }
      assertThat(pushes.checkedTicket(ann, java.util.Collections.singletonList(null))).isInstanceOf(Pushes.CheckedTicket.InvalidTopics.class);
      // the issued value does not print its ticket
      assertThat(pushes.checkedTicket(ann, List.of("test:public")).toString()).doesNotContain(".");
    }
  }

  // ---- the route ------------------------------------------------------------------------------

  @Test
  void theRouteAnswersTheTableOfSection64a() throws Exception {
    try (PushApp n = start();
        LogCapture log = LogCapture.start()) {
      Routes routes = new Routes("test");
      PushTicketRoutes.mount(routes, n.pushes());
      TestClient client = TestClient.of(routes, HEADERS);
      String path = "/api/push/ticket";

      // allowed topics: a ticket with the right claims, never stored
      TestResponse ok = post(client, path, topics("test:order:1", "test:user:usr_ann", "test:public"), "usr_ann", "test:order:view").send();
      assertThat(ok.status()).isEqualTo(200);
      assertThat(ok.header("Cache-Control")).isEqualTo("no-store");
      assertThat(ok.tree().propertyNames()).containsExactly("ticket");
      String ticket = ok.tree().path("ticket").asString();
      JsonNode claims = claims(ticket);
      assertThat(claims.path("client").asString()).isEqualTo("acme");
      assertThat(claims.path("sub").asString()).isEqualTo("usr_ann");
      assertThat(claims.path("topics")).hasSize(3);
      assertThat(claims.path("topics").get(0).asString()).isEqualTo("test:order:1");

      // no Context
      assertThat(client.post(path).jsonBody(topics("test:public")).send().status()).isEqualTo(401);

      // a topic no rule allows refuses all, names none
      TestResponse forbidden = post(client, path, topics("test:public", "test:order:ord_secret"), "usr_ann").send();
      assertThat(forbidden.status()).isEqualTo(403);
      assertThat(forbidden.tree().path("error").asString()).isEqualTo("TOPIC_FORBIDDEN");
      assertThat(forbidden.body()).doesNotContain("ord_secret").doesNotContain("test:").doesNotContain("\"ticket\"");
      assertThat(post(client, path, topics("test:user:usr_bob"), "usr_ann").send().status()).isEqualTo(403);

      // another application's topic, a pattern, a placeholder
      List<String> many = new ArrayList<>();
      for (int i = 0; i < 101; i++) {
        many.add("test:public");
      }
      String[] invalid = {
        "{\"topics\":[\"other:public\"]}", "{\"topics\":[\"test:order:{id}\"]}", "{\"topics\":[\"test:*\"]}", "{\"topics\":[null]}",
        "{\"topics\":[]}", "{\"topics\":null}", "{}", topics(many.toArray(String[]::new)), // 101
        "{\"topics\":[\"test:public\"],\"extra\":1}", "{\"topics\":\"test:public\"}", "{\"topics\":[\"test:public\"", "[]", "",
      };
      for (String body : invalid) {
        TestResponse r = post(client, path, body, "usr_ann").send();
        assertThat(r.status()).as(body.length() > 80 ? "101 topics" : body).isEqualTo(400);
        assertThat(r.tree().path("error").asString()).isEqualTo("VALIDATION");
        assertThat(r.body()).doesNotContain("\"ticket\"");
      }
      // 100 is the most
      assertThat(post(client, path, topics(many.subList(0, 100).toArray(String[]::new)), "usr_ann").send().status()).isEqualTo(200);

      // the log holds no ticket and no topic value
      assertThat(log.text()).doesNotContain(ticket).doesNotContain("ord_secret").doesNotContain("usr_bob");
    }
  }

  @Test
  void theRouteHangsOffTheServicesApiPrefix() throws Exception {
    try (PushApp n = start()) {
      Routes routes = new Routes("test");
      PushTicketRoutes.mount(routes, n.pushes(), "/v2/api");
      TestClient client = TestClient.of(routes, HEADERS);
      assertThat(post(client, "/v2/api/push/ticket", topics("test:public"), "usr_ann").send().status()).isEqualTo(200);
      assertThat(PushTicketRoutes.path("")).isEqualTo("/push/ticket");
    }
  }
}
