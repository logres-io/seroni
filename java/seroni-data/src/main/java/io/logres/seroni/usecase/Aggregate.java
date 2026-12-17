package io.logres.seroni.usecase;

import io.logres.seroni.context.ClientId;
import java.util.Optional;
import org.jspecify.annotations.Nullable;

/**
 * An aggregate: a record that holds what its rules need to decide. Methods that change it
 * return a new value and write nothing. Child collections belong to the aggregate and are
 * covered by its version.
 */
public interface Aggregate {

  /**
   * The aggregate's id.
   *
   * @return the typed id
   */
  AggregateId id();

  /**
   * The client the aggregate belongs to.
   *
   * @return the client
   */
  ClientId client();

  /**
   * The version the aggregate was loaded with.
   *
   * @return {@code 0} for an aggregate not yet stored, otherwise the stored version
   */
  long version();

  /**
   * Checks that this aggregate is still at the caller's expected version, returning {@link
   * UseCaseError#staleAggregate(long, long)} on mismatch.
   *
   * @param expected the version the caller read
   * @return empty when matching, otherwise a {@code STALE_AGGREGATE} conflict error
   */
  default Optional<UseCaseError> requireVersion(long expected) {
    long current = version();
    return current == expected
        ? Optional.empty()
        : Optional.of(UseCaseError.staleAggregate(expected, current));
  }

  /**
   * Checks an optional caller-supplied version against this aggregate when {@code expected} is
   * non-null.
   *
   * @param expected the optional version the caller read
   * @return empty when {@code expected} is null or matches, otherwise a {@code STALE_AGGREGATE}
   *     conflict error
   */
  default Optional<UseCaseError> requireOptionalVersion(@Nullable Long expected) {
    return expected == null ? Optional.empty() : requireVersion(expected.longValue());
  }

  /**
   * Checks an optional caller-supplied version against an aggregate lookup result, for
   * create-or-update commands where an absent aggregate has effective version {@code 0}.
   *
   * @param expected the optional version the caller read; null skips the check
   * @param current the loaded aggregate, or null when not yet stored
   * @return empty when {@code expected} is null or matches, otherwise a {@code STALE_AGGREGATE}
   *     conflict error
   */
  static Optional<UseCaseError> requireVersion(
      @Nullable Long expected, @Nullable Aggregate current) {
    if (expected == null) {
      return Optional.empty();
    }
    long actual = current == null ? 0L : current.version();
    return expected.longValue() == actual
        ? Optional.empty()
        : Optional.of(UseCaseError.staleAggregate(expected.longValue(), actual));
  }
}
