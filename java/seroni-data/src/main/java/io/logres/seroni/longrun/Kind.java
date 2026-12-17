package io.logres.seroni.longrun;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

/**
 * One sort of long-running work (contract section 4), declared once as a constant with {@link #of}:
 * its name, the three types the work uses and its limits. {@code P} is the parameters (what a run
 * was asked to do), {@code C} the checkpoint (where the work is; none before the first step) and
 * {@code R} the small result of a run that succeeded. Each is stored as JSON, written and read with
 * Jackson. The name is stored on every run, so it is never reused for other types.
 *
 * <pre>{@code
 * static final Kind<ExportParams, ExportCheckpoint, ExportResult> ORDERS_EXPORT =
 *     Kind.of("orders-export", ExportParams.class, ExportCheckpoint.class, ExportResult.class)
 *         .maxActive(2)
 *         .timeLimit(Duration.ofMinutes(30))
 *         .stepAttempts(3);
 * }</pre>
 *
 * <p>Making a kind never fails, so a constant never fails class initialisation: a name or a limit
 * that breaks a rule is reported by {@link LongRuns#handle}, as a start-up problem.
 *
 * @param <P> the parameters
 * @param <C> the checkpoint
 * @param <R> the result
 * @param name the kind's name, {@code [a-z][a-z0-9-]{0,62}}
 * @param params the parameters' type
 * @param checkpoint the checkpoint's type
 * @param result the result's type
 * @param maxActive how many runs of the kind one client may have queued or running at once (1 to
 *     1000)
 * @param timeLimit how long after it was created an unfinished run is failed with {@code TIMED_OUT}
 *     (1 minute to 24 hours)
 * @param stepAttempts how many times in a row one step may fail before the run is failed with
 *     {@code STEP_FAILED} (1 to 20)
 */
public record Kind<P, C, R>(
    String name,
    Class<P> params,
    Class<C> checkpoint,
    Class<R> result,
    int maxActive,
    Duration timeLimit,
    int stepAttempts) {

  /** How many runs of one kind a client may have queued or running at once, by default. */
  public static final int DEFAULT_MAX_ACTIVE = 2;

  /** How long after it was created an unfinished run is failed, by default. */
  public static final Duration DEFAULT_TIME_LIMIT = Duration.ofHours(1);

  /** The longest time limit a kind may have. */
  public static final Duration MAX_TIME_LIMIT = Duration.ofHours(24);

  /** How many times in a row one step may fail before the run is failed, by default. */
  public static final int DEFAULT_STEP_ATTEMPTS = 5;

  private static final Pattern NAME = Pattern.compile("[a-z][a-z0-9-]{0,62}");

  /**
   * Declares a kind with the default limits.
   *
   * @param <P> the parameters
   * @param <C> the checkpoint
   * @param <R> the result
   * @param name the kind's name, {@code [a-z][a-z0-9-]{0,62}}
   * @param params the parameters' type
   * @param checkpoint the checkpoint's type
   * @param result the result's type
   * @return the kind
   */
  public static <P, C, R> Kind<P, C, R> of(String name, Class<P> params, Class<C> checkpoint, Class<R> result) {
    return new Kind<>(name, params, checkpoint, result, DEFAULT_MAX_ACTIVE, DEFAULT_TIME_LIMIT, DEFAULT_STEP_ATTEMPTS);
  }

  /**
   * A copy with another limit of active runs per client. A start over the limit fails the use case
   * with {@code BUSINESS_RULE} / {@code LONG_RUN_LIMIT}.
   *
   * @param value 1 to 1000
   * @return the kind
   */
  public Kind<P, C, R> maxActive(int value) {
    return new Kind<>(name, params, checkpoint, result, value, timeLimit, stepAttempts);
  }

  /**
   * A copy with another time limit.
   *
   * @param value 1 minute to {@link #MAX_TIME_LIMIT}
   * @return the kind
   */
  public Kind<P, C, R> timeLimit(Duration value) {
    return new Kind<>(name, params, checkpoint, result, maxActive, value, stepAttempts);
  }

  /**
   * A copy with another number of attempts of one step (an exception thrown by the step counts as a
   * failed attempt).
   *
   * @param value 1 to 20
   * @return the kind
   */
  public Kind<P, C, R> stepAttempts(int value) {
    return new Kind<>(name, params, checkpoint, result, maxActive, timeLimit, value);
  }

  /** What breaks a rule, as start-up problem messages; empty when nothing does. */
  List<String> problems() {
    List<String> out = new ArrayList<>();
    if (!NAME.matcher(name).matches()) {
      out.add("the kind's name \"" + name + "\" must match [a-z][a-z0-9-]{0,62}");
    }
    if (maxActive < 1 || maxActive > 1000) {
      out.add("maxActive must be 1 to 1000, was " + maxActive);
    }
    if (timeLimit.compareTo(Duration.ofMinutes(1)) < 0 || timeLimit.compareTo(MAX_TIME_LIMIT) > 0) {
      out.add("timeLimit must be 1m to 24h, was " + timeLimit);
    }
    if (stepAttempts < 1 || stepAttempts > 20) {
      out.add("stepAttempts must be 1 to 20, was " + stepAttempts);
    }
    return out;
  }
}
