package io.logres.seroni.longrun;

import io.logres.seroni.context.ClientId;
import java.time.Instant;
import org.jspecify.annotations.Nullable;

/**
 * A run as it was read ({@link LongRuns#read}): the record, for one client. The JSON values are as
 * stored, compact.
 *
 * @param id the run's id, {@code run_<TSID>}
 * @param client the client the run belongs to
 * @param kind the kind's name
 * @param state where the run is
 * @param startedBy the principal that started the run, or null when none did
 * @param createdAt when the starting use case ran
 * @param updatedAt the last change
 * @param startedAt the first delivery, or null until then
 * @param finishedAt the terminal transition, or null until then
 * @param deadlineAt when an unfinished run is failed
 * @param cancelRequestedAt when a cancel was asked for, or null when none was
 * @param steps how many steps have committed
 * @param stepFailures how many times in a row the current step failed
 * @param nextAttemptAt when a failed step is tried again, or null when no retry is waiting
 * @param done the progress count done
 * @param total the progress whole ({@code 0}: unknown)
 * @param detail the application's own progress detail, JSON, or null when none
 * @param params what the run was asked to do, JSON
 * @param result the small result of a run that succeeded, JSON, or null
 * @param object the large result, or null when the run has none
 * @param errorCode why a run failed, or null
 * @param errorMessage the message for the reader of a failed run, or null
 */
public record Run(
    String id,
    ClientId client,
    String kind,
    State state,
    @Nullable String startedBy,
    Instant createdAt,
    Instant updatedAt,
    @Nullable Instant startedAt,
    @Nullable Instant finishedAt,
    Instant deadlineAt,
    @Nullable Instant cancelRequestedAt,
    int steps,
    int stepFailures,
    @Nullable Instant nextAttemptAt,
    long done,
    long total,
    @Nullable String detail,
    String params,
    @Nullable String result,
    @Nullable ResultObject object,
    @Nullable String errorCode,
    @Nullable String errorMessage) {

  /**
   * Whether a cancel was asked for.
   *
   * @return true when the run carries the cancel mark
   */
  public boolean cancelRequested() {
    return cancelRequestedAt != null;
  }
}
