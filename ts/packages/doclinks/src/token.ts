import { createHash } from "node:crypto";
import { TSID_LENGTH, decodeTsid, encodeTsid } from "@seroni/core";
import { ID_PREFIX, SECRET_BYTES, SECRET_TEXT_LEN } from "./constants.ts";

const BASE64URL_RE = /^[A-Za-z0-9_-]{43}$/;
const LITERAL_PATH_RE = /^(\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const LANG_TAG_RE = /^[a-z0-9-]+$/;

/**
 * Encodes a 32-byte secret as 43 canonical unpadded base64url characters (contract §3).
 */
export function encodeSecret(secret: Uint8Array): string {
  if (secret.byteLength !== SECRET_BYTES) {
    throw new RangeError(`doclinks: secret must be ${SECRET_BYTES} bytes, got ${secret.byteLength}`);
  }
  return Buffer.from(secret.buffer, secret.byteOffset, secret.byteLength).toString("base64url");
}

/**
 * Computes the 32-byte SHA-256 digest stored in `fw_document_links.token_hash` (contract §3).
 */
export function hashSecret(secret: Uint8Array): Uint8Array {
  if (secret.byteLength !== SECRET_BYTES) {
    throw new RangeError(`doclinks: secret must be ${SECRET_BYTES} bytes, got ${secret.byteLength}`);
  }
  return new Uint8Array(createHash("sha256").update(secret).digest());
}

/**
 * Returns the URL prefix shared by every document link:
 * `{publicBaseUrl without trailing '/'}{path}`.
 */
export function linkBase(publicBaseUrl: string, path: string): string {
  const trimmed = publicBaseUrl.endsWith("/") ? publicBaseUrl.slice(0, -1) : publicBaseUrl;
  return `${trimmed}${path}`;
}

/**
 * Formats a complete document-link URL:
 * `{publicBaseUrl without trailing '/'}{path}/{id}?k={secret}` (contract §3).
 */
export function formatLinkUrl(
  publicBaseUrl: string,
  path: string,
  id: string,
  secret: Uint8Array,
): string {
  return buildLinkUrl(linkBase(publicBaseUrl, path), id, secret);
}

/** @internal */
export function buildLinkUrl(baseWithPath: string, id: string, secret: Uint8Array): string {
  return `${baseWithPath}/${id}?k=${encodeSecret(secret)}`;
}

/**
 * Parses a raw HTTP query string (without leading `?`) and extracts the 32-byte secret from the
 * `k` parameter (contract §§3, 5.1 step 3; `conformance/document-links/links.json`).
 *
 * Rules:
 * - Exactly one parameter named `k` (case-sensitive; duplicates refused).
 * - Value must be exactly 43 canonical base64url characters without padding (no percent-decoding,
 *   no standard `+`/`/` alphabet, trailing spare bits must be zero).
 * - Unknown parameters (e.g. `utm_*`) are ignored.
 */
export function parseSecretQuery(rawQuery: string): Uint8Array | undefined {
  if (rawQuery.length === 0) {
    return undefined;
  }

  let found: string | undefined;
  let count = 0;
  for (const part of rawQuery.split("&")) {
    const eq = part.indexOf("=");
    const name = eq >= 0 ? part.slice(0, eq) : part;
    const value = eq >= 0 ? part.slice(eq + 1) : "";
    if (name !== "k") {
      continue;
    }
    count++;
    found = value;
  }

  if (count !== 1 || found === undefined || found.length !== SECRET_TEXT_LEN) {
    return undefined;
  }
  if (!BASE64URL_RE.test(found)) {
    return undefined;
  }

  const decoded = Buffer.from(found, "base64url");
  if (decoded.byteLength !== SECRET_BYTES) {
    return undefined;
  }
  // Enforce canonical base64url encoding (rejects non-zero trailing spare bits).
  if (decoded.toString("base64url") !== found) {
    return undefined;
  }
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
}

/**
 * Reports whether `id` is `dl_` followed by a canonical 13-character uppercase Crockford TSID
 * (contract §§3, 5.1 step 3; `conformance/document-links/links.json`).
 */
export function isValidId(id: string): boolean {
  const prefix = `${ID_PREFIX}_`;
  if (!id.startsWith(prefix)) {
    return false;
  }
  const rest = id.slice(prefix.length);
  if (rest.length !== TSID_LENGTH) {
    return false;
  }
  const decoded = decodeTsid(rest);
  return decoded !== null && encodeTsid(decoded) === rest;
}

/**
 * Reports whether `reference` satisfies the contract rule (mail contract §3):
 * 1 to 255 well-formed Unicode code points, no Unicode control characters.
 */
export function validReference(reference: string): boolean {
  if (reference.length === 0 || !reference.isWellFormed()) {
    return false;
  }
  if (CONTROL_CHAR_RE.test(reference)) {
    return false;
  }
  let codePoints = 0;
  for (const _ of reference) {
    codePoints++;
    if (codePoints > 255) {
      return false;
    }
  }
  return codePoints >= 1;
}

/**
 * Validates `document-links.public-base-url` (contract §12):
 * absolute `https` URL (`http` only when `allowHttp` is true, i.e. `APP_ENV` is `local` or `test`),
 * without user info, query, or fragment.
 * Returns an error message string when invalid, or `undefined` when valid (or empty).
 */
export function checkBaseUrl(raw: string, allowHttp: boolean): string | undefined {
  if (raw.length === 0) {
    return undefined;
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "must be an absolute URL without user, query or fragment";
  }
  if (
    !u.host ||
    !/^[a-z][a-z0-9+.-]*:\/\/[^/]/i.test(raw) ||
    u.username !== "" ||
    u.password !== "" ||
    u.search !== "" ||
    u.hash !== "" ||
    raw.includes("?") ||
    raw.includes("#")
  ) {
    return "must be an absolute URL without user, query or fragment";
  }
  if (u.protocol === "https:") {
    return undefined;
  }
  if (u.protocol === "http:") {
    return allowHttp
      ? undefined
      : "must be https (http is allowed only when APP_ENV is local or test)";
  }
  return "must be an https URL";
}

/**
 * Reports whether `path` is a valid `document-links.path`:
 * one or more literal segments starting with `/` and not ending with `/`.
 */
export function validPath(path: string): boolean {
  return LITERAL_PATH_RE.test(path);
}

/**
 * Extracts the first language tag from an `Accept-Language` header, lower-cased, when it matches
 * `[a-z0-9-]{1,35}` and is not `*`; returns `""` otherwise (contract §19).
 */
export function parseLanguage(acceptLanguage: string): string {
  const comma = acceptLanguage.indexOf(",");
  const first = comma >= 0 ? acceptLanguage.slice(0, comma) : acceptLanguage;
  const semi = first.indexOf(";");
  const rawTag = (semi >= 0 ? first.slice(0, semi) : first).trim().toLowerCase();
  if (rawTag.length === 0 || rawTag === "*" || rawTag.length > 35) {
    return "";
  }
  return LANG_TAG_RE.test(rawTag) ? rawTag : "";
}
