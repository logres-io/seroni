package io.logres.seroni.workflow;

import java.time.Duration;

/** Result returned by {@link Workflows#deliver} telling the receiver to ack or defer. */
public sealed interface WorkflowDisposition
    permits WorkflowDisposition.Ack, WorkflowDisposition.Retry {

  /** Acknowledge the dispatch job — work completed or superseded. */
  record Ack() implements WorkflowDisposition {}

  /** Defer the dispatch job because another worker currently holds the run lock. */
  record Retry(Duration in) implements WorkflowDisposition {}

  /** Singleton Ack result. */
  Ack ACK = new Ack();

  /** Defer for {@code delay}. */
  static Retry retry(Duration delay) {
    return new Retry(delay);
  }
}
