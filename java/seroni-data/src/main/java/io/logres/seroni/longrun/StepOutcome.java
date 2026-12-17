package io.logres.seroni.longrun;

import org.jspecify.annotations.Nullable;

/**
 * What a step decided (contract section 6): made by {@link Step#continueWith}, {@link Step#done},
 * {@link Step#doneWithObject} or {@link Step#fail}. A step that throws instead has failed an attempt,
 * which is tried again.
 *
 * @param <C> the checkpoint
 * @param <R> the result
 */
public sealed interface StepOutcome<C, R> {

  /**
   * There is more to do: the next step starts from {@code checkpoint}. The step's transaction
   * commits.
   *
   * @param <C> the checkpoint
   * @param <R> the result
   * @param checkpoint where the next step starts
   * @param progress how far the run is
   */
  record Continue<C, R>(C checkpoint, Progress progress) implements StepOutcome<C, R> {}

  /**
   * The run is SUCCEEDED with its result and, when it has one, a large result in an object store
   * that the step has already written. The step's transaction commits.
   *
   * @param <C> the checkpoint
   * @param <R> the result
   * @param result the small result, stored on the record
   * @param object the large result, or null for none
   */
  record Done<C, R>(R result, @Nullable ResultObject object) implements StepOutcome<C, R> {}

  /**
   * The run is FAILED for good, with a code and a message written for the person who reads the run.
   * The step's transaction commits: what the step wrote before deciding stays.
   *
   * @param <C> the checkpoint
   * @param <R> the result
   * @param code an {@code UPPER_SNAKE} code of the application's own
   * @param message the message for the reader; no customer data
   */
  record Fail<C, R>(String code, String message) implements StepOutcome<C, R> {}
}
