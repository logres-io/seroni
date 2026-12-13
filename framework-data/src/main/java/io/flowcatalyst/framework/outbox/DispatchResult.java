package io.flowcatalyst.framework.outbox;

import java.time.Duration;

/** Outcome of handling a claimed {@code DISPATCH_JOB} row in {@link OutboxWorker}. */
public sealed interface DispatchResult {

  /** Marks the dispatch job handled (status {@code 1}). */
  record Ack() implements DispatchResult {}

  /** Returns the dispatch job to pending (status {@code 0}) scheduled for {@code now + delay}. */
  record Defer(Duration delay, String reason) implements DispatchResult {}

  /** Dead-letters the dispatch job (status {@code 2}) without retrying. */
  record Reject(String reason) implements DispatchResult {}

  static DispatchResult ack() {
    return new Ack();
  }

  static DispatchResult defer(Duration delay, String reason) {
    return new Defer(delay, reason);
  }

  static DispatchResult reject(String reason) {
    return new Reject(reason);
  }
}
