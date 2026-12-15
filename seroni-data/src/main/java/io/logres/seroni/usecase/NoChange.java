package io.logres.seroni.usecase;

import org.jspecify.annotations.Nullable;

/**
 * Execute's decision that nothing needs to change: no database transaction is started, no events
 * or audit rows are written, and the runner reports {@link UseCaseResult.Unchanged} with metric
 * outcome {@code no_change} (never polluting {@code business_rule} error counters).
 *
 * @param <E> the use case's result event type
 * @param reason optional caller-visible reason (null when omitted)
 */
public record NoChange<E extends DomainEvent>(@Nullable String reason) implements Decision<E> {

  /** A no-change decision with no extra reason. */
  public NoChange() {
    this(null);
  }
}
