package io.logres.seroni.usecase;

import com.google.errorprone.annotations.CheckReturnValue;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;

import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.ErrorLog;
import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.database.CommitCallbacks;
import io.logres.seroni.database.Database;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.Timer;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.Trace;
import java.sql.Connection;
import java.sql.SQLException;
import java.sql.Savepoint;
import java.time.Duration;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ThreadLocalRandom;
import org.jspecify.annotations.Nullable;
import org.postgresql.util.PSQLException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.spi.LoggingEventBuilder;

/**
 * The runner: applies a use case's plan atomically (write-path contract, section 4). It is the
 * only place that begins, commits or rolls back a transaction.
 *
 * <p>One attempt validates, authorizes, executes, checks the plan belongs to the context's
 * client, then in one READ COMMITTED transaction on the default database applies the writes in
 * order, writes the events and the audit row, and commits. A stale aggregate, a serialization
 * failure or a deadlock is a conflict, handled by the use case's {@link ConflictPolicy}.
 * Thread-safe.
 *
 * <p>Inside a trace a run is one span, {@code usecase {name}}, beneath the active span; each
 * conflict retry is an event {@code retry} on it (tracing contract, section 6.1).
 */
public final class UseCases {

  /** The module id. */
  public static final String ID = "usecase";

  private static final Logger LOG = LoggerFactory.getLogger(UseCases.class);

  private static final String SERIALIZATION_FAILURE = "40001";
  private static final String DEADLOCK_DETECTED = "40P01";
  private static final String UNIQUE_VIOLATION = "23505";

  /** Waits between attempts of a retried use case. Tests replace it. */
  @FunctionalInterface
  public interface Sleeper {

    /**
     * Waits.
     *
     * @param duration how long
     * @throws InterruptedException when interrupted
     */
    void sleep(Duration duration) throws InterruptedException;
  }

  private final Database database;
  private final Sink sink;
  private final InstantSource clock;
  private final Sleeper sleeper;
  private final MonotonicClock monotonic;
  private final Counter runs;
  private final Timer durations;
  private volatile int pushMaxDataBytes = Push.DEFAULT_MAX_DATA_BYTES;

  /**
   * Creates a runner.
   *
   * @param database the database the writes go to (the default instance)
   * @param sink where events and the audit row go
   * @param clock the wall-clock source
   */
  /** Declares the {@code outbox_messages} migration needed by {@link UseCases}. */
  public static void declare(App app) {
    OutboxWriter.declare(app);
  }

  /** Builds a {@link UseCases} runner backed by {@code database} and an {@link OutboxWriter}. */
  public static UseCases build(Boot boot, Database database) {
    return build(boot, database, OutboxWriter.create(boot));
  }

  /** Builds a {@link UseCases} runner backed by {@code database} and an explicit {@link Sink}. */
  public static UseCases build(Boot boot, Database database, Sink sink) {
    return new UseCases(
        database,
        sink,
        boot.clock(),
        d -> Thread.sleep(d),
        boot.metrics(),
        boot.monotonicClock());
  }

  public UseCases(Database database, Sink sink, InstantSource clock) {
    this(database, sink, clock, d -> Thread.sleep(d));
  }

  /**
   * Creates a runner with its own way of waiting between attempts.
   *
   * @param database the database the writes go to
   * @param sink where events and the audit row go
   * @param clock the wall-clock source
   * @param sleeper waits between attempts
   */
  public UseCases(Database database, Sink sink, InstantSource clock, Sleeper sleeper) {
    this(database, sink, clock, sleeper, Metrics.noop(), MonotonicClock.system());
  }

  /**
   * Creates a runner that records {@code fw_usecase_runs_total} and
   * {@code fw_usecase_duration_seconds} (background-and-metrics contract, section 2).
   *
   * @param database the database the writes go to
   * @param sink where events and the audit row go
   * @param clock the wall-clock source
   * @param sleeper waits between attempts
   * @param metrics where the metrics go
   * @param monotonic measures durations
   */
  public UseCases(
      Database database,
      Sink sink,
      InstantSource clock,
      Sleeper sleeper,
      Metrics metrics,
      MonotonicClock monotonic) {
    this.database = database;
    this.sink = sink;
    this.clock = clock;
    this.sleeper = sleeper;
    this.monotonic = monotonic;
    this.runs =
        metrics.counter(
            "fw_usecase_runs_total",
            "Use case runs by use case and outcome: committed, or the failure's kind.",
            "usecase",
            "outcome");
    this.durations =
        metrics.timer(
            "fw_usecase_duration_seconds",
            "Use case run duration, all attempts included.",
            "usecase");
  }

  /**
   * Sets the largest push data the runner writes ({@code push.max-data-bytes}, push contract
   * section 10; the default is {@link Push#DEFAULT_MAX_DATA_BYTES}). The push module sets it when
   * it is built with {@code Pushes.Builder#useCases}; a plan with a push over it fails as {@code INTERNAL} / {@code INVALID_PUSH}.
   *
   * @param bytes 1 to {@link Push#MAX_DATA_BYTES}
   * @throws IllegalArgumentException when out of range
   */
  public void pushMaxDataBytes(int bytes) {
    if (bytes < 1 || bytes > Push.MAX_DATA_BYTES) {
      throw new IllegalArgumentException("push.max-data-bytes is 1 to " + Push.MAX_DATA_BYTES);
    }
    this.pushMaxDataBytes = bytes;
  }

  /**
   * Runs a use case with {@link ConflictPolicy#fail()}. Never throws for an expected outcome.
   *
   * @param <C> the command type
   * @param <E> the result event type
   * @param useCase the use case
   * @param context who is acting, for which client
   * @param command the command
   * @return {@link UseCaseResult.Committed} with the result event, or {@link UseCaseResult.Failed}
   */
  @CheckReturnValue
  public <C, E extends DomainEvent> UseCaseResult<E> run(
      UseCase<C, E> useCase, Context context, C command) {
    return run(useCase, context, command, ConflictPolicy.fail());
  }

  /**
   * Runs a use case with an explicit {@link ConflictPolicy}. The runner owns both the transaction
   * and the retry policy; the use case itself never owns either.
   *
   * @param <C> the command type
   * @param <E> the result event type
   * @param useCase the use case
   * @param context who is acting, for which client
   * @param command the command
   * @param policy what to do when an attempt hits a stale aggregate, serialization failure or
   *     deadlock
   * @return {@link UseCaseResult.Committed} with the result event, or {@link UseCaseResult.Failed}
   */
  @CheckReturnValue
  public <C, E extends DomainEvent> UseCaseResult<E> run(
      UseCase<C, E> useCase, Context context, C command, ConflictPolicy policy) {
    if (policy == null) {
      throw new IllegalArgumentException("conflict policy is required");
    }
    return runCounted(useCase, context, command, null, policy);
  }

  /**
   * Runs a use case <em>inside the caller's transaction</em> instead of its own, with {@link
   * ConflictPolicy#fail()}: the plan's writes, the events and the audit row go on {@code joined}'s
   * connection and are committed (or rolled back) when the caller commits (or rolls back). {@link
   * UseCaseResult.Committed} then means "applied in your transaction". This is how a use case
   * composes with work that owns the transaction, such as {@code DispatchDelivery.once}
   * (write-path contract, section 4a).
   *
   * <p>Each attempt takes a savepoint after {@code validate} and {@code authorize}, which touch no
   * database, and runs everything else under it: {@code load}, the record-level check, {@code
   * execute}, the checks of the plan, the writes, the events and the audit row. A rejection, no
   * change, a failed read, a failed write or a conflict rolls the attempt back to the savepoint, so
   * the caller's earlier work is kept and the transaction stays usable, and the conflict policy
   * applies as usual. The runner never commits or rolls back the caller's transaction.
   *
   * <p>The reads of {@code load} and {@code execute} run on the caller's connection, in the
   * caller's transaction ({@link Database#onConnection}): the use case sees what the caller wrote
   * in it, including the work of an earlier joined run, and the run takes no second connection from
   * the pool. This reaches reads made through the {@link Database} the runner was built with, such
   * as {@code Repository.find(db, ...)}; a read through another database handle is not part of the
   * transaction.
   *
   * <p>The plan's {@link ModuleStep#afterCommit after-commit functions} wait for the caller's
   * commit: they are queued on the connection and run, once and in order, after the caller's
   * {@code commit()} succeeds, and never if the caller rolls back or the run was rolled back to its
   * savepoint. They run after this call has returned, with the run's span as the active span.
   * Because the framework must see that commit, {@code joined} has to be a connection from a
   * framework {@link Database} (its {@code dataSource().getConnection()}); the connection must be in
   * a transaction (auto-commit off).
   *
   * @param <C> the command type
   * @param <E> the result event type
   * @param useCase the use case
   * @param context who is acting, for which client
   * @param command the command
   * @param joined the caller's transaction ({@link Tx#of})
   * @return {@link UseCaseResult.Committed} with the result event, or {@link UseCaseResult.Failed}
   * @throws IllegalArgumentException when the connection is in auto-commit mode, or is not one of a
   *     framework {@link Database} (a raw driver connection, whose commit the framework cannot see)
   */
  @CheckReturnValue
  public <C, E extends DomainEvent> UseCaseResult<E> run(
      UseCase<C, E> useCase, Context context, C command, Tx joined) {
    return run(useCase, context, command, joined, ConflictPolicy.fail());
  }

  /**
   * Runs a use case inside the caller's transaction with an explicit {@link ConflictPolicy}.
   *
   * @param <C> the command type
   * @param <E> the result event type
   * @param useCase the use case
   * @param context who is acting, for which client
   * @param command the command
   * @param joined the caller's transaction ({@link Tx#of})
   * @param policy what to do on a conflict
   * @return {@link UseCaseResult.Committed} with the result event, or {@link UseCaseResult.Failed}
   * @throws IllegalArgumentException when the connection is in auto-commit mode, is not one of a
   *     framework {@link Database}, or {@code policy} is null
   */
  @CheckReturnValue
  public <C, E extends DomainEvent> UseCaseResult<E> run(
      UseCase<C, E> useCase, Context context, C command, Tx joined, ConflictPolicy policy) {
    if (policy == null) {
      throw new IllegalArgumentException("conflict policy is required");
    }
    try {
      if (joined.connection().getAutoCommit()) {
        throw new IllegalArgumentException(
            "a joined run needs a connection in a transaction (auto-commit off)");
      }
      if (!joined.connection().isWrapperFor(CommitCallbacks.class)) {
        throw new IllegalArgumentException(
            "a joined run needs a connection from a framework Database (dataSource().getConnection()),"
                + " whose commit the framework sees: its after-commit functions run after that commit");
      }
    } catch (SQLException e) {
      throw new IllegalArgumentException("the joined connection is not usable", e);
    }
    return runCounted(useCase, context, command, joined, policy);
  }

  /**
   * Plans a use case without opening or committing a transaction: runs {@code validate} and {@code
   * execute} (including {@code load} and {@code authorizeLoaded} when defined), returning the
   * {@link Decision}. Use inside an authorized composite command to combine multiple use cases via
   * {@link Plan#andPlan} / {@link Plan#andDecision} and commit them in one transaction.
   *
   * <p>The outer command owns coarse authorization; use {@link #planAuthorized} to also run this
   * use case's own {@code authorize} phase.
   *
   * @param <C> the command type
   * @param <E> the result event type
   * @param useCase the use case to plan
   * @param context who is acting, for which client
   * @param command the input command
   * @return a {@link Plan}, {@link NoChange}, or {@link Rejected}
   */
  @CheckReturnValue
  public <C, E extends DomainEvent> Decision<E> plan(
      UseCase<C, E> useCase, Context context, C command) {
    return planPhases(useCase, context, command, false);
  }

  /**
   * Plans a use case without opening or committing a transaction, running its full planning phases
   * including {@code authorize} ({@code validate}, {@code authorize}, optional {@code load} +
   * {@code authorizeLoaded}, and {@code execute}).
   *
   * @param <C> the command type
   * @param <E> the result event type
   * @param useCase the use case to plan
   * @param context who is acting, for which client
   * @param command the input command
   * @return a {@link Plan}, {@link NoChange}, or {@link Rejected}
   */
  @CheckReturnValue
  public <C, E extends DomainEvent> Decision<E> planAuthorized(
      UseCase<C, E> useCase, Context context, C command) {
    return planPhases(useCase, context, command, true);
  }

  private <C, E extends DomainEvent> Decision<E> planPhases(
      UseCase<C, E> useCase, Context context, C command, boolean runAuthorize) {
    String step = "VALIDATE";
    try {
      Optional<Check<? super C>> validate = useCase.validate();
      if (validate.isPresent()) {
        Optional<UseCaseError> error = validate.get().check(context, command);
        if (error.isPresent()) {
          return Decision.reject(error.get());
        }
      }
      if (runAuthorize) {
        step = "AUTHORIZE";
        Optional<UseCaseError> denied = useCase.authorize().check(context, command);
        if (denied.isPresent()) {
          return Decision.reject(denied.get());
        }
      }
      step = "EXECUTE";
      return useCase.execute().execute(context, command);
    } catch (PhaseException e) {
      return Decision.reject(UseCaseError.ofStep(e.step(), e.failure(), false));
    } catch (Exception e) {
      return Decision.reject(UseCaseError.ofStep(step, e, false));
    }
  }

  private <C, E extends DomainEvent> UseCaseResult<E> runCounted(
      UseCase<C, E> useCase,
      Context context,
      C command,
      @Nullable Tx joined,
      ConflictPolicy policy) {
    long start = monotonic.nanos();
    // one span per run, beneath the active span; outside a trace it does nothing
    UseCaseResult<E> result =
        Trace.call(
            Kind.INTERNAL,
            "usecase " + useCase.name(),
            List.of(),
            span -> {
              UseCaseResult<E> ran = runAttempts(useCase, context, command, joined, policy, span);
              ended(span, ran);
              return ran;
            });
    runs.labels(useCase.name(), outcome(result)).inc();
    durations.labels(useCase.name()).recordNanos(monotonic.nanos() - start);
    return result;
  }

  private static String outcome(UseCaseResult<?> result) {
    return switch (result) {
      case UseCaseResult.Committed<?> c -> "committed";
      case UseCaseResult.Unchanged<?> u -> "no_change";
      case UseCaseResult.Failed<?> f -> f.error().kind().name().toLowerCase(Locale.ROOT);
    };
  }

  /**
   * Records on the run's span how it ended (tracing contract, section 6.3). Only an {@code
   * INTERNAL} failure is an error on the span: a validation failure, a refusal, a business rule,
   * not-found, a conflict and no-change are outcomes. The span carries the error's code and kind
   * and the class of what failed underneath, never the cause's text.
   */
  private static void ended(Span span, UseCaseResult<?> result) {
    span.set(Attr.string("fw.usecase.outcome", outcome(result)));
    if (result instanceof UseCaseResult.Failed<?> failed) {
      UseCaseError error = failed.error();
      span.set(Attr.string("fw.usecase.code", error.code()));
      if (error.kind() == ErrorKind.INTERNAL) {
        span.failWith(error.kind() + " " + error.code() + ": " + error.message(), error.cause());
        if (error.cause() == null) {
          span.set(Attr.string(Attr.ERROR_TYPE, UseCaseError.class.getName()));
        }
      }
    }
  }

  private <C, E extends DomainEvent> UseCaseResult<E> runAttempts(
      UseCase<C, E> useCase,
      Context context,
      C command,
      @Nullable Tx joined,
      ConflictPolicy policy,
      Span span) {
    for (int attempt = 1; ; attempt++) {
      Attempt<E> outcome = attempt(useCase, context, command, joined);
      if (outcome instanceof Done<E> done) {
        return done.result();
      }
      if (attempt >= policy.maxAttempts()) {
        LOG.info(
            "use case {} conflicted on attempt {} of {}; giving up",
            useCase.name(),
            attempt,
            policy.maxAttempts());
        return failed(staleAggregate());
      }
      LOG.debug("use case {} conflicted on attempt {}; running again", useCase.name(), attempt);
      span.event("retry", Attr.integer("attempt", attempt)); // a retry is an event, not a new span
      Duration wait = jittered(policy.backoff());
      try {
        sleeper.sleep(wait);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        // not logged here, so not reported: whoever answers it logs it
        return failed(UseCaseError.ofStep("INTERRUPTED", e, false));
      }
    }
  }

  // ---- one attempt -------------------------------------------------------------------------

  private sealed interface Attempt<E extends DomainEvent> permits Done, Conflict {}

  private record Done<E extends DomainEvent>(UseCaseResult<E> result) implements Attempt<E> {}

  private record Conflict<E extends DomainEvent>() implements Attempt<E> {}

  private <C, E extends DomainEvent> Attempt<E> attempt(
      UseCase<C, E> useCase, Context context, C command, @Nullable Tx joined) {
    String step = "VALIDATE";
    try {
      Optional<Check<? super C>> validate = useCase.validate();
      if (validate.isPresent()) {
        Optional<UseCaseError> error = validate.get().check(context, command);
        if (error.isPresent()) {
          return returned(useCase, context, step, error.get());
        }
      }
      step = "AUTHORIZE";
      Optional<UseCaseError> denied = useCase.authorize().check(context, command);
      if (denied.isPresent()) {
        return returned(useCase, context, step, denied.get());
      }
    } catch (PhaseException e) {
      return failure(useCase, context, e.step(), e.failure());
    } catch (Exception e) {
      return failure(useCase, context, step, e);
    }
    // validate and authorize touch no database: the joined attempt takes its savepoint after them
    if (joined != null) {
      return attemptJoined(useCase, context, command, joined);
    }
    Executed<E> executed = executed(useCase, context, command);
    if (executed instanceof Stop<E> stop) {
      return stop.attempt();
    }
    Plan<E> plan = ((Ready<E>) executed).plan();
    Attempt<E> attempted = persist(useCase, context, command, plan);
    if (attempted instanceof Done<E> d && d.result() instanceof UseCaseResult.Committed<E>) {
      runAfterCommit(useCase, plan);
    }
    return attempted;
  }

  /** What the execute phase and the checks of the plan made of an attempt. */
  private sealed interface Executed<E extends DomainEvent> permits Ready, Stop {}

  /** The plan passed the checks and may be written. */
  private record Ready<E extends DomainEvent>(Plan<E> plan) implements Executed<E> {}

  /** The attempt ended before any write: a rejection, no change, or a failure. */
  private record Stop<E extends DomainEvent>(Attempt<E> attempt) implements Executed<E> {}

  /**
   * Runs {@code load}, the record-level check and {@code execute}, then the checks of the plan
   * (write-path contract section 4, step 3): it belongs to the context's client, its pushes fit,
   * its outbox items and statements are well formed. Touches the database only through the use
   * case's own reads.
   */
  private <C, E extends DomainEvent> Executed<E> executed(
      UseCase<C, E> useCase, Context context, C command) {
    Plan<E> plan;
    try {
      switch (useCase.execute().execute(context, command)) {
        case Rejected<E> rejected -> {
          return new Stop<>(returned(useCase, context, "EXECUTE", rejected.error()));
        }
        case NoChange<E> unchanged -> {
          return new Stop<>(done(new UseCaseResult.Unchanged<>(unchanged.reason())));
        }
        case Plan<E> decided -> plan = decided;
      }
    } catch (PhaseException e) {
      return new Stop<>(failure(useCase, context, e.step(), e.failure()));
    } catch (Exception e) {
      return new Stop<>(failure(useCase, context, "EXECUTE", e));
    }

    if (!belongsToClient(plan, context)) {
      LOG.error(
          "BUG: use case {} planned a write for an aggregate of another client than {}",
          useCase.name(),
          context.client());
      return new Stop<>(done(failed(UseCaseError.ofStep("CROSS_CLIENT_WRITE", null, true))));
    }
    String oversize = oversizePush(plan);
    if (oversize != null) {
      LOG.error("BUG: use case {} planned a push that breaks the push contract: {}", useCase.name(), oversize);
      return new Stop<>(done(failed(UseCaseError.ofStep("INVALID_PUSH", null, true))));
    }
    String malformed = malformedItem(plan);
    if (malformed != null) {
      LOG.error("BUG: use case {} planned a malformed outbox item: {}", useCase.name(), malformed);
      return new Stop<>(done(failed(UseCaseError.ofStep("INVALID_OUTBOX_ITEM", null, true))));
    }
    String statement = malformedStatement(plan, context);
    if (statement != null) {
      LOG.error("BUG: use case {} planned a malformed statement step: {}", useCase.name(), statement);
      return new Stop<>(done(failed(UseCaseError.ofStep(statement, null, true))));
    }
    return new Ready<>(plan);
  }

  /**
   * The rest of an attempt inside the caller's transaction (write-path contract section 4a): the
   * savepoint is taken first, then load and execute read on the caller's connection ({@link
   * Database#onConnection}), then the plan is written there. A rejection, no change, a failed read
   * or write, or a conflict rolls the attempt back to the savepoint, so the caller's earlier work
   * is kept and its transaction stays usable. It never commits or rolls back the caller's
   * transaction and takes no connection from the pool. The plan's after-commit functions are
   * queued on the connection for the caller's commit.
   */
  private <C, E extends DomainEvent> Attempt<E> attemptJoined(
      UseCase<C, E> useCase, Context context, C command, Tx joined) {
    Connection connection = joined.connection();
    Savepoint savepoint;
    try {
      savepoint = connection.setSavepoint();
    } catch (Exception e) {
      return failure(useCase, context, "BEGIN", e);
    }
    boolean released = false;
    try {
      Executed<E> executed;
      try {
        executed = database.onConnection(connection, () -> executed(useCase, context, command));
      } catch (Exception e) {
        return failure(useCase, context, "EXECUTE", e);
      }
      if (executed instanceof Stop<E> stop) {
        return stop.attempt();
      }
      Plan<E> plan = ((Ready<E>) executed).plan();
      String[] step = {"PERSIST"};
      try {
        if (!write(useCase, context, command, plan, joined, step)) {
          return new Conflict<>();
        }
        step[0] = "SAVEPOINT";
        connection.releaseSavepoint(savepoint);
        released = true;
      } catch (Exception e) {
        return failure(useCase, context, step[0], e);
      }
      queueAfterCommit(useCase, plan, connection);
      return done(new UseCaseResult.Committed<>(plan.result()));
    } finally {
      if (!released) {
        rollbackToQuietly(connection, savepoint);
      }
    }
  }

  /**
   * Hands the plan's after-commit functions to the caller's connection, to run after the caller's
   * commit. The run's span is taken now, because they run after the run has ended, and each runs
   * with it as the active span so that a line it logs carries the run's {@code trace_id} and
   * {@code span_id}.
   */
  private static void queueAfterCommit(UseCase<?, ?> useCase, Plan<?> plan, Connection connection) {
    List<Runnable> due = new ArrayList<>();
    Span span = Trace.current();
    for (Plan.Placed placed : plan.moduleSteps()) {
      if (placed.step() instanceof ModuleStep.AfterCommit after) {
        due.add(() -> span.run(() -> runOne(useCase, after)));
      }
    }
    if (due.isEmpty()) {
      return;
    }
    try {
      CommitCallbacks callbacks = connection.unwrap(CommitCallbacks.class);
      for (Runnable fn : due) {
        callbacks.afterCommit(fn);
      }
    } catch (SQLException e) {
      // run() refused a connection that is not a framework one, so this cannot happen
      throw new IllegalStateException("the joined connection lost its commit callbacks", e);
    }
  }

  /** The first malformed outbox item of the plan, described; null when every item may be written. */
  private static @Nullable String malformedItem(Plan<?> plan) {
    for (Plan.Placed placed : plan.moduleSteps()) {
      if (placed.step() instanceof ModuleStep.Item item) {
        String problem = item.item().problem();
        if (problem != null) {
          return problem;
        }
      }
    }
    return null;
  }

  /**
   * The code of the first malformed statement step (write-path contract section 7, amendment
   * 2026-12-04): {@code INVALID_STATEMENT} for one without a function, {@code CROSS_CLIENT_WRITE} for
   * one made for another client than the run's; null when every statement may run.
   */
  private static @Nullable String malformedStatement(Plan<?> plan, Context context) {
    for (Plan.Placed placed : plan.moduleSteps()) {
      if (placed.step() instanceof ModuleStep.Statement st) {
        if (st.write() == null) { // only code outside NullAway's checks can make one
          return "INVALID_STATEMENT";
        }
        if (st.subject() != null && !st.subject().valid()) {
          return "INVALID_STATEMENT"; // a step that names a subject needs both its type and its id
        }
        if (!context.client().equals(st.client())) {
          return "CROSS_CLIENT_WRITE";
        }
      }
    }
    return null;
  }

  /**
   * Runs the plan's after-commit functions in plan order (write-path contract section 7, amendment
   * 2026-12-04), inside the run's span. An exception is logged and the run stays committed.
   */
  private static void runAfterCommit(UseCase<?, ?> useCase, Plan<?> plan) {
    for (Plan.Placed placed : plan.moduleSteps()) {
      if (placed.step() instanceof ModuleStep.AfterCommit after) {
        runOne(useCase, after);
      }
    }
  }

  private static void runOne(UseCase<?, ?> useCase, ModuleStep.AfterCommit after) {
    try {
      after.fn().run();
    } catch (RuntimeException e) {
      LOG.error(
          "an after-commit function of use case {} failed; the run stays committed",
          useCase.name(),
          e);
    }
  }

  /** The first push over push.max-data-bytes, described; null when every push fits. */
  private @Nullable String oversizePush(Plan<?> plan) {
    int limit = pushMaxDataBytes;
    for (Plan.Pushed pushed : plan.pushes()) {
      int bytes = pushed.push().data().getBytes(java.nio.charset.StandardCharsets.UTF_8).length;
      if (bytes > limit) {
        return "the data of " + pushed.push().topic() + " is " + bytes + " bytes, more than " + limit + " (push.max-data-bytes)";
      }
    }
    return null;
  }

  private <C, E extends DomainEvent> Attempt<E> persist(
      UseCase<C, E> useCase, Context context, C command, Plan<E> plan) {
    String[] step = {"BEGIN"};
    try (Connection connection = database.pooledDataSource().getConnection()) {
      boolean committed = false;
      try {
        connection.setAutoCommit(false);
        connection.setTransactionIsolation(Connection.TRANSACTION_READ_COMMITTED);
        if (!write(useCase, context, command, plan, new Tx(connection), step)) {
          return new Conflict<>();
        }
        step[0] = "COMMIT";
        connection.commit();
        committed = true;
        return done(new UseCaseResult.Committed<>(plan.result()));
      } finally {
        if (!committed) {
          rollbackQuietly(connection);
        }
      }
    } catch (Exception e) {
      return failure(useCase, context, step[0], e);
    }
  }

  /**
   * Applies the plan (each step, then the appends that follow it), writes the events and the audit
   * row; false when an aggregate is stale.
   */
  private <C, E extends DomainEvent> boolean write(
      UseCase<C, E> useCase, Context context, C command, Plan<E> plan, Tx tx, String[] step)
      throws Exception {
    step[0] = "PERSIST";
    List<Plan.Appended<?>> appends = plan.appends();
    List<Plan.Pushed> pushes = plan.pushes();
    List<Plan.Placed> modules = plan.moduleSteps();
    int next = 0;
    int nextPush = 0;
    int nextModule = 0;
    List<Plan.Step> steps = plan.steps();
    for (int i = 0; i < steps.size(); i++) {
      if (!apply(steps.get(i), tx)) {
        return false;
      }
      while (next < appends.size() && appends.get(next).after() == i + 1) {
        appends.get(next++).write(tx);
      }
      if (nextPush < pushes.size() && pushes.get(nextPush).after() == i + 1) {
        step[0] = "PUSH";
        List<Push> due = new ArrayList<>();
        while (nextPush < pushes.size() && pushes.get(nextPush).after() == i + 1) {
          due.add(pushes.get(nextPush++).push());
        }
        sink.writePushes(tx, context, due);
        step[0] = "PERSIST";
      }
      while (nextModule < modules.size() && modules.get(nextModule).after() == i + 1) {
        switch (modules.get(nextModule++).step()) {
          case ModuleStep.Item item -> {
            step[0] = "OUTBOX";
            sink.writeItem(tx, context, item.item());
            item.written().run();
            step[0] = "PERSIST";
          }
          // a module's own statement: classified as an aggregate step's failure (PERSIST)
          case ModuleStep.Statement statement -> statement.write().write(tx);
          case ModuleStep.AfterCommit after -> {}
          case ModuleStep.Group group -> throw new IllegalStateException("a plan holds no group of module steps");
        }
      }
    }

    step[0] = "OUTBOX";
    // one event instance is written once, though several steps carry it (a save and the start of a
    // long run in one plan both name the use case's event: write-path contract, section 4)
    List<DomainEvent> events = new ArrayList<>(plan.steps().size());
    Set<DomainEvent> written = Collections.newSetFromMap(new IdentityHashMap<>());
    for (Plan.Step planned : plan.steps()) {
      if (written.add(planned.event())) {
        events.add(planned.event());
      }
    }
    sink.writeEvents(tx, context, events);
    if (!plan.dispatchJobs().isEmpty()) {
      sink.writeDispatchJobs(tx, context, plan.dispatchJobs());
    }

    step[0] = "AUDIT";
    sink.writeAudit(tx, auditEntry(useCase.name(), context, command, plan));
    return true;
  }

  /** Applies one planned write; false when the aggregate is stale. */
  private static boolean apply(Plan.Step step, Tx tx) throws SQLException {
    return switch (step) {
      case Plan.Save<?> save -> save(save, tx);
      case Plan.Delete<?> delete -> delete(delete, tx);
      case Plan.Emit emit -> true;
    };
  }

  private static <A extends Aggregate> boolean save(Plan.Save<A> step, Tx tx) throws SQLException {
    A aggregate = step.aggregate();
    if (aggregate.version() == 0) {
      step.repository().insert(tx, aggregate);
      return true;
    }
    return exactlyOne(step.repository().update(tx, aggregate), "update", aggregate);
  }

  private static <A extends Aggregate> boolean delete(Plan.Delete<A> step, Tx tx)
      throws SQLException {
    A aggregate = step.aggregate();
    if (aggregate.version() == 0) {
      throw new IllegalStateException(
          "cannot delete " + aggregate.id().value() + ": it was never stored (version 0)");
    }
    return exactlyOne(step.repository().delete(tx, aggregate), "delete", aggregate);
  }

  private static boolean exactlyOne(int rows, String operation, Aggregate aggregate) {
    if (rows == 0) {
      return false;
    }
    if (rows > 1) {
      throw new IllegalStateException(
          operation + " of " + aggregate.id().value() + " affected " + rows + " rows");
    }
    return true;
  }

  private static boolean belongsToClient(Plan<?> plan, Context context) {
    for (Plan.Step step : plan.steps()) {
      Aggregate aggregate =
          switch (step) {
            case Plan.Save<?> save -> save.aggregate();
            case Plan.Delete<?> delete -> delete.aggregate();
            case Plan.Emit emit -> null;
          };
      if (aggregate != null && !aggregate.client().equals(context.client())) {
        return false;
      }
    }
    return true;
  }

  private AuditEntry auditEntry(String operation, Context context, Object command, Plan<?> plan) {
    String entityType = null;
    String entityId = null;
    // 1. the first aggregate step, wherever it sits among the other steps
    for (Plan.Step step : plan.steps()) {
      Aggregate aggregate =
          switch (step) {
            case Plan.Save<?> save -> save.aggregate();
            case Plan.Delete<?> delete -> delete.aggregate();
            case Plan.Emit emit -> null;
          };
      if (aggregate != null) {
        entityType = aggregate.getClass().getSimpleName();
        entityId = aggregate.id().value();
        break;
      }
    }
    // 2. without one, the subject the first module step that names one gives
    if (entityType == null) {
      for (Plan.Placed placed : plan.moduleSteps()) {
        if (placed.step() instanceof ModuleStep.Statement st && st.subject() != null) {
          entityType = st.subject().entityType();
          entityId = st.subject().entityId();
          break;
        }
      }
    }
    EventMetadata first = plan.result().metadata();
    if (entityType == null || entityId == null) {
      // domain.aggregate.id, where the id may itself contain dots
      String[] parts = first.subject().split("\\.", 3);
      entityType = parts.length == 3 ? parts[1] : first.subject();
      entityId = parts.length == 3 ? parts[2] : first.subject();
    }
    Map<String, Object> data = null;
    if (command instanceof AuditData audited) {
      data = new LinkedHashMap<>(audited.auditData());
    }
    return new AuditEntry(
        entityType,
        entityId,
        operation,
        data,
        context.principal() == null ? null : context.principal().value(),
        clock.instant(),
        first.source(),
        context.correlationId().value(),
        context.application() == null ? null : context.application().value(),
        context.client(),
        context.actor() == null ? null : context.actor().id(),
        context.actor() == null ? null : context.actor().type());
  }

  // ---- failures ----------------------------------------------------------------------------

  /**
   * An error a use case returned itself. An expected outcome is the result as it is, and is not
   * logged at ERROR; an {@code INTERNAL} is logged here, once, with its cause and where it was
   * made, and marked reported (write-path contract, section 5).
   */
  private <C, E extends DomainEvent> Attempt<E> returned(
      UseCase<C, E> useCase, Context context, String step, UseCaseError error) {
    if (error.kind() != ErrorKind.INTERNAL || error.reported()) {
      return done(failed(error));
    }
    ErrorLog.add(failedLine(useCase, context, step), error)
        .log("use case {} failed at step {}", useCase.name(), step);
    return done(failed(error.asReported()));
  }

  /** The ERROR line of a failed run, so far: the use case, who it ran for and the step. */
  private static LoggingEventBuilder failedLine(UseCase<?, ?> useCase, Context context, String step) {
    LoggingEventBuilder line =
        LOG.atError()
            .addKeyValue("usecase", useCase.name())
            .addKeyValue("client", context.client().value())
            .addKeyValue("correlation_id", context.correlationId().value());
    PrincipalId principal = context.principal();
    if (principal != null) {
      line = line.addKeyValue("principal", principal.value());
    }
    return line.addKeyValue("step", step);
  }

  /**
   * Classifies what a step threw: a serialization failure or a deadlock is a conflict, a unique
   * violation is {@code CONFLICT} / {@code UNIQUE_VIOLATION}, and anything else is {@code INTERNAL}
   * with the step as its code, logged here once and marked reported.
   */
  private <C, E extends DomainEvent> Attempt<E> failure(
      UseCase<C, E> useCase, Context context, String step, Throwable cause) {
    RefusedWriteException refusal = firstRefusal(cause);
    if (refusal != null) {
      // a write refused the run with an expected error: the error is the result, as one execute returned
      return returned(useCase, context, step, refusal.error());
    }
    SQLException sql = firstSqlException(cause);
    if (sql != null) {
      String state = sql.getSQLState();
      if (SERIALIZATION_FAILURE.equals(state) || DEADLOCK_DETECTED.equals(state)) {
        LOG.debug("use case {} hit SQLSTATE {} at {}", useCase.name(), state, step);
        return new Conflict<>();
      }
      if (UNIQUE_VIOLATION.equals(state)) {
        LOG.debug("use case {} violated a unique constraint at {}", useCase.name(), step);
        return done(failed(uniqueViolation(sql)));
      }
    }
    InvalidPushException refused = firstInvalidPush(cause);
    if (refused != null) {
      LOG.error("BUG: use case {} built a push that breaks the push contract (section 1)", useCase.name(), refused);
      return done(failed(UseCaseError.ofStep("INVALID_PUSH", refused, true)));
    }
    ErrorLog.add(failedLine(useCase, context, step), cause)
        .log("use case {} failed at step {}", useCase.name(), step);
    return done(failed(UseCaseError.ofStep(step, cause, true)));
  }

  private static @Nullable RefusedWriteException firstRefusal(Throwable start) {
    Throwable t = start;
    for (int depth = 0; t != null && depth < 20; depth++) {
      if (t instanceof RefusedWriteException refused) {
        return refused;
      }
      t = t.getCause();
    }
    return null;
  }

  private static @Nullable InvalidPushException firstInvalidPush(Throwable start) {
    Throwable t = start;
    for (int depth = 0; t != null && depth < 20; depth++) {
      if (t instanceof InvalidPushException refused) {
        return refused;
      }
      t = t.getCause();
    }
    return null;
  }

  private static @Nullable SQLException firstSqlException(Throwable start) {
    Throwable t = start;
    for (int depth = 0; t != null && depth < 20; depth++) {
      if (t instanceof SQLException sql) {
        return sql;
      }
      t = t.getCause();
    }
    return null;
  }

  private static UseCaseError uniqueViolation(SQLException sql) {
    Map<String, String> details = new LinkedHashMap<>();
    if (sql instanceof PSQLException psql && psql.getServerErrorMessage() != null) {
      String constraint = psql.getServerErrorMessage().getConstraint();
      if (constraint != null) {
        details.put("constraint", constraint);
      }
    }
    return new UseCaseError(
        ErrorKind.CONFLICT,
        "UNIQUE_VIOLATION",
        "A record with the same unique value already exists.",
        details);
  }

  private static UseCaseError staleAggregate() {
    return UseCaseError.conflict(
        "STALE_AGGREGATE", "The record was changed by someone else; reload it and try again.");
  }

  private static <E extends DomainEvent> UseCaseResult<E> failed(UseCaseError error) {
    return new UseCaseResult.Failed<>(error);
  }

  private static <E extends DomainEvent> Attempt<E> done(UseCaseResult<E> result) {
    return new Done<>(result);
  }

  private static void rollbackToQuietly(Connection connection, Savepoint savepoint) {
    try {
      connection.rollback(savepoint);
    } catch (SQLException e) {
      LOG.warn("rollback to savepoint failed", e);
    }
  }

  private static void rollbackQuietly(Connection connection) {
    try {
      connection.rollback();
    } catch (SQLException e) {
      LOG.warn("rollback failed", e);
    }
  }

  private static Duration jittered(Duration backoff) {
    double factor = 0.5 + ThreadLocalRandom.current().nextDouble();
    return Duration.ofNanos((long) (backoff.toNanos() * factor));
  }
}
