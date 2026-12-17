package io.logres.seroni.clientlifecycle;

/** The platform's answer to a claim of an offboarding: purge, or do not. */
public enum ClaimAnswer {
  /** Purge. The platform no longer lets the offboarding be cancelled. */
  ACCEPTED,
  /** The offboarding was cancelled; do not purge. */
  CANCELLED,
  /** The platform knows no such offboarding of this application; do not purge. */
  UNKNOWN
}
