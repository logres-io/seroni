package io.logres.seroni.workflow;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.conformance.JsonVectors;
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
import io.logres.seroni.partitions.Table;
import io.logres.seroni.usecase.Authorize;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.ModuleStep;
import io.logres.seroni.usecase.OutboxWriter;
import io.logres.seroni.usecase.Plan;
import io.logres.seroni.usecase.UseCase;
import io.logres.seroni.usecase.UseCaseResult;
import io.logres.seroni.usecase.UseCases;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * {@code conformance/workflows/tokens.json}: how long a run holds a wait token, and what a signal
 * for that token does at each moment. By default a token belongs to its wait (released when the
 * wait ends, its other stored signals discarded); a wait declared with {@link
 * WaitSpec#keepTokens()} keeps its tokens until the run ends. The kinds {@code t-release} and
 * {@code t-keep} are defined here as the vector's {@code kinds} say.
 */
class WorkflowTokensVectorTest {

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

  record TIn() {}

  record TData(List<Integer> got) {}

  record TOut(boolean ok) {}

  record TDecision(int v) {}

  record TGoOn() {}

  record Acted(EventMetadata metadata, String ref) implements DomainEvent {}

  static final Token<TDecision> DECISION = Token.of("decision", TDecision.class);
  static final Token<TGoOn> GO_ON = Token.of("go-on", TGoOn.class);

  record Def(WorkflowKind<TIn, TData, TOut> kind, WorkflowSpec<TIn, TData, TOut> spec) {}

  static Def define(String name) {
    boolean keep =
        switch (name) {
          case "t-release" -> false;
          case "t-keep" -> true;
          default -> throw new IllegalArgumentException("kind " + name);
        };
    WorkflowKind<TIn, TData, TOut> kind =
        WorkflowKind.builder(name, TIn.class, TData.class, TOut.class).initialState("ask").build();
    WorkflowSpec<TIn, TData, TOut> spec =
        WorkflowSpec.define(kind, in -> new TData(List.of()))
            .waitState(
                "ask",
                (meta, data) -> {
                  WaitSpec<TData> w =
                      WaitSpec.<TData>create()
                          .onSignal(
                              DECISION.forKey("k1"),
                              (sc, p) -> {
                                List<Integer> got = new ArrayList<>(sc.data().got());
                                got.add(p == null ? 0 : p.v());
                                TData next = new TData(got);
                                return got.size() == 2
                                    ? Transition.complete(new TOut(true), next)
                                    : Transition.goTo("hold", next);
                              })
                          .withTimeout(Duration.ofHours(1), "hold");
                  return keep ? w.keepTokens() : w;
                },
                StateOptions.builder().transitionsTo("hold").timeoutTarget("hold").terminal().build())
            .waitState(
                "hold",
                (meta, data) ->
                    WaitSpec.<TData>create()
                        .onSignal(GO_ON.forKey("k1"), (sc, p) -> Transition.goTo("ask", sc.data())),
                StateOptions.builder().transitionsTo("ask").build());
    return new Def(kind, spec);
  }

  private static TokenRef<?> tokenRef(String raw) {
    return switch (raw) {
      case "decision:k1" -> DECISION.forKey("k1");
      case "go-on:k1" -> GO_ON.forKey("k1");
      default -> throw new IllegalArgumentException("token " + raw);
    };
  }

  // ---- one case -----------------------------------------------------------------------------

  /** Drives one case and returns every difference from the vector. */
  private List<String> runCase(JsonNode c, Path dir) throws Exception {
    String caseName = c.get("name").asString();
    String dbName = "tokensvec_" + DB_SEQ.incrementAndGet();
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
    List<String> out = new ArrayList<>();
    Def def = define(c.get("kind").asString());
    App app =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .instantSource(time::get)
                .environment(Map.of("APP_ENV", "test", "WORKFLOW_REPAIR_INTERVAL", "0s"))
                .shutdownHook(false)
                .build());
    Databases.declare(app);
    UseCases.declare(app);
    Partitions.declare(app);
    Workflows.Declared decl = Workflows.declare(app);
    record Services(Database db, Workflows wf, UseCases uc, Events events) {}
    try (Running<Services> running =
        app.start(
            boot -> {
              Databases dbs = Databases.build(boot);
              Database db = dbs.defaultInstance();
              Partitions.Builder pb = Partitions.builder(boot, dbs);
              for (Table tbl : Workflows.tables(Retention.dropAfter(Duration.ofDays(90)))) {
                pb.table(tbl);
              }
              Workflows wf = Workflows.builder(boot, decl, db, pb.build()).outbox(OutboxWriter.create(boot)).build();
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
                  (ctx, ref) ->
                      Plan.emit(new Acted(s.events().metadata(ctx, new EventType("orders", "test", "wf", "acted"), () -> ref), ref))
                          .andStep(step.get().apply(ctx)));

      WorkflowOptions.StartOptions startOptions = WorkflowOptions.StartOptions.create();
      for (JsonNode claim : c.path("claim")) {
        startOptions.claim(tokenRef(claim.asString()));
      }
      step.set(
          ctx -> {
            WorkflowOptions.Started st = s.wf().start(ctx, def.kind(), new TIn(), startOptions);
            id.set(st.id());
            return st.step();
          });
      UseCaseResult<Acted> started = s.uc().run(act, cx, "start");
      String runId = id.get();
      if (!(started instanceof UseCaseResult.Committed<Acted>) || runId == null) {
        return List.of(caseName + ": the run did not start: " + started);
      }

      WorkflowTestPlatform platform = WorkflowTestPlatform.of(s.wf(), time::get);
      int index = 0;
      for (JsonNode st : c.get("steps")) {
        String where = caseName + " step " + index++;
        if (st.has("resume")) {
          String token = st.get("resume").asString();
          step.set(ctx -> resumeStep(s.wf(), ctx, token, st.get("data")));
          UseCaseResult<Acted> r = s.uc().run(act, cx, "resume " + token);
          String outcome =
              switch (r) {
                case UseCaseResult.Committed<Acted> _ -> "stored";
                case UseCaseResult.Failed<Acted> f
                    when f.error().code().equals(Workflows.CODE_WAIT_NOT_FOUND)
                        && f.error().httpStatus() == 404 ->
                    "not_found";
                default -> "other: " + r;
              };
          String expected = st.get("outcome").asString();
          if (!outcome.equals(expected)) {
            out.add(where + " (resume " + token + " " + st.get("data") + "): expected " + expected + ", Java " + outcome);
          }
        } else if (st.has("deliver")) {
          platform.run();
        } else if (st.has("advance")) {
          Duration d = Duration.parse("PT" + st.get("advance").asString().toUpperCase(Locale.ROOT));
          time.updateAndGet(t -> t.plus(d));
        } else {
          throw new IllegalArgumentException(where + ": unknown step " + st);
        }
      }
      checkExpect(caseName, c.get("expect"), url, runId, out);
    }
    return out;
  }

  private static ModuleStep resumeStep(Workflows wf, Context ctx, String token, JsonNode data) {
    WorkflowOptions.ResumeOptions ro = WorkflowOptions.ResumeOptions.create().requireActive();
    return switch (token) {
      case "decision:k1" ->
          wf.resume(ctx, DECISION.forKey("k1"), JSON.treeToValue(data, TDecision.class), ro).step();
      case "go-on:k1" -> wf.resume(ctx, GO_ON.forKey("k1"), new TGoOn(), ro).step();
      default -> throw new IllegalArgumentException("token " + token);
    };
  }

  private static void checkExpect(String caseName, JsonNode expect, String url, String runId, List<String> out)
      throws Exception {
    try (Connection conn = DriverManager.getConnection(url, pg.username(), pg.password());
        PreparedStatement ps =
            conn.prepareStatement("SELECT state, current_state, data::text FROM fw_workflow_runs WHERE id = ?")) {
      ps.setString(1, runId);
      try (ResultSet rs = ps.executeQuery()) {
        if (!rs.next()) {
          out.add(caseName + ": the run's row is missing");
          return;
        }
        String status = rs.getString(1);
        String state = rs.getString(2);
        JsonNode got = JSON.readTree(rs.getString(3)).path("got");
        if (!expect.get("status").asString().equals(status)) {
          out.add(caseName + ": status expected " + expect.get("status").asString() + ", Java " + status);
        }
        if (!expect.get("got").equals(got)) {
          out.add(caseName + ": got expected " + expect.get("got") + ", Java " + got);
        }
        if (expect.has("state") && !expect.get("state").asString().equals(state)) {
          out.add(caseName + ": state expected " + expect.get("state").asString() + ", Java " + state);
        }
      }
    }
  }

  @Test
  void everyCaseGivesTheOutcomesOfTheVector(@TempDir Path dir) throws Exception {
    JsonNode doc = JsonVectors.read("workflows/tokens.json");
    JsonNode cases = doc.get("cases");
    assertThat(cases.size()).isEqualTo(7);
    List<String> differences = new ArrayList<>();
    int n = 0;
    for (JsonNode c : cases) {
      Path caseDir = Files.createDirectory(dir.resolve("case" + n++));
      try {
        differences.addAll(runCase(c, caseDir));
      } catch (Exception | AssertionError e) {
        differences.add(c.get("name").asString() + ": the case could not be driven: " + e);
      }
    }
    assertThat(differences).as("differences from conformance/workflows/tokens.json").isEmpty();
  }
}
