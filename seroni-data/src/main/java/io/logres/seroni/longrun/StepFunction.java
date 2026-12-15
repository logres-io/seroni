package io.logres.seroni.longrun;

import io.logres.seroni.context.Context;

/**
 * The work of a kind: one bounded step (contract section 6). It returns what it decided, or throws
 * for a failure that may pass, which rolls the step's transaction back and has the step tried again
 * after a wait, up to the kind's {@link Kind#stepAttempts}. Keep a step short (a second or two): a
 * delivery lasts the delivery budget plus one step, and must end before the receiver's dispatch
 * timeout.
 *
 * @param <P> the parameters
 * @param <C> the checkpoint
 * @param <R> the result
 */
@FunctionalInterface
public interface StepFunction<P, C, R> {

  /**
   * Runs one step.
   *
   * @param context the delivery's context: the run's client and the application's service principal
   * @param step the run's parameters, the checkpoint the step before left, and the step's transaction
   * @return what the step decided
   * @throws Exception for a failure that may pass; the step is tried again after a backoff
   */
  StepOutcome<C, R> run(Context context, Step<P, C, R> step) throws Exception;
}
