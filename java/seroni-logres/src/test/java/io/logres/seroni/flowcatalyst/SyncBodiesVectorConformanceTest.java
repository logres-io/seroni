package io.logres.seroni.flowcatalyst;

import static io.logres.seroni.flowcatalyst.Receiving.NOW;
import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.conformance.Conformance;
import io.logres.seroni.conformance.JsonVectors;
import io.logres.seroni.core.App;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Running;
import io.logres.seroni.flowcatalyst.Definition.DeliveryMode;
import io.logres.seroni.flowcatalyst.DefinitionSync.Mode;
import io.logres.seroni.http.Routes;
import io.logres.seroni.locks.Locks;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

/**
 * Compares the definition sync with {@code conformance/flowcatalyst/sync-bodies.json} (flowcatalyst
 * contract section 2 and the platform's locked API description): for each case the application is
 * declared with the real {@link Definitions} API from the vector's language-neutral input, the real
 * sync runs against the {@link FakePlatform}, and the requests it sends (the token request is not
 * one of them) are compared with {@code expect.requests} as a set keyed by method and path, each
 * body equal as parsed JSON, plus the precedence pairs of {@code expect.order}. The vector is
 * written by hand, not by Java: there is no update mode. {@code undecided} is skipped.
 *
 * <p>The test fails on an empty {@code cases}, on a decided case with no request, on an input
 * member Java's declaring API cannot express (it is not skipped), and on a request the vector does
 * not list.
 */
class SyncBodiesVectorConformanceTest {

  static final String FILE = "flowcatalyst/sync-bodies.json";

  @TempDir Path dir;

  /** The members of one JSON object, taken as they are used, so a member nobody used is a failure. */
  static final class Members {
    private final String where;
    private final JsonNode node;
    private final Set<String> unused = new LinkedHashSet<>();

    Members(String where, JsonNode node) {
      assertThat(node.isObject()).as("%s is an object", where).isTrue();
      this.where = where;
      this.node = node;
      node.propertyNames().forEach(unused::add);
    }

    boolean has(String key) {
      return node.has(key);
    }

    JsonNode raw(String key) {
      unused.remove(key);
      return node.get(key);
    }

    String str(String key) {
      JsonNode v = raw(key);
      if (v == null) {
        return null;
      }
      assertThat(v.isString()).as("%s.%s is a string", where, key).isTrue();
      return v.asString();
    }

    Integer integer(String key) {
      JsonNode v = raw(key);
      if (v == null) {
        return null;
      }
      assertThat(v.isIntegralNumber()).as("%s.%s is an integer", where, key).isTrue();
      return v.asInt();
    }

    Boolean bool(String key) {
      JsonNode v = raw(key);
      if (v == null) {
        return null;
      }
      assertThat(v.isBoolean()).as("%s.%s is a boolean", where, key).isTrue();
      return v.asBoolean();
    }

    List<String> strings(String key) {
      JsonNode v = raw(key);
      if (v == null) {
        return null;
      }
      assertThat(v.isArray()).as("%s.%s is a list", where, key).isTrue();
      List<String> out = new ArrayList<>();
      v.forEach(x -> {
        assertThat(x.isString()).as("%s.%s holds strings", where, key).isTrue();
        out.add(x.asString());
      });
      return out;
    }

    List<Members> list(String key) {
      JsonNode v = raw(key);
      List<Members> out = new ArrayList<>();
      if (v == null) {
        return out;
      }
      assertThat(v.isArray()).as("%s.%s is a list", where, key).isTrue();
      int i = 0;
      for (JsonNode x : v) {
        out.add(new Members(where + "." + key + "[" + i++ + "]", x));
      }
      return out;
    }

    /** Fails when a member was never read: the declaring API has nothing to carry it. */
    void end() {
      assertThat(unused)
          .as("%s has members this runner cannot declare with Java's API", where)
          .isEmpty();
    }
  }

  /** Declares the neutral definitions with the real API; a member it cannot express fails. */
  static void declare(Definitions d, JsonNode defs) {
    Members m = new Members("definitions", defs);
    for (Members p : m.list("permissions")) {
      d.permission(p.str("code"), p.str("description"));
      p.end();
    }
    for (Members e : m.list("eventTypes")) {
      d.eventType(e.str("code"), e.str("name"), e.str("description"));
      e.end();
    }
    for (Members r : m.list("roles")) {
      List<String> permissions = r.strings("permissions");
      Boolean managed = r.bool("clientManaged");
      d.role(
          new Definition.Role(
              r.str("name"),
              permissions == null ? List.of() : permissions,
              r.str("displayName"),
              r.str("description"),
              managed != null && managed));
      r.end();
    }
    for (Members c : m.list("connections")) {
      String description = c.str("description");
      if (description == null) {
        d.connection(c.str("code"), c.str("name"));
      } else {
        d.connection(c.str("code"), c.str("name"), description);
      }
      c.end();
    }
    for (Members p : m.list("dispatchPools")) {
      d.dispatchPool(
          new Definition.DispatchPool(
              p.str("code"), p.str("name"), p.str("description"), p.integer("rateLimit"), p.integer("concurrency")));
      p.end();
    }
    for (Members s : m.list("subscriptions")) {
      String mode = s.str("mode");
      Boolean shared = s.bool("sharedConnection");
      List<String> eventTypes = s.strings("eventTypes");
      d.subscription(
          new Definition.Subscription(
              s.str("code"),
              s.str("name"),
              s.str("description"),
              s.str("target"),
              eventTypes == null ? List.of() : eventTypes,
              s.str("connectionCode"),
              shared != null && shared,
              s.str("dispatchPoolCode"),
              mode == null ? null : DeliveryMode.valueOf(mode),
              s.integer("maxRetries"),
              s.integer("timeoutSeconds"),
              s.bool("dataOnly")));
      s.end();
    }
    for (Members p : m.list("processes")) {
      d.process(
          new Definition.Process(
              p.str("code"), p.str("name"), p.str("description"), p.str("body"), p.str("diagramType"), p.strings("tags")));
      p.end();
    }
    for (Members j : m.list("scheduledJobs")) {
      List<String> crons = j.strings("crons");
      JsonNode payload = j.raw("payload");
      d.scheduledJob(
          new Definition.ScheduledJob(
              j.str("code"),
              j.str("name"),
              j.str("description"),
              crons == null ? List.of() : crons,
              j.str("timezone"),
              payload == null ? null : JsonVectors.mapper().convertValue(payload, Object.class),
              j.bool("concurrent"),
              j.bool("tracksCompletion"),
              j.integer("timeoutSeconds"),
              j.integer("deliveryMaxAttempts"),
              j.str("targetUrl")));
      j.end();
    }
    for (Members doc : m.list("docs")) {
      String title = doc.str("title");
      if (title == null) {
        d.docs(doc.str("slug"), doc.str("content"));
      } else {
        d.docs(doc.str("slug"), doc.str("content"), title);
      }
      doc.end();
    }
    m.end();
  }

  @Test
  void theSyncSendsWhatTheSharedVectorSays() {
    JsonNode doc = JsonVectors.mapper().readTree(Conformance.read(FILE));
    Members top = new Members("the vector", doc);
    assertThat(top.str("description")).isNotEmpty();
    assertThat(top.str("howToRun")).isNotEmpty();
    List<Members> cases = top.list("cases");
    for (Members u : top.list("undecided")) {
      // not run: its shape is checked so a question is never lost
      assertThat(u.str("name")).isNotEmpty();
      assertThat(u.str("question")).isNotEmpty();
      u.raw("application");
      u.raw("definitions");
      u.raw("observedGo");
      u.raw("note");
      u.end();
    }
    Equivalences equal = Equivalences.read(top.raw("absentEquals"));
    List<String> dropped = allowedDifferences(top.raw("allowedDifferences"));
    top.end();
    assertThat(cases).as("the vector has cases").isNotEmpty();

    List<String> failures = new ArrayList<>();
    int passed = 0;
    for (Members c : cases) {
      String name = c.str("name");
      JsonNode application = c.raw("application");
      JsonNode definitions = c.raw("definitions");
      Members expect = new Members("expect of '" + name + "'", c.raw("expect"));
      c.end();
      List<Members> wantRequests = expect.list("requests");
      JsonNode order = expect.raw("order");
      expect.end();
      Map<String, JsonNode> want = new LinkedHashMap<>();
      for (Members r : wantRequests) {
        String key = r.str("method") + " " + r.str("path");
        assertThat(want).as("the vector lists %s twice", key).doesNotContainKey(key);
        want.put(key, r.raw("body"));
        r.end();
      }
      String problem;
      try {
        for (String drop : dropped) {
          want.remove(drop.replace("{appCode}", application.path("code").asString()));
        }
        problem = runCase(name, application, definitions, want, order, equal);
      } catch (RuntimeException | AssertionError e) {
        problem = "threw " + e;
      }
      if (problem == null) {
        passed++;
      } else {
        failures.add(name + ": " + problem);
      }
    }
    System.out.println("sync-bodies.json: " + passed + " passed, " + failures.size() + " failed of " + cases.size());
    assertThat(failures).as("cases that failed").isEmpty();
    assertThat(passed).as("every case ran").isEqualTo(cases.size());
  }

  private String runCase(
      String name,
      JsonNode application,
      JsonNode definitions,
      Map<String, JsonNode> want,
      JsonNode order,
      Equivalences equal) {
    Members app = new Members("application of '" + name + "'", application);
    String code = app.str("code");
    String base = app.str("subscriptionTargetBaseUrl");
    String receiversPath = app.str("receiversPath");
    List<String> handlers = app.strings("handlers");
    app.end();
    List<FakePlatform.Recorded> sent;
    try (FakePlatform platform = FakePlatform.start()) {
      Map<String, String> env = Receiving.env(platform);
      env.put("FLOWCATALYST_APPLICATION", code);
      if (base != null) {
        env.put("FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL", base);
      }
      if (receiversPath != null) {
        env.put("FLOWCATALYST_RECEIVERS_PATH", receiversPath);
      }
      App fw =
          App.create(
              code, AppOptions.builder().configDirectory(dir).environment(env).instantSource(() -> NOW).build());
      Locks.declare(fw);
      FlowCatalyst.declare(fw);
      declare(Definitions.in(fw.module("vector")), definitions);
      try (Running<FlowCatalyst.Service> running =
          fw.start(
              b -> {
                Routes routes = new Routes();
                Locks locks = Locks.builder().store("local", Locks.memory(b)).build();
                FlowCatalyst.Service fc = FlowCatalyst.builder(b).routes(routes).locks(locks).build();
                if (handlers != null) {
                  handlers.forEach(h -> fc.receivers().onScheduledJob(h, (ctx, f) -> JobResult.success()));
                }
                return fc;
              })) {
        running.services().sync().run(Mode.APPLY);
      }
      sent = platform.requests().stream().filter(r -> !r.path().equals("/oauth/token")).toList();
    }

    Map<String, JsonNode> got = new LinkedHashMap<>();
    List<String> order2 = new ArrayList<>();
    for (FakePlatform.Recorded r : sent) {
      String key = r.method() + " " + r.path();
      String resource = resourceOf(r.path());
      if (!equal.queryIsAbsent(resource, r.query())) {
        return key + " was sent with the query string '" + r.query() + "', which is not equal to none";
      }
      if (got.put(key, equal.normalise(resource, r.json())) != null) {
        return key + " was sent twice";
      }
      order2.add(r.path());
    }
    for (String key : got.keySet()) {
      if (!want.containsKey(key)) {
        return "request " + key + " is not in the vector; body " + got.get(key);
      }
    }
    for (Map.Entry<String, JsonNode> w : want.entrySet()) {
      JsonNode g = got.get(w.getKey());
      JsonNode wantBody = equal.normalise(resourceOf(w.getKey()), w.getValue());
      if (g == null) {
        return "request " + w.getKey() + " is in the vector and was not sent";
      }
      if (!g.equals(wantBody)) {
        return w.getKey() + "\n  got  " + g + "\n  want " + wantBody;
      }
    }
    Set<String> seen = new HashSet<>();
    if (order != null) {
      for (JsonNode pair : order) {
        assertThat(pair.size()).as("an order pair names two resources").isEqualTo(2);
        int a = position(order2, pair.get(0).asString());
        int b = position(order2, pair.get(1).asString());
        if (a >= 0 && b >= 0 && a > b) {
          return pair.get(0).asString() + " was sent after " + pair.get(1).asString() + "; it must come first";
        }
        seen.add(pair.toString());
      }
    }
    return null;
  }


  /** The resource of a sync path: the segment before {@code /sync}. */
  static String resourceOf(String path) {
    String p = path.contains(" ") ? path.substring(path.indexOf(' ') + 1) : path;
    String[] parts = p.split("/");
    assertThat(parts[parts.length - 1]).as("a sync path ends in /sync: %s", path).isEqualTo("sync");
    return parts[parts.length - 2];
  }

  private static final Set<String> RESOURCES =
      Set.of("roles", "event-types", "connections", "dispatch-pools", "subscriptions", "processes", "scheduled-jobs", "docs");

  /**
   * The vector's {@code absentEquals}: a member carrying the listed value is the same request as
   * the member left out, and a query made only of listed pairs is the same as none. Applied to both
   * the expected and the actual request. An entry this runner does not understand fails.
   */
  static final class Equivalences {
    private record Member(String resource, String list, String name, JsonNode value) {}

    private record Param(String resource, String name, String value) {}

    private final List<Member> members = new ArrayList<>();
    private final List<Param> params = new ArrayList<>();

    static Equivalences read(JsonNode node) {
      assertThat(node).as("the vector has absentEquals").isNotNull();
      Members top = new Members("absentEquals", node);
      Equivalences e = new Equivalences();
      for (Members m : top.list("members")) {
        String resource = m.str("resource");
        String member = m.str("member");
        JsonNode value = m.raw("value");
        m.raw("source");
        m.end();
        assertThat(RESOURCES).as("absentEquals member resource '%s'", resource).contains(resource);
        assertThat(value).as("absentEquals member %s has a value", member).isNotNull();
        assertThat(value.isBoolean() || (value.isArray() && value.size() == 0))
            .as("absentEquals member %s: this runner understands false and [] only, got %s", member, value)
            .isTrue();
        java.util.regex.Matcher shape = java.util.regex.Pattern.compile("(?:([a-zA-Z]+)\\[\\]\\.)?([a-zA-Z]+)").matcher(member);
        assertThat(shape.matches()).as("absentEquals member '%s' is <list>[].<name> or <name>", member).isTrue();
        e.members.add(new Member(resource, shape.group(1), shape.group(2), value));
      }
      for (Members q : top.list("query")) {
        String resource = q.str("resource");
        String parameter = q.str("parameter");
        String value = q.str("value");
        q.raw("source");
        q.end();
        assertThat(RESOURCES).as("absentEquals query resource '%s'", resource).contains(resource);
        assertThat(parameter).isNotEmpty();
        assertThat(value).isNotNull();
        e.params.add(new Param(resource, parameter, value));
      }
      assertThat(top.str("notListed")).as("absentEquals.notListed").isNotEmpty();
      top.end();
      assertThat(e.members).as("absentEquals.members is not empty").isNotEmpty();
      assertThat(e.params).as("absentEquals.query is not empty").isNotEmpty();
      return e;
    }

    boolean queryIsAbsent(String resource, String query) {
      if (query.isEmpty()) {
        return true;
      }
      for (String pair : query.split("&")) {
        boolean listed = false;
        for (Param p : params) {
          if (p.resource().equals(resource) && pair.equals(p.name() + "=" + p.value())) {
            listed = true;
            break;
          }
        }
        if (!listed) {
          return false;
        }
      }
      return true;
    }

    /** A copy of the body with every listed member that carries the listed value removed. */
    JsonNode normalise(String resource, JsonNode body) {
      tools.jackson.databind.node.ObjectNode copy = ((tools.jackson.databind.node.ObjectNode) body).deepCopy();
      for (Member m : members) {
        if (!m.resource().equals(resource)) {
          continue;
        }
        if (m.list() == null) {
          if (m.value().equals(copy.get(m.name()))) {
            copy.remove(m.name());
          }
          continue;
        }
        JsonNode items = copy.get(m.list());
        if (items != null && items.isArray()) {
          for (JsonNode item : items) {
            if (item instanceof tools.jackson.databind.node.ObjectNode o && m.value().equals(o.get(m.name()))) {
              o.remove(m.name());
            }
          }
        }
      }
      return copy;
    }
  }

  /** The requests this language's {@code allowedDifferences} entries drop from the expectation. */
  static List<String> allowedDifferences(JsonNode node) {
    assertThat(node != null && node.isArray()).as("the vector has allowedDifferences").isTrue();
    List<String> drops = new ArrayList<>();
    int i = 0;
    for (JsonNode entry : node) {
      Members d = new Members("allowedDifferences[" + i++ + "]", entry);
      String language = d.str("language");
      String difference = d.str("difference");
      String drop = d.str("drop");
      String reason = d.str("reason");
      d.end();
      assertThat(Set.of("java", "go", "rust", "typescript")).as("allowedDifferences language '%s'", language).contains(language);
      assertThat(difference).isNotEmpty();
      assertThat(reason).isNotEmpty();
      assertThat(drop)
          .as("allowedDifferences drop '%s': this runner understands 'POST /api/applications/{appCode}/<resource>/sync' only", drop)
          .matches("POST /api/applications/\\{appCode\\}/[a-z-]+/sync");
      assertThat(RESOURCES).contains(resourceOf(drop));
      if (language.equals("java")) {
        drops.add(drop);
      }
    }
    return drops;
  }

  private static int position(List<String> paths, String resource) {
    for (int i = 0; i < paths.size(); i++) {
      if (paths.get(i).endsWith("/" + resource + "/sync")) {
        return i;
      }
    }
    return -1;
  }
}
