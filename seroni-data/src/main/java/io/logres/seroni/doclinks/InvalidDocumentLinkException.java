package io.logres.seroni.doclinks;

/**
 * A link or a revocation the module refuses (contract section 4.2). The message names the field,
 * never its value.
 */
public final class InvalidDocumentLinkException extends IllegalArgumentException {

  private static final long serialVersionUID = 1L;

  /** Why a link or a revocation is refused. */
  public enum Reason {
    /** The {@code Context} is the platform's ({@code ClientId.PLATFORM}): a link needs a client. */
    NO_CLIENT,
    /** The object store does not exist. */
    UNKNOWN_STORE,
    /**
     * The object store cannot sign read URLs: a driver without the capability, or {@code memory} /
     * {@code folder} without {@code object-stores.signed-urls.public-base-url}.
     */
    CANNOT_SIGN,
    /** The key is not a key by the object-store rules. */
    INVALID_KEY,
    /** The key does not lie under the client's prefix. */
    KEY_OUTSIDE_CLIENT,
    /** The download name is not a file name by the object-store rules. */
    INVALID_DOWNLOAD_NAME,
    /** The reference is empty, longer than 255 code points, or holds a control character. */
    INVALID_REFERENCE,
    /** The expiry is not 1 hour to 90 days. */
    INVALID_EXPIRY,
    /** The use limit is not 1 to 1,000. */
    INVALID_MAX_USES,
    /** A revocation by an id that is not {@code dl_} and a canonical TSID. */
    INVALID_ID
  }

  private final Reason reason;
  private final String field;

  InvalidDocumentLinkException(Reason reason, String field) {
    super("doclinks: the " + field + " is refused (" + reason + ")");
    this.reason = reason;
    this.field = field;
  }

  /**
   * Why it is refused.
   *
   * @return the reason
   */
  public Reason reason() {
    return reason;
  }

  /**
   * The field refused, such as {@code key} or {@code expiry}; never its value.
   *
   * @return the field's name
   */
  public String field() {
    return field;
  }
}
