package io.logres.seroni.longrun;

import java.time.Instant;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;

/**
 * A run as the routes answer it (contract section 12.1). It never carries the parameters or the
 * checkpoint, nor where a result object is kept.
 *
 * @param id the run's id
 * @param kind the kind's name
 * @param state where the run is
 * @param createdAt when the run was started
 * @param startedAt the first delivery; absent until then
 * @param updatedAt the last change
 * @param finishedAt the terminal transition; absent until then
 * @param cancelRequested whether a cancel was asked for
 * @param canCancel whether the reader may ask for the run to be stopped now: it is QUEUED or
 *     RUNNING, carries no cancel mark, and the reader started it or holds the cancel-all permission.
 *     A view is answered to one reader, so this is that reader's
 * @param steps how many steps have committed
 * @param stepFailures how many times the current step failed; present while a retry waits
 * @param nextAttemptAt when the failed step is tried again; present while a retry waits
 * @param progress how far the run is
 * @param result the small result of a run that succeeded
 * @param resultObject the large result of a run that succeeded, when it has one
 * @param error why a run failed
 * @param topic the push topic of the run's changes; absent when no push is written for it
 */
public record RunView(
    String id,
    String kind,
    State state,
    Instant createdAt,
    @Nullable Instant startedAt,
    Instant updatedAt,
    @Nullable Instant finishedAt,
    boolean cancelRequested,
    boolean canCancel,
    int steps,
    @Nullable Integer stepFailures,
    @Nullable Instant nextAttemptAt,
    RunProgress progress,
    @Nullable JsonNode result,
    @Nullable RunObject resultObject,
    @Nullable RunError error,
    @Nullable String topic) {

  /**
   * How far a run is.
   *
   * @param done how much is done
   * @param total the whole; {@code 0} when unknown
   * @param detail the application's own detail; absent when none
   */
  public record RunProgress(long done, long total, @Nullable JsonNode detail) {}

  /**
   * The large result of a run as a reader sees it: never its store or its key.
   *
   * @param contentType its media type; absent when none was given
   * @param fileName the name a download is given; absent when none
   * @param bytes its size
   * @param href the path of the result route; absent when the module has no object stores
   */
  public record RunObject(@Nullable String contentType, @Nullable String fileName, long bytes, @Nullable String href) {}

  /**
   * Why a run failed: a code and a message written for the reader.
   *
   * @param code the code
   * @param message the message
   */
  public record RunError(String code, String message) {}
}
