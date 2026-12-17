package io.logres.seroni.clientlifecycle;

import org.jspecify.annotations.Nullable;

/**
 * The payload of a dispatch job of the module to its own endpoint {@code client-lifecycle}: the
 * purge timer, the clean-up of a cancelled offboarding's export, and the report of a purge. The
 * JSON is Go's {@code clientlifecycle.Job}.
 *
 * @param kind {@link #PURGE}, {@link #CLEANUP} or {@link #REPORT}
 * @param offboardingId the offboarding concerned, or null
 * @param proofId the proof to report, or null
 */
public record LifecycleJob(String kind, @Nullable String offboardingId, @Nullable String proofId) {

  /** The purge timer. */
  public static final String PURGE = "purge";

  /** The clean-up of a cancelled offboarding's export. */
  public static final String CLEANUP = "cleanup";

  /** The report of a purge. */
  public static final String REPORT = "report";
}
