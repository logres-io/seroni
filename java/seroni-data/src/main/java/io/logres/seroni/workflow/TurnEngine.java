package io.logres.seroni.workflow;

import static java.util.Objects.requireNonNull;

import io.logres.seroni.context.Context;
import io.logres.seroni.core.ErrorLog;
import io.logres.seroni.httpclient.HttpCapture;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.Trace;
import io.logres.seroni.usecase.DispatchJob;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.RefusedWriteException;
import io.logres.seroni.usecase.Tx;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Function;
import java.util.function.UnaryOperator;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.core.type.TypeReference;

/**
 * Advances runs, one turn at a time ({@code docs/contracts/workflows.md} sections 7 and 7a). A turn
 * is one transaction that holds the run's lock. A transactional state's and a signal's handler run
 * inside it; an external state's handler runs after it, with no transaction and no lock.
 *
 * <p>An attempt that fails is recorded in a transaction of its own ({@link #settle}), after the one
 * it ran in was rolled back, and so is the outcome of an external state. Delivery is at least once,
 * so by then another delivery may have decided the state: the outcome is then dropped.
 */
final class TurnEngine {

  /** A stored payload, or a wait's own function, could not be read or evaluated. */
  static final String CODE_DATA_DECODE_FAILED = "DATA_DECODE_FAILED";

  private static final Logger LOG = LoggerFactory.getLogger(TurnEngine.class);
  private static final TypeReference<Map<String, Object>> FLAGS = new TypeReference<>() {};
  private static final Duration LOCK_RETRY_DELAY = Duration.ofSeconds(2);
  private static final Duration UNKNOWN_WORKFLOW_DELAY = Duration.ofSeconds(30);

  private final DataSource dataSource;
  private final InstantSource clock;
  private final Function<String, @Nullable WorkflowSpec<?, ?, ?>> specs;
  private final WorkflowSink sink;
  private final RunRecorder recorder;
  private final WorkflowSettings settings;
  private final WorkflowMetrics metrics;

  TurnEngine(
      DataSource dataSource,
      InstantSource clock,
      Function<String, @Nullable WorkflowSpec<?, ?, ?>> specs,
      WorkflowSink sink,
      RunRecorder recorder,
      WorkflowSettings settings,
      WorkflowMetrics metrics) {
    this.dataSource = dataSource;
    this.clock = clock;
    this.specs = specs;
    this.sink = sink;
    this.recorder = recorder;
    this.settings = settings;
    this.metrics = metrics;
  }

  WorkflowDisposition deliver(Context caller, WorkflowDelivery delivery) {
    return Trace.call(
        "workflow.deliver",
        span -> {
          span.set(Attr.string("fw.workflow.run_id", delivery.run()));
          span.set(Attr.string("fw.workflow.action", delivery.deadline() ? "deadline" : "wake"));
          try {
            return advance(caller, delivery);
          } catch (SQLException e) {
            throw new RuntimeException("workflow delivery failed for " + delivery.run(), e);
          }
        });
  }

  private WorkflowDisposition advance(Context caller, WorkflowDelivery delivery)
      throws SQLException {
    Instant began = clock.instant();
    boolean deadline = delivery.deadline();
    long seq = delivery.seq();
    while (true) {
      switch (turn(caller, delivery.run(), deadline, seq, began)) {
        case TurnResult.Later later -> {
          return WorkflowDisposition.retry(later.delay());
        }
        case TurnResult.Done done -> {
          committed(caller, done.jobs(), done.events());
          return WorkflowDisposition.ACK;
        }
        case TurnResult.Next next -> {
          committed(caller, List.of(), next.events());
          deadline = false;
          seq = next.seq();
        }
        case TurnResult.Call call -> throw new AssertionError(call); // turn() has run it
      }
    }
  }

  private void committed(Context caller, List<DispatchJob> jobs, List<DomainEvent> events) {
    if (!jobs.isEmpty() || !events.isEmpty()) {
      sink.afterCommit(caller, jobs, events);
    }
  }

  // ---- one turn -----------------------------------------------------------------------------

  /** What a turn's transaction leaves behind when it is rolled back. */
  private static final class InTurn {
    /** The attempt whose handler was started; whatever fails from then on is its failure. */
    @Nullable Attempt<?> attempt;

    boolean interrupted;
  }

  /** Carries what a handler threw through the rollback of its transaction. */
  private static final class HandlerFailure extends RuntimeException {
    private static final long serialVersionUID = 1L;

    HandlerFailure(Exception cause) {
      super(null, cause, false, false);
    }
  }

  private TurnResult turn(Context caller, String run, boolean deadline, long seq, Instant began)
      throws SQLException {
    InTurn in = new InTurn();
    try {
      TurnResult result =
          RunStore.inTransaction(
              dataSource, conn -> turnInTx(conn, caller, run, deadline, seq, began, in));
      return result instanceof TurnResult.Call call ? callExternal(caller, call.attempt()) : result;
    } catch (Throwable t) {
      Attempt<?> attempt = in.attempt;
      if (attempt == null) {
        throw t;
      }
      Throwable failure = t instanceof HandlerFailure h ? requireNonNull(h.getCause()) : t;
      return settleFailure(caller, attempt, failure);
    } finally {
      if (in.interrupted) {
        Thread.currentThread().interrupt();
      }
    }
  }

  private TurnResult turnInTx(
      Connection conn,
      Context caller,
      String runId,
      boolean deadline,
      long seq,
      Instant began,
      InTurn in)
      throws SQLException {
    if (!RunStore.tryLock(conn, runId)) {
      return new TurnResult.Later(LOCK_RETRY_DELAY);
    }
    RunRow run = RunStore.loadForUpdate(conn, runId, caller.client().value());
    if (run == null || run.state().isTerminal()) {
      return TurnResult.Done.NOTHING;
    }
    RunTx t = new RunTx(Tx.of(conn), run.contextFor(caller), run);
    Instant now = clock.instant();
    Instant deadlineAt = run.deadlineAt();
    if (deadline) {
      if (deadlineAt == null) {
        return TurnResult.Done.NOTHING;
      }
      return now.isBefore(deadlineAt)
          ? recorder.hopToDeadline(t, deadlineAt, now)
          : pastDeadline(t, now);
    }
    if (seq > 0 && run.dispatchSeq() > seq) {
      return TurnResult.Done.NOTHING; // a newer job carries the run
    }
    // A cancel takes priority over running another state, then the overall deadline.
    if (run.cancelRequestedAt() != null) {
      return recorder.end(t, RunEnding.cancelled(run), List.of(), now);
    }
    if (deadlineAt != null && !now.isBefore(deadlineAt)) {
      return pastDeadline(t, now);
    }
    Instant wakeAt = run.wakeAt();
    if ((run.state() == RunState.SLEEPING || run.state() == RunState.RETRYING)
        && wakeAt != null
        && now.isBefore(wakeAt)) {
      return recorder.hop(t, wakeAt, now);
    }
    WorkflowSpec<?, ?, ?> spec = specs.apply(run.workflow());
    if (spec == null) {
      // A rolling deploy: an instance that has not got this workflow yet leaves the run to one that
      // has.
      LOG.warn(
          "workflow: this process has no definition for workflow; deferred run={} workflow={}",
          run.id(),
          run.workflow());
      return new TurnResult.Later(UNKNOWN_WORKFLOW_DELAY);
    }
    if (run.state() == RunState.QUEUED) {
      // A turn of its own: an attempt that fails rolls its turn back, and the run has still started.
      recorder.started(t, now);
      return new TurnResult.Next(run.dispatchSeq(), List.of());
    }
    return runState(t, spec, now, began, in);
  }

  private TurnResult pastDeadline(RunTx t, Instant now) throws SQLException {
    return failRun(t, Workflows.CODE_TIMED_OUT, "Workflow exceeded its overall deadline.", now);
  }

  /** Ends the run for a reason the engine found; no state answered this. */
  private TurnResult failRun(RunTx t, String code, String message, Instant now)
      throws SQLException {
    return recorder.end(t, RunEnding.failedByEngine(t.run(), code, message), List.of(), now);
  }

  private <D> TurnResult runState(
      RunTx t, WorkflowSpec<?, D, ?> spec, Instant now, Instant began, InTurn in)
      throws SQLException {
    RunRow run = t.run();
    if (run.transitions() >= spec.kind().maxTransitions()) {
      return failRun(
          t,
          Workflows.CODE_MAX_TRANSITIONS,
          "Workflow exceeded its maximum number of transitions.",
          now);
    }
    WorkflowSpec.StateDef<D> state = spec.state(run.currentState());
    if (state == null) {
      return failRun(
          t,
          Workflows.CODE_UNKNOWN_STATE,
          "State \"" + run.currentState() + "\" is not defined.",
          now);
    }
    Map<String, String> attributes =
        RunStore.loadAttributes(t.connection(), run.id(), run.client().value());
    D data;
    RunMeta meta;
    try {
      data = decode(run.dataJson(), spec.kind().dataType());
      meta = meta(run, now, attributes);
    } catch (RuntimeException e) {
      // The type only: the message of a JSON error can quote the payload.
      LOG.error(
          "workflow: the stored state data does not decode; the run ends run={} workflow={} state={}"
              + " error_type={}",
          run.id(),
          run.workflow(),
          state.name(),
          ErrorLog.type(e));
      return failRun(t, CODE_DATA_DECODE_FAILED, "Failed to decode the workflow state data.", now);
    }
    Attempt<D> attempt = new Attempt<>(run, spec, state, data, meta, null, now, began);
    return switch (state.kind()) {
      case TX -> {
        RunStore.markRunning(t.connection(), run, now);
        WorkflowSpec.TxHandler<D> handler = requireNonNull(state.txHandler());
        yield runHandler(
            t, attempt, in, () -> handler.handle(new TxContext<>(data, meta, t.context(), t.tx())));
      }
      case WAIT -> waitState(t, attempt, now, in);
      case EXTERNAL -> {
        RunStore.markRunning(t.connection(), run, now);
        yield new TurnResult.Call(attempt);
      }
    };
  }

  /** A handler that gets the turn's transaction. */
  private interface InTxHandler<D> {
    @Nullable Transition<D> run() throws Exception;
  }

  /** Runs a handler in the turn's transaction and applies its transition there. */
  private <D> TurnResult runHandler(
      RunTx t, Attempt<D> attempt, InTurn in, InTxHandler<D> handler) throws SQLException {
    in.attempt = attempt;
    Transition<D> transition;
    try {
      transition = answered(handler.run());
    } catch (InterruptedException e) {
      in.interrupted = true;
      throw new HandlerFailure(e);
    } catch (Exception e) {
      throw new HandlerFailure(e);
    } finally {
      // The attempt is recorded even when the delivery was cut short: a statement on an interrupted
      // virtual thread would lose its connection. The flag is set again when the turn is over.
      in.interrupted |= Thread.interrupted();
      ran(attempt);
    }
    return apply(t, attempt, transition, clock.instant());
  }

  private static <D> Transition<D> answered(@Nullable Transition<D> transition) {
    if (transition == null) {
      throw new IllegalStateException("the handler returned no transition");
    }
    return transition;
  }

  private void ran(Attempt<?> attempt) {
    metrics.stateRan(
        attempt.run().workflow(),
        attempt.state().name(),
        Duration.between(attempt.startedAt(), clock.instant()));
  }

  // ---- wait states --------------------------------------------------------------------------

  private <D> TurnResult waitState(RunTx t, Attempt<D> entry, Instant now, InTurn in)
      throws SQLException {
    RunRow run = t.run();
    WorkflowSpec.StateDef<D> state = entry.state();
    WaitSpec<D> wait;
    try {
      wait = requireNonNull(requireNonNull(state.waitBuilder()).apply(entry.meta(), entry.data()));
    } catch (Throwable e) {
      return waitFunctionFailed(t, "Failed to evaluate wait state.", e, now);
    }
    if (wait.branches().isEmpty()) {
      return failRun(
          t, Workflows.CODE_UNKNOWN_STATE, "Wait state declared no signal branches.", now);
    }
    // A timeout target the state did not declare would fail the run only when the timer fires, which
    // can be days later: it fails now, before a wait row, a timer or a ledger row is written.
    StateName timeoutTarget = wait.timeoutTarget();
    if (timeoutTarget != null && !state.allowsTarget(timeoutTarget, true, false)) {
      return failRun(
          t,
          Workflows.CODE_UNDECLARED_TRANSITION,
          "Wait state \""
              + state.name()
              + "\" names the undeclared timeout target \""
              + timeoutTarget
              + "\".",
          now);
    }
    TurnResult signalled = takeSignal(t, entry, wait, now, in);
    if (signalled != null) {
      return signalled;
    }
    if (run.state() == RunState.WAITING) {
      Instant wakeAt = run.wakeAt();
      if (wakeAt == null) {
        return TurnResult.Done.NOTHING; // a repeated delivery: the run waits already
      }
      if (now.isBefore(wakeAt)) {
        return recorder.hop(t, wakeAt, now);
      }
      if (timeoutTarget != null) {
        return timedOut(t, entry, wait, timeoutTarget, now);
      }
    }

    Instant timeoutAt = null;
    if (timeoutTarget != null) {
      Duration after = wait.timeoutAfter();
      timeoutAt = after != null ? now.plus(after) : wait.timeoutAt();
    }
    for (WaitSpec.Branch<D, ?> branch : wait.branches()) {
      String token = branch.token().raw();
      if (!RunStore.takeToken(t.connection(), run, token, timeoutAt, branch.meta(), now)) {
        return failRun(
            t,
            Workflows.CODE_TOKEN_IN_USE,
            "Wait token \"" + token + "\" is owned by another active workflow.",
            now);
      }
    }
    // Look again. A signal for a token the run claimed beforehand that was committed since the first
    // look saw a run that was not waiting yet, so it wrote no wake-up. From here on the wait rows are
    // locked: a later signal waits for this turn and then sees a waiting run.
    signalled = takeSignal(t, entry, wait, now, in);
    if (signalled != null) {
      return signalled;
    }
    RunStore.LedgerRow row =
        new RunStore.LedgerRow(
            state.name(),
            state.kind().name(),
            "WAIT",
            null,
            wait.branches().getFirst().token().raw(),
            1,
            null,
            null,
            null,
            now,
            clock.instant());
    return recorder.waiting(t, row, state.options().stage(), timeoutAt, now);
  }

  private TurnResult waitFunctionFailed(RunTx t, String message, Throwable failure, Instant now)
      throws SQLException {
    ErrorLog.add(LOG.atError(), failure)
        .log(
            "workflow: a function of the wait failed; the run ends run={} workflow={} state={}",
            t.run().id(),
            t.run().workflow(),
            t.run().currentState());
    return failRun(t, CODE_DATA_DECODE_FAILED, message, now);
  }

  private <D> TurnResult timedOut(
      RunTx t, Attempt<D> entry, WaitSpec<D> wait, StateName target, Instant now)
      throws SQLException {
    RunStore.endWait(t.connection(), t.run(), wait, now);
    UnaryOperator<D> updater = wait.timeoutUpdater();
    D data;
    try {
      data = updater == null ? entry.data() : requireNonNull(updater.apply(entry.data()));
    } catch (Throwable e) {
      return waitFunctionFailed(t, "Failed to update data on wait timeout.", e, now);
    }
    String json;
    try {
      json = encodeData(data);
    } catch (RefusedWriteException e) {
      return tooLarge(t, now);
    }
    return goTo(t, entry, target, json, "TIMED_OUT", now, now, List.of());
  }

  /** Takes a signal stored for one of the wait's tokens, or answers null when there is none. */
  private <D> @Nullable TurnResult takeSignal(
      RunTx t, Attempt<D> entry, WaitSpec<D> wait, Instant now, InTurn in) throws SQLException {
    for (WaitSpec.Branch<D, ?> branch : wait.branches()) {
      String token = branch.token().raw();
      RunStore.StoredSignal stored = RunStore.nextSignal(t.connection(), t.run(), token);
      if (stored != null) {
        var signal = new Attempt.Signal<>(wait, token, stored);
        endWait(t, signal, now);
        Attempt<D> attempt =
            new Attempt<>(
                entry.run(),
                entry.spec(),
                entry.state(),
                entry.data(),
                entry.meta(),
                signal,
                clock.instant(),
                entry.began());
        return runHandler(t, attempt, in, () -> handleSignal(t, attempt, branch, stored));
      }
    }
    return null;
  }

  private static void endWait(RunTx t, Attempt.Signal<?> signal, Instant now) throws SQLException {
    RunStore.consumeSignal(t.connection(), t.run(), signal.token(), signal.stored().seq(), now);
    RunStore.endWait(t.connection(), t.run(), signal.waitSpec(), now);
  }

  private static <D, T> @Nullable Transition<D> handleSignal(
      RunTx t, Attempt<D> attempt, WaitSpec.Branch<D, T> branch, RunStore.StoredSignal stored)
      throws Exception {
    String json = stored.payloadJson();
    T payload =
        json == null || json.isBlank() || "null".equals(json)
            ? null
            : WorkflowJson.MAPPER.readValue(json, branch.token().payloadType());
    String resumedBy = stored.resumedBy();
    return branch
        .handler()
        .handle(
            new SignalContext<>(
                attempt.data(),
                attempt.meta(),
                t.context(),
                t.tx(),
                branch.token().raw(),
                resumedBy == null ? "" : resumedBy),
            payload);
  }

  // ---- external states ----------------------------------------------------------------------

  private <D> TurnResult callExternal(Context caller, Attempt<D> attempt) throws SQLException {
    Transition<D> transition;
    try {
      transition = callWithin(attempt, attempt.run().contextFor(caller));
    } catch (ExecutionException e) {
      return settleFailure(caller, attempt, requireNonNull(e.getCause()));
    } catch (TimeoutException e) {
      return settleFailure(caller, attempt, e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return settleFailure(caller, attempt, e);
    } finally {
      ran(attempt);
    }
    Instant finishedAt = clock.instant();
    try {
      return settle(caller, attempt, t -> apply(t, attempt, transition, finishedAt));
    } catch (Throwable e) {
      return settleFailure(caller, attempt, e); // a transition that cannot be stored
    }
  }

  /**
   * Runs the handler on a thread of its own for at most the state's step timeout. When the time is
   * up, or this delivery is interrupted, the handler is interrupted and this does not wait for it:
   * whatever it does later is dropped.
   */
  private static <D> Transition<D> callWithin(Attempt<D> attempt, Context context)
      throws InterruptedException, ExecutionException, TimeoutException {
    WorkflowSpec.ExternalHandler<D> handler = requireNonNull(attempt.state().externalHandler());
    ExternalContext<D> in =
        new ExternalContext<>(attempt.data(), attempt.meta(), context, attempt.number());
    FutureTask<Transition<D>> call = new FutureTask<>(() -> answered(handler.handle(in)));
    Thread.ofVirtual()
        .name("workflow-" + attempt.run().workflow() + "-" + attempt.state().name())
        .start(withCallersBindings(call));
    Duration limit = attempt.state().options().stepTimeout();
    try {
      return call.get(limit.toNanos(), TimeUnit.NANOSECONDS);
    } catch (TimeoutException e) {
      call.cancel(true);
      throw new TimeoutException("the state did not end within its step timeout of " + limit);
    } catch (InterruptedException e) {
      call.cancel(true);
      throw e;
    }
  }

  /** What the framework binds around a delivery, bound again on the handler's own thread. */
  private static Runnable withCallersBindings(Runnable body) {
    Span span = Trace.current();
    Runnable traced = () -> span.run(body::run);
    if (!HttpCapture.CURRENT.isBound()) {
      return traced;
    }
    HttpCapture.Sink capture = HttpCapture.CURRENT.get();
    return () -> ScopedValue.where(HttpCapture.CURRENT, capture).run(traced);
  }

  // ---- recording an outcome -----------------------------------------------------------------

  /** Writes an outcome. */
  private interface Outcome {
    TurnResult record(RunTx t) throws SQLException;
  }

  /**
   * Records what an attempt led to when it no longer holds the run: that of an external state, which
   * ran without the lock, and any failed attempt's, whose transaction was rolled back. When the run
   * has moved on since the attempt began, or has ended, the state is decided already and the outcome
   * is dropped, success and failure alike.
   */
  private TurnResult settle(Context caller, Attempt<?> attempt, Outcome outcome)
      throws SQLException {
    boolean interrupted = Thread.interrupted(); // recorded even when the delivery was cut short
    try {
      return RunStore.inTransaction(
          dataSource,
          conn -> {
            RunRow before = attempt.run();
            if (!RunStore.tryLock(conn, before.id())) {
              return new TurnResult.Later(LOCK_RETRY_DELAY);
            }
            RunRow run = RunStore.loadForUpdate(conn, before.id(), before.client().value());
            if (run == null || !run.isStillAt(before)) {
              LOG.info(
                  "workflow: the run moved on while an attempt ran; its outcome is dropped run={}"
                      + " workflow={} state={}",
                  before.id(),
                  before.workflow(),
                  before.currentState());
              return TurnResult.Done.NOTHING;
            }
            return outcome.record(new RunTx(Tx.of(conn), run.contextFor(caller), run));
          });
    } finally {
      if (interrupted) {
        Thread.currentThread().interrupt();
      }
    }
  }

  private TurnResult settleFailure(Context caller, Attempt<?> attempt, Throwable failure)
      throws SQLException {
    var fatal = cause(failure, WorkflowExceptions.FatalWorkflowException.class);
    ErrorLog.add(LOG.atWarn(), failure)
        .log(
            "workflow: state attempt failed run={} workflow={} state={} attempt={}/{} fatal={}",
            attempt.run().id(),
            attempt.run().workflow(),
            attempt.state().name(),
            attempt.number(),
            attempt.state().options().maxAttempts(),
            fatal != null);
    var retryAfter = cause(failure, WorkflowExceptions.RetryAfterException.class);
    Instant finishedAt = clock.instant();
    return settle(
        caller,
        attempt,
        t ->
            fail(
                t,
                attempt,
                fatal == null ? null : fatal.code(),
                retryAfter == null ? null : retryAfter.delay(),
                finishedAt));
  }

  /** Another attempt after its backoff, the state's error target, or the end of the run. */
  private TurnResult fail(
      RunTx t,
      Attempt<?> attempt,
      @Nullable String fatalCode,
      @Nullable Duration retryAfter,
      Instant finishedAt)
      throws SQLException {
    StateOptions options = attempt.state().options();
    int number = t.run().stateAttempts() + 1;
    String code = fatalCode != null ? fatalCode : Workflows.CODE_STEP_FAILED;
    if (fatalCode == null && number < options.maxAttempts()) {
      Duration delay = retryAfter != null ? retryAfter : options.backoffFor(number);
      return recorder.retryLater(
          t,
          failedRow(attempt, "RETRY", number, null, code, null, finishedAt),
          finishedAt.plus(delay));
    }
    StateName target = options.errorTarget();
    if (target != null) {
      if (attempt.signal() != null) {
        endWait(t, attempt.signal(), finishedAt); // the rollback restored it, and the run leaves it
      }
      return recorder.compensate(
          t,
          failedRow(
              attempt,
              "FAILED",
              number,
              target,
              code,
              "State failed permanently; entering compensation state.",
              finishedAt),
          target,
          stage(attempt.spec(), target),
          code);
    }
    String message =
        fatalCode != null ? "State failed permanently." : "State failed after exhausting retries.";
    return recorder.end(
        t,
        failedRow(attempt, "FAILED", number, null, code, message, finishedAt),
        RunEnding.attemptsUsedUp(t.run(), number, code, message),
        List.of());
  }

  private static RunStore.LedgerRow failedRow(
      Attempt<?> attempt,
      String outcome,
      int number,
      @Nullable StateName next,
      String code,
      @Nullable String message,
      Instant finishedAt) {
    return new RunStore.LedgerRow(
        attempt.state().name(),
        attempt.state().kind().name(),
        outcome,
        next,
        null,
        number,
        code,
        message,
        null,
        attempt.startedAt(),
        finishedAt);
  }

  // ---- transitions --------------------------------------------------------------------------

  private <D> TurnResult apply(
      RunTx t, Attempt<D> attempt, Transition<D> transition, Instant finishedAt)
      throws SQLException {
    RunRow run = t.run();
    WorkflowSpec.StateDef<D> state = attempt.state();
    String data;
    String output;
    try {
      data = dataOf(run, transition);
      output =
          transition instanceof Transition.Complete<D> c && c.output() != null
              ? Payloads.encode(
                  c.output(), "workflow output", settings.maxPayloadBytes())
              : null;
    } catch (RefusedWriteException e) {
      return tooLarge(t, finishedAt);
    }
    for (Map.Entry<String, String> a : transition.attributes().entrySet()) {
      RunStore.upsertAttribute(
          t.connection(), run.id(), run.client().value(), a.getKey(), a.getValue(), finishedAt);
    }
    return switch (transition) {
      case Transition.Goto<D> g ->
          state.allowsTarget(g.next(), false, false)
              ? goTo(
                  t,
                  attempt,
                  g.next(),
                  requireNonNull(data),
                  attempt.signal() != null ? "RESUMED" : "GOTO",
                  attempt.startedAt(),
                  finishedAt,
                  g.events())
              : undeclared(t, state, g.next(), finishedAt);
      case Transition.Sleep<D> s ->
          sleep(t, attempt, s.next(), requireNonNull(data), finishedAt.plus(s.delay()), finishedAt, s.events());
      case Transition.SleepUntil<D> s ->
          sleep(t, attempt, s.next(), requireNonNull(data), s.wakeAt(), finishedAt, s.events());
      case Transition.Complete<D> c ->
          state.options().terminal()
              ? recorder.end(
                  t,
                  row(attempt, "COMPLETED", null, null, null, attempt.startedAt(), finishedAt),
                  RunEnding.completed(run, output, data),
                  c.events())
              : recorder.end(
                  t,
                  RunEnding.failedByEngine(
                      run,
                      Workflows.CODE_INVALID_TRANSITION,
                      "State \"" + state.name() + "\" completed without declaring terminal()."),
                  c.events(),
                  finishedAt);
      case Transition.Fail<D> f ->
          recorder.end(
              t,
              row(
                  attempt,
                  "FAILED",
                  null,
                  f.errorCode(),
                  f.message(),
                  attempt.startedAt(),
                  finishedAt),
              RunEnding.failedByState(run, data, f.errorCode(), f.message()),
              f.events());
    };
  }

  /** The state data after the transition; an ending that names none keeps the run's. */
  private <D> @Nullable String dataOf(RunRow run, Transition<D> transition) {
    D data =
        switch (transition) {
          case Transition.Goto<D> g -> g.data();
          case Transition.Sleep<D> s -> s.data();
          case Transition.SleepUntil<D> s -> s.data();
          case Transition.Complete<D> c -> c.data();
          case Transition.Fail<D> f -> f.data();
        };
    boolean ends = transition instanceof Transition.Complete || transition instanceof Transition.Fail;
    return data == null && ends ? run.dataJson() : encodeData(data);
  }

  private <D> TurnResult goTo(
      RunTx t,
      Attempt<D> attempt,
      StateName next,
      String data,
      String outcome,
      Instant startedAt,
      Instant finishedAt,
      List<DomainEvent> events)
      throws SQLException {
    boolean handOver =
        Duration.between(attempt.began(), finishedAt).compareTo(settings.deliveryBudget()) >= 0;
    return recorder.goTo(
        t,
        row(attempt, outcome, next, null, null, startedAt, finishedAt),
        next,
        stage(attempt.spec(), next),
        data,
        handOver,
        events);
  }

  private <D> TurnResult sleep(
      RunTx t,
      Attempt<D> attempt,
      StateName next,
      String data,
      Instant wakeAt,
      Instant finishedAt,
      List<DomainEvent> events)
      throws SQLException {
    if (!attempt.state().allowsTarget(next, false, false)) {
      return undeclared(t, attempt.state(), next, finishedAt);
    }
    return recorder.sleep(
        t,
        row(attempt, "SLEEP", next, null, null, attempt.startedAt(), finishedAt),
        next,
        stage(attempt.spec(), next),
        data,
        wakeAt,
        events);
  }

  private TurnResult undeclared(
      RunTx t, WorkflowSpec.StateDef<?> state, StateName target, Instant now) throws SQLException {
    return failRun(
        t,
        Workflows.CODE_UNDECLARED_TRANSITION,
        "State \"" + state.name() + "\" attempted undeclared transition to \"" + target + "\".",
        now);
  }

  private TurnResult tooLarge(RunTx t, Instant now)
      throws SQLException {
    return failRun(t, Workflows.CODE_PAYLOAD_TOO_LARGE,
        "Workflow state data or output exceeded workflow.max-payload-bytes.", now);
  }

  private static RunStore.LedgerRow row(
      Attempt<?> attempt,
      String outcome,
      @Nullable StateName next,
      @Nullable String errorCode,
      @Nullable String errorMessage,
      Instant startedAt,
      Instant finishedAt) {
    return new RunStore.LedgerRow(
        attempt.state().name(),
        attempt.state().kind().name(),
        outcome,
        next,
        attempt.signalToken(),
        attempt.number(),
        errorCode,
        errorMessage,
        attempt.actor(),
        startedAt,
        finishedAt);
  }

  private static String stage(WorkflowSpec<?, ?, ?> spec, StateName name) {
    WorkflowSpec.StateDef<?> state = spec.state(name);
    return state == null ? "" : state.options().stage();
  }

  private String encodeData(@Nullable Object data) {
    return Payloads.encode(
        requireNonNull(data, "the workflow state data"),
        "workflow state data",
        settings.maxPayloadBytes());
  }

  private static <D> D decode(@Nullable String json, Class<D> type) {
    return WorkflowJson.MAPPER.readValue(json == null || json.isBlank() ? "{}" : json, type);
  }

  private static RunMeta meta(RunRow run, Instant now, Map<String, String> attributes) {
    String flags = run.pinnedFlagsJson();
    String errorCode = run.errorCode();
    String errorMessage = run.errorMessage();
    String startedBy = run.startedBy();
    return new RunMeta(
        run.id(),
        run.workflow(),
        run.version(),
        run.currentState(),
        startedBy == null ? "" : startedBy,
        run.transitions(),
        now,
        run.createdAt(),
        flags == null || flags.isBlank() ? Map.of() : WorkflowJson.MAPPER.readValue(flags, FLAGS),
        errorCode == null || errorCode.isBlank()
            ? null
            : new WorkflowExceptions.LastError(
                run.currentState(), errorCode, errorMessage == null ? "" : errorMessage),
        attributes);
  }

  private static <T extends Throwable> @Nullable T cause(Throwable failure, Class<T> type) {
    for (Throwable t = failure; t != null; t = t.getCause()) {
      if (type.isInstance(t)) {
        return type.cast(t);
      }
    }
    return null;
  }
}
