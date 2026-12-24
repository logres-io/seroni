import { isValidIdPrefix, unsafeBrand, type Id } from "./brand.ts";
import { systemClock, type Clock } from "./clock.ts";

export const TSID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const TSID_LENGTH = 13;

const DECODE_TABLE = new Int8Array(128).fill(-1);
for (let i = 0; i < TSID_ALPHABET.length; i++) {
  const ch = TSID_ALPHABET.charCodeAt(i);
  DECODE_TABLE[ch] = i;
  if (ch >= 65 && ch <= 90) {
    DECODE_TABLE[ch + 32] = i;
  }
}

const UINT64_MASK = 0xffffffffffffffffn;
const MAX_SIGNED_INT64 = 0x7fffffffffffffffn;
const SEQ_BITS = 12n;
const SEQ_MASK = 0xfffn;
const NODE_MASK = 0x3ffn;

/**
 * Encodes an unsigned 64-bit value into its 13-character Crockford Base32 TSID string.
 */
export function encodeTsid(value: bigint): string {
  const v = value & UINT64_MASK;
  return TSID_ALPHABET.charAt(Number(v >> 60n)) + sixDigits(Number((v >> 30n) & 0x3fffffffn)) + sixDigits(Number(v & 0x3fffffffn));
}

/** 30 bits: a bigint operation for each digit would cost several times as much. */
function sixDigits(n: number): string {
  const at = (shift: number): string => TSID_ALPHABET.charAt((n >>> shift) & 31);
  return at(25) + at(20) + at(15) + at(10) + at(5) + at(0);
}

/**
 * Decodes a 13-character Crockford Base32 TSID string (case-insensitive) into an unsigned 64-bit bigint,
 * or returns null if invalid.
 * Matches conformance/tsid/tsid.json: does not reject first character above 7 (value wraps mod 2^64).
 */
export function decodeTsid(raw: string): bigint | null {
  if (raw.length !== TSID_LENGTH) {
    return null;
  }
  let v = 0n;
  for (let i = 0; i < TSID_LENGTH; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 128) {
      return null;
    }
    const digit = DECODE_TABLE[code] ?? -1;
    if (digit < 0) {
      return null;
    }
    v = ((v << 5n) | BigInt(digit)) & UINT64_MASK;
  }
  return v;
}

/**
 * Returns whether the given TSID text is canonical: uppercase, valid, and encodes a non-negative
 * signed 64-bit value (first character 0..7, matching Java/Go/Rust conformance).
 */
export function isCanonicalTsid(raw: string): boolean {
  const decoded = decodeTsid(raw);
  if (decoded === null) return false;
  if (decoded > MAX_SIGNED_INT64) return false;
  return encodeTsid(decoded) === raw;
}

export interface RandomBitsSource {
  nextRandom12(): number;
  nextRandom10(): number;
}

function defaultRandomBits(): RandomBitsSource {
  const buf = new Uint32Array(1);
  return {
    nextRandom12(): number {
      crypto.getRandomValues(buf);
      return (buf[0] ?? 0) & 0xfff;
    },
    nextRandom10(): number {
      crypto.getRandomValues(buf);
      return (buf[0] ?? 0) & 0x3ff;
    },
  };
}

/**
 * Monotonic TSID generator matching Seroni's write-path contract section 8:
 * bits 63..22: milliseconds since Unix epoch (42 bits)
 * bits 21..12: random node/entropy bits (10 bits)
 * bits 11..0: monotonic sequence counter (12 bits)
 */
export class Ids {
  readonly #clock: Clock;
  readonly #random: RandomBitsSource;
  #lastMs = -1n;
  #lastSeq = 0n;
  #nodeBits: bigint;

  constructor(clock: Clock = systemClock(), random: RandomBitsSource = defaultRandomBits()) {
    this.#clock = clock;
    this.#random = random;
    this.#nodeBits = BigInt(this.#random.nextRandom10()) & NODE_MASK;
  }

  /** Generates a raw 13-character Crockford Base32 TSID. */
  generate(): string {
    const now = BigInt(Math.max(0, Math.trunc(this.#clock.now())));
    let ms: bigint;
    let seq: bigint;
    if (now > this.#lastMs) {
      ms = now;
      seq = BigInt(this.#random.nextRandom12()) & SEQ_MASK;
      this.#nodeBits = BigInt(this.#random.nextRandom10()) & NODE_MASK;
    } else if (this.#lastSeq < SEQ_MASK) {
      ms = this.#lastMs;
      seq = this.#lastSeq + 1n;
    } else {
      ms = this.#lastMs + 1n;
      seq = 0n;
    }
    this.#lastMs = ms;
    this.#lastSeq = seq;
    const rawValue = ((ms << 22n) | (this.#nodeBits << SEQ_BITS) | seq) & UINT64_MASK;
    return encodeTsid(rawValue);
  }

  /** Generates a prefixed TSID `<prefix>_<13-char-tsid>`. */
  next<K extends string>(prefix: K): Id<K> {
    if (!isValidIdPrefix(prefix)) {
      throw new Error(`Invalid id prefix '${prefix}': expected [a-z][a-z0-9]*`);
    }
    return unsafeBrand<Id<K>>(`${prefix}_${this.generate()}`);
  }
}
