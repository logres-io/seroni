package io.logres.seroni.objectstore;

import org.jspecify.annotations.Nullable;

/**
 * The options of {@link ObjectStoreCapabilities#write}.
 *
 * @param contentType the content type to store; {@code null} or {@code ""} means {@link
 *     StoredObject#DEFAULT_CONTENT_TYPE}
 * @param size the exact number of bytes the stream yields when that is known (a stream that yields
 *     more or fewer is refused and nothing is stored); {@code 0} means not known: the stream is read
 *     to its end
 */
public record WriteOptions(@Nullable String contentType, long size) {

  /**
   * A write of a stream whose size is not known.
   *
   * @param contentType the content type, or null for the default
   * @return the options
   */
  public static WriteOptions of(@Nullable String contentType) {
    return new WriteOptions(contentType, 0);
  }

  /**
   * A write of a stream of exactly {@code size} bytes.
   *
   * @param contentType the content type, or null for the default
   * @param size the exact size in bytes; 0 means not known
   * @return the options
   */
  public static WriteOptions of(@Nullable String contentType, long size) {
    return new WriteOptions(contentType, size);
  }
}
