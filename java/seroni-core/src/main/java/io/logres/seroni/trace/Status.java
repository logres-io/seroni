package io.logres.seroni.trace;

/**
 * A span's outcome: unset, or an error. Expected outcomes (a 4xx, a business rule, a nack) are
 * attributes, not errors.
 */
public enum Status {
  /** Nothing unexpected happened. */
  UNSET,
  /** Something unexpected happened; the span carries a short message. */
  ERROR
}
