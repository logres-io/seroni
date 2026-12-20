import type { Result } from "@seroni/core";
import type { MailItem } from "./message.ts";

/**
 * Sends one mail, for `mail.driver` `smtp` (the built-in `smtpSender`) and `custom` (one given to
 * `MailDeclared.build` as `sender`). It is given the mail item document the platform would have
 * been sent, and answers `ok` once the mail is handed over, or an error. A rejection counts as an
 * error. The error is logged: never put a recipient address or a credential in it.
 *
 * A direct sender is not durable: a crash between the commit and the send, or a provider outage,
 * loses the mail. For a mail that must not be lost, write a dispatch job in the use case and call
 * `Mails.sendAlone` from its handler (the job is delivered again when it fails), or use
 * `mail.driver=platform`.
 */
export interface MailSender {
  send(item: MailItem): Promise<Result<void, string>>;
}
