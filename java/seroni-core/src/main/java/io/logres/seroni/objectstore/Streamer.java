package io.logres.seroni.objectstore;

import java.io.InputStream;
import java.util.Optional;

/**
 * The driver contract of streamed reads and writes (object-stores contract section 14), an optional
 * part of a driver beside {@link ObjectStore}. Applications call {@link
 * ObjectStoreCapabilities#open} and {@link ObjectStoreCapabilities#write}.
 */
public interface Streamer {

  /**
   * Opens the value.
   *
   * @param key a checked key
   * @return the value as a stream, or empty when there is none
   * @throws ObjectStoreException when the store cannot be read
   */
  Optional<ObjectStream> openStream(String key);

  /**
   * Stores what the stream yields, replacing any earlier value atomically for readers. It enforces
   * {@code options.size()} when it is not zero and the store's stream limit always, storing nothing
   * when either is broken.
   *
   * @param key a checked key
   * @param content the stream; not closed here
   * @param options the checked options
   * @throws IllegalArgumentException for a broken size rule
   * @throws ObjectStoreException when the stream or the store fails
   */
  void writeStream(String key, InputStream content, WriteOptions options);
}
