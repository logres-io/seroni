/**
 * Outbound mail, the framework's half (mail contract): message types declared in code ({@link
 * io.logres.seroni.mail.MailType}), the message and its checks ({@link
 * io.logres.seroni.mail.Mail}), and a {@code MAIL} row of the application's outbox written
 * with the change that causes it ({@link io.logres.seroni.mail.Mails#mail}, a plan step). The
 * platform sends it. Without the platform, {@code mail.driver=smtp} (the built-in SMTP sender) or
 * {@code custom} (a {@link io.logres.seroni.mail.MailSender} given in code) sends the mail directly
 * once the use case has committed, and writes no outbox row. A direct driver is not durable: a crash
 * between the commit and the send, or a provider outage, loses the mail; for a mail that must not be
 * lost, call {@link io.logres.seroni.mail.Mails#sendAlone} from a dispatch job's handler, or use the
 * platform driver. Limits, repeat and loop protection, the suppression list, pausing and the sender
 * identities are the platform's.
 *
 * <p>With the platform driver nothing is sent until the platform's poller has read the {@code MAIL}
 * row from the outbox.
 */
@NullMarked
package io.logres.seroni.mail;

import org.jspecify.annotations.NullMarked;
