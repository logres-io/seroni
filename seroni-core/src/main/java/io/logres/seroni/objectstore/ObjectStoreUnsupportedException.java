package io.logres.seroni.objectstore;

/**
 * A store's driver cannot do what was asked (object-stores contract section 10): a driver without
 * the capability, or the {@code memory} or {@code folder} driver asked for a signed URL when {@code
 * object-stores.signed-urls.public-base-url} is not set. The message names the store and what is
 * missing.
 */
public class ObjectStoreUnsupportedException extends UnsupportedOperationException {

  private static final long serialVersionUID = 1L;

  /**
   * Creates the exception.
   *
   * @param message what the store cannot do, naming it
   */
  public ObjectStoreUnsupportedException(String message) {
    super(message);
  }
}
