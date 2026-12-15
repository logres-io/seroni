package io.logres.seroni.objectstore;

/**
 * The driver contract of signed URLs (object-stores contract sections 12 and 13), an optional part
 * of a driver beside {@link ObjectStore}. Applications call {@link ObjectStoreCapabilities#readUrl}
 * and {@link ObjectStoreCapabilities#writeUrl}, which check the arguments first: a driver is given a
 * key that {@link ObjectKeys#check} accepts, a content type that is not empty, and an expiry in
 * range.
 */
public interface Presigner {

  /**
   * A URL that answers {@code GET} with the value until it expires.
   *
   * @param key the key
   * @param options the checked options; the expiry is never zero
   * @return the URL
   * @throws ObjectStoreUnsupportedException when this store cannot sign now
   * @throws ObjectStoreException when signing fails
   */
  SignedUrl presignRead(String key, ReadUrlOptions options);

  /**
   * A URL that accepts a {@code PUT} of exactly {@code options.size()} bytes of {@code
   * options.contentType()}.
   *
   * @param key the key
   * @param options the checked options; the content type is never empty, the expiry never zero
   * @return the URL
   * @throws IllegalArgumentException for a size over the store's stream limit
   * @throws ObjectStoreUnsupportedException when this store cannot sign now
   * @throws ObjectStoreException when signing fails
   */
  SignedUrl presignWrite(String key, WriteUrlOptions options);
}
