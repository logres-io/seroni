package io.logres.seroni.trace;

/** Where a root comes from: nowhere, a caller's span it continues, or a producer's it links to. */
public sealed interface Origin {

  /** A new trace: a loop run, a firing, a request without a valid {@code traceparent}. */
  record None() implements Origin {}

  /**
   * Continues the caller's trace: the root is a child of the caller's span.
   *
   * @param caller the caller's context
   * @param verified whether the application verified the caller (a signed delivery, a platform
   *     service token); only then is the caller's sampled flag honoured
   */
  record ChildOf(SpanContext caller, boolean verified) implements Origin {}

  /**
   * Starts a new trace whose root links to the producer's span: for a delivery that arrives long
   * after its row was written.
   *
   * @param producer the producer's context
   * @param verified as for {@link ChildOf}
   */
  record LinkedTo(SpanContext producer, boolean verified) implements Origin {}

  /**
   * A new trace.
   *
   * @return the origin
   */
  static Origin none() {
    return new None();
  }

  /**
   * Continues the caller's trace.
   *
   * @param caller the caller's context
   * @param verified whether the application verified the caller
   * @return the origin
   */
  static Origin childOf(SpanContext caller, boolean verified) {
    return new ChildOf(caller, verified);
  }

  /**
   * A new trace that links to the producer's span.
   *
   * @param producer the producer's context
   * @param verified whether the application verified the producer
   * @return the origin
   */
  static Origin linkedTo(SpanContext producer, boolean verified) {
    return new LinkedTo(producer, verified);
  }
}
