package io.logres.seroni.clientlifecycle;

import java.time.Instant;
import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * A proof of a completed purge (contract section 9.5), a row of {@code fw_client_purges}, kept for
 * ever. It carries no data of the client's: its code, ids, instants and counts.
 *
 * @param id the proof's id, {@code cpg_<TSID>}
 * @param client the client's code
 * @param platformId the platform's id of the client
 * @param offboardingId the offboarding purged under
 * @param announcedAt when it was announced
 * @param offboardDate the platform's date
 * @param exportRunId the offboarding export's run, or null
 * @param exportedAt when it succeeded, or null
 * @param purgeRunId the purge's run
 * @param purgeStartedAt when the purge started
 * @param keyDestroyedAt when the data key was destroyed, or null when there was none
 * @param purgedAt when the purge was complete
 * @param noCopyAfter the instant after which no copy exists, backups included
 * @param hooks what each hook and unit of the purge did
 * @param forcedBy the operator who let it start without an export or confirmed a near date, or null
 * @param reportedAt when the platform recorded the report, or null before
 */
public record PurgeRecord(
    String id,
    String client,
    String platformId,
    String offboardingId,
    Instant announcedAt,
    Instant offboardDate,
    @Nullable String exportRunId,
    @Nullable Instant exportedAt,
    String purgeRunId,
    Instant purgeStartedAt,
    @Nullable Instant keyDestroyedAt,
    Instant purgedAt,
    Instant noCopyAfter,
    List<HookCount> hooks,
    @Nullable String forcedBy,
    @Nullable Instant reportedAt) {

  /** Copies the list. */
  public PurgeRecord {
    hooks = List.copyOf(hooks);
  }
}
