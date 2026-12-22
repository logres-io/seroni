package io.logres.seroni.workflow;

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
import java.time.InstantSource;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;

/** One database with the workflow tables, one clock, the wake jobs collected, an engine on it. */
final class WorkflowRig implements AutoCloseable {
  static final Instant T0 = Instant.parse("2026-12-18T09:00:00Z");
  private static final AtomicInteger DB_SEQ = new AtomicInteger();

  private final PostgresFixture pg;
  final AtomicReference<Instant> time = new AtomicReference<>(T0);
  final InstantSource clock = time::get;
  final Deque<DispatchJob> jobs = new ArrayDeque<>();
  final String url;
  final Running<Database> running;
  final Context cx = Context.ofService(new ClientId("acme"), new PrincipalId("svc_wf"));

  WorkflowRig(PostgresFixture pg, Path dir) throws Exception {
    this.pg = pg;
    String name = "wfrig_" + DB_SEQ.incrementAndGet();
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
    return engine(jobs::addLast);
  }

  /** An engine that gives its wake jobs to {@code emit}, once the transaction has committed. */
  Workflows engine(Consumer<DispatchJob> emit) {
    return Workflows.forFunction(
        "billing",
        URI.create("https://functions.internal/billing/workflows"),
        running.services().dataSource(),
        clock,
        WorkflowSink.direct((c, job) -> emit.accept(job), (c, ev) -> {}));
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
