package io.logres.seroni.objectstore;

import org.jspecify.annotations.Nullable;

/**
 * What a verified signed URL of the application's routes allows: one read, one write of a whole
 * value, or one write of a part ({@link ObjectStores#verifySignedRequest}).
 *
 * @param store the store the URL was signed for
 * @param method {@code GET} or {@code PUT}
 * @param key the value's key
 * @param contentType the content type a whole value must be sent and is stored with; {@code ""} for
 *     a read and for a part
 * @param size the exact body length of a write; 0 for a read
 * @param downloadName a read's download name, {@code ""} when it has none
 * @param upload the upload a part belongs to; null unless the request writes a part
 * @param part the part's number; 0 unless the request writes a part
 */
public record SignedRequest(
    ObjectStore store,
    String method,
    String key,
    String contentType,
    long size,
    String downloadName,
    @Nullable Upload upload,
    int part) {

  /**
   * Whether the request writes one part of a multipart upload.
   *
   * @return true for a part
   */
  public boolean isPart() {
    return upload != null;
  }
}
