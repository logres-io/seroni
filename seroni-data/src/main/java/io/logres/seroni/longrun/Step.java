package io.logres.seroni.longrun;

import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.usecase.Tx;
import org.jspecify.annotations.Nullable;

/**
 * What a step function is given (contract section 6): the run's parameters, the checkpoint the step
 * before left, and the open transaction of this step.
 *
 * <p>What the step writes through {@link #tx()} (directly with {@code tx().connection()}, or by a use
 * case joined to it with {@code UseCases.run(useCase, context, command, tx)}) commits with the
 * checkpoint or not at all. Anything it does outside that transaction, an object-store write or an
 * HTTP call, can happen again when the step is repeated, and must be safe to repeat: key it on {@link
 * #run()} and {@link #number()}. The step never commits or rolls back the transaction.
 *
 * @param <P> the parameters
 * @param <C> the checkpoint
 * @param <R> the result
 * @param run the run's id, {@code run_<TSID>}
 * @param params what the run was asked to do
 * @param checkpoint where the work is: what the step before returned with {@link #continueWith};
 *     null before the first step (Java has no zero value; see {@link #checkpointOr})
 * @param number how many steps have committed: {@code 0} for the first step
 * @param attempt {@code 1}, or more when this step failed before
 * @param startedBy the principal that started the run, or null when none did. It is a fact about the
 *     run, not an identity: the step runs with the delivery's context, the application's service
 *     principal
 * @param tx the step's transaction
 */
public record Step<P, C, R>(
    String run, P params, @Nullable C checkpoint, int number, int attempt, @Nullable PrincipalId startedBy, Tx tx) {

  /**
   * The checkpoint, or {@code first} before the first step.
   *
   * @param first where the work starts
   * @return the checkpoint
   */
  public C checkpointOr(C first) {
    C c = checkpoint;
    return c == null ? first : c;
  }

  /**
   * There is more to do.
   *
   * @param next the checkpoint the next step starts from
   * @param progress how far the run is
   * @return the outcome
   */
  public StepOutcome<C, R> continueWith(C next, Progress progress) {
    return new StepOutcome.Continue<>(next, progress);
  }

  /**
   * The run is SUCCEEDED with its result.
   *
   * @param result the small result
   * @return the outcome
   */
  public StepOutcome<C, R> done(R result) {
    return new StepOutcome.Done<>(result, null);
  }

  /**
   * The run is SUCCEEDED with its result and a large result in an object store, which the step has
   * already written.
   *
   * @param result the small result
   * @param object where the large result is
   * @return the outcome
   */
  public StepOutcome<C, R> doneWithObject(R result, ResultObject object) {
    return new StepOutcome.Done<>(result, object);
  }

  /**
   * The run is FAILED for good. For a failure that may pass (a service that does not answer), throw
   * instead: the step is tried again.
   *
   * @param code an {@code UPPER_SNAKE} code of the application's own
   * @param message the message for the person who reads the run; no customer data
   * @return the outcome
   */
  public StepOutcome<C, R> fail(String code, String message) {
    return new StepOutcome.Fail<>(code, message);
  }
}
