package io.logres.seroni.mail;

/**
 * {@link Mails#sendAlone} did not call the sender: the mail's {@code expiresAt} has passed. It is not
 * a sender error, so a dispatch job's handler can acknowledge the job instead of having it delivered
 * again.
 */
public final class MailExpiredException extends Exception {

  private static final long serialVersionUID = 1L;

  /**
   * Makes the exception.
   *
   * @param messageId the message id
   * @param type the message type's code
   */
  public MailExpiredException(String messageId, String type) {
    super("mail " + messageId + " of type " + type + " expired before it was sent");
  }
}
