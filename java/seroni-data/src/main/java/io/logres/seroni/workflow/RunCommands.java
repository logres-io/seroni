package io.logres.seroni.workflow;

import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.usecase.DispatchJob;
import io.logres.seroni.usecase.RefusedWriteException;
import io.logres.seroni.usecase.UseCaseError;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * What the application asks of runs: start one, send it a signal, cancel it. Each writes in the
 * caller's transaction and answers the jobs that go with it.
 */
final class RunCommands {

  private final InstantSource clock;
  private final RunJobs jobs;

  RunCommands(InstantSource clock, RunJobs jobs) {
    this.clock = clock;
    this.jobs = jobs;
  }

  /** A run to insert, its payloads encoded. */
  record NewRun<D>(
      String id,
      WorkflowSpec<?, D, ?> spec,
      String inputJson,
      String dataJson,
      @Nullable String flagsJson,
      WorkflowOptions.StartOptions options) {}

  <D> List<DispatchJob> start(Connection conn, Context context, NewRun<D> run)
      throws SQLException {
    Instant now = clock.instant();
    String client = context.client().value();
    WorkflowKind<?, D, ?> kind = run.spec().kind();
    WorkflowOptions.StartOptions options = run.options();

    if (options.uniqueKey() != null) {
      int taken =
          RunStore.update(
              conn,
              "INSERT INTO fw_workflow_unique_keys (client_id, workflow, unique_key, run_id, created_at) "
                  + "VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
              client, kind.name(), options.uniqueKey(), run.id(), now);
      if (taken == 0) {
        if (options.uniqueSkipIfActive()) {
          return List.of();
        }
        throw refused(
            Workflows.CODE_ALREADY_ACTIVE,
            "An active workflow run already exists for this unique key.");
      }
    }
    if (kind.maxActive() > 0 && activeRuns(conn, client, kind.name()) >= kind.maxActive()) {
      throw refused(
          Workflows.CODE_LIMIT, "Maximum active workflow runs reached for this workflow.");
    }

    Duration limit = options.runTimeout() != null ? options.runTimeout() : kind.timeLimit();
    Instant deadline = limit != null ? now.plus(limit) : null;
    WorkflowSpec.StateDef<D> initial = run.spec().state(kind.initialState());
    RunStore.update(
        conn,
        "INSERT INTO fw_workflow_runs (id, client_id, workflow, version, state, current_state, "
            + "stage, started_by, correlation_id, dispatch_seq, created_at, updated_at, "
            + "deadline_at, purge_when_finished, input, data, pinned_flags) "
            + "VALUES (?, ?, ?, ?, 'QUEUED', ?, NULLIF(?, ''), ?, ?, 1, ?, ?, ?, ?, "
            + "CAST(? AS jsonb), CAST(? AS jsonb), CAST(? AS jsonb))",
        run.id(), client, kind.name(), kind.version(), kind.initialState().value(),
        initial == null ? "" : initial.options().stage(), principal(context),
        context.correlationId().value(), now, now, deadline, kind.purgeWhenFinished(),
        run.inputJson(), run.dataJson(), run.flagsJson());
    for (String token : options.claims()) {
      int taken =
          RunStore.update(
              conn,
              "INSERT INTO fw_workflow_waits (client_id, token, run_id, waiting, created_at) "
                  + "VALUES (?, ?, ?, false, ?) ON CONFLICT DO NOTHING",
              client, token, run.id(), now);
      if (taken == 0) {
        throw refused(
            Workflows.CODE_TOKEN_IN_USE, "Another active workflow already owns this wait token.");
      }
    }
    for (Map.Entry<String, String> a : options.attrs().entrySet()) {
      RunStore.upsertAttribute(conn, run.id(), client, a.getKey(), a.getValue(), now);
    }

    List<DispatchJob> out = new ArrayList<>(2);
    out.add(jobs.wake(kind.name(), run.id(), 1, null));
    if (deadline != null) {
      out.add(jobs.deadline(kind.name(), run.id(), jobs.hopTime(now, deadline)));
    }
    return out;
  }

  private static int activeRuns(Connection conn, String client, String workflow)
      throws SQLException {
    try (PreparedStatement ps =
            RunStore.prepare(
                conn,
                "SELECT COUNT(*) FROM fw_workflow_runs WHERE client_id = ? AND workflow = ? "
                    + "AND state IN ('QUEUED','RUNNING','SLEEPING','WAITING','RETRYING')",
                client, workflow);
        ResultSet rs = ps.executeQuery()) {
      return rs.next() ? rs.getInt(1) : 0;
    }
  }

  /**
   * Stores a signal for the run that owns {@code token}, with a wake-up when the run waits on it.
   *
   * <p>A run may be entering its wait at this moment. So the wait's row is read under a lock: either
   * the run's turn sees the stored signal, or this sees that the run waits. The run's row is locked
   * first, as a turn does, so that the two cannot wait for each other.
   */
  List<DispatchJob> signal(
      Connection conn, Context context, String token, String payloadJson, boolean requireActive)
      throws SQLException {
    Instant now = clock.instant();
    String client = context.client().value();
    while (true) {
      String owner = owner(conn, client, token);
      if (owner == null) {
        if (requireActive) {
          throw new RefusedWriteException(
              UseCaseError.notFound(
                  Workflows.CODE_WAIT_NOT_FOUND,
                  "No active workflow run is waiting on this token."));
        }
        return List.of();
      }
      RunRow run = RunStore.loadForUpdate(conn, owner, client);
      Boolean waiting = lockWait(conn, client, token, owner);
      if (waiting == null) {
        continue; // the wait ended before the lock was had: the token may have another owner now
      }
      RunStore.update(
          conn,
          "INSERT INTO fw_workflow_resumes (run_id, seq, client_id, token, payload, resumed_by, created_at) "
              + "VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM fw_workflow_resumes "
              + "WHERE run_id = ? AND client_id = ?), ?, ?, CAST(? AS jsonb), ?, ?)",
          owner, owner, client, client, token, payloadJson, principal(context), now);
      if (!waiting || run == null || run.state().isTerminal()) {
        return List.of();
      }
      long seq = run.dispatchSeq() + 1;
      RunStore.updateDispatchSeq(conn, run, seq, now);
      return List.of(jobs.wake(run.workflow(), run.id(), seq, null));
    }
  }

  private static @Nullable String owner(Connection conn, String client, String token)
      throws SQLException {
    try (PreparedStatement ps =
            RunStore.prepare(
                conn,
                "SELECT run_id FROM fw_workflow_waits WHERE client_id = ? AND token = ?",
                client, token);
        ResultSet rs = ps.executeQuery()) {
      return rs.next() ? rs.getString(1) : null;
    }
  }

  /** Locks the wait's row and answers whether its run waits; null when it is no longer the run's. */
  private static @Nullable Boolean lockWait(
      Connection conn, String client, String token, String run) throws SQLException {
    try (PreparedStatement ps =
            RunStore.prepare(
                conn,
                "SELECT waiting FROM fw_workflow_waits "
                    + "WHERE client_id = ? AND token = ? AND run_id = ? FOR UPDATE",
                client, token, run);
        ResultSet rs = ps.executeQuery()) {
      return rs.next() ? rs.getBoolean(1) : null;
    }
  }

  /** Marks an active run as cancelled; it ends at its next turn, which the job brings about. */
  List<DispatchJob> cancel(Connection conn, Context context, String runId, String reason)
      throws SQLException {
    Instant now = clock.instant();
    try (PreparedStatement ps =
            RunStore.prepare(
                conn,
                "UPDATE fw_workflow_runs SET cancel_requested_at = COALESCE(cancel_requested_at, ?), "
                    + "cancel_requested_by = COALESCE(cancel_requested_by, ?), "
                    + "cancel_reason = COALESCE(NULLIF(?, ''), cancel_reason), "
                    + "dispatch_seq = dispatch_seq + 1, updated_at = ? "
                    + "WHERE id = ? AND client_id = ? AND state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED') "
                    + "RETURNING workflow, dispatch_seq",
                now, principal(context), reason == null ? "" : reason.strip(), now, runId,
                context.client().value());
        ResultSet rs = ps.executeQuery()) {
      if (!rs.next() || jobs.application() == null) {
        return List.of();
      }
      return List.of(jobs.wake(rs.getString(1), runId, rs.getLong(2), null));
    }
  }

  private static RefusedWriteException refused(String code, String message) {
    return new RefusedWriteException(UseCaseError.businessRule(code, message));
  }

  private static @Nullable String principal(Context context) {
    PrincipalId p = context.principal();
    return p == null ? null : p.value();
  }
}
