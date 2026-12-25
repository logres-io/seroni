package io.logres.seroni.clientlifecycle;

import io.logres.seroni.context.ClientId;
import java.time.Instant;
import org.jspecify.annotations.Nullable;

/** A client's row being changed: the mutable form of {@link Client}, inside the module only. */
final class Draft {
  ClientId code;
  String platformId = "";
  ClientState state = ClientState.ONBOARDING;
  boolean platformEntitled;
  String platformStatus = PlatformState.ACTIVE;
  long platformRevision;
  Instant platformCheckedAt;
  Instant firstSeenAt;
  @Nullable Instant onboardedAt;
  @Nullable Instant suspendedAt;
  @Nullable Instant resumedAt;
  @Nullable String offboardingId;
  @Nullable Instant offboardingAnnouncedAt;
  @Nullable Instant offboardDate;
  @Nullable Instant purgeAt;
  @Nullable String dateConfirmedBy;
  @Nullable Instant exportedAt;
  @Nullable String exportRunId;
  @Nullable String latestExportRunId;
  @Nullable String purgeForcedBy;
  @Nullable Instant purgeStartedAt;
  @Nullable Instant keyDestroyedAt;
  @Nullable Instant purgedAt;
  @Nullable String runId;
  @Nullable String runTransition;
  @Nullable String pendingTransition;
  @Nullable String failureCode;
  @Nullable Instant failureAt;
  int failures;
  Instant createdAt;
  Instant updatedAt;
  long version;

  /** A new row for the client, first seen now. */
  Draft(ClientId code, Instant now) {
    this.code = code;
    this.platformCheckedAt = now;
    this.firstSeenAt = now;
    this.createdAt = now;
    this.updatedAt = now;
  }

  static Draft of(Client c) {
    Draft d = new Draft(c.code(), c.createdAt());
    d.platformId = c.platformId();
    d.state = c.state();
    d.platformEntitled = c.platformEntitled();
    d.platformStatus = c.platformStatus();
    d.platformRevision = c.platformRevision();
    d.platformCheckedAt = c.platformCheckedAt();
    d.firstSeenAt = c.firstSeenAt();
    d.onboardedAt = c.onboardedAt();
    d.suspendedAt = c.suspendedAt();
    d.resumedAt = c.resumedAt();
    d.offboardingId = c.offboardingId();
    d.offboardingAnnouncedAt = c.offboardingAnnouncedAt();
    d.offboardDate = c.offboardDate();
    d.purgeAt = c.purgeAt();
    d.dateConfirmedBy = c.dateConfirmedBy();
    d.exportedAt = c.exportedAt();
    d.exportRunId = c.exportRunId();
    d.latestExportRunId = c.latestExportRunId();
    d.purgeForcedBy = c.purgeForcedBy();
    d.purgeStartedAt = c.purgeStartedAt();
    d.keyDestroyedAt = c.keyDestroyedAt();
    d.purgedAt = c.purgedAt();
    d.runId = c.runId();
    d.runTransition = c.runTransition();
    d.pendingTransition = c.pendingTransition();
    d.failureCode = c.failureCode();
    d.failureAt = c.failureAt();
    d.failures = c.failures();
    d.createdAt = c.createdAt();
    d.updatedAt = c.updatedAt();
    d.version = c.version();
    return d;
  }

  Client build() {
    return new Client(
        code,
        platformId,
        state,
        platformEntitled,
        platformStatus,
        platformRevision,
        platformCheckedAt,
        firstSeenAt,
        onboardedAt,
        suspendedAt,
        resumedAt,
        offboardingId,
        offboardingAnnouncedAt,
        offboardDate,
        purgeAt,
        dateConfirmedBy,
        exportedAt,
        exportRunId,
        latestExportRunId,
        purgeForcedBy,
        purgeStartedAt,
        keyDestroyedAt,
        purgedAt,
        runId,
        runTransition,
        pendingTransition,
        failureCode,
        failureAt,
        failures,
        createdAt,
        updatedAt,
        version);
  }

  boolean served() {
    return platformEntitled && PlatformState.ACTIVE.equals(platformStatus);
  }

  /** Clears a failure that an operator or the offboarding settles. */
  void clearSettledFailure() {
    String f = failureCode;
    if (Transitions.FAILURE_DATE_TOO_NEAR.equals(f)
        || Transitions.FAILURE_EXPORT_NOT_DONE.equals(f)
        || Transitions.FAILURE_CLAIM_REFUSED.equals(f)) {
      failureCode = null;
      failureAt = null;
    }
  }

  /** Takes what the platform said. */
  void takePlatform(PlatformState a, boolean found, Instant now) {
    platformCheckedAt = now;
    if (!found) {
      platformStatus = PlatformState.GONE;
      platformEntitled = false;
      return;
    }
    platformId = a.platformId();
    platformStatus = a.status();
    platformEntitled = a.enabled();
    platformRevision = a.revision();
    if (Transitions.FAILURE_GONE_WITHOUT_OFFBOARDING.equals(failureCode)) {
      failureCode = null;
      failureAt = null;
    }
  }
}
