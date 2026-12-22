package io.logres.seroni.workflow;

import io.logres.seroni.context.Context;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.function.Function;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/** The reads behind the public views of {@link Workflows}. */
final class RunReads {

  private static final Logger LOG = LoggerFactory.getLogger(Workflows.class);

  private final DataSource dataSource;
  private final InstantSource clock;
  private final Function<String, @Nullable WorkflowSpec<?, ?, ?>> specs;
  private final RunRecorder recorder;

  RunReads(
      DataSource dataSource,
      InstantSource clock,
      Function<String, @Nullable WorkflowSpec<?, ?, ?>> specs,
      RunRecorder recorder) {
    this.dataSource = dataSource;
    this.clock = clock;
    this.specs = specs;
    this.recorder = recorder;
  }

  Optional<WorkflowViews.RunView> view(Context context, String runId) throws SQLException {
    try (Connection conn = dataSource.getConnection()) {
      RunRow rec = RunStore.load(conn, runId, context.client().value());
      if (rec == null) {
        return Optional.empty();
      }
      return Optional.of(toRunView(conn, rec));
    }
  }

  Optional<WorkflowViews.RunView> viewAnyClient(String runId) throws SQLException {
    try (Connection conn = dataSource.getConnection()) {
      RunRow rec = RunStore.load(conn, runId, null);
      if (rec == null) {
        return Optional.empty();
      }
      return Optional.of(toRunView(conn, rec));
    }
  }

  Optional<WorkflowViews.RunDetail> detail(Context context, String runId, boolean anyClient)
      throws SQLException {
    try (Connection conn = dataSource.getConnection()) {
      RunRow rec = anyClient ? RunStore.load(conn, runId, null) : RunStore.load(conn, runId, context.client().value());
      if (rec == null) {
        return Optional.empty();
      }
      WorkflowViews.RunView rv = toRunView(conn, rec);
      List<WorkflowViews.TransitionView> transitions = RunStore.loadTransitions(conn, rec);
      WorkflowSpec<?, ?, ?> sp = specs.apply(rec.workflow());
      String mermaid = sp != null ? sp.mermaidForRun(rv, transitions) : "";
      return Optional.of(new WorkflowViews.RunDetail(rv, transitions, mermaid));
    }
  }

  Optional<WorkflowViews.PayloadView> payload(
      Context context, String runId, boolean anyClient) throws SQLException {
    try (Connection conn = dataSource.getConnection()) {
      RunRow rec = anyClient ? RunStore.load(conn, runId, null) : RunStore.load(conn, runId, context.client().value());
      if (rec == null) {
        return Optional.empty();
      }
      LOG.info(
          "workflow: operator inspected payload run={} workflow={} principal={}",
          rec.id(),
          rec.workflow(),
          Workflows.principalValue(context));
      return Optional.of(
          new WorkflowViews.PayloadView(
              rec.id(),
              rec.inputJson(),
              rec.dataJson(),
              rec.outputJson(),
              rec.pinnedFlagsJson(),
              rec.errorMessage()));
    }
  }

  WorkflowViews.RunPage list(
      Context context, WorkflowViews.ListFilter filter, boolean anyClient) throws SQLException {
    int limit = Math.clamp(filter.limit() <= 0 ? 20 : filter.limit(), 1, 100);
    StringBuilder sql =
        new StringBuilder(
            RunStore.SELECT_RUN + "WHERE 1=1");
    List<Object> args = new ArrayList<>();
    if (!anyClient) {
      sql.append(" AND r.client_id = ?");
      args.add(context.client().value());
    }
    if (filter.workflow() != null && !filter.workflow().isBlank()) {
      sql.append(" AND r.workflow = ?");
      args.add(filter.workflow());
    }
    if (filter.state() != null) {
      sql.append(" AND r.state = ?");
      args.add(filter.state().name());
    }
    if (filter.attrKey() != null && !filter.attrKey().isBlank()) {
      sql.append(
          " AND EXISTS (SELECT 1 FROM fw_workflow_attributes a WHERE a.run_id = r.id AND a.client_id = r.client_id AND a.name = ?");
      args.add(filter.attrKey());
      if (filter.attrValue() != null && !filter.attrValue().isBlank()) {
        sql.append(" AND a.value = ?");
        args.add(filter.attrValue());
      }
      sql.append(')');
    }
    if (filter.overdueOnly()) {
      sql.append(" AND r.state IN ('SLEEPING','WAITING','RETRYING') AND r.wake_at IS NOT NULL AND r.wake_at < ?");
      args.add(clock.instant());
    }
    if (filter.after() != null && !filter.after().isBlank()) {
      sql.append(" AND r.id < ?");
      args.add(filter.after());
    }
    sql.append(" ORDER BY r.id DESC LIMIT ?");
    args.add(limit + 1);

    try (Connection conn = dataSource.getConnection();
        PreparedStatement ps = RunStore.prepare(conn, sql.toString(), args.toArray())) {
      List<RunRow> rows = new ArrayList<>();
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          rows.add(RunStore.runRow(rs));
        }
      }
      String nextCursor = null;
      if (rows.size() > limit) {
        nextCursor = rows.get(limit - 1).id();
        rows = rows.subList(0, limit);
      }
      List<WorkflowViews.RunView> views = new ArrayList<>(rows.size());
      for (RunRow r : rows) {
        views.add(toRunView(conn, r));
      }
      return new WorkflowViews.RunPage(views, nextCursor);
    }
  }

  List<WorkflowViews.PendingWait> pendingWaits(
      Context context, @Nullable String role, @Nullable String principal, int limit)
      throws SQLException {
    int cap = Math.clamp(limit <= 0 ? 50 : limit, 1, 200);
    StringBuilder sql =
        new StringBuilder(
            "SELECT w.run_id, r.workflow, r.current_state, w.token, w.assignee_role, "
                + "w.assignee_principal, w.label, w.timeout_at, w.created_at "
                + "FROM fw_workflow_waits w JOIN fw_workflow_runs r "
                + "ON r.id = w.run_id AND r.client_id = w.client_id "
                + "WHERE w.client_id = ? AND w.waiting = true AND r.state = 'WAITING'");
    List<Object> args = new ArrayList<>();
    args.add(context.client().value());
    if (role != null && !role.isBlank()) {
      sql.append(" AND w.assignee_role = ?");
      args.add(role);
    }
    if (principal != null && !principal.isBlank()) {
      sql.append(" AND w.assignee_principal = ?");
      args.add(principal);
    }
    sql.append(" ORDER BY w.created_at ASC LIMIT ?");
    args.add(cap);

    try (Connection conn = dataSource.getConnection();
        PreparedStatement ps = RunStore.prepare(conn, sql.toString(), args.toArray())) {
      List<WorkflowViews.PendingWait> out = new ArrayList<>();
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          String runId = rs.getString(1);
          Map<String, String> attrs = RunStore.loadAttributes(conn, runId, context.client().value());
          out.add(
              new WorkflowViews.PendingWait(
                  runId,
                  rs.getString(2),
                  rs.getString(3),
                  rs.getString(4),
                  rs.getString(5),
                  rs.getString(6),
                  rs.getString(7),
                  RunStore.instant(rs, 8),
                  rs.getTimestamp(9).toInstant(),
                  attrs));
        }
      }
      return out;
    }
  }

  WorkflowViews.RunView toRunView(Connection conn, RunRow rec) throws SQLException {
    Map<String, String> attrs = RunStore.loadAttributes(conn, rec.id(), rec.client().value());
    List<WorkflowViews.WaitView> waits = RunStore.loadWaits(conn, rec);
    WorkflowSpec<?, ?, ?> sp = specs.apply(rec.workflow());
    List<Stage> stages = sp != null ? sp.kind().stages() : List.of();
    return new WorkflowViews.RunView(
        rec.id(),
        rec.client().value(),
        rec.workflow(),
        rec.version(),
        rec.state(),
        rec.currentState().value(),
        rec.stage().isEmpty() ? null : rec.stage(),
        stages,
        rec.startedBy(),
        rec.correlationId(),
        rec.transitions(),
        rec.stateAttempts(),
        rec.wakeAt(),
        rec.deadlineAt(),
        rec.createdAt(),
        rec.startedAt(),
        rec.updatedAt(),
        rec.finishedAt(),
        rec.cancelRequestedAt() != null,
        rec.cancelReason(),
        rec.errorCode(),
        rec.errorMessage(),
        attrs,
        waits,
        recorder.topic(rec));
  }
}
