package io.logres.seroni.secrets;

/**
 * {@link SecretResolver#put} was asked to write to a store that cannot be written to (it is not a
 * {@link SecretWriter}: {@code env}, {@code file}). The message names the store, never a value.
 */
public final class SecretReadOnlyException extends RuntimeException {

  private static final long serialVersionUID = 1L;

  /**
   * Creates the exception.
   *
   * @param message names the store
   */
  public SecretReadOnlyException(String message) {
    super(message);
  }
}
