package io.logres.seroni.usecase;

import org.jspecify.annotations.Nullable;

/**
 * What execute decided: a {@link Plan} of writes, a {@link NoChange} idempotent no-op, or a
 * {@link Rejected} error.
 *
 * @param <E> the use case's result event
 */
public sealed interface Decision<E extends DomainEvent> permits Plan, Rejected, NoChange {

  /**
   * Rejects the command.
   *
   * @param <E> the use case's result event
   * @param error why
   * @return the rejection
   */
  static <E extends DomainEvent> Decision<E> reject(UseCaseError error) {
    return new Rejected<>(error);
  }

  /**
   * Completes the use case as an idempotent no-op without writing anything or recording an error.
   *
   * @param <E> the use case's result event
   * @return the no-change decision
   */
  static <E extends DomainEvent> Decision<E> noChange() {
    return new NoChange<>(null);
  }

  /**
   * Completes the use case as an idempotent no-op with a caller-visible reason.
   *
   * @param <E> the use case's result event
   * @param reason why nothing changed
   * @return the no-change decision
   */
  static <E extends DomainEvent> Decision<E> noChange(@Nullable String reason) {
    return new NoChange<>(reason);
  }
}
