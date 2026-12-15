package io.logres.seroni.clientlifecycle;

import java.time.Instant;
import org.jspecify.annotations.Nullable;

/**
 * A client's row as the admin section shows it (contract section 13): no customer data, only the
 * code, the platform's id, states, instants and ids.
 *
 * @param client the client's code
 * @param platformId the platform's id of the client, or null for a client named in code
 * @param state the state
 * @param platformEntitled whether the platform says the client may use the application
 * @param platformStatus the platform's status
 * @param platformRevision the platform's revision of its answer
 * @param platformCheckedAt when the platform was last asked
 * @param firstSeenAt when the registry first saw the client
 * @param onboardedAt when its onboarding hooks finished
 * @param suspendedAt when it was last suspended
 * @param resumedAt when it last returned
 * @param offboardingId the open offboarding
 * @param offboardingAnnouncedAt when it was announced
 * @param offboardDate the platform's date
 * @param purgeAt when the purge starts
 * @param dateConfirmedBy the operator who confirmed a date nearer than the minimum wait
 * @param exportedAt when the offboarding export succeeded
 * @param exportRunId its run
 * @param latestExportRunId the latest export's run
 * @param purgeForcedBy the operator who let the purge start without an export
 * @param purgeStartedAt when the purge started
 * @param keyDestroyedAt when the data key was destroyed
 * @param purgedAt when the purge was complete
 * @param runId the transition's run under way
 * @param runTransition its transition
 * @param pendingTransition a transition waiting for that run
 * @param failureCode why a transition failed or waits for an operator
 * @param failureAt when
 * @param failures the failures in a row
 * @param updatedAt when the row last changed
 */
public record ClientView(
    String client,
    @Nullable String platformId,
    ClientState state,
    boolean platformEntitled,
    @Nullable String platformStatus,
    long platformRevision,
    Instant platformCheckedAt,
    Instant firstSeenAt,
    @Nullable Instant onboardedAt,
    @Nullable Instant suspendedAt,
    @Nullable Instant resumedAt,
    @Nullable String offboardingId,
    @Nullable Instant offboardingAnnouncedAt,
    @Nullable Instant offboardDate,
    @Nullable Instant purgeAt,
    @Nullable String dateConfirmedBy,
    @Nullable Instant exportedAt,
    @Nullable String exportRunId,
    @Nullable String latestExportRunId,
    @Nullable String purgeForcedBy,
    @Nullable Instant purgeStartedAt,
    @Nullable Instant keyDestroyedAt,
    @Nullable Instant purgedAt,
    @Nullable String runId,
    @Nullable String runTransition,
    @Nullable String pendingTransition,
    @Nullable String failureCode,
    @Nullable Instant failureAt,
    int failures,
    Instant updatedAt) {

  /**
   * The view of a row.
   *
   * @param c the row
   * @return the view
   */
  public static ClientView of(Client c) {
    return new ClientView(
        c.code().value(),
        c.platformId().isEmpty() ? null : c.platformId(),
        c.state(),
        c.platformEntitled(),
        c.platformStatus().isEmpty() ? null : c.platformStatus(),
        c.platformRevision(),
        c.platformCheckedAt(),
        c.firstSeenAt(),
        c.onboardedAt(),
        c.suspendedAt(),
        c.resumedAt(),
        c.offboardingId(),
        c.offboardingAnnouncedAt(),
        c.offboardDate(),
        c.purgeAt(),
        c.dateConfirmedBy(),
        c.exportedAt(),
        c.exportRunId(),
        c.latestExportRunId(),
        c.purgeForcedBy(),
        c.purgeStartedAt(),
        c.keyDestroyedAt(),
        c.purgedAt(),
        c.runId(),
        c.runTransition(),
        c.pendingTransition(),
        c.failureCode(),
        c.failureAt(),
        c.failures(),
        c.updatedAt());
  }
}
