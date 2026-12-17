package io.logres.seroni.usecase;

/**
 * A write of a plan that refuses the run with an expected error (write-path contract, section 4):
 * thrown by a {@link Repository} or an {@link Appender} inside the attempt's transaction, for a rule
 * that can only be decided there, such as a count taken under a lock. The attempt rolls back, the
 * error is the run's result and the run is not retried. An {@code INTERNAL} error is logged once by
 * the runner, as one a use case returned; any other kind is an expected outcome and is not logged
 * at {@code ERROR}.
 *
 * <p>It is the Java form of a Go repository returning a {@code *usecase.Error}. A rule that can be
 * decided before the transaction belongs in {@code execute}, which returns {@link Decision#reject}.
 *
 * <pre>{@code
 * if (active >= limit) {
 *   throw new RefusedWriteException(UseCaseError.businessRule("LONG_RUN_LIMIT", "Too many are in progress."));
 * }
 * }</pre>
 */
public final class RefusedWriteException extends RuntimeException {

  private static final long serialVersionUID = 1L;

  private final transient UseCaseError error;

  /**
   * Creates the refusal.
   *
   * @param error the error the run fails with
   */
  public RefusedWriteException(UseCaseError error) {
    super(error.kind() + " " + error.code(), null, false, false);
    this.error = error;
  }

  /**
   * The error the run fails with.
   *
   * @return the error
   */
  public UseCaseError error() {
    return error;
  }
}
