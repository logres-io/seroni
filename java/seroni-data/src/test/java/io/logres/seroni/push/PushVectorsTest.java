package io.logres.seroni.push;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.conformance.Conformance;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.usecase.InvalidPushException;
import io.logres.seroni.usecase.Push;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * The vectors a service runs (push contract section 18, item 9): the topics, types, data and rule
 * declarations of {@code topics.json}, the JWKS of {@code tickets.json} and the tickets of {@code
 * mint.json}. The host's vectors (stream bytes, replay, ticket verification) are run by Go. The
 * {@code PUSH} row is {@code conformance/outbox/outbox-push.json}, run by {@code
 * OutboxConformanceTest}.
 */
class PushVectorsTest {

  static final JsonMapper JSON = JsonMapper.builder().build();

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

  static JsonNode vector(String name) {
    return JSON.readTree(Conformance.file("push/" + name));
  }

  static String code(Throwable t) {
    return t instanceof InvalidPushException e ? e.reason() : "";
  }

  static List<String> strings(JsonNode array) {
    List<String> out = new ArrayList<>();
    array.forEach(x -> out.add(x.asString()));
    return out;
  }

  private static void expect(String text, JsonNode c, Throwable t) {
    if (c.path("accepted").asBoolean()) {
      assertThat(t).as(text).isNull();
    } else {
      assertThat(code(t)).as(text).isEqualTo(c.path("code").asString());
    }
  }

  // ---- topics.json ---------------------------------------------------------------------------

  @Test
  void topicsTypesDataAndRuleDeclarations() {
    JsonNode v = vector("topics.json");
    for (JsonNode c : v.path("topics")) {
      String text = c.has("topic") ? c.path("topic").asString() : "fulfil:" + "x".repeat(c.path("topicOfLength").asInt() - "fulfil:".length());
      expect(text, c, catchThrowable(() -> Push.checkTopic(text)));
    }
    for (JsonNode c : v.path("types")) {
      String text = c.has("type") ? c.path("type").asString() : "a".repeat(c.path("typeOfLength").asInt());
      expect(text, c, catchThrowable(() -> Push.checkType(text)));
    }
    for (JsonNode c : v.path("data")) {
      String json = c.has("json") ? c.path("json").asString() : "{\"s\":\"" + "a".repeat(c.path("stringOfLength").asInt()) + "\"}";
      int max = c.path("maxBytes").asInt();
      String[] stored = new String[1];
      Throwable t = catchThrowable(() -> stored[0] = Push.compact(json, max));
      if (c.has("code")) {
        assertThat(code(t)).as(json).isEqualTo(c.path("code").asString());
      } else {
        assertThat(t).as(json).isNull();
        if (c.has("stored")) {
          assertThat(stored[0]).isEqualTo(c.path("stored").asString());
        }
      }
    }
    for (JsonNode c : v.path("patterns")) {
      String pattern = c.path("pattern").asString();
      Throwable t =
          catchThrowable(
              () -> {
                if (c.path("public").asBoolean(false)) {
                  Rule.open(pattern);
                } else {
                  Rule.of(pattern, strings(c.path("requires")).toArray(String[]::new));
                }
              });
      assertThat(t != null).as("%s refused: %s", pattern, t).isEqualTo(c.path("refused").asBoolean());
    }
  }

  // ---- tickets.json: the JWKS ----------------------------------------------------------------

  @Test
  void theJwksOfTheTicketKeys() {
    JsonNode v = vector("tickets.json");
    JsonNode keys = v.path("keys");
    TicketKeys set =
        TicketKeys.parse(
            keys.path("current").path("kid").asString() + ":" + keys.path("current").path("seed").asString() + "," + keys.path("previous").path("kid").asString() + ":" + keys.path("previous").path("seed").asString());
    assertThat(JSON.readTree(set.jwks())).isEqualTo(v.path("jwks"));
  }

  // ---- mint.json -----------------------------------------------------------------------------

  @Test
  void theTicketsAServiceMintsAreTheVectorsByteForByte() throws Exception {
    JsonNode v = vector("mint.json");
    JsonNode key = v.path("keys").path("current");
    String application = v.path("application").asString();
    assertThat(Instant.ofEpochSecond(v.path("now").asLong())).isEqualTo(PushApp.NOW);
    PushApp.Config config =
        new PushApp.Config(
            java.util.Map.of("PUSH_TICKET_KEY", key.path("kid").asString() + ":" + key.path("seed").asString()), b -> {}, application);
    try (PushApp n = PushApp.start(pg, dir, config)) {
      for (JsonNode c : v.path("cases")) {
        String name = c.path("name").asString();
        List<String> topics = new ArrayList<>();
        if (c.path("topics").isArray()) {
          topics.addAll(strings(c.path("topics")));
        } else {
          for (int i = 0; i <= 100; i++) {
            topics.add("fulfil:order:o" + i);
          }
        }
        Context context = Context.of(new ClientId(c.path("client").asString()));
        if (!c.path("principal").isNull()) {
          context = context.withPrincipal(new PrincipalId(c.path("principal").asString()));
        }
        Pushes.TicketOptions options =
            new Pushes.TicketOptions(
                c.path("proofKey").isNull() ? "" : c.path("proofKey").asString(),
                c.path("streamExpiry").isNull() ? null : Instant.ofEpochSecond(c.path("streamExpiry").asLong()));
        Context cx = context;
        JsonNode expect = c.path("expect");
        if (expect.path("refused").asBoolean()) {
          assertThat(catchThrowable(() -> n.pushes().ticketWith(cx, options, topics.toArray(String[]::new))))
              .as(name)
              .isInstanceOf(IllegalArgumentException.class);
          continue;
        }
        String token = n.pushes().ticketWith(cx, options, topics.toArray(String[]::new));
        assertThat(token).as(name).isEqualTo(expect.path("token").asString());
        String[] parts = token.split("\\.");
        assertThat(new String(Base64.getUrlDecoder().decode(parts[0]), StandardCharsets.UTF_8)).as(name + ": header").isEqualTo(expect.path("header").asString());
        assertThat(new String(Base64.getUrlDecoder().decode(parts[1]), StandardCharsets.UTF_8)).as(name + ": payload").isEqualTo(expect.path("payload").asString());
      }
    }
  }

  @Test
  void aTicketOfAServiceWithTwoKeysIsSignedWithTheFirst() throws Exception {
    try (PushApp n = PushApp.start(pg, dir, PushApp.Config.defaults())) {
      String ticket = n.pushes().ticket(Context.of(PushApp.ACME), "test:order:{id}");
      String header = new String(Base64.getUrlDecoder().decode(ticket.split("\\.")[0]), StandardCharsets.UTF_8);
      assertThat(header).isEqualTo("{\"alg\":\"EdDSA\",\"kid\":\"test-2026-a\"}");
      assertThat(JSON.readTree(n.pushes().jwks()).path("keys")).hasSize(2);
    }
  }
}
