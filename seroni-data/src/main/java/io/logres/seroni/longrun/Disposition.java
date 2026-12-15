package io.logres.seroni.longrun;

import java.time.Duration;

/**
 * What to answer the platform for a delivery (contract section 6.2): acknowledge it, or deliver it
 * again after a wait without spending the job's retry budget.
 */
public sealed interface Disposition {

  /** The longest a delivery is put off at once. */
  Duration MAX_DELAY = Duration.ofMinutes(5);

  /** The delivery is done with: acknowledge it. */
  record Ack() implements Disposition {}

  /**
   * Deliver the job again after {@code in}: another delivery holds the run, a retry or the deadline
   * is not due yet, or this process has no step function for the run's kind.
   *
   * @param in the wait, 1 second to {@link #MAX_DELAY}
   */
  record Retry(Duration in) implements Disposition {}

  /**
   * Acknowledge.
   *
   * @return the answer
   */
  static Disposition ack() {
    return new Ack();
  }

  /**
   * Deliver again after a wait, held to 1 second to {@link #MAX_DELAY}.
   *
   * @param wait the wait
   * @return the answer
   */
  static Disposition retryIn(Duration wait) {
    Duration d = wait.compareTo(Duration.ofSeconds(1)) < 0 ? Duration.ofSeconds(1) : wait;
    return new Retry(d.compareTo(MAX_DELAY) > 0 ? MAX_DELAY : d);
  }
}
