package io.logres.seroni.clientlifecycle;

/** Where a client is in the application (contract section 5). */
public enum ClientState {
  /** The platform says serve it; the onboarding hooks have not finished. */
  ONBOARDING,
  /** Served. */
  ACTIVE,
  /** The platform says hold it; the data is untouched. */
  SUSPENDED,
  /** The platform announced its offboarding with a date. */
  OFFBOARDING,
  /** The purge has started and cannot be taken back. */
  PURGING,
  /** The purge is complete and proved. */
  PURGED
}
