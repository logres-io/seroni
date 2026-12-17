package io.logres.seroni.usecase;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.conformance.Conformance;
import io.logres.seroni.conformance.JsonVectors;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.http.ContextResolver;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Method;
import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.OperationHandler;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.PathParam;
import io.logres.seroni.http.QueryParam;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.validate.Rules;
import io.logres.seroni.validate.Validator;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/**
 * Compares the HTTP layer with {@code conformance/http/errors.json}: what a client receives when a
 * request is refused or fails (http contract sections 2 to 7 and 13.3, write-path contract section
 * 5). The vector is written by hand from the contracts, not by Java: there is no update mode. The
 * fixture of eleven typed operations is built with the real {@link Routes} and {@link Operation};
 * every case runs in process through {@link TestClient}.
 *
 * <p>It lives in {@code seroni-data} because the {@code fail} route needs a real {@link
 * UseCaseError} of each {@link ErrorKind}, and the HTTP module does not depend on the use-case
 * module. The test fails on an empty {@code cases}, a case naming a route the fixture lacks, a
 * fixture that differs from {@code fixture.routes}, and any member of a case, request, {@code
 * expect} or envelope it does not know. {@code undecided} is skipped.
 */
class HttpErrorsVectorConformanceTest {

  static final String FILE = "http/errors.json";

  // ---- the fixture, built with the real API ------------------------------------------------

  record Ok(boolean ok) {}

  record Thing(String name, int count) {
    static final Validator<Thing> V =
        Validator.of(Thing.class)
            .field("name", Thing::name, Rules.notBlank(), Rules.maxLength(10))
            .field("count", Thing::count, Rules.range(1, 99));
  }

  static final PathParam<Long> ID = PathParam.longInt("id");
  static final PathParam<String> KIND = PathParam.string("kind");
  static final QueryParam<String> CODE = QueryParam.string("code").optional();
  static final QueryParam<String> MESSAGE = QueryParam.string("message").optional();
  static final QueryParam<String> DETAIL_KEY = QueryParam.string("detailKey").optional();
  static final QueryParam<String> DETAIL_VALUE = QueryParam.string("detailValue").optional();

  static final String WRITE = "fixture:thing:write";

  static final Operation<NoBody, Ok> OPEN =
      Operation.get("/fixture/open", Ok.class).id("open").build();
  static final Operation<NoBody, Ok> SECURE =
      Operation.get("/fixture/secure", Ok.class).id("secure").requiresContext().build();
  static final Operation<Thing, Ok> GUARDED =
      Operation.post("/fixture/guarded", Thing.V, Ok.class).id("guarded").permission(WRITE).build();
  static final Operation<NoBody, Ok> OPERATORS =
      Operation.get("/fixture/operators", Ok.class).id("operators").operatorsOnly().build();
  static final Operation<Thing, Ok> CREATE =
      Operation.post("/fixture/things", Thing.V, Ok.class).id("create").build();
  static final Operation<Thing, Ok> LIMITED =
      Operation.post("/fixture/limited", Thing.V, Ok.class).id("limited").build();
  static final Operation<NoBody, Ok> READ =
      Operation.get("/fixture/things/{id}", Ok.class).id("read").path(ID).build();
  static final Operation<NoBody, NoBody> REMOVE =
      Operation.delete("/fixture/things/{id}", NoBody.class).id("remove").path(ID).status(204).build();
  static final Operation<NoBody, Ok> FAIL =
      Operation.get("/fixture/fail/{kind}", Ok.class)
          .id("fail")
          .path(KIND)
          .query(CODE, MESSAGE, DETAIL_KEY, DETAIL_VALUE)
          .build();
  static final Operation<NoBody, Ok> BOOM =
      Operation.get("/fixture/boom", Ok.class).id("boom").build();
  static final Operation<NoBody, Ok> PANIC =
      Operation.get("/fixture/panic", Ok.class).id("panic").build();

  static final List<Operation<?, ?>> OPERATIONS =
      List.of(OPEN, SECURE, GUARDED, OPERATORS, CREATE, LIMITED, READ, REMOVE, FAIL, BOOM, PANIC);

  /** The routes whose handlers ran, by route id. */
  static final Map<String, Integer> HANDLED = new ConcurrentHashMap<>();

  /** The context resolver of the fixture: the test headers are the caller. */
  static final ContextResolver RESOLVER =
      request -> {
        String principal = request.header("X-Test-Principal");
        if (principal == null || principal.isBlank()) {
          throw new HttpException(401, "UNAUTHENTICATED", "no credentials");
        }
        String client = request.header("X-Test-Client");
        Context cx =
            Context.of(new ClientId(client == null || client.isEmpty() ? "acme" : client))
                .withPrincipal(new PrincipalId(principal));
        Set<String> permissions = new LinkedHashSet<>();
        String header = request.header("X-Test-Permissions");
        if (header != null) {
          for (String p : header.split(",")) {
            if (!p.trim().isEmpty()) {
              permissions.add(p.trim());
            }
          }
        }
        cx = cx.withPermissions(permissions);
        String tier = request.header("X-Test-Tier");
        return tier == null || tier.isEmpty() ? cx : cx.withTier(tier);
      };

  static <B> OperationHandler<B, Ok> ok(String id) {
    return r -> {
      HANDLED.merge(id, 1, Integer::sum);
      return Outcome.ok(new Ok(true));
    };
  }

  static UseCaseError failure(String kind, String code, String message, Map<String, String> details) {
    ErrorKind k;
    try {
      k = ErrorKind.valueOf(kind);
    } catch (IllegalArgumentException e) {
      throw new IllegalStateException("the fixture has no error kind " + kind);
    }
    return new UseCaseError(k, code, message, details);
  }

  static TestClient fixture() {
    Routes routes = new Routes();
    routes.declare(OPERATIONS);
    routes.bind(OPEN, ok("open"));
    routes.bind(SECURE, ok("secure"));
    routes.bind(GUARDED, ok("guarded"));
    routes.bind(OPERATORS, ok("operators"));
    routes.bind(CREATE, ok("create"));
    routes.bind(LIMITED, ok("limited"), RouteOptions.none().maxBodyBytes(64));
    routes.bind(READ, ok("read"));
    routes.bind(
        REMOVE,
        r -> {
          HANDLED.merge("remove", 1, Integer::sum);
          return Outcome.noContent();
        });
    routes.bind(
        FAIL,
        r -> {
          HANDLED.merge("fail", 1, Integer::sum);
          String key = r.query(DETAIL_KEY);
          Map<String, String> details =
              key == null ? Map.of() : Map.of(key, java.util.Objects.requireNonNullElse(r.query(DETAIL_VALUE), ""));
          return Outcome.failed(
              failure(
                  r.path(KIND),
                  java.util.Objects.requireNonNullElse(r.query(CODE), ""),
                  java.util.Objects.requireNonNullElse(r.query(MESSAGE), ""),
                  details));
        });
    routes.bind(
        BOOM,
        r -> {
          HANDLED.merge("boom", 1, Integer::sum);
          throw new IllegalStateException("db down: password=hunter2");
        });
    routes.bind(
        PANIC,
        r -> {
          HANDLED.merge("panic", 1, Integer::sum);
          throw new UnsupportedOperationException("kaboom: password=hunter2");
        });
    return TestClient.of(routes, RESOLVER);
  }

  /** What an operation requires, in the vector's words. */
  static String requires(Operation<?, ?> op) {
    if (op.operatorsOnly()) {
      return "operators";
    }
    if (op.permission() != null) {
      return "permission";
    }
    return op.requiresContext() ? "context" : "nothing";
  }

  // ---- the run -----------------------------------------------------------------------------

  private static final Set<String> CASE_KEYS = Set.of("name", "contract", "route", "request", "expect");
  private static final Set<String> REQUEST_KEYS = Set.of("method", "path", "headers", "body");
  private static final Set<String> EXPECT_KEYS =
      Set.of("status", "handled", "headers", "body", "json", "empty", "bodyMustNotContain");
  private static final Set<String> ENVELOPE_KEYS =
      Set.of(
          "error", "message", "messageGo", "messageJava", "messageRust", "messageTs", "details",
          "detailCodes", "detailKeys", "singleDetailCode");
  private static final Pattern CODE_AND_TEXT = Pattern.compile("^([A-Z][A-Z0-9_]*): (.+)$", Pattern.DOTALL);

  private static Set<String> names(JsonNode object) {
    Set<String> out = new LinkedHashSet<>();
    object.propertyNames().forEach(out::add);
    return out;
  }

  private static void requireKnown(String where, JsonNode object, Set<String> known) {
    assertThat(object.isObject()).as("%s is an object", where).isTrue();
    Set<String> unknown = names(object);
    unknown.removeAll(known);
    assertThat(unknown).as("%s has members this runner does not know", where).isEmpty();
  }

  @Test
  void theHttpLayerAnswersAsTheSharedVectorSays() {
    JsonNode doc = JsonVectors.mapper().readTree(Conformance.read(FILE));
    requireKnown("the vector", doc, Set.of("description", "howToRun", "fixture", "cases", "undecided"));
    assertThat(doc.path("description").asString("")).isNotEmpty();
    assertThat(doc.path("howToRun").asString("")).isNotEmpty();
    assertThat(doc.path("undecided").isArray()).as("undecided is an array (skipped)").isTrue();

    // the fixture the vector describes is the fixture built here
    Map<String, String> vectorRoutes = new LinkedHashMap<>();
    Set<String> routeIds = new HashSet<>(Set.of("none"));
    JsonNode routes = doc.path("fixture").path("routes");
    assertThat(routes.isArray() && routes.size() > 0).as("fixture.routes is not empty").isTrue();
    for (JsonNode r : routes) {
      vectorRoutes.put(
          r.path("id").asString(),
          r.path("method").asString() + " " + r.path("pattern").asString() + " " + r.path("requires").asString());
      routeIds.add(r.path("id").asString());
    }
    Map<String, String> built = new LinkedHashMap<>();
    for (Operation<?, ?> op : OPERATIONS) {
      built.put(op.id(), op.method().name() + " " + op.pattern() + " " + requires(op));
    }
    assertThat(vectorRoutes).as("fixture.routes against the operations built here").isEqualTo(built);

    JsonNode cases = doc.path("cases");
    assertThat(cases.isArray() && cases.size() > 0).as("the vector has cases").isTrue();

    TestClient client = fixture();
    List<String> failures = new ArrayList<>();
    Set<String> seen = new HashSet<>();
    int passed = 0;
    for (JsonNode c : cases) {
      String name = c.path("name").asString("");
      assertThat(name).as("a case needs a name").isNotEmpty();
      assertThat(seen.add(name)).as("case names are unique: %s", name).isTrue();
      requireKnown("case '" + name + "'", c, CASE_KEYS);
      requireKnown("request of '" + name + "'", c.path("request"), REQUEST_KEYS);
      requireKnown("expect of '" + name + "'", c.path("expect"), EXPECT_KEYS);
      String route = c.path("route").asString("");
      assertThat(routeIds).as("case '%s' names route '%s', which the fixture does not have", name, route).contains(route);
      HANDLED.clear();
      String problem = runCase(client, name, route, c);
      if (problem == null) {
        passed++;
      } else {
        failures.add(name + ": " + problem);
      }
    }
    System.out.println("errors.json: " + passed + " passed, " + failures.size() + " failed of " + cases.size());
    assertThat(failures).as("cases that failed").isEmpty();
  }

  /** Runs one case; returns the first thing that differs, or null. */
  private static String runCase(TestClient client, String name, String route, JsonNode c) {
    JsonNode rq = c.path("request");
    JsonNode ex = c.path("expect");
    TestClient.Call call = client.request(Method.valueOf(rq.path("method").asString()), rq.path("path").asString());
    for (JsonNode h : rq.path("headers")) {
      call.header(h.get(0).asString(), h.get(1).asString());
    }
    String body = rq.path("body").asString("");
    if (!body.isEmpty()) {
      call.body(body);
    }
    TestResponse response = call.send();
    String text = response.body();

    if (response.status() != ex.path("status").asInt(-1)) {
      return "status " + response.status() + ", want " + ex.path("status").asInt(-1) + " (body " + text + ")";
    }
    if (!"nosniff".equals(response.header("X-Content-Type-Options"))) {
      return "X-Content-Type-Options is " + response.header("X-Content-Type-Options") + ", want nosniff";
    }
    assertThat(ex.has("handled")).as("%s: handled is required in every case", name).isTrue();
    boolean ran = HANDLED.getOrDefault(route, 0) > 0;
    if (ran != ex.path("handled").asBoolean()) {
      return "handler of '" + route + "' ran: " + ran + ", want " + ex.path("handled").asBoolean();
    }
    for (Map.Entry<String, JsonNode> h : ex.path("headers").properties()) {
      String got = response.header(h.getKey());
      String want = h.getValue().asString();
      String key = h.getKey().toLowerCase(Locale.ROOT);
      if (key.equals("content-type")) {
        got = mediaType(got);
        want = mediaType(want);
      } else if (key.equals("allow")) {
        got = tokens(got);
        want = tokens(want);
      }
      if (!want.equals(got)) {
        return "header " + h.getKey() + " is '" + got + "', want '" + want + "'";
      }
    }
    for (JsonNode bad : ex.path("bodyMustNotContain")) {
      if (text.contains(bad.asString())) {
        return "the body contains '" + bad.asString() + "': " + text;
      }
    }
    int shapes = (ex.has("body") ? 1 : 0) + (ex.has("json") ? 1 : 0) + (ex.has("empty") ? 1 : 0);
    assertThat(shapes).as("%s: exactly one of body, json and empty", name).isEqualTo(1);
    if (ex.has("empty")) {
      return response.bytes().length == 0 ? null : "want an empty body, got " + text;
    }
    if (ex.has("json")) {
      JsonNode got;
      try {
        got = JsonVectors.mapper().readTree(text);
      } catch (RuntimeException e) {
        return "the body is not JSON: " + text;
      }
      return got.equals(ex.get("json")) ? null : "body " + text + ", want " + ex.get("json");
    }
    if (!"application/json".equals(mediaType(response.header("Content-Type")))) {
      return "an error answer is application/json, got " + response.header("Content-Type");
    }
    return envelope(name, ex.get("body"), text);
  }

  private static String envelope(String name, JsonNode want, String text) {
    requireKnown("expect.body of '" + name + "'", want, ENVELOPE_KEYS);
    JsonNode got;
    try {
      got = JsonVectors.mapper().readTree(text);
    } catch (RuntimeException e) {
      return "the body is not JSON: " + text;
    }
    if (!got.isObject()) {
      return "the envelope is not an object: " + text;
    }
    Set<String> members = names(got);
    members.removeAll(Set.of("error", "message", "details"));
    if (!members.isEmpty()) {
      return "the envelope has members beyond error, message and details: " + text;
    }
    if (!got.path("error").isString() || !got.path("message").isString() || got.path("message").asString().isEmpty()) {
      return "error and message must be non-empty strings: " + text;
    }
    JsonNode details = got.get("details");
    if (details != null) {
      if (!details.isObject() || details.size() == 0) {
        return "details, when present, is a non-empty object: " + text;
      }
      for (Map.Entry<String, JsonNode> d : details.properties()) {
        if (!d.getValue().isString()) {
          return "a detail value is not a string: " + text;
        }
      }
    }
    if (!want.path("error").asString().equals(got.path("error").asString())) {
      return "error '" + got.path("error").asString() + "', want '" + want.path("error").asString() + "'";
    }
    if (want.has("message") && !want.path("message").asString().equals(got.path("message").asString())) {
      return "message '" + got.path("message").asString() + "', want '" + want.path("message").asString() + "'";
    }
    int forms =
        (want.has("details") ? 1 : 0)
            + (want.has("detailCodes") ? 1 : 0)
            + (want.has("detailKeys") ? 1 : 0)
            + (want.has("singleDetailCode") ? 1 : 0);
    assertThat(forms).as("%s: at most one detail form", name).isLessThanOrEqualTo(1);
    if (forms == 0) {
      return details == null ? null : "want no details, got " + details;
    }
    if (details == null) {
      return "want details, got none: " + text;
    }
    Map<String, String> gotDetails = new LinkedHashMap<>();
    details.properties().forEach(e -> gotDetails.put(e.getKey(), e.getValue().asString()));
    if (want.has("details")) {
      Map<String, String> wantDetails = new LinkedHashMap<>();
      want.get("details").properties().forEach(e -> wantDetails.put(e.getKey(), e.getValue().asString()));
      return wantDetails.equals(gotDetails) ? null : "details " + gotDetails + ", want " + wantDetails;
    }
    if (want.has("detailCodes")) {
      Set<String> wantKeys = names(want.get("detailCodes"));
      if (!wantKeys.equals(gotDetails.keySet())) {
        return "detail keys " + gotDetails.keySet() + ", want " + wantKeys;
      }
      for (Map.Entry<String, String> d : gotDetails.entrySet()) {
        String code = codeOf(d.getValue());
        String wantCode = want.get("detailCodes").path(d.getKey()).asString();
        if (code == null || !code.equals(wantCode)) {
          return "detail " + d.getKey() + " is '" + d.getValue() + "', want code " + wantCode + ": <text>";
        }
      }
      return null;
    }
    if (want.has("detailKeys")) {
      Set<String> wantKeys = new LinkedHashSet<>();
      want.get("detailKeys").forEach(k -> wantKeys.add(k.asString()));
      if (!wantKeys.equals(gotDetails.keySet())) {
        return "detail keys " + gotDetails.keySet() + ", want " + wantKeys;
      }
      for (Map.Entry<String, String> d : gotDetails.entrySet()) {
        if (codeOf(d.getValue()) == null) {
          return "detail " + d.getKey() + " is '" + d.getValue() + "', want <UPPER_SNAKE>: <text>";
        }
      }
      return null;
    }
    String wantCode = want.get("singleDetailCode").asString();
    if (gotDetails.size() != 1) {
      return "want exactly one detail, got " + gotDetails;
    }
    String code = codeOf(gotDetails.values().iterator().next());
    return wantCode.equals(code) ? null : "the one detail is '" + gotDetails.values().iterator().next() + "', want code " + wantCode;
  }

  private static String codeOf(String value) {
    java.util.regex.Matcher m = CODE_AND_TEXT.matcher(value);
    return m.matches() ? m.group(1) : null;
  }

  private static String mediaType(String contentType) {
    if (contentType == null) {
      return "";
    }
    int semi = contentType.indexOf(';');
    return (semi < 0 ? contentType : contentType.substring(0, semi)).trim().toLowerCase(Locale.ROOT);
  }

  private static String tokens(String list) {
    if (list == null) {
      return "";
    }
    return String.join(",", Arrays.stream(list.split(",")).map(String::trim).toList());
  }
}
