package io.logres.seroni.workflow;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.annotation.JsonInclude;
import io.logres.seroni.conformance.JsonVectors;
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
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Retention;
import io.logres.seroni.push.Pushes;
import io.logres.seroni.usecase.Authorize;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.ModuleStep;
import io.logres.seroni.usecase.OutboxWriter;
import io.logres.seroni.usecase.Plan;
import io.logres.seroni.usecase.UseCase;
import io.logres.seroni.usecase.UseCases;
import java.math.BigDecimal;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * {@code conformance/workflows/ledger.json}: the record a workflow run leaves, for fourteen small
 * runs (the run's row, its ledger rows, the wake jobs, the {@code workflow.changed} pushes, the
 * {@code run:ended} event, the delivery answers and the external state's key per attempt). The
 * kinds are defined here as the vector's {@code kinds} say; the reference is Go's
 * {@code go/workflow/ledger_vector_test.go}. The record is read from Postgres and masked as the
 * vector's {@code masking} says before it is compared member by member.
 */
class WorkflowLedgerVectorTest {

  static final JsonMapper JSON = JsonMapper.builder().build();
  static final Instant T0 = Instant.parse("2026-12-18T09:00:00Z");
  static final AtomicInteger DB_SEQ = new AtomicInteger();
  static PostgresFixture pg;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stop() {
    pg.close();
  }

  // ---- the kinds ----------------------------------------------------------------------------

  record PIn() {}

  record PData(int n) {}

  record POut(boolean ok, @JsonInclude(JsonInclude.Include.NON_DEFAULT) boolean late) {
    POut(boolean ok) {
      this(ok, false);
    }
  }

  record PDecision(boolean approved) {}

  record Acted(EventMetadata metadata, String ref) implements DomainEvent {}

  static final Token<PDecision> APPROVAL = Token.of("approval", PDecision.class);

  /** One kind with its spec; the external states record "attempt:key" in {@code keys}. */
  record Def(WorkflowKind<PIn, PData, POut> kind, WorkflowSpec<PIn, PData, POut> spec) {}

  private static WorkflowKind.Builder<PIn, PData, POut> kindOf(String name, String initial) {
    return WorkflowKind.builder(name, PIn.class, PData.class, POut.class).initialState(initial);
  }

  private static StateOptions.Builder opts() {
    return StateOptions.builder();
  }

  static Def define(String name, List<String> keys) {
    switch (name) {
      case "p-tx" -> {
        var kind = kindOf(name, "a").stages(new Stage("prep", "Preparing"), new Stage("done", "Done")).build();
        return new Def(
            kind,
            WorkflowSpec.define(kind, in -> new PData(0))
                .txState("a", c -> Transition.goTo("b", new PData(c.data().n() + 1)), opts().transitionsTo("b").stage("prep").build())
                .txState("b", c -> Transition.complete(new POut(true), new PData(c.data().n() + 1)), opts().terminal().stage("done").build()));
      }
      case "p-ext-once" -> {
        return external(name, 3, false, a -> a == 1 ? new RuntimeException("flaky") : null, keys);
      }
      case "p-exhausted" -> {
        return external(name, 2, false, a -> new RuntimeException("boom"), keys);
      }
      case "p-exhausted-target" -> {
        return external(name, 2, true, a -> new RuntimeException("boom"), keys);
      }
      case "p-fatal" -> {
        return external(name, 3, false, a -> WorkflowExceptions.fatal("card_declined", "declined"), keys);
      }
      case "p-fatal-target" -> {
        return external(name, 3, true, a -> WorkflowExceptions.fatal("card_declined", "declined"), keys);
      }
      case "p-sleep", "p-deadline" -> {
        boolean deadline = name.equals("p-deadline");
        var b = kindOf(name, "a");
        if (deadline) {
          b.timeLimit(Duration.ofHours(1));
        }
        var kind = b.build();
        Duration nap = Duration.ofHours(deadline ? 2 : 1);
        return new Def(
            kind,
            WorkflowSpec.define(kind, in -> new PData(0))
                .txState("a", c -> Transition.sleep(nap, "b", new PData(c.data().n() + 1)), opts().transitionsTo("b").build())
                .txState("b", c -> Transition.complete(new POut(true), new PData(c.data().n() + 1)), opts().terminal().build()));
      }
      case "p-wait" -> {
        var kind = kindOf(name, "a").build();
        return new Def(
            kind,
            WorkflowSpec.define(kind, in -> new PData(0))
                .txState("a", c -> Transition.goTo("w", new PData(c.data().n() + 1)), opts().transitionsTo("w").build())
                .waitState(
                    "w",
                    (meta, data) ->
                        WaitSpec.<PData>create()
                            .onSignal(
                                APPROVAL.forKey("k1"),
                                (sc, p) -> Transition.complete(new POut(p != null && p.approved()), new PData(sc.data().n() + 1)),
                                WaitMeta.forRole("r", "L"))
                            .withTimeout(Duration.ofHours(1), "late", d -> d),
                    opts().timeoutTarget("late").terminal().build())
                .txState("late", c -> Transition.complete(new POut(false, true), new PData(c.data().n() + 1)), opts().terminal().build()));
      }
      case "p-loop" -> {
        var kind = kindOf(name, "a").maxTransitions(3).build();
        return new Def(
            kind,
            WorkflowSpec.define(kind, in -> new PData(0))
                .txState("a", c -> Transition.goTo("b", new PData(c.data().n() + 1)), opts().transitionsTo("b").build())
                .txState("b", c -> Transition.goTo("a", new PData(c.data().n() + 1)), opts().transitionsTo("a").build()));
      }
      default -> throw new IllegalArgumentException(name);
    }
  }

  private static Def external(String name, int retries, boolean target, Function<Integer, RuntimeException> behave, List<String> keys) {
    var kind = kindOf(name, "call").build();
    StateOptions.Builder o = opts().transitionsTo("done").retries(retries).backoff(Duration.ofSeconds(10));
    if (target) {
      o.onPermanentFailure("refund");
    }
    WorkflowSpec<PIn, PData, POut> spec =
        WorkflowSpec.define(kind, in -> new PData(0))
            .externalState(
                "call",
                c -> {
                  keys.add(c.attempt() + ":" + c.idempotencyKey());
                  RuntimeException failure = behave.apply(c.attempt());
                  if (failure != null) {
                    throw failure;
                  }
                  return Transition.goTo("done", new PData(c.data().n() + 1));
                },
                o.build())
            .txState("done", c -> Transition.complete(new POut(true), c.data()), opts().terminal().build());
    if (target) {
      spec = spec.txState("refund", c -> Transition.complete(new POut(false), c.data()), opts().terminal().build());
    }
    return new Def(kind, spec);
  }

  // ---- one run ------------------------------------------------------------------------------

  /** The record of one run, masked, as the vector's {@code expect} holds it. */
  private ObjectNode record(String runName, JsonNode run, Path dir) throws Exception {
    String dbName = "ledgervec_" + DB_SEQ.incrementAndGet();
    pg.createDatabase(dbName);
    String url = pg.jdbcUrl(dbName);
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          default: main
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(url, pg.username(), pg.password()));
    AtomicReference<Instant> time = new AtomicReference<>(T0);
    List<String> keys = new CopyOnWriteArrayList<>();
    List<String> failures = new ArrayList<>();
    List<String> dispositions = new ArrayList<>();
    Def def = define(run.get("kind").asString(), keys);
    App app =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .instantSource(time::get)
                .environment(
                    Map.of(
                        "APP_ENV", "test",
                        "WORKFLOW_REPAIR_INTERVAL", "0s",
                        "PUSH_TICKET_KEY", "test-2026-a:5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc"))
                .shutdownHook(false)
                .build());
    Databases.declare(app);
    UseCases.declare(app);
    Partitions.declare(app);
    Pushes.declare(app);
    Workflows.Declared decl = Workflows.declare(app);
    record Services(Database db, Workflows wf, UseCases uc, Events events) {}
    String runId;
    try (Running<Services> running =
        app.start(
            boot -> {
              Databases dbs = Databases.build(boot);
              Database db = dbs.defaultInstance();
              Partitions.Builder pb = Partitions.builder(boot, dbs);
              for (var tbl : Workflows.tables(Retention.dropAfter(Duration.ofDays(90)))) {
                pb.table(tbl);
              }
              Pushes pushes =
                  Pushes.builder(boot, db).application(new ApplicationCode("orders")).topic("orders:workflow:{id}", "orders:workflow:view").build();
              Workflows wf = Workflows.builder(boot, decl, db, pb.build()).outbox(OutboxWriter.create(boot)).pushes(pushes).build();
              wf.register(def.spec());
              wf.deliverTo("orders", URI.create("https://orders.example.com/fc/dispatch/workflows"));
              return new Services(db, wf, UseCases.build(boot, db), Events.create(boot));
            })) {
      Services s = running.services();
      Context cx = Context.of(new ClientId("acme")).withPrincipal(new PrincipalId("usr_1"));
      AtomicReference<Function<Context, ModuleStep>> step = new AtomicReference<>();
      AtomicReference<String> id = new AtomicReference<>();
      UseCase<String, Acted> act =
          UseCase.named("act", String.class, Acted.class)
              .authorize(Authorize.PUBLIC)
              .execute(
                  (c, ref) ->
                      Plan.emit(new Acted(s.events().metadata(c, new EventType("orders", "test", "wf", "acted"), () -> ref), ref))
                          .andStep(step.get().apply(c)));
      step.set(
          c -> {
            WorkflowOptions.Started st = s.wf().start(c, def.kind(), new PIn(), WorkflowOptions.StartOptions.create());
            id.set(st.id());
            return st.step();
          });
      var started = s.uc().run(act, cx, "start");
      runId = id.get();
      if (runId == null) {
        throw new AssertionError("the run did not start: " + started);
      }
      WorkflowTestPlatform platform = WorkflowTestPlatform.of(s.wf(), time::get);
      for (JsonNode stepNode : run.get("steps")) {
        String name = stepNode.asString();
        try {
          if (name.equals("run")) {
            platform.run();
          } else if (name.startsWith("advance:")) {
            Duration d = Duration.ofSeconds(parseSeconds(name.substring("advance:".length())));
            time.updateAndGet(t -> t.plus(d));
          } else if (name.equals("resume")) {
            step.set(c -> s.wf().resume(c, APPROVAL.forKey("k1"), new PDecision(true)).step());
            var ignored = s.uc().run(act, cx, "resume");
          } else if (name.equals("cancel")) {
            step.set(c -> s.wf().cancel(c, id.get(), "no longer needed"));
            var ignored = s.uc().run(act, cx, "cancel");
          } else if (name.equals("ghost")) {
            try (var conn = DriverManager.getConnection(url, pg.username(), pg.password());
                var ps = conn.prepareStatement("UPDATE fw_workflow_runs SET workflow = 'ghost' WHERE id = ?")) {
              ps.setString(1, runId);
              ps.executeUpdate();
            }
          } else if (name.equals("deliver")) {
            var jobs = platform.jobs();
            if (jobs.isEmpty()) {
              failures.add("deliver: 0 jobs");
            } else {
              var job = jobs.getFirst();
              Context dcx = Context.ofService(job.client(), new PrincipalId(WorkflowTestPlatform.SERVICE_PRINCIPAL));
              WorkflowDisposition d = s.wf().deliver(dcx, job.delivery());
              dispositions.add("retryInMs=" + (d instanceof WorkflowDisposition.Retry r ? r.in().toMillis() : 0));
            }
          } else {
            throw new IllegalArgumentException("step " + name);
          }
        } catch (IllegalArgumentException e) {
          throw e;
        } catch (Exception e) {
          failures.add(name + ": " + e);
        }
      }
    }
    return mask(url, runId, keys, failures, dispositions);
  }

  private static long parseSeconds(String text) {
    return Duration.parse("PT" + text.toUpperCase(java.util.Locale.ROOT)).toSeconds();
  }

  // ---- reading and masking ------------------------------------------------------------------

  private static final List<String> TIME = List.of("started_at", "finished_at", "wake_at", "deadline_at", "progress_pushed_at", "cancel_requested_at");
  private static final Pattern ISO = Pattern.compile("(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?Z)");
  private static final Pattern DL = Pattern.compile(":dl:(\\d+)$");
  private static final List<String> JOB_KNOWN =
      List.of("id", "correlationId", "payload", "idempotencyKey", "scheduledFor", "code", "targetUrl", "kind", "source", "payloadContentType", "dataOnly", "externalId", "clientCode");

  private static String offset(long epochMs) {
    BigDecimal seconds = BigDecimal.valueOf(epochMs - T0.toEpochMilli()).movePointLeft(3).stripTrailingZeros();
    return "+" + (seconds.signum() == 0 ? "0" : seconds.toPlainString()) + "s";
  }

  private static String text(String s, String runId) {
    String out = s.replace(runId, "RUN");
    Matcher m = ISO.matcher(out);
    out = m.replaceAll(r -> offset(Instant.parse(r.group(1)).toEpochMilli()));
    Matcher d = DL.matcher(out);
    return d.replaceAll(r -> ":dl:" + offset(Long.parseLong(r.group(1)) * 1000));
  }

  private static JsonNode deep(JsonNode v, String runId) {
    if (v.isString()) {
      return JSON.getNodeFactory().stringNode(text(v.asString(), runId));
    }
    if (v.isArray()) {
      ArrayNode a = JSON.createArrayNode();
      v.forEach(x -> a.add(deep(x, runId)));
      return a;
    }
    if (v.isObject()) {
      ObjectNode o = JSON.createObjectNode();
      for (var e : v.properties()) {
        o.set(e.getKey(), deep(e.getValue(), runId));
      }
      return o;
    }
    return v;
  }

  private ObjectNode mask(String url, String runId, List<String> keys, List<String> failures, List<String> dispositions) throws Exception {
    ObjectNode out = JSON.createObjectNode();
    try (var conn = DriverManager.getConnection(url, pg.username(), pg.password())) {
      String t = "(extract(epoch from %s)*1000)::bigint::text AS %s";
      var runRows =
          query(
              conn,
              "SELECT workflow, state, current_state, stage, transitions::text AS transitions, state_attempts::text AS state_attempts, dispatch_seq::text AS dispatch_seq, "
                  + String.join(", ", TIME.stream().map(c -> t.formatted(c, c)).toList())
                  + ", cancel_reason, error_code, error_step, error_message, output::text AS output, data::text AS data FROM fw_workflow_runs WHERE id = ?",
              runId);
      ObjectNode run = JSON.createObjectNode();
      if (!runRows.isEmpty()) {
        TreeSet<String> names = new TreeSet<>();
        runRows.getFirst().propertyNames().forEach(names::add);
        for (String k : names) {
          JsonNode v = runRows.getFirst().get(k);
          run.set(k, TIME.contains(k) && !v.isNull() ? JSON.getNodeFactory().stringNode(offset(Long.parseLong(v.asString()))) : deep(v, runId));
        }
      }
      out.set("run", run);
      ArrayNode trs = JSON.createArrayNode();
      for (ObjectNode r :
          query(
              conn,
              "SELECT seq::text AS seq, state_name, state_kind, outcome, next_state, signal_token, attempts::text AS attempts, error_code, error_message, detail::text AS detail, actor_id, "
                  + t.formatted("started_at", "started_at") + ", " + t.formatted("finished_at", "finished_at")
                  + ", duration_ms::text AS duration_ms FROM fw_workflow_transitions WHERE run_id = ? ORDER BY seq",
              runId)) {
        ObjectNode o = JSON.createObjectNode();
        TreeSet<String> names = new TreeSet<>();
        r.propertyNames().forEach(names::add);
        for (String k : names) {
          JsonNode v = r.get(k);
          o.set(k, TIME.contains(k) && !v.isNull() ? JSON.getNodeFactory().stringNode(offset(Long.parseLong(v.asString()))) : deep(v, runId));
        }
        trs.add(o);
      }
      out.set("transitions", trs);
      ArrayNode jobs = JSON.createArrayNode();
      ArrayNode pushes = JSON.createArrayNode();
      ArrayNode events = JSON.createArrayNode();
      for (ObjectNode row :
          query(conn, "SELECT type, message_group, payload FROM outbox_messages WHERE type IN ('DISPATCH_JOB','PUSH','EVENT') ORDER BY created_at, ctid")) {
        String type = row.get("type").asString();
        JsonNode p = JSON.readTree(row.get("payload").asString());
        JsonNode group = row.get("message_group");
        if (type.equals("EVENT")) {
          if ("orders:test:wf:acted".equals(p.path("type").asString())) {
            continue;
          }
          ObjectNode e = JSON.createObjectNode();
          for (var f : p.properties()) {
            if (!List.of("correlationId", "causationId", "deduplicationId").contains(f.getKey())) {
              e.set(f.getKey(), f.getValue());
            }
          }
          if (e.has("data") && e.get("data").isString()) {
            e.set("data", JSON.readTree(e.get("data").asString()));
          }
          ArrayNode ctx = JSON.createArrayNode();
          for (JsonNode c : e.path("contextData")) {
            ObjectNode cc = (ObjectNode) c.deepCopy();
            if ("executionId".equals(c.path("key").asString())) {
              cc.put("value", "(generated)");
            }
            ctx.add(cc);
          }
          e.set("contextData", ctx);
          e.set("rowMessageGroup", group);
          events.add(deep(e, runId));
        } else if (type.equals("DISPATCH_JOB")) {
          ObjectNode j = JSON.createObjectNode();
          j.set("idempotencyKey", p.path("idempotencyKey").isMissingNode() ? JSON.nullNode() : p.get("idempotencyKey"));
          j.set("scheduledFor", p.path("scheduledFor").isMissingNode() ? JSON.nullNode() : p.get("scheduledFor"));
          j.set("code", p.path("code").isMissingNode() ? JSON.nullNode() : p.get("code"));
          j.set("payload", p.has("payload") ? JSON.readTree(p.get("payload").asString("{}")) : JSON.createObjectNode());
          j.set("messageGroup", group);
          TreeSet<String> extra = new TreeSet<>();
          p.propertyNames().forEach(extra::add);
          for (String k : extra) {
            if (!JOB_KNOWN.contains(k)) {
              j.set(k, p.get(k));
            }
          }
          jobs.add(deep(j, runId));
        } else {
          ObjectNode q = JSON.createObjectNode();
          for (var f : p.properties()) {
            if (!f.getKey().equals("pushId")) {
              q.set(f.getKey(), f.getValue());
            }
          }
          q.set("messageGroup", group);
          pushes.add(deep(q, runId));
        }
      }
      out.set("wakeJobs", jobs);
      out.set("pushes", pushes);
      out.set("events", events);
    }
    out.set("dispositions", JSON.valueToTree(dispositions));
    ArrayNode k = JSON.createArrayNode();
    keys.forEach(x -> k.add(text(x, runId)));
    out.set("externalKeys", k);
    out.set("failures", JSON.valueToTree(failures));
    return out;
  }

  private static List<ObjectNode> query(java.sql.Connection conn, String sql, String... args) throws Exception {
    List<ObjectNode> rows = new ArrayList<>();
    try (var ps = conn.prepareStatement(sql)) {
      for (int i = 0; i < args.length; i++) {
        ps.setString(i + 1, args[i]);
      }
      try (ResultSet rs = ps.executeQuery()) {
        ResultSetMetaData md = rs.getMetaData();
        while (rs.next()) {
          ObjectNode o = JSON.createObjectNode();
          for (int i = 1; i <= md.getColumnCount(); i++) {
            String v = rs.getString(i);
            if (v == null) {
              o.putNull(md.getColumnLabel(i));
            } else {
              o.put(md.getColumnLabel(i), v);
            }
          }
          rows.add(o);
        }
      }
    }
    return rows;
  }

  // ---- comparing ----------------------------------------------------------------------------

  private static void diff(String path, JsonNode expected, JsonNode actual, List<String> out) {
    if (expected.isObject() && actual.isObject()) {
      TreeSet<String> names = new TreeSet<>();
      expected.propertyNames().forEach(names::add);
      actual.propertyNames().forEach(names::add);
      for (String k : names) {
        if (!actual.has(k)) {
          out.add(path + "." + k + ": expected " + expected.get(k) + ", Java absent");
        } else if (!expected.has(k)) {
          out.add(path + "." + k + ": expected absent, Java " + actual.get(k));
        } else {
          diff(path + "." + k, expected.get(k), actual.get(k), out);
        }
      }
    } else if (expected.isArray() && actual.isArray()) {
      if (expected.size() != actual.size()) {
        out.add(path + ": expected " + expected.size() + " items, Java " + actual.size() + " (expected " + expected + ", Java " + actual + ")");
      }
      for (int i = 0; i < Math.min(expected.size(), actual.size()); i++) {
        diff(path + "[" + i + "]", expected.get(i), actual.get(i), out);
      }
    } else if (!expected.equals(actual)) {
      out.add(path + ": expected " + expected + ", Java " + actual);
    }
  }

  @Test
  void everyRunLeavesTheRecordOfTheVector(@TempDir Path dir) throws Exception {
    JsonNode runs = JsonVectors.read("workflows/ledger.json").get("runs");
    assertThat(runs.size()).isEqualTo(14);
    List<String> differences = new ArrayList<>();
    Iterator<Map.Entry<String, JsonNode>> it = runs.properties().iterator();
    while (it.hasNext()) {
      var entry = it.next();
      Path runDir = Files.createDirectory(dir.resolve(entry.getKey()));
      List<String> d = new ArrayList<>();
      try {
        diff(entry.getKey(), entry.getValue().get("expect"), record(entry.getKey(), entry.getValue(), runDir), d);
      } catch (Exception | AssertionError e) {
        d.add(entry.getKey() + ": the run could not be driven: " + e);
      }
      differences.addAll(d);
    }
    assertThat(differences).as("differences from conformance/workflows/ledger.json").isEmpty();
  }
}
