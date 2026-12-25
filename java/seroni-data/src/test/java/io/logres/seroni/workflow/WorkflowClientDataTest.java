package io.logres.seroni.workflow;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.database.PostgresFixture;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** What the module does when a client leaves (workflows contract section 10). */
class WorkflowClientDataTest {

  private static final Token<String> DONE = Token.of("done", String.class);
  private static final List<String> TABLES = List.of("runs", "transitions", "resumes", "attributes", "unique_keys", "waits");

  private static PostgresFixture pg;

  @BeforeAll
  static void start() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stop() {
    pg.close();
  }

  private static Connection connect(WorkflowRig rig) throws SQLException {
    return DriverManager.getConnection(rig.url, pg.username(), pg.password());
  }

  private static void execute(WorkflowRig rig, String sql) throws SQLException {
    try (var conn = connect(rig);
        var st = conn.createStatement()) {
      st.executeUpdate(sql);
    }
  }

  /** How many rows each of the six tables has of a client. */
  private static List<String> rows(WorkflowRig rig, String client) throws Exception {
    List<String> out = new ArrayList<>();
    for (String t : TABLES) {
      out.add(rig.cell("SELECT count(*) FROM fw_workflow_" + t + " WHERE client_id = '" + client + "'"));
    }
    return out;
  }

  /** A waiting run of {@code acme} and of {@code beta} with a row in each table, and 250 ended copies of acme's. */
  private static String seed(WorkflowRig rig) throws Exception {
    Workflows wf = rig.engine();
    var kind = WorkflowKind.builder("leave", String.class, String.class, String.class).initialState("wait").build();
    wf.register(
        WorkflowSpec.define(kind, in -> in)
            .waitState(
                "wait",
                (meta, data) ->
                    WaitSpec.<String>create().onSignal(DONE.forKey("k"), (c, p) -> Transition.complete(p, c.data())),
                StateOptions.builder().terminal().build()));
    String run = "";
    for (String client : List.of("beta", "acme")) {
      Context cx = Context.ofService(new ClientId(client), new PrincipalId("svc_wf"));
      run = wf.startDirect(cx, kind, "secret", WorkflowOptions.StartOptions.create().unique("k").attr("order", "o1"));
      wf.deliver(cx, WorkflowDelivery.fromJson(rig.jobs.removeFirst().payload()));
      wf.resumeDirect(cx, DONE.forKey("k"), "yes", WorkflowOptions.ResumeOptions.create());
      rig.jobs.clear();
    }
    execute(
        rig,
        "INSERT INTO fw_workflow_transitions (run_id, seq, client_id, state_name, state_kind, outcome, actor_id, started_at, "
            + "finished_at) SELECT id, 50, client_id, 'wait', 'WAIT', 'WAIT', 'usr_1', created_at, created_at FROM fw_workflow_runs");
    execute(
        rig,
        "INSERT INTO fw_workflow_runs (id, client_id, workflow, state, current_state, correlation_id, created_at, updated_at, "
            + "finished_at) SELECT id || lpad(g::text, 4, '0'), client_id, workflow, 'COMPLETED', 'done', 'copy', created_at, "
            + "created_at, created_at FROM fw_workflow_runs, generate_series(1, 250) g WHERE client_id = 'acme'");
    assertThat(rows(rig, "acme")).doesNotContain("0");
    assertThat(rows(rig, "beta")).doesNotContain("0");
    return run;
  }

  @Test
  void theExportHasTheRunsAndTheirTransitionsPageByPage(@TempDir Path dir) throws Exception {
    try (WorkflowRig rig = new WorkflowRig(pg, dir);
        var conn = connect(rig)) {
      String run = seed(rig);
      List<String> names = new ArrayList<>();
      StringBuilder all = new StringBuilder();
      RunClientData.Lines out =
          (name, ndjson) -> {
            names.add(name);
            all.append(ndjson);
          };
      RunClientData.Page first = RunClientData.exportPage(conn, "acme", "", out);
      assertThat(first.count()).isEqualTo(200);
      assertThat(first.more()).isTrue();
      RunClientData.Page second = RunClientData.exportPage(conn, "acme", String.valueOf(first.last()), out);
      assertThat(second.count()).isEqualTo(51);
      assertThat(second.more()).isFalse();
      assertThat(names).containsExactly("runs", "transitions", "runs");
      List<String> lines = all.toString().lines().toList();
      assertThat(lines.stream().filter(l -> l.contains("\"id\":\"" + run)).distinct()).hasSize(251);
      List<Map<?, ?>> found = new ArrayList<>();
      for (String line : lines) {
        found.add(WorkflowJson.MAPPER.readValue(line, Map.class));
      }
      assertThat(found)
          .contains(
              Map.ofEntries(
                  Map.entry("runId", run),
                  Map.entry("seq", 50),
                  Map.entry("stateName", "wait"),
                  Map.entry("stateKind", "WAIT"),
                  Map.entry("outcome", "WAIT"),
                  Map.entry("attempts", 1),
                  Map.entry("actorId", "usr_1"),
                  Map.entry("startedAt", "2026-12-18T09:00:00Z"),
                  Map.entry("finishedAt", "2026-12-18T09:00:00Z"),
                  Map.entry("durationMs", 0)));
      assertThat(all.toString()).doesNotContain("secret", "beta");
      assertThat(RunClientData.exportPage(conn, "nobody", "", out)).isEqualTo(new RunClientData.Page(0, false, null));
      assertThat(names).hasSize(3);
    }
  }

  @Test
  void thePurgeWaitsForADeliveryAndLeavesNothingOfTheClient(@TempDir Path dir) throws Exception {
    try (WorkflowRig rig = new WorkflowRig(pg, dir);
        var delivery = connect(rig);
        var conn = connect(rig)) {
      String run = seed(rig);
      List<String> beta = rows(rig, "beta");
      delivery.setAutoCommit(false);
      assertThat(RunStore.tryLock(delivery, run)).isTrue();
      conn.setAutoCommit(false);
      var purge =
          CompletableFuture.supplyAsync(
              () -> {
                try {
                  RunClientData.Page page = RunClientData.purgePage(conn, "acme");
                  conn.commit();
                  return page;
                } catch (SQLException e) {
                  throw new IllegalStateException(e);
                }
              });
      String waiting =
          "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted "
              + "AND database = (SELECT oid FROM pg_database WHERE datname = current_database())";
      long end = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
      while (rig.cell(waiting).equals("0") && System.nanoTime() < end) {
        TimeUnit.MILLISECONDS.sleep(5);
      }
      assertThat(rig.cell(waiting)).as("it waits for the delivery").isEqualTo("1");
      try (var st = delivery.createStatement()) {
        st.executeUpdate(
            "INSERT INTO fw_workflow_transitions (run_id, seq, client_id, state_name, state_kind, outcome, started_at, finished_at) "
                + "VALUES ('" + run + "', 99, 'acme', 'x', 'TX', 'GOTO', now(), now())");
      }
      delivery.commit();
      assertThat(purge.get(20, TimeUnit.SECONDS)).isEqualTo(new RunClientData.Page(200, true, null));
      assertThat(RunClientData.purgePage(conn, "acme")).isEqualTo(new RunClientData.Page(51, false, null));
      conn.commit();
      assertThat(rows(rig, "acme")).containsOnly("0");
      assertThat(rows(rig, "beta")).isEqualTo(beta);
    }
  }
}
