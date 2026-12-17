package io.logres.seroni.protect;

/**
 * An operation of the module that failed (data-protection contract section 10). Nothing was stored
 * and nothing was returned in plaintext instead. {@link Kind} says which failure; the message names
 * the client and the field or secret, never a value, a sealed text or key material. A field that was
 * not declared and a value that is not text are programming errors, {@link IllegalArgumentException}.
 */
public final class ProtectException extends RuntimeException {

  private static final long serialVersionUID = 1L;

  /** The failures. */
  public enum Kind {
    /**
     * {@code NO_KEY}: the client has no key and the secret store cannot be written to, so none can be
     * made: an operator provisions the key by hand.
     */
    NO_KEY("NO_KEY: the client has no data key and the secret store cannot create one"),
    /** {@code ERASED}: the client's key was destroyed; nothing can be written until an operator removes the marker. */
    ERASED("ERASED: the client's data key was destroyed"),
    /**
     * The key could not be read or made now: the secret store or the lock store failed, the lock was
     * not had in time, or the secret is not a key ring. Answer {@code 503} or retry.
     */
    UNAVAILABLE("the client's data key is unavailable"),
    /** A stored text is not a sealed text of this field and client: a bug or tampering. Logged at ERROR, without the text. */
    MALFORMED("not a sealed text of this field and client"),
    /**
     * A key cannot be destroyed through the framework because the secret store cannot be written to
     * ({@code env}, {@code file}): an operator removes the key by hand.
     */
    READ_ONLY("the secret store of the clients' data keys cannot be written to");

    private final String text;

    Kind(String text) {
      this.text = text;
    }

    /**
     * What the failure means.
     *
     * @return the text every message of this kind starts with
     */
    public String text() {
      return text;
    }
  }

  private final Kind kind;

  ProtectException(Kind kind, String detail) {
    super(kind.text() + ": " + detail);
    this.kind = kind;
  }

  ProtectException(Kind kind, String detail, Throwable cause) {
    super(kind.text() + ": " + detail, cause);
    this.kind = kind;
  }

  /**
   * Which failure.
   *
   * @return the kind
   */
  public Kind kind() {
    return kind;
  }
}
