package io.logres.seroni.usecase;

import java.util.function.Function;
import org.jspecify.annotations.Nullable;

/**
 * The outcome of running a use case. Expected outcomes never throw.
 *
 * @param <E> the result event type
 */
public sealed interface UseCaseResult<E extends DomainEvent> {

  /**
   * Handles a committed event, optionally throwing a checked exception (for example when loading
   * the updated view from the database in an HTTP handler).
   *
   * @param <E> event type
   * @param <R> result type
   */
  @FunctionalInterface
  interface CommittedStep<E, R> {
    /**
     * Produces a result from the committed event.
     *
     * @param event the committed event
     * @return the result
     * @throws Exception any failure
     */
    R apply(E event) throws Exception;
  }

  /**
   * Handles an {@link Unchanged} outcome.
   *
   * @param <R> result type
   */
  @FunctionalInterface
  interface UnchangedStep<R> {
    /**
     * Produces a result from an unchanged outcome.
     *
     * @param reason the optional reason supplied to {@link Decision#noChange(String)}
     * @return the result
     * @throws Exception any failure
     */
    R apply(@Nullable String reason) throws Exception;
  }

  /**
   * Maps a committed or failed result without repeating {@code switch} boilerplate in every HTTP
   * handler (for example {@code useCases.run(...).fold(ev -> Outcome.ok(view(ev)), Outcome::failed)}).
   * Throws {@link IllegalStateException} if the outcome is {@link Unchanged}; use the three-argument
   * {@link #fold(CommittedStep, UnchangedStep, Function)} for use cases that can return no-change.
   *
   * @param <R> target type
   * @param onCommitted handler for {@link Committed}
   * @param onFailed handler for {@link Failed}
   * @return the folded value
   * @throws Exception propagated from {@code onCommitted}
   */
  default <R> R fold(CommittedStep<E, R> onCommitted, Function<UseCaseError, R> onFailed)
      throws Exception {
    return fold(
        onCommitted,
        reason -> {
          throw new IllegalStateException(
              "use case returned Unchanged"
                  + (reason == null ? "" : " (" + reason + ")")
                  + "; handle it with the three-argument fold(...)");
        },
        onFailed);
  }

  /**
   * Exhaustively maps every {@link UseCaseResult} variant.
   *
   * @param <R> target type
   * @param onCommitted handler for {@link Committed}
   * @param onUnchanged handler for {@link Unchanged}
   * @param onFailed handler for {@link Failed}
   * @return the folded value
   * @throws Exception propagated from {@code onCommitted} or {@code onUnchanged}
   */
  default <R> R fold(
      CommittedStep<E, R> onCommitted,
      UnchangedStep<R> onUnchanged,
      Function<UseCaseError, R> onFailed)
      throws Exception {
    return switch (this) {
      case Committed<E> c -> onCommitted.apply(c.event());
      case Unchanged<E> u -> onUnchanged.apply(u.reason());
      case Failed<E> f -> onFailed.apply(f.error());
    };
  }

  /**
   * The plan was applied and committed.
   *
   * @param <E> the result event type
   * @param event the use case's result event
   */
  record Committed<E extends DomainEvent>(E event) implements UseCaseResult<E> {}

  /**
   * Validation and authorization succeeded, and Execute decided nothing needed to change. No
   * transaction was started and nothing was written.
   *
   * @param <E> the result event type
   * @param reason optional reason supplied to {@link Decision#noChange(String)}
   */
  record Unchanged<E extends DomainEvent>(@Nullable String reason) implements UseCaseResult<E> {
    /** An unchanged outcome without a reason. */
    public Unchanged() {
      this(null);
    }
  }

  /**
   * Nothing was written because the run failed or was refused.
   *
   * @param <E> the result event type
   * @param error why
   */
  record Failed<E extends DomainEvent>(UseCaseError error) implements UseCaseResult<E> {}
}
