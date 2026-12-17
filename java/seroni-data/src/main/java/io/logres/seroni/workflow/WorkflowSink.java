package io.logres.seroni.workflow;

import io.logres.seroni.context.Context;
import io.logres.seroni.usecase.DispatchJob;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.OutboxWriter;
import io.logres.seroni.usecase.Tx;
import java.sql.SQLException;
import java.util.List;

/**
 * Pluggable transport seam for workflow wake/deadline dispatch jobs and domain events.
 *
 * <p>In a standard FlowCatalyst service, {@link #outbox(OutboxWriter)} writes rows atomically into
 * {@code outbox_messages} inside the workflow's PostgreSQL transaction.
 *
 * <p>Inside a <strong>JVM Function Runner</strong> (where the function has a {@code DataSource} and
 * {@code FunctionContext#dispatcher()} / {@code FunctionContext#events()} rather than a full
 * outbox relay), callers supply a lightweight {@link WorkflowSink} that forwards committed wake
 * jobs to {@code ctx.dispatcher()} and domain events to {@code ctx.events()} after the transaction
 * commits.
 */
public interface WorkflowSink {

  /**
   * Called inside the open JDBC transaction before commit. Outbox-backed implementations write rows
   * here; direct/function-runner implementations typically leave this a no-op and emit in {@link
   * #afterCommit}.
   */
  default void inTransaction(
      Tx tx, Context context, List<DispatchJob> jobs, List<DomainEvent> events)
      throws SQLException {}

  /**
   * Called once immediately after the JDBC transaction commits. Direct/function-runner
   * implementations dispatch jobs and publish events here so rolled-back transactions never emit.
   */
  default void afterCommit(Context context, List<DispatchJob> jobs, List<DomainEvent> events) {}

  /** Standard transactional-outbox sink backed by {@link OutboxWriter}. */
  static WorkflowSink outbox(OutboxWriter outbox) {
    return new WorkflowSink() {
      @Override
      public void inTransaction(
          Tx tx, Context context, List<DispatchJob> jobs, List<DomainEvent> events)
          throws SQLException {
        if (!events.isEmpty()) {
          outbox.writeEvents(tx, context, events);
        }
        if (!jobs.isEmpty()) {
          outbox.writeDispatchJobs(tx, context, jobs);
        }
      }
    };
  }

  /**
   * Direct post-commit sink designed for the JVM Function Runner (or custom dispatchers),
   * delivering wake/deadline jobs and events after the workflow transaction commits.
   */
  static WorkflowSink direct(JobEmitter jobs, EventEmitter events) {
    return new WorkflowSink() {
      @Override
      public void afterCommit(
          Context context, List<DispatchJob> dispatchJobs, List<DomainEvent> domainEvents) {
        for (DomainEvent ev : domainEvents) {
          events.emit(context, ev);
        }
        for (DispatchJob job : dispatchJobs) {
          jobs.dispatch(context, job);
        }
      }
    };
  }

  /** Functional callback for dispatching a workflow wake or deadline job (e.g. via {@code ctx.dispatcher()}). */
  @FunctionalInterface
  interface JobEmitter {
    void dispatch(Context context, DispatchJob job);
  }

  /** Functional callback for emitting a domain event (e.g. via {@code ctx.events()}). */
  @FunctionalInterface
  interface EventEmitter {
    void emit(Context context, DomainEvent event);
  }
}
