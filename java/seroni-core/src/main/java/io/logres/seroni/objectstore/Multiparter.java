package io.logres.seroni.objectstore;

import java.io.InputStream;
import java.time.Instant;
import java.util.List;

/**
 * The driver contract of multipart uploads (object-stores contract section 16), an optional part of
 * a driver beside {@link ObjectStore}. Applications call {@link
 * ObjectStoreCapabilities#startUpload} and the functions beside it, which check the arguments
 * first.
 */
public interface Multiparter {

  /**
   * Begins an upload.
   *
   * @param key a checked key
   * @param contentType the content type the value is stored with; never empty
   * @return the upload
   * @throws ObjectStoreException when the store fails
   */
  Upload startUpload(String key, String contentType);

  /**
   * A URL that accepts a {@code PUT} of exactly {@code options.size()} bytes as the part.
   *
   * @param upload a checked upload
   * @param part the part's number, 1 to 10,000
   * @param options the checked options; the expiry is never zero
   * @return the URL, or {@link UploadResult.NotFound}
   * @throws IllegalArgumentException for a size over the store's stream limit
   * @throws ObjectStoreUnsupportedException when this store cannot sign now
   * @throws ObjectStoreException when the store fails
   */
  UploadResult<SignedUrl> presignPart(Upload upload, int part, PartUrlOptions options);

  /**
   * Stores exactly {@code size} bytes of the stream as the part.
   *
   * @param upload a checked upload
   * @param part the part's number, 1 to 10,000
   * @param content the stream; not closed here
   * @param size the exact size, at least 1
   * @return the part with its tag, or {@link UploadResult.NotFound}
   * @throws IllegalArgumentException when the stream is not exactly {@code size} bytes
   * @throws ObjectStoreException when the stream or the store fails
   */
  UploadResult<Part> writePart(Upload upload, int part, InputStream content, long size);

  /**
   * Makes the parts (ascending, checked by the caller) the value. A total over the stream limit is
   * refused and the upload aborted.
   *
   * @param upload a checked upload
   * @param parts the parts, at least one, ascending by number
   * @return the value's size, or {@link UploadResult.NotFound}
   * @throws IllegalArgumentException when a part is missing, a tag does not match, a part but the
   *     last is under 5 MiB, or the total is over the stream limit
   * @throws ObjectStoreException when the store fails
   */
  UploadResult<Long> completeUpload(Upload upload, List<Part> parts);

  /**
   * Discards the upload; an unknown upload is not an error.
   *
   * @param upload a checked upload
   * @throws ObjectStoreException when the store fails
   */
  void abortUpload(Upload upload);

  /**
   * Aborts every unfinished upload started before the moment.
   *
   * @param before the moment
   * @return how many were aborted
   * @throws ObjectStoreException when the store fails
   */
  int abortUploadsBefore(Instant before);

  /**
   * Whether the module's clean-up loop should abort this store's abandoned uploads.
   *
   * @return true to be cleaned
   */
  boolean cleansUploads();
}
