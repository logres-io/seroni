package io.logres.seroni.objectstore;

import java.time.Duration;
import org.jspecify.annotations.Nullable;

/**
 * The options of {@link ObjectStoreCapabilities#writeUrl}.
 *
 * @param contentType the content type the value is stored with, which the client must send
 *     exactly; {@code null} or {@code ""} means {@link StoredObject#DEFAULT_CONTENT_TYPE}
 * @param size the exact number of bytes the client will send: at least 1, at most the store's
 *     stream limit; the URL accepts no other length
 * @param expiry how long the URL works; {@link Duration#ZERO} means {@link
 *     ObjectStoreCapabilities#DEFAULT_URL_EXPIRY}
 */
public record WriteUrlOptions(@Nullable String contentType, long size, Duration expiry) {

  /**
   * A write URL for exactly {@code size} bytes of a content type, working for {@link
   * ObjectStoreCapabilities#DEFAULT_URL_EXPIRY}.
   *
   * @param contentType the content type, or null for the default
   * @param size the exact size in bytes
   * @return the options
   */
  public static WriteUrlOptions of(@Nullable String contentType, long size) {
    return new WriteUrlOptions(contentType, size, ObjectStoreCapabilities.DEFAULT_URL_EXPIRY);
  }

  /**
   * A copy with another expiry.
   *
   * @param value 1 second to 7 days
   * @return the copy
   */
  public WriteUrlOptions withExpiry(Duration value) {
    return new WriteUrlOptions(contentType, size, value);
  }
}
