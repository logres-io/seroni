import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  err,
  formatRfc3339,
  instantFromMillis,
  instantToMillis,
  ok,
  type Clock,
  type Result,
} from "@seroni/core";
import {
  unsupportedError,
  type ObjectStoreError,
  type SignedUrlError,
} from "./errors.ts";
import {
  SignedUrl,
  type ObjectStore,
  type PartUrlOptions,
  type ReadUrlOptions,
  type Upload,
  type WriteUrlOptions,
} from "./types.ts";
import {
  MAX_PARTS,
  checkContentType,
  checkDownloadName,
  checkKey,
  checkUpload,
  contentTypeOrDefault,
} from "./validation.ts";

const SIGNED_FORMAT = "fw-object-url-v1";
const PROCESS_KID = "process";
const KID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SIGNED_PATH_RE = /^(\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const SIGNED_PARAMS = [
  "v",
  "key",
  "exp",
  "ct",
  "len",
  "dl",
  "upload",
  "part",
  "kid",
  "sig",
] as const;

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface SigningKey {
  readonly kid: string;
  readonly secret: Uint8Array;
}

export interface SignedRequest {
  readonly store: ObjectStore;
  readonly method: "GET" | "PUT";
  readonly key: string;
  readonly contentType: string;
  readonly size: number;
  readonly downloadAs: string;
  readonly upload?: Upload;
  readonly part?: number;
  readonly isPart: boolean;
}

export function isValidSignedPath(p: string): boolean {
  return SIGNED_PATH_RE.test(p);
}

/**
 * Validates `object-stores.signed-urls.public-base-url` (contract section 13.5).
 * Returns an error message string if invalid, or `undefined` if valid.
 */
export function checkPublicBaseUrl(raw: string, isLocal: boolean): string | undefined {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "must be an absolute URL without user, query or fragment";
  }
  if (
    !u.host ||
    u.username !== "" ||
    u.password !== "" ||
    u.search !== "" ||
    u.hash !== "" ||
    raw.includes("?") ||
    raw.includes("#")
  ) {
    return "must be an absolute URL without user, query or fragment";
  }
  if (u.protocol === "https:" || (u.protocol === "http:" && isLocal)) {
    return undefined;
  }
  if (u.protocol === "http:") {
    return "must be https (http is allowed only when APP_ENV is local or test)";
  }
  return "must be an https URL";
}

function decodeBase64UrlStrict(input: string): Uint8Array | undefined {
  const trimmed = input.replace(/=+$/, "");
  if (trimmed.length === 0 || !BASE64URL_RE.test(trimmed)) {
    return undefined;
  }
  // Reject impossible base64url length mod 4 === 1
  if (trimmed.length % 4 === 1) {
    return undefined;
  }
  const buf = Buffer.from(trimmed, "base64url");
  // Verify canonical re-encoding matches to reject non-zero trailing pad bits
  if (buf.toString("base64url") !== trimmed) {
    return undefined;
  }
  return new Uint8Array(buf);
}

/**
 * Parses `<kid>:<base64url of 32 to 64 random bytes>`, comma-separated, current key first,
 * at most two keys (contract section 13.5). Never includes key material in error messages.
 */
export function parseSigningKeys(text: string): Result<readonly SigningKey[], string> {
  const out: SigningKey[] = [];
  for (const rawEntry of text.split(",")) {
    const entry = rawEntry.trim();
    const colon = entry.indexOf(":");
    if (colon < 0) {
      return err(
        "each key is <kid>:<base64url of 32 to 64 random bytes>, the kid [A-Za-z0-9._-]{1,64}",
      );
    }
    const kid = entry.slice(0, colon);
    const material = entry.slice(colon + 1);
    if (!KID_RE.test(kid)) {
      return err(
        "each key is <kid>:<base64url of 32 to 64 random bytes>, the kid [A-Za-z0-9._-]{1,64}",
      );
    }
    const raw = decodeBase64UrlStrict(material);
    if (!raw || raw.byteLength < 32 || raw.byteLength > 64) {
      return err(`key '${kid}' is not the base64url of 32 to 64 bytes`);
    }
    if (out.some((k) => k.kid === kid)) {
      return err(`the kid '${kid}' is given twice`);
    }
    out.push({ kid, secret: raw });
  }
  if (out.length === 0) {
    return err(
      "each key is <kid>:<base64url of 32 to 64 random bytes>, the kid [A-Za-z0-9._-]{1,64}",
    );
  }
  if (out.length > 2) {
    return err("at most two keys: the current one and the previous one");
  }
  return ok(out);
}

/** Generates a random 32-byte process signing key with `kid = "process"`. */
export function generateProcessSigningKey(): SigningKey {
  return {
    kid: PROCESS_KID,
    secret: new Uint8Array(randomBytes(32)),
  };
}

/**
 * Encodes a query value matching Go's `url.QueryEscape` / `application/x-www-form-urlencoded`:
 * unreserved `A-Za-z0-9-_.~`, space -> `+`, everything else uppercase `%XX`.
 */
export function encodeQueryValue(value: string): string {
  const bytes = UTF8_ENCODER.encode(value);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (
      (b >= 0x41 && b <= 0x5a) || // A-Z
      (b >= 0x61 && b <= 0x7a) || // a-z
      (b >= 0x30 && b <= 0x39) || // 0-9
      b === 0x2d || // -
      b === 0x5f || // _
      b === 0x2e || // .
      b === 0x7e // ~
    ) {
      out += String.fromCharCode(b);
    } else if (b === 0x20) {
      out += "+";
    } else {
      out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

function hexVal(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function decodeQueryComponentStrict(raw: string): string | undefined {
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    if (ch === 43) {
      // '+' -> space
      bytes.push(32);
    } else if (ch === 37) {
      // '%'
      if (i + 2 >= raw.length) return undefined;
      const hi = hexVal(raw.charCodeAt(i + 1));
      const lo = hexVal(raw.charCodeAt(i + 2));
      if (hi < 0 || lo < 0) return undefined;
      bytes.push((hi << 4) | lo);
      i += 2;
    } else if (ch < 0x80) {
      bytes.push(ch);
    } else {
      for (const b of UTF8_ENCODER.encode(raw[i]!)) {
        bytes.push(b);
      }
    }
  }
  try {
    return UTF8_DECODER.decode(new Uint8Array(bytes));
  } catch {
    return undefined;
  }
}

/**
 * Strictly parses a raw query string (without leading `?`), rejecting malformed percent-escapes
 * and preserving duplicate parameter occurrences.
 */
export function parseRawQueryStrict(rawQuery: string): Map<string, string[]> | undefined {
  const result = new Map<string, string[]>();
  if (rawQuery.length === 0) return result;
  for (const part of rawQuery.split("&")) {
    if (part.length === 0) continue;
    if (part.includes(";")) return undefined;
    const eq = part.indexOf("=");
    const rawKey = eq >= 0 ? part.slice(0, eq) : part;
    const rawVal = eq >= 0 ? part.slice(eq + 1) : "";
    const key = decodeQueryComponentStrict(rawKey);
    const val = decodeQueryComponentStrict(rawVal);
    if (key === undefined || val === undefined) return undefined;
    const existing = result.get(key);
    if (existing) {
      existing.push(val);
    } else {
      result.set(key, [val]);
    }
  }
  return result;
}

/** Parses a strict unsigned decimal integer (no sign, no leading zeros, <= 18 digits). */
function parseDecimalStrict(s: string): number | undefined {
  if (s.length === 0 || s.length > 18 || (s.length > 1 && s.charCodeAt(0) === 48)) {
    return undefined;
  }
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return undefined;
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n)) return undefined;
  return n;
}

interface SignedFields {
  readonly key: string;
  readonly exp: number;
  readonly contentType: string;
  readonly length: string;
  readonly download: string;
  readonly uploadId: string;
  readonly part: string;
}

function computeMac(
  key: SigningKey,
  method: "GET" | "PUT",
  store: string,
  f: SignedFields,
): Uint8Array {
  const payload =
    `${SIGNED_FORMAT}\n` +
    `${method}\n` +
    `${store}\n` +
    `${f.key}\n` +
    `${f.exp}\n` +
    `${f.contentType}\n` +
    `${f.length}\n` +
    `${f.download}\n` +
    `${f.uploadId}\n` +
    `${f.part}\n`;
  return new Uint8Array(createHmac("sha256", key.secret).update(payload, "utf8").digest());
}

/**
 * Signs and verifies application-route URLs for `memory` and `folder` stores (contract section 13).
 */
export class UrlSigner {
  readonly #keys: readonly SigningKey[];
  readonly #base: string; // publicBaseUrl + signedPath, no trailing slash; "" if unset
  readonly #clock: Clock;

  constructor(keys: readonly SigningKey[], base: string, clock: Clock) {
    this.#keys = keys;
    this.#base = base;
    this.#clock = clock;
  }

  get hasPublicBase(): boolean {
    return this.#base.length > 0;
  }

  #findKey(kid: string): SigningKey | undefined {
    for (const k of this.#keys) {
      if (k.kid === kid) return k;
    }
    return undefined;
  }

  #sign(
    store: string,
    method: "GET" | "PUT",
    fields: Omit<SignedFields, "exp">,
    expiresMs: number,
  ): Result<SignedUrl, ObjectStoreError> {
    if (this.#base.length === 0) {
      return err(
        unsupportedError(
          store,
          "sign URLs: object-stores.signed-urls.public-base-url is not set, and the signed routes must be mounted",
        ),
      );
    }
    const nowMs = instantToMillis(this.#clock.now());
    const expSec = Math.floor((nowMs + expiresMs) / 1000);
    const expiresAt = instantFromMillis(expSec * 1000);
    const fullFields: SignedFields = { ...fields, exp: expSec };
    const signingKey = this.#keys[0]!;
    const sigBytes = computeMac(signingKey, method, store, fullFields);
    const sig = Buffer.from(sigBytes).toString("base64url");

    let url = `${this.#base}/${store}?v=1`;
    const add = (name: string, val: string): void => {
      if (val.length > 0) {
        url += `&${name}=${encodeQueryValue(val)}`;
      }
    };
    add("key", fullFields.key);
    add("exp", String(fullFields.exp));
    add("ct", fullFields.contentType);
    add("len", fullFields.length);
    add("dl", fullFields.download);
    add("upload", fullFields.uploadId);
    add("part", fullFields.part);
    add("kid", signingKey.kid);
    add("sig", sig);

    const headers: Record<string, string> = {};
    if (fullFields.contentType.length > 0) {
      headers["Content-Type"] = fullFields.contentType;
    }
    return ok(new SignedUrl({ method, url, headers, expiresAt }));
  }

  signRead(
    store: string,
    key: string,
    opts: Required<ReadUrlOptions>,
  ): Result<SignedUrl, ObjectStoreError> {
    return this.#sign(
      store,
      "GET",
      {
        key,
        contentType: "",
        length: "",
        download: opts.downloadAs,
        uploadId: "",
        part: "",
      },
      opts.expiresMs,
    );
  }

  signWrite(
    store: string,
    key: string,
    opts: Required<WriteUrlOptions>,
  ): Result<SignedUrl, ObjectStoreError> {
    return this.#sign(
      store,
      "PUT",
      {
        key,
        contentType: contentTypeOrDefault(opts.contentType),
        length: String(opts.size),
        download: "",
        uploadId: "",
        part: "",
      },
      opts.expiresMs,
    );
  }

  signPart(
    store: string,
    upload: Upload,
    partNumber: number,
    opts: Required<PartUrlOptions>,
  ): Result<SignedUrl, ObjectStoreError> {
    return this.#sign(
      store,
      "PUT",
      {
        key: upload.key,
        contentType: "",
        length: String(opts.size),
        download: "",
        uploadId: upload.id,
        part: String(partNumber),
      },
      opts.expiresMs,
    );
  }

  verify(
    rawMethod: string,
    storeName: string,
    rawQuery: string,
    lookupRoutedStore: (name: string) => ObjectStore | undefined,
  ): Result<SignedRequest, SignedUrlError> {
    const upper = rawMethod.toUpperCase();
    const method: "GET" | "PUT" | undefined =
      upper === "HEAD" || upper === "GET" ? "GET" : upper === "PUT" ? "PUT" : undefined;
    if (!method) {
      return err({ kind: "invalid", reason: "the method is not GET or PUT" });
    }

    // Step 1: parse query strictly, forbid duplicate signed parameters
    const parsed = parseRawQueryStrict(rawQuery);
    if (!parsed) {
      return err({ kind: "invalid", reason: "the query string is malformed" });
    }
    const p: Record<string, string> = {};
    const has: Record<string, boolean> = {};
    for (const name of SIGNED_PARAMS) {
      const vals = parsed.get(name);
      if (vals && vals.length > 1) {
        return err({ kind: "invalid", reason: `the parameter ${name} appears twice` });
      }
      if (vals && vals.length === 1) {
        p[name] = vals[0]!;
        has[name] = true;
      } else {
        p[name] = "";
        has[name] = false;
      }
    }

    // Step 2: v === "1"
    if (p["v"] !== "1") {
      return err({ kind: "invalid", reason: "v is not 1" });
    }

    const exp = parseDecimalStrict(p["exp"]!);
    if (!has["key"] || exp === undefined || !has["kid"] || !has["sig"]) {
      return err({ kind: "invalid", reason: "key, exp, kid and sig are required" });
    }

    // Step 3: shape fits method
    let isPart = false;
    let partNumber: number | undefined;
    let upload: Upload | undefined;
    let size = 0;

    if (method === "GET") {
      if (has["ct"] || has["len"] || has["upload"] || has["part"]) {
        return err({
          kind: "invalid",
          reason: "a read URL carries no ct, len, upload or part",
        });
      }
    } else {
      if (has["dl"] || !has["len"]) {
        return err({ kind: "invalid", reason: "a write URL carries len and no dl" });
      }
      const parsedLen = parseDecimalStrict(p["len"]!);
      if (parsedLen === undefined || parsedLen < 1) {
        return err({ kind: "invalid", reason: "len is not a length of at least 1" });
      }
      size = parsedLen;

      if (has["upload"] && has["part"] && !has["ct"]) {
        const pn = parseDecimalStrict(p["part"]!);
        if (pn === undefined || pn < 1 || pn > MAX_PARTS) {
          return err({ kind: "invalid", reason: "part is not a part number" });
        }
        isPart = true;
        partNumber = pn;
        upload = { key: p["key"]!, id: p["upload"]! };
      } else if (has["ct"] && !has["upload"] && !has["part"]) {
        // whole-value write
      } else {
        return err({
          kind: "invalid",
          reason: "a write URL carries either ct, or upload and part",
        });
      }
    }

    // Step 4: kid names a configured key
    const signingKey = this.#findKey(p["kid"]!);
    if (!signingKey) {
      return err({ kind: "invalid", reason: "kid names no signing key of this application" });
    }

    // Step 5: constant-time HMAC-SHA256 verification (before expiry check!)
    const sentSig = decodeBase64UrlStrict(p["sig"]!);
    if (!sentSig) {
      return err({ kind: "invalid", reason: "sig is not base64url" });
    }
    const wantSig = computeMac(signingKey, method, storeName, {
      key: p["key"]!,
      exp,
      contentType: p["ct"]!,
      length: p["len"]!,
      download: p["dl"]!,
      uploadId: p["upload"]!,
      part: p["part"]!,
    });
    if (sentSig.byteLength !== wantSig.byteLength || !timingSafeEqual(sentSig, wantSig)) {
      return err({ kind: "invalid", reason: "the signature does not match" });
    }

    // Step 6: expiry check (strictly after signature check)
    const expInstant = instantFromMillis(exp * 1000);
    if (instantToMillis(this.#clock.now()) >= exp * 1000) {
      return err({
        kind: "expired",
        expiredAt: expInstant,
        message: `the signed URL has expired (at ${formatRfc3339(expInstant)})`,
      });
    }

    // Step 7: store exists and is routed, and fields re-pass their validation rules
    const store = lookupRoutedStore(storeName);
    if (!store) {
      return err({
        kind: "invalid",
        reason: "the store is not served by the signed routes",
      });
    }

    if (!checkKey(p["key"]!).ok) {
      return err({ kind: "invalid", reason: "key is invalid" });
    }
    if (!checkDownloadName(p["dl"]!).ok) {
      return err({ kind: "invalid", reason: "download name is invalid" });
    }
    if (isPart) {
      if (!upload || !checkUpload(upload).ok) {
        return err({ kind: "invalid", reason: "upload is invalid" });
      }
    } else if (method === "PUT") {
      if (p["ct"]!.length === 0 || !checkContentType(p["ct"]!).ok) {
        return err({ kind: "invalid", reason: "content type is invalid" });
      }
    }

    return ok({
      store,
      method,
      key: p["key"]!,
      contentType: p["ct"]!,
      size,
      downloadAs: p["dl"]!,
      ...(upload !== undefined ? { upload } : {}),
      ...(partNumber !== undefined ? { part: partNumber } : {}),
      isPart,
    });
  }
}

/** Internal interface implemented by stores whose signed URLs are served by application routes. */
export interface RouteSignedStore {
  bindSigner(signer: UrlSigner): void;
  streamLimit(): number;
}

export function isRouteSignedStore(store: unknown): store is RouteSignedStore {
  return (
    typeof store === "object" &&
    store !== null &&
    typeof (store as RouteSignedStore).bindSigner === "function" &&
    typeof (store as RouteSignedStore).streamLimit === "function"
  );
}
