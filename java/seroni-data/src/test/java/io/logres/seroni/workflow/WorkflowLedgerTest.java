package io.logres.seroni.workflow;

import static org.assertj.core.api.Assertions.assertThat;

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
import io.logres.seroni.usecase.DispatchJob;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import java.time.InstantSource;

/**
 * The run's ledger ({@code fw_workflow_transitions} and the {@code transitions} count of the run)
 * and the deferral of a run of a workflow this process does not have, as Go
 * ({@code go/workflow/worker.go}) and TypeScript ({@code ts/packages/workflow/src/worker.ts}) keep
 * them. Runs in function mode (no outbox): wake jobs are collected and delivered by the test.
 */
class WorkflowLedgerTest {

  record Data(String text) {}

  private static final AtomicInteger DB_SEQ = new AtomicInteger();
  private static PostgresFixture pg;

  @BeforeAll
  static void start() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stop() {
    pg.close();
  }

  private static final Instant T0 = Instant.parse("2026-12-18T09:00:00Z");

  /** One database with the workflow tables, one clock, the wake jobs collected, an engine on it. */
  private static final class Rig implements AutoCloseable {
    final AtomicReference<Instant> time = new AtomicReference<>(T0);
    final InstantSource clock = time::get;
    final Deque<DispatchJob> jobs = new ArrayDeque<>();
    final String url;
    final Running<Database> running;
    final Context cx = Context.ofService(new ClientId("acme"), new PrincipalId("svc_wf"));

    Rig(Path dir) throws Exception {
      String name = "ledger_" + DB_SEQ.incrementAndGet();
      pg.createDatabase(name);
      url = pg.jdbcUrl(name);
      Files.writeString(
          dir.resolve("application.yaml"),
          """
          database:
            default: main
            instances:
              main: { url: %s, username: %s, password: %s }
          """
              .formatted(url, pg.username(), pg.password()));
      App app =
          App.create(
              "billing",
              AppOptions.builder()
                  .configDirectory(dir)
                  .instantSource(clock)
                  .environment(Map.of("APP_ENV", "test"))
                  .shutdownHook(false)
                  .build());
      Databases.declare(app);
      Partitions.declare(app);
      Workflows.declare(app);
      running =
          app.start(
              boot -> {
                Databases dbs = Databases.build(boot);
                Partitions.Builder pb = Partitions.builder(boot, dbs);
                for (var tbl : Workflows.tables(Retention.dropAfter(Duration.ofDays(90)))) {
                  pb.table(tbl);
                }
                pb.build();
                return dbs.defaultInstance();
              });
    }

    Workflows engine() {
      return Workflows.forFunction(
          "billing",
          URI.create("https://functions.internal/billing/workflows"),
          running.services().dataSource(),
          clock,
          WorkflowSink.direct((c, job) -> jobs.addLast(job), (c, ev) -> {}));
    }

    /** Delivers the collected wake jobs (the ones due now) to {@code wf} until none is left. */
    List<WorkflowDisposition> drain(Workflows wf) {
      List<WorkflowDisposition> out = new ArrayList<>();
      while (!jobs.isEmpty() && (jobs.peekFirst().scheduledFor() == null || !jobs.peekFirst().scheduledFor().isAfter(time.get()))) {
        out.add(wf.deliver(cx, WorkflowDelivery.fromJson(jobs.removeFirst().payload())));
      }
      return out;
    }

    List<String> ledger(String runId) throws Exception {
      List<String> rows = new ArrayList<>();
      try (var conn = DriverManager.getConnection(url, pg.username(), pg.password());
          var ps =
              conn.prepareStatement(
                  "SELECT seq, state_name, state_kind, outcome, next_state, signal_token, attempts, error_code, "
                      + "started_at, finished_at, duration_ms FROM fw_workflow_transitions WHERE run_id = ? ORDER BY seq")) {
        ps.setString(1, runId);
        try (ResultSet rs = ps.executeQuery()) {
          while (rs.next()) {
            rows.add(
                rs.getInt(1) + "|" + rs.getString(2) + "|" + rs.getString(3) + "|" + rs.getString(4) + "|"
                    + rs.getString(5) + "|" + rs.getString(6) + "|" + rs.getInt(7) + "|" + rs.getString(8) + "|"
                    + rs.getTimestamp(9).toInstant() + "|" + rs.getTimestamp(10).toInstant() + "|" + rs.getLong(11));
          }
        }
      }
      return rows;
    }

    String cell(String sql) throws Exception {
      try (var conn = DriverManager.getConnection(url, pg.username(), pg.password());
          var ps = conn.prepareStatement(sql);
          ResultSet rs = ps.executeQuery()) {
        rs.next();
        return rs.getString(1);
      }
    }

    String column(String runId, String column) throws Exception {
      try (var conn = DriverManager.getConnection(url, pg.username(), pg.password());
          var ps = conn.prepareStatement("SELECT " + column + " FROM fw_workflow_runs WHERE id = ?")) {
        ps.setString(1, runId);
        try (ResultSet rs = ps.executeQuery()) {
          rs.next();
          return rs.getString(1);
        }
      }
    }

    @Override
    public void close() {
      running.close();
    }
  }

  private static String at(Instant t) {
    return t.toString();
  }

  @Test
  void aWaitWhoseTimeoutTargetTheStateDidNotDeclareFailsTheRunWhenTheWaitIsEnteredAndLeavesNoWaitRowOrTimer(
      @TempDir Path dir) throws Exception {
    try (Rig rig = new Rig(dir)) {
      Workflows wf = rig.engine();
      Token<String> approval = Token.of("approval", String.class);
      WorkflowKind<String, Data, String> kind =
          WorkflowKind.builder("undeclared-timeout", String.class, Data.class, String.class).initialState("prepare").build();
      wf.register(
          WorkflowSpec.define(kind, in -> new Data(in))
              // "expired" is reachable through prepare, so registration passes; the wait's own timeout
              // target is only known when the wait's function has run
              .txState("prepare", ctx -> Transition.goTo("approve", ctx.data()), StateOptions.builder().transitionsTo("approve", "expired").build())
              .waitState(
                  "approve",
                  (meta, data) ->
                      WaitSpec.<Data>create()
                          .onSignal(approval.forKey(meta.id()), (sc, payload) -> Transition.goTo("paid", sc.data()), WaitMeta.forRole("finance", "Approve"))
                          .withTimeout(Duration.ofDays(3), "expired", null),
                  StateOptions.builder().transitionsTo("paid").build())
              .txState("paid", ctx -> Transition.complete("paid", ctx.data()), StateOptions.builder().terminal().build())
              .txState("expired", ctx -> Transition.complete("expired", ctx.data()), StateOptions.builder().terminal().build()));
      String runId = wf.startDirect(rig.cx, kind, "inv_1", WorkflowOptions.StartOptions.create());
      rig.drain(wf);

      // no time has passed: the run is already over
      assertThat(rig.column(runId, "state")).isEqualTo("FAILED");
      assertThat(rig.column(runId, "error_code")).isEqualTo("UNDECLARED_TRANSITION");
      assertThat(rig.column(runId, "error_message")).contains("approve").contains("expired");
      assertThat(rig.cell("SELECT count(*) FROM fw_workflow_waits WHERE run_id = '" + runId + "'")).isEqualTo("0");
      assertThat(rig.jobs).as("no wake timer is left").isEmpty();
    }
  }

  @Test
  void aRunThatWaitsIsResumedAndEndsKeepsEveryTransitionInTheLedger(@TempDir Path dir) throws Exception {
    try (Rig rig = new Rig(dir)) {
      Workflows wf = rig.engine();
      Token<String> approval = Token.of("approval", String.class);
      WorkflowKind<String, Data, String> kind =
          WorkflowKind.builder("approvals", String.class, Data.class, String.class).initialState("prepare").build();
      wf.register(
          WorkflowSpec.define(kind, in -> new Data(in))
              .txState("prepare", ctx -> Transition.goTo("approve", ctx.data()), StateOptions.builder().transitionsTo("approve").build())
              .waitState(
                  "approve",
                  (meta, data) ->
                      WaitSpec.<Data>create()
                          .onSignal(approval.forKey(meta.id()), (sc, payload) -> Transition.goTo("pay", sc.data()), WaitMeta.forRole("finance", "Approve")),
                  StateOptions.builder().transitionsTo("pay").build())
              .externalState(
                  "pay",
                  ctx -> Transition.complete("key=" + ctx.idempotencyKey(), ctx.data()),
                  StateOptions.builder().terminal().build()));
      String runId = wf.startDirect(rig.cx, kind, "inv_1", WorkflowOptions.StartOptions.create());
      rig.drain(wf);

      assertThat(rig.column(runId, "state")).isEqualTo("WAITING");
      assertThat(rig.column(runId, "transitions")).as("prepare to approve, then entering the wait").isEqualTo("2");
      assertThat(rig.ledger(runId))
          .containsExactly(
              "1|prepare|TX|GOTO|approve|null|1|null|" + at(T0) + "|" + at(T0) + "|0",
              "2|approve|WAIT|WAIT|null|approval:" + runId + "|1|null|" + at(T0) + "|" + at(T0) + "|0");

      wf.resumeDirect(rig.cx, approval.forKey(runId), "ok", WorkflowOptions.ResumeOptions.create().requireActive());
      rig.drain(wf);

      assertThat(rig.column(runId, "state")).isEqualTo("COMPLETED");
      assertThat(rig.column(runId, "transitions")).isEqualTo("4");
      assertThat(rig.ledger(runId))
          .containsExactly(
              "1|prepare|TX|GOTO|approve|null|1|null|" + at(T0) + "|" + at(T0) + "|0",
              "2|approve|WAIT|WAIT|null|approval:" + runId + "|1|null|" + at(T0) + "|" + at(T0) + "|0",
              "3|approve|WAIT|RESUMED|pay|approval:" + runId + "|1|null|" + at(T0) + "|" + at(T0) + "|0",
              "4|pay|EXTERNAL|COMPLETED|null|null|1|null|" + at(T0) + "|" + at(T0) + "|0");
      // The external state's idempotency key is {run}:{state}:{transitions}: 3 after the wait was counted.
      assertThat(rig.column(runId, "output")).isEqualTo("\"key=" + runId + ":pay:3\"");
    }
  }

  @Test
  void aRunEndsWithEveryTransitionCountedWhetherItCompletesOrFailsPermanently(@TempDir Path dir) throws Exception {
    try (Rig rig = new Rig(dir)) {
      Workflows wf = rig.engine();
      WorkflowKind<String, Data, String> ok =
          WorkflowKind.builder("tiny-ok", String.class, Data.class, String.class).initialState("a").build();
      wf.register(
          WorkflowSpec.define(ok, in -> new Data(in))
              .txState("a", ctx -> Transition.goTo("b", ctx.data()), StateOptions.builder().transitionsTo("b").build())
              .txState("b", ctx -> Transition.complete("done", ctx.data()), StateOptions.builder().terminal().build()));
      WorkflowKind<String, Data, String> bad =
          WorkflowKind.builder("tiny-bad", String.class, Data.class, String.class).initialState("a").build();
      wf.register(
          WorkflowSpec.define(bad, in -> new Data(in))
              .txState("a", ctx -> Transition.goTo("b", ctx.data()), StateOptions.builder().transitionsTo("b").build())
              .txState(
                  "b",
                  ctx -> {
                    throw WorkflowExceptions.fatal("BOOM", "no retry");
                  },
                  StateOptions.builder().terminal().build()));
      String okId = wf.startDirect(rig.cx, ok, "x", WorkflowOptions.StartOptions.create());
      String badId = wf.startDirect(rig.cx, bad, "x", WorkflowOptions.StartOptions.create());
      rig.drain(wf);

      assertThat(rig.column(okId, "state")).isEqualTo("COMPLETED");
      assertThat(rig.column(okId, "transitions")).isEqualTo("2");
      assertThat(rig.ledger(okId)).extracting(r -> r.substring(0, r.indexOf('|', 2) + 1) + r.split("\\|")[3]).containsExactly("1|a|GOTO", "2|b|COMPLETED");
      assertThat(rig.column(badId, "state")).isEqualTo("FAILED");
      assertThat(rig.column(badId, "transitions")).isEqualTo("2");
      assertThat(rig.ledger(badId)).extracting(r -> r.substring(0, r.indexOf('|', 2) + 1) + r.split("\\|")[3] + "|" + r.split("\\|")[7]).containsExactly("1|a|GOTO|null", "2|b|FAILED|BOOM");
    }
  }

  @Test
  void aRunOfAWorkflowThisProcessDoesNotHaveIsDeferredAndLeftAloneForAnotherInstance(@TempDir Path dir) throws Exception {
    try (Rig rig = new Rig(dir)) {
      WorkflowKind<String, Data, String> kind =
          WorkflowKind.builder("new-flow", String.class, Data.class, String.class).initialState("a").build();
      WorkflowSpec<String, Data, String> spec =
          WorkflowSpec.define(kind, in -> new Data(in))
              .txState("a", ctx -> Transition.complete("done", ctx.data()), StateOptions.builder().terminal().build());
      Workflows newInstance = rig.engine();
      newInstance.register(spec);
      Workflows oldInstance = rig.engine(); // a rolling deploy: this one has not got the workflow yet
      String runId = newInstance.startDirect(rig.cx, kind, "x", WorkflowOptions.StartOptions.create());
      DispatchJob wake = rig.jobs.peekFirst();

      WorkflowDisposition answer = oldInstance.deliver(rig.cx, WorkflowDelivery.fromJson(wake.payload()));

      assertThat(answer).isEqualTo(WorkflowDisposition.retry(Duration.ofSeconds(30)));
      assertThat(rig.column(runId, "state")).as("not failed, not started").isEqualTo("QUEUED");
      assertThat(rig.column(runId, "transitions")).isEqualTo("0");
      assertThat(rig.ledger(runId)).isEmpty();
      assertThat(rig.jobs).as("no job was written or consumed").hasSize(1);

      assertThat(newInstance.deliver(rig.cx, WorkflowDelivery.fromJson(wake.payload()))).isEqualTo(WorkflowDisposition.ACK);
      assertThat(rig.column(runId, "state")).isEqualTo("COMPLETED");
    }
  }

  @Test
  void everyAttemptOfOneEntryIntoAnExternalStateHasTheSameIdempotencyKey(@TempDir Path dir) throws Exception {
    try (Rig rig = new Rig(dir)) {
      Workflows wf = rig.engine();
      List<String> keys = new ArrayList<>();
      List<Integer> attempts = new ArrayList<>();
      AtomicInteger calls = new AtomicInteger();
      WorkflowKind<String, Data, String> kind =
          WorkflowKind.builder("payer", String.class, Data.class, String.class).initialState("pay").build();
      wf.register(
          WorkflowSpec.define(kind, in -> new Data(in))
              .externalState(
                  "pay",
                  ctx -> {
                    keys.add(ctx.idempotencyKey());
                    attempts.add(ctx.attempt());
                    int call = calls.getAndIncrement();
                    if (call == 0) {
                      throw WorkflowExceptions.retryAfter(Duration.ofSeconds(30), new RuntimeException("busy"));
                    }
                    return call < 3 ? Transition.goTo("mid", ctx.data()) : Transition.complete("done", ctx.data());
                  },
                  StateOptions.builder().terminal().retries(3).transitionsTo("mid").build())
              .txState("mid", ctx -> Transition.goTo("pay", ctx.data()), StateOptions.builder().transitionsTo("pay").build()));
      String runId = wf.startDirect(rig.cx, kind, "x", WorkflowOptions.StartOptions.create());
      rig.drain(wf);
      assertThat(rig.column(runId, "state")).isEqualTo("RETRYING");
      rig.time.updateAndGet(t -> t.plusSeconds(31)); // also a later delivery, as after a restart
      rig.drain(wf);

      assertThat(rig.column(runId, "state")).isEqualTo("COMPLETED");
      assertThat(attempts).containsExactly(1, 2, 1, 1);
      // entry 1: attempt 1 (a RETRY row follows) and attempt 2 share one key
      assertThat(keys.get(0)).isEqualTo(runId + ":pay:0").isEqualTo(keys.get(1));
      // a later entry into the same state is a different key
      assertThat(keys.get(2)).isNotEqualTo(keys.get(1)).startsWith(runId + ":pay:");
      assertThat(keys).hasSize(4);
    }
  }

  @Test
  void cancellingARunWritesTheSystemCancelledRowAndCountsIt(@TempDir Path dir) throws Exception {
    try (Rig rig = new Rig(dir)) {
      Workflows wf = rig.engine();
      Token<String> approval = Token.of("approval", String.class);
      WorkflowKind<String, Data, String> kind =
          WorkflowKind.builder("approvals", String.class, Data.class, String.class).initialState("approve").build();
      wf.register(
          WorkflowSpec.define(kind, in -> new Data(in))
              .waitState(
                  "approve",
                  (meta, data) ->
                      WaitSpec.<Data>create()
                          .onSignal(approval.forKey(meta.id()), (sc, payload) -> Transition.complete("ok", sc.data()), WaitMeta.forRole("finance", "Approve")),
                  StateOptions.builder().terminal().build()));
      String runId = wf.startDirect(rig.cx, kind, "inv_1", WorkflowOptions.StartOptions.create());
      rig.drain(wf);
      assertThat(rig.column(runId, "transitions")).isEqualTo("1");

      rig.time.updateAndGet(t -> t.plusSeconds(5));
      wf.cancelDirect(rig.cx, runId, "customer withdrew");
      // A cancel is two steps: the mark and a wake job, then the run ends at its next turn.
      assertThat(rig.column(runId, "state")).isEqualTo("WAITING");
      assertThat(rig.column(runId, "cancel_reason")).isEqualTo("customer withdrew");
      assertThat(rig.column(runId, "cancel_requested_by")).isEqualTo("svc_wf");
      rig.drain(wf);

      Instant later = T0.plusSeconds(5);
      assertThat(rig.column(runId, "state")).isEqualTo("CANCELLED");
      assertThat(rig.column(runId, "transitions")).isEqualTo("2");
      assertThat(rig.ledger(runId))
          .containsExactly(
              "1|approve|WAIT|WAIT|null|approval:" + runId + "|1|null|" + at(T0) + "|" + at(T0) + "|0",
              "2|approve|SYSTEM|CANCELLED|null|null|1|null|" + at(later) + "|" + at(later) + "|0");
      // The reason is stored only in cancel_reason: no error_message on the row or on the run.
      assertThat(rig.cell("SELECT COALESCE(error_message, '-') || '/' || actor_id FROM fw_workflow_transitions WHERE run_id = '" + runId + "' AND seq = 2"))
          .isEqualTo("-/svc_wf");
      assertThat(rig.column(runId, "error_message")).isNull();
      assertThat(rig.column(runId, "error_code")).isNull();
      // The view agrees with Go and TypeScript: no error message, the reason in its own field.
      WorkflowViews.RunView view = wf.view(rig.cx, runId).orElseThrow();
      assertThat(view.errorMessage()).isNull();
      assertThat(view.cancelRequested()).isTrue();
      assertThat(view.cancelReason()).isEqualTo("customer withdrew");
    }
  }
}
