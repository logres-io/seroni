import { randomBytes } from "node:crypto";
import { err, ok, type Result } from "@seroni/core";

/**
 * A new random key for `auth.cookie-keys`, as the setting holds it: `<kid>:<base64url of 32 bytes>`.
 * It is a secret. To rotate, put the new one first in the list and keep the old one after it until
 * the sessions it sealed have ended.
 */
export function generateCookieKey(kid: string): Result<string, string> {
  return /^[A-Za-z0-9_-]{1,16}$/.test(kid)
    ? ok(`${kid}:${randomBytes(32).toString("base64url")}`)
    : err("the kid must match [A-Za-z0-9_-]{1,16}");
}
