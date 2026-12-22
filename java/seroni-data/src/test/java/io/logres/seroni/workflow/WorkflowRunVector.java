package io.logres.seroni.workflow;

import com.fasterxml.jackson.annotation.JsonInclude;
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
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Plays the runs of a workflow vector and compares the record each one leaves. {@code
 * ledger.json} and {@code failures.json} have the same runs, steps, masking and record; a subclass
 * defines the kinds of one of them, as its {@code kinds} member says, and the steps only it has.
 * The record is read from Postgres and masked as the vector's {@code masking} says before it is
 * compared member by member.
 */
abstract class WorkflowRunVector {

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

  static WorkflowKind.Builder<PIn, PData, POut> kindOf(String name, String initial) {
    return WorkflowKind.builder(name, PIn.class, PData.class, POut.class).initialState(initial);
  }

  static StateOptions.Builder opts() {
    return StateOptions.builder();
  }

  // ---- one run ------------------------------------------------------------------------------

  /** What a step of a vector's own can reach of the run it is applied to. */
  record Rig(
      Workflows workflows,
      WorkflowTestPlatform platform,
      Starter starter,
      List<String> dispositions,
      Set<String> hidden) {

    /** Delivers a job as the platform would, for its client, by the service principal. */
    WorkflowDisposition deliver(WorkflowTestPlatform.Job job) {
      Context cx = Context.ofService(job.client(), new PrincipalId(WorkflowTestPlatform.SERVICE_PRINCIPAL));
      return workflows.deliver(cx, job.delivery());
    }

    void dispose(WorkflowDisposition d) {
      dispositions.add("retryInMs=" + (d instanceof WorkflowDisposition.Retry r ? r.in().toMillis() : 0));
    }
  }

  /** Starts a run of a kind inside a use case for acme by usr_1 and answers its id. */
  interface Starter {
    String start(WorkflowKind<PIn, PData, POut> kind);
  }

  /** The kind named {@code name}; {@code workflows} is set once the application is built. */
  abstract Def define(String name, List<String> keys, AtomicReference<Workflows> workflows);

  /** Kinds besides the run's own, registered with it. */
  List<Def> others() {
    return List.of();
  }

  /** SQL run on the new database before the application starts. */
  @Nullable String setupSql() {
    return null;
  }

  /** Applies a step only this vector has. */
  void step(String name, Rig rig) throws Exception {
    throw new IllegalArgumentException("step " + name);
  }

  /** Adds what only this vector's record has. */
  void complete(ObjectNode record, Connection conn, String runId) throws Exception {}

  /** The record of one run, masked, as the vector's {@code expect} holds it. */
  private ObjectNode record(JsonNode run, Path dir) throws Exception {
    String dbName = "ledgervec_" + DB_SEQ.incrementAndGet();
    pg.createDatabase(dbName);
    String url = pg.jdbcUrl(dbName);
    if (setupSql() != null) {
      pg.execute(url, setupSql());
    }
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
    Set<String> hidden = new HashSet<>();
    AtomicReference<Workflows> workflows = new AtomicReference<>();
    Def def = define(run.get("kind").asString(), keys, workflows);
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
              others().forEach(o -> wf.register(o.spec()));
              workflows.set(wf);
              wf.deliverTo("orders", URI.create("https://orders.example.com/fc/dispatch/workflows"));
              return new Services(db, wf, UseCases.build(boot, db), Events.create(boot));
            })) {
      Services s = running.services();
      Context cx = Context.of(new ClientId("acme")).withPrincipal(new PrincipalId("usr_1"));
      AtomicReference<Function<Context, ModuleStep>> step = new AtomicReference<>();
      UseCase<String, Acted> act =
          UseCase.named("act", String.class, Acted.class)
              .authorize(Authorize.PUBLIC)
              .execute(
                  (c, ref) ->
                      Plan.emit(new Acted(s.events().metadata(c, new EventType("orders", "test", "wf", "acted"), () -> ref), ref))
                          .andStep(step.get().apply(c)));
      Starter starter =
          kind -> {
            AtomicReference<String> id = new AtomicReference<>();
            step.set(
                c -> {
                  WorkflowOptions.Started st = s.wf().start(c, kind, new PIn(), WorkflowOptions.StartOptions.create());
                  id.set(st.id());
                  return st.step();
                });
            var started = s.uc().run(act, cx, "start");
            if (id.get() == null) {
              throw new AssertionError("the run did not start: " + started);
            }
            return id.get();
          };
      runId = starter.start(def.kind());
      WorkflowTestPlatform platform = WorkflowTestPlatform.of(s.wf(), time::get);
      Rig rig = new Rig(s.wf(), platform, starter, dispositions, hidden);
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
            step.set(c -> s.wf().cancel(c, runId, "no longer needed"));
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
              rig.dispose(rig.deliver(jobs.getFirst()));
            }
          } else {
            step(name, rig);
          }
        } catch (IllegalArgumentException e) {
          throw e;
        } catch (Exception e) {
          failures.add(name + ": " + e);
        }
      }
    }
    return mask(url, runId, keys, failures, dispositions, hidden);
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

  private ObjectNode mask(
      String url, String runId, List<String> keys, List<String> failures, List<String> dispositions, Set<String> hidden) throws Exception {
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
        if (hidden.stream().anyMatch(row.get("payload").asString()::contains)) {
          continue;
        }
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
      complete(out, conn, runId);
    }
    out.set("dispositions", JSON.valueToTree(dispositions));
    ArrayNode k = JSON.createArrayNode();
    keys.forEach(x -> k.add(text(x, runId)));
    out.set("externalKeys", k);
    out.set("failures", JSON.valueToTree(failures));
    return out;
  }

  static List<ObjectNode> query(Connection conn, String sql, String... args) throws Exception {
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

  /** Runs every run of a vector and answers how its records differ from the expected ones. */
  List<String> differences(JsonNode runs, Path dir) throws Exception {
    List<String> differences = new ArrayList<>();
    for (var entry : runs.properties()) {
      Path runDir = Files.createDirectory(dir.resolve(entry.getKey()));
      try {
        diff(entry.getKey(), entry.getValue().get("expect"), record(entry.getValue(), runDir), differences);
      } catch (Exception | AssertionError e) {
        differences.add(entry.getKey() + ": the run could not be driven: " + e);
      }
    }
    return differences;
  }
}
