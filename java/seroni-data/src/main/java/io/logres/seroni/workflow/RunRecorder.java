package io.logres.seroni.workflow;

import io.logres.seroni.push.Pushes;
import io.logres.seroni.usecase.DispatchJob;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.Push;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * Writes what a turn led to, in the turn's transaction: the run's row, its ledger row, the wake job,
 * the events and the {@code workflow.changed} push.
 */
final class RunRecorder {

  private static final String STATE_FAILED = "State failed permanently.";

  private final WorkflowSink sink;
  private final RunJobs jobs;
  private final Events events;
  private final @Nullable Pushes pushes;
  private final Duration progressInterval;
  private final WorkflowMetrics metrics;

  RunRecorder(
      WorkflowSink sink,
      RunJobs jobs,
      Events events,
      @Nullable Pushes pushes,
      Duration progressInterval,
      WorkflowMetrics metrics) {
    this.sink = sink;
    this.jobs = jobs;
    this.events = events;
    this.pushes = pushes;
    this.progressInterval = progressInterval;
    this.metrics = metrics;
  }

  /** The first turn of a run: it is running from now on, which is always pushed. */
  void started(RunTx t, Instant now) throws SQLException {
    RunRow run = t.run();
    RunStore.markRunning(t.connection(), run, now);
    push(t, RunState.RUNNING, run.currentState(), run.stage(), run.transitions(), now, true);
    if (run.startedAt() == null) {
      metrics.runStarted(run.workflow());
    }
  }

  /** The run is not due yet: the next job is scheduled, no further away than one job may be. */
  TurnResult hop(RunTx t, Instant wakeAt, Instant now) throws SQLException {
    RunRow run = t.run();
    long seq = run.dispatchSeq() + 1;
    RunStore.updateDispatchSeq(t.connection(), run, seq, now);
    return done(t, List.of(jobs.wake(run.workflow(), run.id(), seq, jobs.hopTime(now, wakeAt))), List.of());
  }

  TurnResult hopToDeadline(RunTx t, Instant deadline, Instant now) throws SQLException {
    RunRow run = t.run();
    return done(
        t, List.of(jobs.deadline(run.workflow(), run.id(), jobs.hopTime(now, deadline))), List.of());
  }

  /**
   * The run enters {@code next}. It keeps its {@code dispatch_seq} and goes on in this delivery,
   * unless {@code handOver}: then a wake job at {@code dispatch_seq + 1} takes it from here.
   */
  TurnResult goTo(
      RunTx t,
      RunStore.LedgerRow row,
      StateName next,
      String stage,
      String data,
      boolean handOver,
      List<DomainEvent> emitted)
      throws SQLException {
    RunRow run = t.run();
    Instant now = row.finishedAt();
    int transitions = run.transitions() + 1;
    long seq = handOver ? run.dispatchSeq() + 1 : run.dispatchSeq();
    RunStore.insertTransition(t.connection(), run, transitions, row);
    RunStore.enter(t.connection(), run, RunState.RUNNING, next, stage, data, seq, null, now);
    TurnResult result =
        handOver
            ? done(t, List.of(jobs.wake(run.workflow(), run.id(), seq, null)), emitted)
            : next(t, seq, emitted);
    push(t, RunState.RUNNING, next, stage, transitions, now, false);
    return result;
  }

  TurnResult sleep(
      RunTx t,
      RunStore.LedgerRow row,
      StateName next,
      String stage,
      String data,
      Instant wakeAt,
      List<DomainEvent> emitted)
      throws SQLException {
    RunRow run = t.run();
    Instant now = row.finishedAt();
    int transitions = run.transitions() + 1;
    long seq = run.dispatchSeq() + 1;
    RunStore.insertTransition(t.connection(), run, transitions, row);
    RunStore.enter(t.connection(), run, RunState.SLEEPING, next, stage, data, seq, wakeAt, now);
    TurnResult result =
        done(t, List.of(jobs.wake(run.workflow(), run.id(), seq, jobs.hopTime(now, wakeAt))), emitted);
    push(t, RunState.SLEEPING, next, stage, transitions, now, true);
    return result;
  }

  /** The run waits in its state; its tokens are registered already. */
  TurnResult waiting(
      RunTx t, RunStore.LedgerRow row, String stage, @Nullable Instant timeoutAt, Instant now)
      throws SQLException {
    RunRow run = t.run();
    int transitions = run.transitions() + 1;
    long seq = timeoutAt != null ? run.dispatchSeq() + 1 : run.dispatchSeq();
    RunStore.enterWait(t.connection(), run, stage, timeoutAt, seq, now);
    RunStore.insertTransition(t.connection(), run, transitions, row);
    push(t, RunState.WAITING, run.currentState(), stage, transitions, now, true);
    return done(
        t,
        timeoutAt == null
            ? List.of()
            : List.of(jobs.wake(run.workflow(), run.id(), seq, jobs.hopTime(now, timeoutAt))),
        List.of());
  }

  TurnResult retryLater(RunTx t, RunStore.LedgerRow row, Instant wakeAt) throws SQLException {
    RunRow run = t.run();
    Instant now = row.finishedAt();
    int transitions = run.transitions() + 1;
    long seq = run.dispatchSeq() + 1;
    RunStore.insertTransition(t.connection(), run, transitions, row);
    RunStore.retryLater(t.connection(), run, row.attempts(), wakeAt, seq, now);
    TurnResult result =
        done(t, List.of(jobs.wake(run.workflow(), run.id(), seq, jobs.hopTime(now, wakeAt))), List.of());
    push(t, RunState.RETRYING, run.currentState(), run.stage(), transitions, now, true);
    return result;
  }

  /** The state failed for good; {@code next}, its error target, always has a delivery of its own. */
  TurnResult compensate(
      RunTx t, RunStore.LedgerRow row, StateName next, String stage, String errorCode)
      throws SQLException {
    RunRow run = t.run();
    Instant now = row.finishedAt();
    int transitions = run.transitions() + 1;
    long seq = run.dispatchSeq() + 1;
    RunStore.insertTransition(t.connection(), run, transitions, row);
    RunStore.compensate(t.connection(), run, next, stage, seq, errorCode, STATE_FAILED, now);
    TurnResult result =
        done(t, List.of(jobs.wake(run.workflow(), run.id(), seq, null)), List.of());
    push(t, RunState.RUNNING, next, stage, transitions, now, true);
    return result;
  }

  /** A state's own outcome ended the run. */
  TurnResult end(RunTx t, RunStore.LedgerRow row, RunEnding ending, List<DomainEvent> emitted)
      throws SQLException {
    RunStore.insertTransition(t.connection(), t.run(), ending.transitions(), row);
    return end(t, ending, emitted, row.finishedAt());
  }

  /** Ends the run, and writes the SYSTEM row of an ending the engine decided. */
  TurnResult end(RunTx t, RunEnding ending, List<DomainEvent> emitted, Instant now)
      throws SQLException {
    RunRow run = t.run();
    Connection conn = t.connection();
    int transitions = ending.transitions();
    if (ending.bySystem()) {
      transitions++;
      RunStore.insertTransition(
          conn,
          run,
          transitions,
          new RunStore.LedgerRow(
              run.currentState(),
              "SYSTEM",
              ending.state().name(),
              null,
              null,
              1,
              ending.errorCode(),
              ending.errorMessage(),
              ending.actor(),
              now,
              now));
    }
    RunStore.end(conn, run, ending, transitions, now);
    metrics.runFinished(run.workflow(), ending.state());
    push(t, ending.state(), run.currentState(), run.stage(), transitions, now, true);
    List<DomainEvent> all = new ArrayList<>(emitted);
    String application = jobs.application();
    if (application != null) {
      all.add(
          new WorkflowViews.WorkflowEnded(
              events.metadata(t.context(), Workflows.endedEventType(application), run::id),
              run.id(),
              run.workflow(),
              run.version(),
              ending.state().name(),
              run.currentState().value(),
              ending.errorCode(),
              run.startedBy(),
              run.createdAt(),
              run.startedAt(),
              now));
    }
    return done(t, List.of(), all);
  }

  private TurnResult done(RunTx t, List<DispatchJob> wakes, List<DomainEvent> emitted)
      throws SQLException {
    if (!wakes.isEmpty() || !emitted.isEmpty()) {
      sink.inTransaction(t.tx(), t.context(), wakes, emitted);
    }
    return new TurnResult.Done(wakes, emitted);
  }

  private TurnResult next(RunTx t, long seq, List<DomainEvent> emitted) throws SQLException {
    if (!emitted.isEmpty()) {
      sink.inTransaction(t.tx(), t.context(), List.of(), emitted);
    }
    return new TurnResult.Next(seq, emitted);
  }

  /**
   * Publishes the run's {@code workflow.changed} push and records the instant in {@code
   * progress_pushed_at}. Unless {@code always}, a push is skipped when the run was pushed less than
   * {@code workflow.progress-interval} before {@code now}; the instant compared is the one the run
   * was read with.
   */
  private void push(
      RunTx t,
      RunState state,
      StateName current,
      String stage,
      int transitions,
      Instant now,
      boolean always)
      throws SQLException {
    RunRow run = t.run();
    String application = jobs.application();
    if (pushes == null || application == null) {
      return;
    }
    if (!always
        && run.pushedAt() != null
        && Duration.between(run.pushedAt(), now).compareTo(progressInterval) < 0) {
      return;
    }
    Map<String, Object> data = new LinkedHashMap<>();
    data.put("id", run.id());
    data.put("workflow", run.workflow());
    data.put("state", state.name());
    data.put("currentState", current.value());
    if (!stage.isEmpty()) {
      data.put("stage", stage);
    }
    data.put("transitions", transitions);
    pushes.publish(
        t.tx(), t.context(), Push.of(topic(application, run), Workflows.PUSH_EVENT, data));
    RunStore.markPushed(t.connection(), run, now);
  }

  /** The topic the run's pushes go to, or null when none are written. */
  @Nullable String topic(RunRow run) {
    String application = jobs.application();
    return pushes == null || application == null ? null : topic(application, run);
  }

  private static String topic(String application, RunRow run) {
    return application + ":workflow:" + run.id();
  }
}
