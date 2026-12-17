package io.logres.seroni.longrun;

/**
 * Where a run is (contract section 3.2). {@link #SUCCEEDED}, {@link #FAILED} and {@link #CANCELLED}
 * are terminal: a run in one of them never changes.
 */
public enum State {
  /** A run that was written and that no delivery has reached yet. */
  QUEUED,
  /** A run a delivery has reached. */
  RUNNING,
  /** A run whose last step returned the result. */
  SUCCEEDED,
  /** A run that a step failed, whose attempts ran out, or whose time limit passed. */
  FAILED,
  /** A run whose worker saw the cancel mark. */
  CANCELLED;

  /**
   * Whether a run in this state never changes again.
   *
   * @return true for SUCCEEDED, FAILED and CANCELLED
   */
  public boolean terminal() {
    return this == SUCCEEDED || this == FAILED || this == CANCELLED;
  }
}
