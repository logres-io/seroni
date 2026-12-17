package io.logres.seroni.clientlifecycle;

import java.time.Duration;

/**
 * What the gate of a dispatch delivery decides (contract section 8): {@link Admit}, {@link Hold},
 * {@link Drop} or {@link Refuse}.
 */
public sealed interface Admission {

  /** Runs the delivery. */
  record Admit() implements Admission {}

  /**
   * Defers the delivery: it is delivered again after the delay.
   *
   * @param delay the delay
   */
  record Hold(Duration delay) implements Admission {}

  /** Acknowledges the delivery without running it: the client is closed. */
  record Drop() implements Admission {}

  /**
   * Rejects the delivery for good: the platform says the client is not served.
   *
   * @param reason the reason, for the platform's log
   */
  record Refuse(String reason) implements Admission {}
}
