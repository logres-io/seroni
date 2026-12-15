package io.logres.seroni.clientlifecycle;

import io.logres.seroni.context.Context;

/**
 * A hook of onboarding, suspension, return, the start of the purge or the purge itself: one bounded
 * step.
 *
 * @param <C> the hook's checkpoint
 */
@FunctionalInterface
public interface Hook<C> {

  /**
   * Takes one step.
   *
   * @param cx the Context of the client concerned, acting as the application's service principal
   * @param step the row, the transaction and the checkpoint
   * @return the outcome
   * @throws Exception a failure that may pass: the step is tried again
   */
  HookOutcome<C> run(Context cx, HookStep<C> step) throws Exception;
}
