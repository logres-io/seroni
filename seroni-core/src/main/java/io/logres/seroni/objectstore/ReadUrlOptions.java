package io.logres.seroni.objectstore;

import java.time.Duration;
import org.jspecify.annotations.Nullable;

/**
 * The options of {@link ObjectStoreCapabilities#readUrl}.
 *
 * @param expiry how long the URL works: {@link ObjectStoreCapabilities#MIN_URL_EXPIRY} to {@link
 *     ObjectStoreCapabilities#MAX_URL_EXPIRY}; {@link Duration#ZERO} means {@link
 *     ObjectStoreCapabilities#DEFAULT_URL_EXPIRY}
 * @param downloadName when not null or empty, the answer is a download with this file name ({@code
 *     Content-Disposition: attachment}); one key segment ({@link
 *     ObjectStoreCapabilities#checkDownloadName})
 */
public record ReadUrlOptions(Duration expiry, @Nullable String downloadName) {

  /**
   * A URL that works for {@link ObjectStoreCapabilities#DEFAULT_URL_EXPIRY}, without a download
   * name.
   *
   * @return the options
   */
  public static ReadUrlOptions defaults() {
    return new ReadUrlOptions(ObjectStoreCapabilities.DEFAULT_URL_EXPIRY, null);
  }

  /**
   * A copy with another expiry.
   *
   * @param value 1 second to 7 days
   * @return the copy
   */
  public ReadUrlOptions withExpiry(Duration value) {
    return new ReadUrlOptions(value, downloadName);
  }

  /**
   * A copy whose answer is a download with this file name.
   *
   * @param value one key segment, at most 255 characters
   * @return the copy
   */
  public ReadUrlOptions withDownloadName(String value) {
    return new ReadUrlOptions(expiry, value);
  }
}
