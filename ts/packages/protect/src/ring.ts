import { randomBytes } from "node:crypto";
import {
  err,
  formatRfc3339,
  instantFromMillis,
  instantToMillis,
  ok,
  parseRfc3339,
  type Instant,
  type Result,
} from "@seroni/core";

/** Maximum number of keys a client's key ring may hold (`docs/contracts/data-protection.md` §7). */
export const MAX_KEYS = 16;

/** Length in bytes of a ring key and of every key derived from it (256 bits). */
export const KEY_LENGTH = 32;

/** Maximum length of a key id (`kid`). */
export const MAX_KID_LENGTH = 16;

/** Prefix opening the marker that replaces a destroyed key: `erased:<instant>`. */
export const MARKER_PREFIX = "erased:";

const MARKER_KID = "erased";
const KID_RE = /^[a-z0-9]+$/;
const B64URL_RE = /^[A-Za-z0-9_-]*$/;
const MARKER_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * Strips spaces, tabs, carriage returns, and line feeds from both ends of `s`, and nothing else
 * (`docs/contracts/data-protection.md` §4).
 */
export function trimSecretWs(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end) {
    const c = s.charCodeAt(start);
    if (c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a) {
      start++;
    } else {
      break;
    }
  }
  while (end > start) {
    const c = s.charCodeAt(end - 1);
    if (c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a) {
      end--;
    } else {
      break;
    }
  }
  return s.slice(start, end);
}

/** Encodes bytes as canonical unpadded base64url. */
export function encodeBase64UrlNoPad(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
}

/**
 * Decodes canonical unpadded base64url. Rejects any character outside `[A-Za-z0-9_-]` (including
 * `=`, `+`, `/`, whitespace, line breaks), invalid lengths (`len % 4 === 1`), and non-zero
 * trailing unused bits.
 */
export function decodeBase64UrlStrict(s: string): Uint8Array | null {
  if (s.length % 4 === 1 || !B64URL_RE.test(s)) {
    return null;
  }
  const buf = Buffer.from(s, "base64url");
  // Canonical check: re-encoding must yield the exact input string (catches non-zero unused bits).
  if (buf.toString("base64url") !== s) {
    return null;
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Reports whether `kid` is a valid key id: `[a-z0-9]{1,16}` and never `"erased"`. */
export function isValidKid(kid: string): boolean {
  return (
    kid.length >= 1 &&
    kid.length <= MAX_KID_LENGTH &&
    kid !== MARKER_KID &&
    KID_RE.test(kid)
  );
}

/** One key entry inside a client's key ring. */
export interface RingKey {
  readonly kid: string;
  readonly key: Uint8Array;
}

/** Generates a fresh 32-byte key with a random 12-hex-character key id. */
export function generateRingKey(): RingKey {
  const kid = randomBytes(6).toString("hex");
  const key = new Uint8Array(randomBytes(KEY_LENGTH));
  return Object.freeze({ kid, key });
}

/**
 * A client's parsed key ring: 1 to {@link MAX_KEYS} keys, current key first, distinct `kid`s
 * (`docs/contracts/data-protection.md` §4).
 *
 * Raw key bytes are held in a private field and never emitted by `toString()`, `toJSON()`, or
 * `util.inspect()`.
 */
export class KeyRing {
  readonly #keys: readonly RingKey[];

  private constructor(keys: readonly RingKey[]) {
    this.#keys = keys;
    Object.freeze(this);
  }

  /**
   * Parses `"<kid>:<base64url of 32 bytes>[,...]"`, current key first.
   *
   * Whitespace (`' '`, `'\t'`, `'\r'`, `'\n'`) around the text and each entry is ignored, as is
   * trailing `'='` padding on key material. Errors never contain key material.
   */
  static parse(text: string): Result<KeyRing, string> {
    const trimmed = trimSecretWs(text);
    const parts = trimmed.split(",");
    const out: RingKey[] = [];

    for (const rawEntry of parts) {
      const entry = trimSecretWs(rawEntry);
      const colonIdx = entry.indexOf(":");
      if (colonIdx < 0) {
        return err(
          "each entry is <kid>:<base64url of 32 random bytes>, the kid [a-z0-9]{1,16} and not 'erased'",
        );
      }
      const kid = entry.slice(0, colonIdx);
      const material = entry.slice(colonIdx + 1);
      if (!isValidKid(kid)) {
        return err(
          "each entry is <kid>:<base64url of 32 random bytes>, the kid [a-z0-9]{1,16} and not 'erased'",
        );
      }
      const stripped = material.replace(/=+$/, "");
      const decoded = decodeBase64UrlStrict(stripped);
      if (decoded === null || decoded.byteLength !== KEY_LENGTH) {
        return err(`the key '${kid}' is not the base64url of ${KEY_LENGTH} bytes`);
      }
      if (out.some((existing) => existing.kid === kid)) {
        return err(`the kid '${kid}' is given twice`);
      }
      if (out.length === MAX_KEYS) {
        return err(`a key ring holds at most ${MAX_KEYS} keys`);
      }
      out.push(Object.freeze({ kid, key: new Uint8Array(decoded) }));
    }

    return ok(new KeyRing(out));
  }

  /** Builds a key ring from a single validated {@link RingKey}. */
  static fromSingle(entry: RingKey): Result<KeyRing, string> {
    if (!isValidKid(entry.kid)) {
      return err(`invalid key id '${entry.kid}'`);
    }
    if (entry.key.byteLength !== KEY_LENGTH) {
      return err(`the key '${entry.kid}' is not ${KEY_LENGTH} bytes`);
    }
    return ok(new KeyRing([Object.freeze({ kid: entry.kid, key: new Uint8Array(entry.key) })]));
  }

  /** Generates a brand-new single-key ring with a random 12-hex-char `kid` and 32-byte key. */
  static generate(): KeyRing {
    return new KeyRing([generateRingKey()]);
  }

  /** Serialises the key ring into canonical `<kid>:<base64url no pad>[,...]` form. */
  encode(): string {
    return this.#keys.map((k) => `${k.kid}:${encodeBase64UrlNoPad(k.key)}`).join(",");
  }

  /** Key ids in ring order (current key first). */
  get kids(): readonly string[] {
    return this.#keys.map((k) => k.kid);
  }

  /** Current (first) key id. */
  get currentKid(): string {
    return this.#keys[0]?.kid ?? "";
  }

  /** Number of keys in the ring (`1..=MAX_KEYS`). */
  get size(): number {
    return this.#keys.length;
  }

  /** Reports whether `kid` is present in this ring. */
  hasKid(kid: string): boolean {
    return this.#keys.some((k) => k.kid === kid);
  }

  /**
   * Returns a new {@link KeyRing} with a fresh key (or the supplied key) prepended as current.
   * Refuses if the ring already holds {@link MAX_KEYS} (16) keys or the kid collides.
   */
  rotate(nextKey?: RingKey): Result<KeyRing, string> {
    if (this.#keys.length >= MAX_KEYS) {
      return err(`a key ring holds at most ${MAX_KEYS} keys`);
    }
    let entry: RingKey;
    if (nextKey !== undefined) {
      if (!isValidKid(nextKey.kid)) {
        return err(`invalid key id '${nextKey.kid}'`);
      }
      if (nextKey.key.byteLength !== KEY_LENGTH) {
        return err(`the key '${nextKey.kid}' is not ${KEY_LENGTH} bytes`);
      }
      if (this.hasKid(nextKey.kid)) {
        return err(`the kid '${nextKey.kid}' is given twice`);
      }
      entry = Object.freeze({ kid: nextKey.kid, key: new Uint8Array(nextKey.key) });
    } else {
      do {
        entry = generateRingKey();
      } while (this.hasKid(entry.kid));
    }
    return ok(new KeyRing([entry, ...this.#keys]));
  }

  /**
   * Returns a new {@link KeyRing} with `kid` removed.
   * Refuses if `kid` is not present or if removing it would leave an empty ring.
   */
  retire(kid: string): Result<KeyRing, string> {
    if (!this.hasKid(kid)) {
      return err(`the kid '${kid}' is not in the key ring`);
    }
    if (this.#keys.length <= 1) {
      return err("cannot retire the last key in the key ring; destroy the client's key instead");
    }
    return ok(new KeyRing(this.#keys.filter((k) => k.kid !== kid)));
  }

  /** @internal Returns the current (first) ring key entry. */
  _current(): RingKey | undefined {
    return this.#keys[0];
  }

  /** @internal Finds a ring key entry by `kid`. */
  _byKid(kid: string): RingKey | undefined {
    return this.#keys.find((k) => k.kid === kid);
  }

  /** @internal Returns all ring key entries in order (current first). */
  _entries(): readonly RingKey[] {
    return this.#keys;
  }

  toString(): string {
    return `KeyRing(kids=[${this.kids.join(", ")}])`;
  }

  toJSON(): { readonly kids: readonly string[] } {
    return { kids: this.kids };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }
}

/** Parsed content of a client's data-key secret (`conformance/protect/keyrings.json`). */
export type ParsedSecret =
  | { readonly kind: "ring"; readonly ring: KeyRing }
  | { readonly kind: "erased"; readonly at: Instant | null };

/** Truncates an instant down to whole seconds. */
export function truncateToSecond(at: Instant): Instant {
  return instantFromMillis(Math.floor(instantToMillis(at) / 1000) * 1000);
}

/**
 * Formats an erasure marker instant as `erased:YYYY-MM-DDTHH:MM:SSZ` (UTC, whole seconds)
 * (`docs/contracts/data-protection.md` §8).
 */
export function formatErasureMarker(at: Instant): string {
  return `${MARKER_PREFIX}${formatRfc3339(truncateToSecond(at))}`;
}

/**
 * Checks whether `text` is an erasure marker (`erased:...` after trimming secret whitespace).
 *
 * Returns `{ isMarker: false }` when `text` is not a marker, or `{ isMarker: true, at }` where
 * `at` is the parsed UTC instant iff the suffix is strictly `YYYY-MM-DDTHH:MM:SSZ` (and `null`
 * otherwise).
 */
export function parseErasureMarker(
  text: string,
): { readonly isMarker: false } | { readonly isMarker: true; readonly at: Instant | null } {
  const trimmed = trimSecretWs(text);
  if (!trimmed.startsWith(MARKER_PREFIX)) {
    return { isMarker: false };
  }
  const rest = trimmed.slice(MARKER_PREFIX.length);
  if (rest.length !== 20 || !MARKER_INSTANT_RE.test(rest)) {
    return { isMarker: true, at: null };
  }
  const parsed = parseRfc3339(rest);
  return { isMarker: true, at: parsed.ok ? parsed.value : null };
}

/**
 * Parses a client's secret text into either an active {@link KeyRing} or an erasure marker.
 *
 * The erasure marker (`erased:...` after trimming whitespace) is recognised first.
 * Errors never contain key material.
 */
export function parseSecret(text: string): Result<ParsedSecret, string> {
  const marker = parseErasureMarker(text);
  if (marker.isMarker) {
    return ok({ kind: "erased", at: marker.at });
  }
  const ring = KeyRing.parse(text);
  if (!ring.ok) return ring;
  return ok({ kind: "ring", ring: ring.value });
}
