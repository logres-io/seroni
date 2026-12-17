package io.logres.seroni.clientlifecycle;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.usecase.Aggregate;
import io.logres.seroni.usecase.AggregateId;
import java.time.Instant;
import org.jspecify.annotations.Nullable;

/**
 * A client's row in the registry, {@code fw_clients} (contract section 4.1). It holds no name, no
 * reason and no note: those stay on the platform. The audit rows of the module's use cases name it
 * as the entity {@code Client}.
 *
 * @param code the client's code (the platform's identifier)
 * @param platformId the platform's id; {@code ""} for a client named in code
 * @param state the state
 * @param platformEntitled what the platform last said: the entitlement
 * @param platformStatus what the platform last said: ACTIVE, SUSPENDED, INACTIVE or GONE
 * @param platformRevision the revision of the platform's answer last applied
 * @param platformCheckedAt when an answer was last applied or confirmed
 * @param firstSeenAt when the row was first written
 * @param onboardedAt when the onboarding hooks finished
 * @param suspendedAt when the client was last suspended
 * @param resumedAt when the client last returned
 * @param offboardingId the platform's id of the open offboarding
 * @param offboardingAnnouncedAt when it was announced
 * @param offboardDate the platform's date
 * @param purgeAt when the purge starts
 * @param dateConfirmedBy the operator who confirmed a date nearer than {@code
 *     client-lifecycle.min-wait}
 * @param exportedAt when the offboarding export succeeded
 * @param exportRunId the offboarding export's run
 * @param latestExportRunId the latest export of any kind
 * @param purgeForcedBy the operator who let the purge start without an export
 * @param purgeStartedAt when the purge started
 * @param keyDestroyedAt when the data key was destroyed
 * @param purgedAt when the purge was complete
 * @param runId the long run of the transition under way
 * @param runTransition its transition: {@code onboard}, {@code suspend}, {@code resume} or {@code
 *     purge}
 * @param pendingTransition a transition that waits for the run under way to end
 * @param failureCode the last failure of the transition under way: a code, never a message
 * @param failureAt when it was recorded
 * @param failures how many times the transition failed in a row
 * @param createdAt when the row was created
 * @param updatedAt when the row last changed
 * @param version the row's version; {@code 0} for a row not yet written
 */
public record Client(
    ClientId code,
    String platformId,
    ClientState state,
    boolean platformEntitled,
    String platformStatus,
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
    Instant createdAt,
    Instant updatedAt,
    long version)
    implements Aggregate {

  @Override
  public AggregateId id() {
    String value = code.value();
    return () -> value;
  }

  @Override
  public ClientId client() {
    return code;
  }

  /**
   * Whether what the platform last said is "serve".
   *
   * @return true when the client is entitled and ACTIVE on the platform
   */
  public boolean served() {
    return platformEntitled && PlatformState.ACTIVE.equals(platformStatus);
  }
}
