package io.logres.seroni.longrun;

import org.jspecify.annotations.Nullable;

/**
 * How far a run is: a count done and the whole ({@code 0} when the whole is unknown), and an optional
 * detail of the application's own, which must write as a JSON object of at most {@link
 * #MAX_DETAIL_BYTES}. It is stored on the record and shown by the read route; a push carries the two
 * counts only.
 *
 * @param done how much is done, not negative
 * @param total the whole, not negative; {@code 0} when unknown
 * @param detail a value that writes as a JSON object, or null for none
 */
public record Progress(long done, long total, @Nullable Object detail) {

  /** The largest progress detail, in bytes of JSON. */
  public static final int MAX_DETAIL_BYTES = 4096;

  /**
   * Progress without a detail.
   *
   * @param done how much is done
   * @param total the whole; {@code 0} when unknown
   * @return the progress
   */
  public static Progress of(long done, long total) {
    return new Progress(done, total, null);
  }

  /** No progress to report: both counts {@code 0}, no detail. */
  public static final Progress NONE = new Progress(0, 0, null);
}
