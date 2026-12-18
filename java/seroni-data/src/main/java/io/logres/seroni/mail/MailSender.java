package io.logres.seroni.mail;

import java.io.IOException;
import tools.jackson.databind.JsonNode;

/**
 * Sends one mail directly, for {@code mail.driver=custom} (given to {@link Mails#build} in code) and
 * for the built-in SMTP sender ({@code mail.driver=smtp}).
 *
 * <p>The argument is the mail item document a {@code MAIL} outbox row carries with the platform
 * driver ({@link Mail#item}): a custom sender sees exactly what the platform would have been sent
 * (its {@code id}, {@code type}, {@code to}, {@code cc}, {@code bcc}, {@code subject}, {@code text},
 * {@code html}, {@code reference}, and so on). Return normally when the provider accepted the mail;
 * throw when it did not.
 *
 * <p>A direct driver is not durable: a crash between the commit and the send, or a provider outage,
 * loses the mail. For a mail that must not be lost, write a dispatch job in the use case and call
 * {@link Mails#sendAlone} from the job's handler (it returns the sender's error, so the job is
 * delivered again), or use the platform driver. A sender must never log or trace a recipient address
 * or a credential.
 */
@FunctionalInterface
public interface MailSender {

  /**
   * Sends one mail.
   *
   * @param item the mail item document
   * @throws IOException when the mail was not sent
   */
  void send(JsonNode item) throws IOException;
}
