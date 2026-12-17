package io.logres.seroni.mail;

/**
 * A message that breaks the mail contract's section 3, refused by {@link Mail.Builder#build} so a row
 * the platform would refuse is never written. {@link #reason()} is one of the constants here; the
 * message names the field and never its value.
 */
public final class InvalidMessageException extends IllegalArgumentException {

  private static final long serialVersionUID = 1L;

  /** A type that was not given to {@code MailModule.builder().type(...)}. */
  public static final String TYPE_NOT_DECLARED = "TYPE_NOT_DECLARED";

  /** No To recipient. */
  public static final String NO_RECIPIENT = "NO_RECIPIENT";

  /** More than 50 recipients in To, Cc and Bcc together. */
  public static final String TOO_MANY_RECIPIENTS = "TOO_MANY_RECIPIENTS";

  /** A recipient's or the reply-to address breaks the address rule. */
  public static final String INVALID_ADDRESS = "INVALID_ADDRESS";

  /** A display name longer than 100 characters or with a control character. */
  public static final String INVALID_NAME = "INVALID_NAME";

  /** A carriage return or line feed in the subject, a display name, an address or the reference. */
  public static final String HEADER_INJECTION = "HEADER_INJECTION";

  /** A sender code that does not match {@code [a-z][a-z0-9-]*}. */
  public static final String INVALID_SENDER = "INVALID_SENDER";

  /** No subject, more than 255 characters, or a control character. */
  public static final String INVALID_SUBJECT = "INVALID_SUBJECT";

  /** Neither a text nor an HTML body. */
  public static final String NO_BODY = "NO_BODY";

  /** The text and HTML bodies together are more than 256 KiB of UTF-8. */
  public static final String BODY_TOO_LARGE = "BODY_TOO_LARGE";

  /** A body that is not valid UTF-8 (an unpaired surrogate). */
  public static final String INVALID_BODY = "INVALID_BODY";

  /** A body carries an S3 presigned URL; a mail links to a route of the application. */
  public static final String SIGNED_URL = "SIGNED_URL";

  /** A reference that is empty or longer than 255 characters. */
  public static final String INVALID_REFERENCE = "INVALID_REFERENCE";

  /** An idempotency key that is blank or longer than 100 bytes of UTF-8. */
  public static final String INVALID_IDEMPOTENCY_KEY = "INVALID_IDEMPOTENCY_KEY";

  /** A null instant given as expiresAt. */
  public static final String INVALID_EXPIRES_AT = "INVALID_EXPIRES_AT";

  private final String reason;

  InvalidMessageException(String reason, String message) {
    super("mail: " + reason + ": " + message);
    this.reason = reason;
  }

  /**
   * Why the message was refused.
   *
   * @return one of the constants of this class
   */
  public String reason() {
    return reason;
  }
}
