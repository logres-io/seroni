package io.logres.seroni.clientlifecycle;

import io.logres.seroni.usecase.Tx;
import org.jspecify.annotations.Nullable;

/**
 * What a hook's step is given (contract section 6): the client's row, the open transaction of the
 * step, the checkpoint the step before left, and the run and step number to key anything outside
 * the transaction on.
 *
 * <p>What the step writes through {@link #tx()} commits with the checkpoint or not at all. A hook
 * must be safe to repeat: a step can run twice, and a failed transition is started again from its
 * first hook. A hook that finds its work done answers {@link #done} and writes nothing. The step
 * never commits or rolls back the transaction.
 *
 * @param <C> the hook's checkpoint, a JSON value
 * @param client the client's row, read in the step's transaction. Delete and read by the Context's
 *     client, never by anything taken from the checkpoint
 * @param tx the step's transaction
 * @param checkpoint what the hook's step before returned with {@link #continueWith}; null for the
 *     first step
 * @param first whether this is the hook's first step in this run
 * @param run the long run's id: key anything outside the transaction on it
 * @param number the run's step number
 */
public record HookStep<C>(Client client, Tx tx, @Nullable C checkpoint, boolean first, String run, int number) {

  /**
   * The checkpoint, or {@code start} on the hook's first step.
   *
   * @param start where the work starts
   * @return the checkpoint
   */
  public C checkpointOr(C start) {
    C c = checkpoint;
    return c == null ? start : c;
  }

  /**
   * There is more to do.
   *
   * @param next the checkpoint the hook's next step starts from
   * @return the outcome
   */
  public HookOutcome<C> continueWith(C next) {
    return new HookOutcome.Continue<>(next);
  }

  /**
   * The hook's work is done.
   *
   * @param count what it counted (a purge hook: the rows it deleted)
   * @return the outcome; a purge hook may add {@link HookOutcome.Done#kept} and {@link
   *     HookOutcome.Done#remaining}
   */
  public HookOutcome.Done<C> done(long count) {
    return new HookOutcome.Done<>(count, 0, null, null, 0);
  }

  /**
   * Fails the transition for good. For a failure that may pass, throw instead: the step is tried
   * again.
   *
   * @param code an {@code UPPER_SNAKE} code, recorded on the client's row and in the metrics
   * @param message the message, which stays on the long run; no customer data
   * @return the outcome
   */
  public HookOutcome<C> fail(String code, String message) {
    return new HookOutcome.Fail<>(code, message);
  }
}
