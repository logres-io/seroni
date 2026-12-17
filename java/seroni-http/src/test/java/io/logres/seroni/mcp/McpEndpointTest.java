package io.logres.seroni.mcp;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.core.App;
import io.logres.seroni.core.LogCapture;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.ratelimit.KeyResolvers;
import io.logres.seroni.http.ratelimit.MemoryRateLimiter;
import io.logres.seroni.http.ratelimit.RateLimit;
import io.logres.seroni.http.ratelimit.RateLimitPolicy;
import io.logres.seroni.metrics.PrometheusText;
import io.logres.seroni.pipeline.Middleware;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.CollectingExporter;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.SpanData;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

/** The endpoint on a real server: listing, calling, signing in, the protocol, start-up. */
class McpEndpointTest {

  private static final String CHALLENGE =
      "resource_metadata=\"https://things.example.com/.well-known/oauth-protected-resource/mcp\"";

  @TempDir Path dir;

  private Rig start(Rig.Options o) {
    return Rig.start(dir, o);
  }

  private Rig start() {
    return start(new Rig.Options());
  }

  private static Middleware<Request, Response> limit(String name, int limit, int burst) {
    return RateLimit.by(
            MemoryRateLimiter.create(name, new RateLimitPolicy(limit, Duration.ofHours(1), burst)),
            KeyResolvers.principal())
        .build();
  }

  private String problems(Rig.Options o) {
    StartupException e = (StartupException) catchStartup(o);
    return e.problems().stream().map(Problem::toString).collect(Collectors.joining("\n"));
  }

  private Throwable catchStartup(Rig.Options o) {
    try (Rig r = start(o)) {
      throw new AssertionError("started: " + r);
    } catch (StartupException e) {
      return e;
    }
  }

  // ---- listing --------------------------------------------------------------------------------

  @Test
  void toolsAreListedInOrderForTheCallersPermissions() {
    try (Rig r = start()) {
      assertThat(Rig.toolNames(r.old("all", "tools/list", "").result()))
          .containsExactly("list_things", "get_thing", "create_thing", "delete_thing", "big_thing");
      assertThat(Rig.toolNames(r.old("reader", "tools/list", "").result()))
          .containsExactly("list_things", "get_thing", "big_thing");
      Rig.Answer a = r.old("all", "tools/list", "{\"cursor\":\"\"}");
      assertThat(a.status()).isEqualTo(200);
      assertThat(a.errorCode()).isEqualTo(-32602);
      assertThat(a.json().path("error").path("message").asString()).isEqualTo("Invalid cursor");
    }
  }

  @Test
  void aToolIsDescribedFromTheOperation() {
    try (Rig r = start()) {
      JsonNode tools = r.old("all", "tools/list", "").result().path("tools");
      assertThat(tools.size()).isEqualTo(5);
      String list = JsonOut.compact(tools.get(0));
      assertThat(list)
          .isEqualTo(
              "{\"name\":\"list_things\",\"title\":\"List things\",\"description\":\"List the client's things, optionally by status and label.\","
                  + "\"inputSchema\":{\"type\":\"object\",\"properties\":{"
                  + "\"status\":{\"type\":\"string\",\"enum\":[\"OPEN\",\"CLOSED\"]},"
                  + "\"limit\":{\"type\":\"integer\",\"format\":\"int32\",\"default\":50},"
                  + "\"label\":{\"type\":\"array\",\"items\":{\"type\":\"string\"}}},"
                  + "\"additionalProperties\":false},"
                  + "\"outputSchema\":{\"type\":\"object\",\"properties\":{\"items\":{\"type\":\"array\",\"items\":{\"$ref\":\"#/$defs/Thing\"}}},\"required\":[\"items\"],\"additionalProperties\":false,"
                  + "\"$defs\":{\"Tag\":{\"type\":\"object\",\"properties\":{\"label\":{\"type\":\"string\"}},\"required\":[\"label\"],\"additionalProperties\":false},"
                  + "\"Thing\":{\"type\":\"object\",\"properties\":{\"id\":{\"type\":\"string\"},\"name\":{\"type\":\"string\"},\"tags\":{\"type\":\"array\",\"items\":{\"$ref\":\"#/$defs/Tag\"}}},\"required\":[\"id\",\"name\",\"tags\"],\"additionalProperties\":false}}},"
                  + "\"annotations\":{\"readOnlyHint\":true,\"destructiveHint\":false,\"idempotentHint\":true,\"openWorldHint\":false}}");
      String create = JsonOut.compact(tools.get(2));
      assertThat(create)
          .startsWith(
              "{\"name\":\"create_thing\",\"title\":\"Create a thing\",\"description\":\"Create a thing with a name.\","
                  + "\"inputSchema\":{\"type\":\"object\",\"properties\":{\"body\":{\"$ref\":\"#/$defs/CreateBody\"}},\"required\":[\"body\"],\"additionalProperties\":false,"
                  + "\"$defs\":{\"CreateBody\":")
          .contains("\"maxLength\":50")
          .endsWith(
              "\"annotations\":{\"readOnlyHint\":false,\"destructiveHint\":false,\"idempotentHint\":false,\"openWorldHint\":false}}");
      String delete = JsonOut.compact(tools.get(3));
      assertThat(delete)
          .contains(
              "\"inputSchema\":{\"type\":\"object\",\"properties\":{\"thingId\":{\"type\":\"string\"}},\"required\":[\"thingId\"],\"additionalProperties\":false}")
          .doesNotContain("outputSchema")
          .endsWith(
              "\"annotations\":{\"readOnlyHint\":false,\"destructiveHint\":true,\"idempotentHint\":true,\"openWorldHint\":false}}");
    }
  }

  @Test
  void theToolsCommandPrintsWhatACallerWithEveryPermissionIsListed() throws Exception {
    Path out = dir.resolve("out/mcp-tools.json");
    var launch =
        Rig.declare(dir, new Rig.Options().env("MCP_ENABLED", "false"), new CollectingExporter())
            .launchAction(
                new String[] {"mcp-tools", "--out", out.toString()},
                boot -> {
                  throw new IllegalStateException("must not boot");
                });
    assertThat(launch).isEqualTo(new App.LaunchResult.Ran<>(0));
    String printed = Files.readString(out, StandardCharsets.UTF_8);
    assertThat(printed).startsWith("{\n\t\"tools\": [\n").endsWith("}\n");
    JsonNode tools = Rig.JSON.readTree(printed).path("tools");
    try (Rig r = start()) {
      JsonNode listed = r.old("all", "tools/list", "").result().path("tools");
      assertThat(tools.size()).isEqualTo(5);
      assertThat(JsonOut.compact(tools)).isEqualTo(JsonOut.compact(listed));
    }
    assertThat(McpTesting.toolsDocument(Rig.declare(dir, new Rig.Options(), new CollectingExporter())))
        .isEqualTo(printed);
  }

  // ---- calling --------------------------------------------------------------------------------

  @Test
  void aToolCallRunsTheOperationAsTheCaller() {
    try (Rig r = start()) {
      Rig.Answer a =
          r.send(
              "POST",
              "/mcp",
              "reader",
              "{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"tools/call\",\"params\":{\"name\":\"get_thing\",\"arguments\":{\"thingId\":\"th 1/x\"}}}",
              "X-Correlation-Id",
              "corr-42");
      JsonNode res = a.result();
      String want = "{\"id\":\"th 1/x\",\"name\":\"A thing\",\"tags\":[{\"label\":\"blue\"}]}";
      assertThat(Rig.text(res, 0)).isEqualTo(want);
      assertThat(JsonOut.compact(res.get("structuredContent"))).isEqualTo(want);
      assertThat(res.has("isError")).isFalse();
      assertThat(a.json().get("id").asInt()).isEqualTo(7);
      Things.Seen saw = r.handlers.saw();
      assertThat(saw).isEqualTo(new Things.Seen("agent-reader", "corr-42", "", "Bearer reader"));
    }
  }

  @Test
  void queryArgumentsBecomeTheQuery() {
    try (Rig r = start()) {
      JsonNode res = r.call("reader", "list_things", "{\"limit\":1,\"label\":[\"a b\",\"c&d\"],\"status\":\"OPEN\"}");
      assertThat(Rig.text(res, 0)).isEqualTo("{\"items\":[{\"id\":\"th_1\",\"name\":\"a b+c&d\",\"tags\":[]}]}");
      assertThat(r.handlers.saw().query()).isEqualTo("label=a+b&label=c%26d&limit=1&status=OPEN");
      // the default applies when the argument is absent, and no arguments at all is an empty object
      res = r.old("reader", "tools/call", "{\"name\":\"list_things\"}").result();
      assertThat(Rig.text(res, 0)).contains("\"th_2\"");
    }
  }

  @Test
  void aWritingToolSendsItsBody() {
    try (Rig r = start()) {
      JsonNode res = r.call("all", "create_thing", "{\"body\":{\"name\":\"Lamp\",\"tags\":[{\"label\":\"new\"}]}}");
      assertThat(Rig.text(res, 0)).isEqualTo("{\"id\":\"th_new\",\"name\":\"Lamp\",\"tags\":[{\"label\":\"new\"}]}");
      res = r.call("all", "delete_thing", "{\"thingId\":\"th_1\"}");
      assertThat(Rig.text(res, 0)).isEqualTo("Done. The operation returned no content.");
      assertThat(res.has("structuredContent")).isFalse();
    }
  }

  // ---- failures -------------------------------------------------------------------------------

  @Test
  void theOperationsRefusalIsAToolErrorWithItsEnvelope() {
    String invalid = "{\"error\":\"VALIDATION\",\"message\":\"request is invalid\",\"details\":";
    String[][] cases = {
      {"get_thing", "{\"thingId\":\"missing\"}", "{\"error\":\"NOT_FOUND\",\"message\":\"there is no such thing\"}"},
      {"create_thing", "{\"body\":{\"name\":\" \",\"tags\":[]}}", invalid + "{\"name\":\"NOT_BLANK: must not be blank\"}}"},
      {"list_things", "{\"limit\":\"many\"}", invalid + "{\"limit\":\"INVALID: must be an integer\"}}"},
      {"list_things", "{\"status\":\"LOST\"}", invalid + "{\"status\":\"INVALID: must be one of: OPEN, CLOSED\"}}"},
      // what the adapter refuses itself, in the same form
      {"create_thing", "{}", invalid + "{\"body\":\"REQUIRED: is required\"}}"},
      {"get_thing", "{}", invalid + "{\"thingId\":\"REQUIRED: is required\"}}"},
      {"get_thing", "{\"thingId\":{\"a\":1}}", invalid + "{\"thingId\":\"INVALID: must be a string, a number or a boolean\"}}"},
      {
        "get_thing",
        "{\"thingId\":\"x\",\"extra\":1,\"body\":{}}",
        invalid + "{\"body\":\"UNKNOWN: the tool takes no such argument\",\"extra\":\"UNKNOWN: the tool takes no such argument\"}}"
      },
      {"list_things", "{\"label\":[[\"a\"]]}", invalid + "{\"label\":\"INVALID: must be a list of strings, numbers or booleans\"}}"},
    };
    try (Rig r = start()) {
      for (String[] c : cases) {
        JsonNode res = r.call("all", c[0], c[1]);
        assertThat(res.path("isError").asBoolean()).as(c[0] + " " + c[1]).isTrue();
        assertThat(res.has("structuredContent")).as(c[0] + " " + c[1]).isFalse();
        assertThat(Rig.text(res, 0)).as(c[0] + " " + c[1]).isEqualTo(c[2]);
      }
      // a property the body does not have is refused by the route, as over HTTP
      JsonNode res = r.call("all", "create_thing", "{\"body\":{\"name\":\"x\",\"tags\":[],\"colour\":\"red\"}}");
      assertThat(res.path("isError").asBoolean()).isTrue();
      assertThat(Rig.text(res, 0)).startsWith(invalid).contains("colour");
    }
  }

  @Test
  void anInternalFailureSaysNothingOfItsCauseAndIsLoggedOnce() {
    try (LogCapture log = LogCapture.start();
        Rig r = start()) {
      JsonNode res = r.call("reader", "get_thing", "{\"thingId\":\"broken\"}");
      assertThat(res.path("isError").asBoolean()).isTrue();
      assertThat(Rig.text(res, 0)).isEqualTo("{\"error\":\"INTERNAL\",\"message\":\"internal error\"}");
      String text = log.text();
      // one ERROR line, the route's own, as for an HTTP request (its stack trace follows it)
      assertThat(log.lines(" ERROR ", "secret detail")).as(text).hasSize(1);
      List<String> lines = log.lines("tool call");
      assertThat(lines).hasSize(1);
      assertThat(lines.getFirst())
          .contains("tool=get_thing", "operation=getThing", "status=500", "error_code=INTERNAL", "took_ms=");
      assertThat(text).doesNotContain("broken");
    }
  }

  @Test
  void aResultOverTheLimitIsNotReturned() {
    try (Rig r = start(new Rig.Options().big(5000).env("MCP_MAX_RESULT_BYTES", "2048"))) {
      JsonNode res = r.call("reader", "big_thing", "{}");
      assertThat(res.path("isError").asBoolean()).isTrue();
      assertThat(Rig.text(res, 0))
          .startsWith(
              "{\"error\":\"RESULT_TOO_LARGE\",\"message\":\"the result is larger than 2048 bytes and was not returned");
    }
  }

  @Test
  void theOperationsOwnLimitAppliesAndSaysWhenToRetry() {
    try (Rig r = start(new Rig.Options().listLimit(limit("list", 1, 1)))) {
      assertThat(r.call("reader", "list_things", "{}").has("isError")).isFalse();
      JsonNode res = r.call("reader", "list_things", "{}");
      assertThat(res.path("isError").asBoolean()).isTrue();
      assertThat(Rig.text(res, 0)).startsWith("{\"error\":\"RATE_LIMITED\"");
      assertThat(Rig.text(res, 1)).startsWith("Retry after ").endsWith(" seconds.");
    }
  }

  // ---- signing in -----------------------------------------------------------------------------

  @Test
  void onlyABearerTokenOpensTheEndpoint() {
    String list = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}";
    try (Rig r = start()) {
      Map<String, Rig.Answer> answers =
          Map.of(
              "no credentials", r.send("POST", "/mcp", null, list),
              "a cookie", r.send("POST", "/mcp", null, list, "Cookie", "session=abc"),
              "basic", r.send("POST", "/mcp", null, list, "Authorization", "Basic YTpi"),
              "a bad token", r.send("POST", "/mcp", "stolen", list));
      answers.forEach(
          (name, a) -> {
            assertThat(a.status()).as(name).isEqualTo(401);
            assertThat(a.header("WWW-Authenticate")).as(name).isEqualTo("Bearer " + CHALLENGE);
            assertThat(a.body()).as(name).contains("UNAUTHENTICATED");
          });
    }
  }

  @Test
  void permissionsAreTheScopes() {
    try (Rig r = start()) {
      Rig.Answer a = r.old("nodoor", "tools/list", "");
      assertThat(a.status()).isEqualTo(403);
      assertThat(a.header("WWW-Authenticate"))
          .isEqualTo("Bearer error=\"insufficient_scope\", scope=\"things:admin:mcp:call\", " + CHALLENGE);
      a = r.old("reader", "tools/call", "{\"name\":\"create_thing\",\"arguments\":{\"body\":{\"name\":\"x\",\"tags\":[]}}}");
      assertThat(a.status()).isEqualTo(403);
      assertThat(a.header("WWW-Authenticate"))
          .isEqualTo("Bearer error=\"insufficient_scope\", scope=\"things:thing:manage\", " + CHALLENGE);
      assertThat(r.handlers.saw()).isNull();
    }
  }

  @Test
  void theProtectedResourceMetadata() {
    String want =
        "{\"resource\":\"https://things.example.com/mcp\",\"authorization_servers\":[\"https://platform.example.com\"],"
            + "\"scopes_supported\":[\"things:admin:mcp:call\",\"things:thing:read\",\"things:thing:manage\"],\"bearer_methods_supported\":[\"header\"],\"resource_name\":\"things\"}";
    try (Rig r = start()) {
      for (String path : List.of("/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource")) {
        Rig.Answer a = r.send("GET", path, null, "");
        assertThat(a.status()).as(path).isEqualTo(200);
        assertThat(a.body()).as(path).isEqualTo(want);
      }
    }
  }

  @Test
  void aRequestWithAnOriginIsRefusedUnlessItIsAllowed() {
    String ping = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}";
    try (Rig r = start(new Rig.Options().env("MCP_ALLOWED_ORIGINS", "https://agent.example.com"))) {
      Rig.Answer a = r.send("POST", "/mcp", "all", ping, "Origin", "https://evil.example.com");
      assertThat(a.status()).isEqualTo(403);
      assertThat(a.body()).contains("ORIGIN_NOT_ALLOWED");
      assertThat(r.send("POST", "/mcp", "all", ping, "Origin", "https://agent.example.com").status()).isEqualTo(200);
      // the guard acts on the endpoint only
      assertThat(r.send("GET", "/api/things", "reader", "", "Origin", "https://evil.example.com").status())
          .isEqualTo(200);
    }
  }

  @Test
  void theEndpointsLimitRefusesWith429() {
    try (Rig r = start(new Rig.Options().limit(limit("mcp", 2, 2)))) {
      for (int i = 0; i < 2; i++) {
        assertThat(r.old("reader", "ping", "").status()).isEqualTo(200);
      }
      Rig.Answer a = r.old("reader", "ping", "");
      assertThat(a.status()).isEqualTo(429);
      assertThat(a.header("Retry-After")).isNotBlank();
      assertThat(a.body()).contains("RATE_LIMITED");
      assertThat(r.old("all", "ping", "").status()).as("another principal has its own budget").isEqualTo(200);
    }
  }

  // ---- the protocol ---------------------------------------------------------------------------

  @Test
  void theOlderRevisionsOpenWithInitialize() {
    try (Rig r = start()) {
      Rig.Answer a =
          r.old("reader", "initialize", "{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{},\"clientInfo\":{\"name\":\"t\",\"version\":\"1\"}}");
      assertThat(a.status()).isEqualTo(200);
      assertThat(a.body())
          .isEqualTo(
              "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"things\",\"version\":\"1.2.3\"},\"instructions\":\"Things is a list of things.\"}}");
      assertThat(a.header("Mcp-Session-Id")).isNull();
      assertThat(a.header("Content-Type")).isEqualTo("application/json");
      assertThat(r.old("reader", "initialize", "{\"protocolVersion\":\"2024-11-05\"}").result().path("protocolVersion").asString())
          .isEqualTo("2025-11-25");
      a = r.send("POST", "/mcp", "reader", "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}");
      assertThat(a.status()).isEqualTo(202);
      assertThat(a.body()).isEmpty();
      assertThat(r.old("reader", "ping", "").body()).isEqualTo("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}");
      a = r.old("reader", "resources/list", "");
      assertThat(a.status()).isEqualTo(200);
      assertThat(a.errorCode()).isEqualTo(-32601);
      assertThat(
              r.send("POST", "/mcp", "reader", "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}", "Mcp-Protocol-Version", "1999-01-01")
                  .status())
          .isEqualTo(400);
      assertThat(r.send("POST", "/mcp", "reader", "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}").status()).isEqualTo(202);
      JsonNode res = r.old("reader", "tools/list", "").result();
      assertThat(res.has("resultType") || res.has("_meta") || res.has("ttlMs")).isFalse();
    }
  }

  @Test
  void theStatelessRevision() {
    try (Rig r = start()) {
      Rig.Answer a = r.modern("reader", "server/discover", "", "");
      assertThat(a.status()).isEqualTo(200);
      assertThat(a.body())
          .isEqualTo(
              "{\"jsonrpc\":\"2.0\",\"id\":\"a\",\"result\":{\"resultType\":\"complete\",\"supportedVersions\":[\"2026-07-28\",\"2025-11-25\",\"2025-06-18\",\"2025-03-26\"],"
                  + "\"capabilities\":{\"tools\":{}},\"instructions\":\"Things is a list of things.\",\"ttlMs\":300000,\"cacheScope\":\"public\","
                  + "\"_meta\":{\"io.modelcontextprotocol/serverInfo\":{\"name\":\"things\",\"version\":\"1.2.3\"}}}}");
      JsonNode list = r.modern("reader", "tools/list", "", "").result();
      assertThat(list.path("resultType").asString()).isEqualTo("complete");
      assertThat(list.path("cacheScope").asString()).isEqualTo("private");
      assertThat(list.path("ttlMs").asInt()).isEqualTo(300000);
      assertThat(Rig.toolNames(list)).hasSize(3);
      JsonNode res =
          r.modern("reader", "tools/call", "get_thing", "\"name\":\"get_thing\",\"arguments\":{\"thingId\":\"th_9\"}").result();
      assertThat(res.path("resultType").asString()).isEqualTo("complete");
      assertThat(Rig.text(res, 0)).contains("\"th_9\"");
      // the tool's name may be mirrored in the Base64 form
      res =
          r.send(
                  "POST",
                  "/mcp",
                  "reader",
                  "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"get_thing\",\"arguments\":{\"thingId\":\"th_9\"},\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2026-07-28\",\"io.modelcontextprotocol/clientCapabilities\":{}}}}",
                  "Mcp-Protocol-Version",
                  "2026-07-28",
                  "Mcp-Method",
                  "tools/call",
                  "Mcp-Name",
                  "=?base64?Z2V0X3RoaW5n?=")
              .result();
      assertThat(res.path("resultType").asString()).isEqualTo("complete");
    }
  }

  private record HeaderCase(String name, String body, String[] headers, int status, int code) {}

  private static String body(String method, String params) {
    return "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"" + method + "\",\"params\":{" + params + "}}";
  }

  @Test
  void theStatelessRevisionsHeaderRules() {
    String meta =
        "\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2026-07-28\",\"io.modelcontextprotocol/clientCapabilities\":{}}";
    String later =
        "\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2030-01-01\",\"io.modelcontextprotocol/clientCapabilities\":{}}";
    List<HeaderCase> cases =
        List.of(
            new HeaderCase("no version header", body("tools/list", meta), new String[] {"Mcp-Method", "tools/list"}, 400, -32020),
            new HeaderCase(
                "another version in the header",
                body("tools/list", meta),
                new String[] {"Mcp-Protocol-Version", "2025-11-25", "Mcp-Method", "tools/list"},
                400,
                -32020),
            new HeaderCase(
                "no method header", body("tools/list", meta), new String[] {"Mcp-Protocol-Version", "2026-07-28"}, 400, -32020),
            new HeaderCase(
                "another method in the header",
                body("tools/list", meta),
                new String[] {"Mcp-Protocol-Version", "2026-07-28", "Mcp-Method", "tools/call"},
                400,
                -32020),
            new HeaderCase(
                "another tool in the header",
                body("tools/call", "\"name\":\"get_thing\"," + meta),
                new String[] {"Mcp-Protocol-Version", "2026-07-28", "Mcp-Method", "tools/call", "Mcp-Name", "delete_thing"},
                400,
                -32020),
            new HeaderCase(
                "a version not served",
                body("tools/list", later),
                new String[] {"Mcp-Protocol-Version", "2030-01-01", "Mcp-Method", "tools/list"},
                400,
                -32022),
            new HeaderCase(
                "no client capabilities",
                body("tools/list", "\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2026-07-28\"}"),
                new String[] {"Mcp-Protocol-Version", "2026-07-28", "Mcp-Method", "tools/list"},
                400,
                -32602),
            new HeaderCase(
                "an unknown method",
                body("resources/list", meta),
                new String[] {"Mcp-Protocol-Version", "2026-07-28", "Mcp-Method", "resources/list"},
                404,
                -32601),
            new HeaderCase(
                "ping, which the revision removed",
                body("ping", meta),
                new String[] {"Mcp-Protocol-Version", "2026-07-28", "Mcp-Method", "ping"},
                404,
                -32601));
    try (Rig r = start()) {
      for (HeaderCase c : cases) {
        Rig.Answer a = r.send("POST", "/mcp", "reader", c.body(), c.headers());
        assertThat(a.status()).as(c.name() + ": " + a.body()).isEqualTo(c.status());
        assertThat(a.errorCode()).as(c.name() + ": " + a.body()).isEqualTo(c.code());
      }
      Rig.Answer a =
          r.send("POST", "/mcp", "reader", body("tools/list", later), "Mcp-Protocol-Version", "2030-01-01", "Mcp-Method", "tools/list");
      assertThat(a.body())
          .contains("\"data\":{\"supported\":[\"2026-07-28\",\"2025-11-25\",\"2025-06-18\",\"2025-03-26\"],\"requested\":\"2030-01-01\"}");
      assertThat(r.send("POST", "/mcp", "reader", "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}", "Mcp-Protocol-Version", "2026-07-28").status())
          .isEqualTo(400);
    }
  }

  @Test
  void malformedMessages() {
    Object[][] cases = {
      {"not JSON", "{\"jsonrpc\":", 400, -32700},
      {"a batch", "[{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}]", 400, -32600},
      {"not version 2.0", "{\"jsonrpc\":\"1.0\",\"id\":1,\"method\":\"ping\"}", 400, -32600},
      {"an object as id", "{\"jsonrpc\":\"2.0\",\"id\":{},\"method\":\"ping\"}", 400, -32600},
      {"neither a method nor a result", "{\"jsonrpc\":\"2.0\",\"id\":1}", 400, -32600},
      {"an unknown tool", "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"drop_everything\"}}", 200, -32602},
      {"a call without a name", "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{}}", 200, -32602},
      {
        "arguments that are not an object",
        "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"get_thing\",\"arguments\":[1]}}",
        200,
        -32602
      },
      {"params that are not an object", "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\",\"params\":[1]}", 200, -32602},
    };
    try (Rig r = start()) {
      for (Object[] c : cases) {
        Rig.Answer a = r.send("POST", "/mcp", "all", (String) c[1]);
        assertThat(a.status()).as(c[0] + ": " + a.body()).isEqualTo(c[2]);
        assertThat(a.errorCode()).as(c[0] + ": " + a.body()).isEqualTo(c[3]);
      }
      assertThat(
              r.send("POST", "/mcp", "all", "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"drop_everything\"}}")
                  .body())
          .contains("Unknown tool: drop_everything");
      for (String method : List.of("GET", "DELETE")) {
        Rig.Answer a = r.send(method, "/mcp", "all", "");
        assertThat(a.status()).as(method).isEqualTo(405);
        assertThat(a.header("Allow")).as(method).isNotBlank();
      }
    }
  }

  // ---- tracing and metrics --------------------------------------------------------------------

  private static @Nullable String attr(SpanData s, String key) {
    Attr a = s.attr(key);
    return a instanceof Attr.Str str ? str.value() : null;
  }

  @Test
  void aCallIsTracedBeneathItsRequestAndCounted() {
    Rig r = start();
    String metrics;
    try (r) {
      r.call("reader", "get_thing", "{\"thingId\":\"th_1\"}");
      r.call("reader", "get_thing", "{\"thingId\":\"missing\"}");
      metrics = PrometheusText.write(r.app.metrics().snapshot());
    }
    List<SpanData> spans = r.exporter.spans();
    SpanData server = spans.stream().filter(s -> s.name().equals("POST /mcp")).findFirst().orElseThrow();
    SpanData inner =
        spans.stream()
            .filter(s -> s.name().equals("call GET /api/things/{thingId}") && s.traceId().equals(server.traceId()))
            .findFirst()
            .orElseThrow();
    assertThat(server.kind()).isEqualTo(Kind.SERVER);
    assertThat(inner.kind()).isEqualTo(Kind.INTERNAL);
    assertThat(inner.parent()).isEqualTo(server.spanId());
    assertThat(attr(server, "fw.mcp.method")).isEqualTo("tools/call");
    assertThat(attr(server, "fw.mcp.tool")).isEqualTo("get_thing");
    assertThat(attr(inner, "http.route")).isEqualTo("/api/things/{thingId}");
    assertThat(metrics)
        .contains(
            "fw_mcp_tool_calls_total{tool=\"get_thing\",outcome=\"ok\"} 1",
            "fw_mcp_tool_calls_total{tool=\"get_thing\",outcome=\"error\"} 1",
            "fw_mcp_requests_total{method=\"tools/call\",outcome=\"ok\"} 2",
            "fw_mcp_tool_call_duration_seconds_count{tool=\"get_thing\"} 2");
  }

  // ---- start-up -------------------------------------------------------------------------------

  @Test
  void toolRulesAreStartupProblemsReportedTogether() {
    String got =
        problems(
            new Rig.Options()
                .odd()
                .tools(
                    McpTool.of(Things.LIST, "List-Things", "x"),
                    McpTool.of(Things.GET, "get_thing", " "),
                    McpTool.of(Things.CREATE, "create_thing", "Create."),
                    McpTool.of(Things.DELETE, "delete_thing", "Delete.").writes(),
                    McpTool.of(Things.BIG, "big_thing", "Big.").writes(),
                    McpTool.of(Things.PUBLIC, "public_thing", "Public."),
                    McpTool.of(Things.OPERATORS, "operators_thing", "Operators.")));
    assertThat(got)
        .contains(
            "tool 'List-Things': the name must match [a-z][a-z0-9_]{0,63}",
            "tool 'get_thing' needs a description",
            "tool 'create_thing' is over a POST operation and must be marked writes() or destructive()",
            "tool 'delete_thing' is over a DELETE operation and must be marked destructive()",
            "tool 'big_thing' is over a GET operation and cannot be marked as writing",
            "tool 'public_thing': its operation names no permission",
            "tool 'operators_thing': an operators-only operation cannot be a tool");
    got =
        problems(
            new Rig.Options()
                .tools(
                    McpTool.of(Things.LIST, "things", "List."),
                    McpTool.of(Things.GET, "things", "Read."),
                    McpTool.of(Things.LIST, "things_again", "List again.")));
    assertThat(got)
        .contains("two tools are named 'things'", "tool 'things_again' and tool 'things' are over one operation, listThings");
    // an operation that was not declared has no schema to describe the tool from
    got = problems(new Rig.Options().tools(McpTool.of(Things.PUBLIC, "public_thing", "Public.")));
    assertThat(got).contains("tool 'public_thing': its operation GET /api/public is not declared");
  }

  @Test
  void theEndpointNeedsALimitAndItsAddresses() {
    String got =
        problems(
            new Rig.Options()
                .limit(null)
                .env("MCP_PUBLIC_URL", "", "MCP_AUTHORIZATION_SERVER", "http://platform.example.com"));
    assertThat(got)
        .contains("the MCP endpoint needs a rate limit (Mcp.Builder.limit)", "mcp.public-url", "is required when mcp.enabled is true");
    got = problems(new Rig.Options().env("APP_ENV", "production", "MCP_AUTHORIZATION_SERVER", "http://platform.example.com"));
    assertThat(got).contains("mcp.authorization-server", "must be https");
  }

  @Test
  void theEndpointIsOffUnlessEnabledAndItsToolsAreCheckedAllTheSame() {
    try (Rig r = start(new Rig.Options().limit(null).env("MCP_ENABLED", "false", "MCP_PUBLIC_URL", ""))) {
      for (String path : List.of("/mcp", "/.well-known/oauth-protected-resource")) {
        assertThat(r.send("POST", path, "all", "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}").status())
            .as(path)
            .isEqualTo(404);
      }
    }
    String got =
        problems(new Rig.Options().env("MCP_ENABLED", "false").tools(McpTool.of(Things.CREATE, "create_thing", "Create.")));
    assertThat(got).contains("must be marked writes() or destructive()");
  }

  @Test
  void aDestructiveToolWritesAndOnlyAWritingToolIsIdempotentByMark() {
    assertThat(McpTool.of(Things.DELETE, "delete_thing", "Delete.").destructive().marksWrites()).isTrue();
    assertThat(McpTool.of(Things.DELETE, "delete_thing", "Delete.").destructive().problems()).isEmpty();
    assertThat(McpTool.of(Things.LIST, "list_things", "List.").idempotent().problems())
        .containsExactly("tool 'list_things' is over a GET operation, which is read-only; idempotent() is for a writing tool");
  }
}
