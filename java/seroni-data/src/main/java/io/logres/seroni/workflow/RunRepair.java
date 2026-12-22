package io.logres.seroni.workflow;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.context.PrincipalKind;
import io.logres.seroni.core.ErrorLog;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.List;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/** Finds the runs whose wake-up was lost and advances them. */
final class RunRepair {

  private static final Logger LOG = LoggerFactory.getLogger(Workflows.class);
  private static final PrincipalId PRINCIPAL = new PrincipalId("svc_workflow_repair");
  private static final int PAGE = 100;

  /**
   * A RUNNING run has no wake time: its hand-over job was lost when nothing has touched it for
   * longer than any attempt can take (the fourth parameter). The first condition is the predicate of
   * the partial index {@code fw_workflow_runs_active}, so a pass reads the active runs only.
   */
  private static final String SELECT_OVERDUE =
      """
      SELECT id, client_id, workflow, correlation_id, dispatch_seq, deadline_at
      FROM fw_workflow_runs r
      WHERE state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
        AND id > ?
        AND (
          (state IN ('SLEEPING', 'WAITING', 'RETRYING') AND wake_at < ?)
          OR (state = 'QUEUED' AND created_at < ?)
          OR (state = 'RUNNING' AND updated_at < ?)
          OR deadline_at < ?
          OR (state = 'WAITING' AND EXISTS (
            SELECT 1 FROM fw_workflow_resumes s
            JOIN fw_workflow_waits w ON w.run_id = s.run_id AND w.client_id = s.client_id AND w.token = s.token
            WHERE s.run_id = r.id AND s.client_id = r.client_id AND s.consumed_at IS NULL
              AND s.created_at < ? AND w.waiting
          ))
        )
      ORDER BY id LIMIT ?
      """;

  private record Overdue(
      String id,
      ClientId client,
      String workflow,
      String correlationId,
      long seq,
      @Nullable Instant deadlineAt) {}

  private final DataSource dataSource;
  private final InstantSource clock;
  private final Duration grace;
  private final TurnEngine engine;
  private final WorkflowMetrics metrics;

  RunRepair(
      DataSource dataSource,
      InstantSource clock,
      Duration grace,
      TurnEngine engine,
      WorkflowMetrics metrics) {
    this.dataSource = dataSource;
    this.clock = clock;
    this.grace = grace;
    this.engine = engine;
    this.metrics = metrics;
  }

  /** One pass over every overdue run; answers how many were advanced. */
  int pass() throws SQLException {
    Instant before = clock.instant().minus(grace);
    int repaired = 0;
    String after = "";
    List<Overdue> page;
    do {
      page = overdue(before, after);
      for (Overdue run : page) {
        if (Thread.currentThread().isInterrupted()) {
          return repaired; // the application is stopping
        }
        if (repair(run)) {
          repaired++;
        }
        after = run.id();
      }
    } while (page.size() == PAGE);
    return repaired;
  }

  /** Advances one run. What it throws is this run's failure: the pass goes on with the next. */
  private boolean repair(Overdue run) {
    Context cx =
        Context.of(run.client())
            .withPrincipal(PRINCIPAL, PrincipalKind.SERVICE)
            .withCorrelationId(new CorrelationId(run.correlationId()));
    boolean pastDeadline = run.deadlineAt() != null && !clock.instant().isBefore(run.deadlineAt());
    try {
      WorkflowDisposition answer =
          engine.deliver(
              cx,
              pastDeadline
                  ? WorkflowDelivery.deadline(run.id())
                  : WorkflowDelivery.wake(run.id(), run.seq()));
      if (answer instanceof WorkflowDisposition.Retry) {
        return false; // another delivery has it, or another instance's workflow
      }
    } catch (Throwable e) {
      ErrorLog.add(LOG.atWarn(), e)
          .log(
              "workflow: repair could not advance a stranded run; the next pass tries again run={}"
                  + " workflow={}",
              run.id(),
              run.workflow());
      return false;
    }
    metrics.runRepaired(run.workflow());
    LOG.warn(
        "workflow: repair advanced a stranded run, whose dispatch job may have been lost run={}"
            + " workflow={}",
        run.id(),
        run.workflow());
    return true;
  }

  private List<Overdue> overdue(Instant before, String after) throws SQLException {
    List<Overdue> out = new ArrayList<>();
    try (Connection conn = dataSource.getConnection();
        PreparedStatement ps =
            RunStore.prepare(
                conn,
                SELECT_OVERDUE,
                after, before, before, before.minus(StateOptions.MAX_STEP_TIMEOUT), before, before,
                PAGE);
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        out.add(
            new Overdue(
                rs.getString(1),
                new ClientId(rs.getString(2)),
                rs.getString(3),
                rs.getString(4),
                rs.getLong(5),
                RunStore.instant(rs, 6)));
      }
    }
    return out;
  }
}
