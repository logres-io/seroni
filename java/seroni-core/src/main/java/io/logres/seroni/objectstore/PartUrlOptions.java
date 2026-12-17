package io.logres.seroni.objectstore;

import java.time.Duration;

/**
 * The options of {@link ObjectStoreCapabilities#partUrl}.
 *
 * @param size the exact number of bytes of the part: at least 1
 * @param expiry how long the URL works; {@link Duration#ZERO} means {@link
 *     ObjectStoreCapabilities#DEFAULT_URL_EXPIRY}
 */
public record PartUrlOptions(long size, Duration expiry) {

  /**
   * A part URL for exactly {@code size} bytes, working for {@link
   * ObjectStoreCapabilities#DEFAULT_URL_EXPIRY}.
   *
   * @param size the exact size in bytes
   * @return the options
   */
  public static PartUrlOptions of(long size) {
    return new PartUrlOptions(size, ObjectStoreCapabilities.DEFAULT_URL_EXPIRY);
  }

  /**
   * A copy with another expiry.
   *
   * @param value 1 second to 7 days
   * @return the copy
   */
  public PartUrlOptions withExpiry(Duration value) {
    return new PartUrlOptions(size, value);
  }
}
