package io.logres.seroni.workflow;

import io.logres.seroni.context.Context;
import io.logres.seroni.usecase.DispatchJob;
import io.logres.seroni.usecase.Tx;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Instant;
import java.time.InstantSource;
import java.util.List;
import java.util.Objects;
import java.util.Optional;
import javax.sql.DataSource;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/** What an operator does to one run: retry, wake, cancel. The caller checks the permission. */
final class OperatorActions {

  private static final Logger LOG = LoggerFactory.getLogger(Workflows.class);

  private final DataSource dataSource;
  private final InstantSource clock;
  private final WorkflowSink sink;
  private final RunJobs jobs;
  private final RunCommands commands;
  private final RunReads reads;

  OperatorActions(
      DataSource dataSource,
      InstantSource clock,
      WorkflowSink sink,
      RunJobs jobs,
      RunCommands commands,
      RunReads reads) {
    this.dataSource = dataSource;
    this.clock = clock;
    this.sink = sink;
    this.jobs = jobs;
    this.commands = commands;
    this.reads = reads;
  }

  /** Changes the run, whose row is locked, and answers the jobs that go with the change. */
  private interface Change {
    List<DispatchJob> make(Connection conn, Context context, RunRow run) throws SQLException;
  }

  private record Changed(Context context, List<DispatchJob> jobs, WorkflowViews.RunView view) {}

  Optional<WorkflowViews.RunView> retry(
      Context caller, String runId, String reason, boolean anyClient) throws SQLException {
    return act(
        "retried",
        caller,
        runId,
        reason,
        anyClient,
        (conn, cx, run) -> {
          if (run.state() != RunState.FAILED) {
            throw new IllegalStateException("only FAILED runs can be retried");
          }
          if (run.purgedAt() != null) {
            throw new IllegalStateException("a purged run cannot be retried"); // its data is gone
          }
          long seq = run.dispatchSeq() + 1;
          RunStore.update(
              conn,
              "UPDATE fw_workflow_runs SET state = 'QUEUED', state_attempts = 0, "
                  + "error_code = NULL, error_message = NULL, finished_at = NULL, wake_at = NULL, "
                  + "dispatch_seq = ?, updated_at = ? WHERE id = ? AND client_id = ?",
              seq, clock.instant(), run.id(), run.client().value());
          return List.of(jobs.wake(run.workflow(), run.id(), seq, null));
        });
  }

  Optional<WorkflowViews.RunView> wake(
      Context caller, String runId, String reason, boolean anyClient) throws SQLException {
    return act(
        "woke",
        caller,
        runId,
        reason,
        anyClient,
        (conn, cx, run) -> {
          if (run.state() != RunState.SLEEPING && run.state() != RunState.RETRYING) {
            throw new IllegalStateException("only SLEEPING or RETRYING runs can be woken");
          }
          Instant now = clock.instant();
          long seq = run.dispatchSeq() + 1;
          RunStore.update(
              conn,
              "UPDATE fw_workflow_runs SET wake_at = ?, dispatch_seq = ?, updated_at = ? "
                  + "WHERE id = ? AND client_id = ?",
              now, seq, now, run.id(), run.client().value());
          return List.of(jobs.wake(run.workflow(), run.id(), seq, null));
        });
  }

  Optional<WorkflowViews.RunView> cancel(
      Context caller, String runId, String reason, boolean anyClient) throws SQLException {
    return act(
        "cancelled",
        caller,
        runId,
        reason,
        anyClient,
        (conn, cx, run) -> commands.cancel(conn, cx, run.id(), reason));
  }

  private Optional<WorkflowViews.RunView> act(
      String did, Context caller, String runId, String reason, boolean anyClient, Change change)
      throws SQLException {
    Optional<Changed> changed =
        RunStore.inTransaction(
            dataSource,
            conn -> {
              RunRow run =
                  RunStore.loadForUpdate(conn, runId, anyClient ? null : caller.client().value());
              if (run == null) {
                return Optional.empty();
              }
              Context cx = run.contextFor(caller);
              List<DispatchJob> wakes = change.make(conn, cx, run);
              if (!wakes.isEmpty()) {
                sink.inTransaction(Tx.of(conn), cx, wakes, List.of());
              }
              RunRow after =
                  Objects.requireNonNull(RunStore.load(conn, run.id(), run.client().value()));
              return Optional.of(new Changed(cx, wakes, reads.toRunView(conn, after)));
            });
    changed.ifPresent(
        c -> {
          LOG.info(
              "workflow: operator {} run={} principal={} reason={}",
              did,
              runId,
              Workflows.principalValue(caller),
              reason);
          if (!c.jobs().isEmpty()) {
            sink.afterCommit(c.context(), c.jobs(), List.of());
          }
        });
    return changed.map(Changed::view);
  }
}
