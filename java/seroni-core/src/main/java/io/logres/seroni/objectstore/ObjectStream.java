package io.logres.seroni.objectstore;

import java.io.IOException;
import java.io.InputStream;

/**
 * A stored value opened for reading ({@link ObjectStoreCapabilities#open}). Close it when done.
 *
 * @param body yields the value's bytes
 * @param size the value's size in bytes ({@code -1} from an S3-compatible service that does not
 *     send a {@code Content-Length}; S3 always does)
 * @param contentType its content type as stored
 */
public record ObjectStream(InputStream body, long size, String contentType) implements AutoCloseable {

  /**
   * Closes the body.
   *
   * @throws IOException when closing fails
   */
  @Override
  public void close() throws IOException {
    body.close();
  }
}
