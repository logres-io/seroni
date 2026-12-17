import { err, type Logger, type Secret, type ServiceError, serviceError, type ActiveSpan, type Result } from "@seroni/core";
import type { DocumentLink } from "@seroni/doclinks";
import type { SignedUrl } from "@seroni/objectstore";
import type { ProtectedValue } from "@seroni/protect";
import { auditCommand } from "@seroni/usecase";

declare const logger: Logger;
declare const span: ActiveSpan;
declare function digest(text: string): string;

export function bad(key: Secret, email: ProtectedValue, signed: SignedUrl): ServiceError {
  logger.info("signed in", { key: key.reveal() }); // want: secret-sink
  logger.warn(`could not mail ${email.reveal()}`); // want: secret-sink
  const plain = key.reveal().trim();
  const fields = { attempt: 1, header: "Bearer " + plain };
  logger.error("refused", fields); // want: secret-sink
  console.log(signed.url); // want: secret-sink
  const { url } = signed;
  logger.debug("uploading", { url }); // want: secret-sink
  span.setAttributes({ "app.url": signed.url }); // want: secret-sink
  if (plain === "") throw new Error(`bad key ${plain}`); // want: secret-sink
  return serviceError(502, "UPSTREAM", `refused ${JSON.stringify({ plain })}`); // want: secret-sink
}

export function badResult(key: Secret): Result<void, string> {
  return err(`no such key: ${key.reveal()}`); // want: secret-sink
}

export function badLink(link: DocumentLink): void {
  logger.info("sent", { link: link.url() }); // want: secret-sink
  logger.info("sent", { link: link.id });
}

export interface SetEmail {
  readonly id: string;
  readonly email: ProtectedValue;
  readonly phone: ProtectedValue;
}

export const badAudit = auditCommand<SetEmail>({
  id: "include",
  email: (v) => v.reveal(), // want: secret-sink
  phone: (v) => {
    const digits = v.reveal();
    return digits; // want: secret-sink
  },
});

export function good(key: Secret, email: ProtectedValue, signed: SignedUrl): string {
  logger.info("signed in", { key, email: String(email), signed, length: key.reveal().length });
  logger.info("key in use", { fingerprint: digest(key.reveal()) });
  const header = `Bearer ${key.reveal()}`;
  logger.info("uploading", { method: signed.method, expiresAt: signed.expiresAt });
  const reveal = (): string => "not a secret";
  logger.info(reveal());
  return header + signed.url;
}

export const goodAudit = auditCommand<SetEmail>({ id: "include", email: "omit", phone: (v) => digest(v.reveal()) });
