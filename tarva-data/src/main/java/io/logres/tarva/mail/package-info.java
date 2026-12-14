/**
 * Outbound mail, the framework's half (mail contract): message types declared in code ({@link
 * io.logres.tarva.mail.MailType}), the message and its checks ({@link
 * io.logres.tarva.mail.Mail}), and a {@code MAIL} row of the application's outbox written
 * with the change that causes it ({@link io.logres.tarva.mail.Mails#mail}, a plan step). The
 * platform sends it: the framework holds no provider driver and no provider credential in any
 * environment. Limits, repeat and loop protection, the suppression list, pausing and the sender
 * identities are the platform's.
 *
 * <p>Nothing is sent until the platform's half of the contract exists: until then a {@code MAIL} row
 * waits in the outbox.
 */
@NullMarked
package io.logres.tarva.mail;

import org.jspecify.annotations.NullMarked;
