package io.logres.seroni.flowcatalyst;

import io.logres.seroni.usecase.UseCaseError;
import io.logres.seroni.usecase.UseCaseResult;
import org.jspecify.annotations.Nullable;

/**
 * The outcome of {@link DispatchDelivery#once}.
 *
 * @param <T> what the work returns
 */
public sealed interface OnceResult<T extends @Nullable Object> {

  /**
   * The work ran and committed, with the job's record.
   *
   * @param <T> what the work returns
   * @param value what it returned
   */
  record Ran<T extends @Nullable Object>(T value) implements OnceResult<T> {}

  /**
   * The work had already been done for this job and handler; it did not run again.
   *
   * @param <T> what the work returns
   */
  record AlreadyDone<T extends @Nullable Object>() implements OnceResult<T> {}

  /**
   * The work returned a failed use case ({@link UseCaseResult.Failed}): the transaction was rolled
   * back with the job's record and everything the work wrote, so a redelivery runs the work again.
   * When the failure can never succeed, answer the job with {@link DispatchResult#reject}.
   *
   * @param <T> what the work returns
   * @param error why the use case failed
   */
  record Failed<T extends @Nullable Object>(UseCaseError error) implements OnceResult<T> {}
}
