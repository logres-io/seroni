import { randomBytes } from "node:crypto";
import { err, ok, unsafeBrand, type Brand, type Result } from "@seroni/core";

/** 16-byte W3C trace identifier, rendered as 32 lowercase hexadecimal characters. */
export type TraceId = Brand<string, "TraceId">;

/** 8-byte W3C span identifier, rendered as 16 lowercase hexadecimal characters. */
export type SpanId = Brand<string, "SpanId">;

export const ZERO_TRACE_ID: TraceId = unsafeBrand<TraceId>("00000000000000000000000000000000");
export const ZERO_SPAN_ID: SpanId = unsafeBrand<SpanId>("0000000000000000");

export interface ParseIdError {
  readonly kind: "trace id" | "span id";
  readonly reason: string;
}

const HEX_CHARS = "0123456789abcdef";

function nibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

/**
 * Decodes strictly lowercase hexadecimal ASCII into `dst`.
 */
export function decodeLowerHex(dst: Uint8Array, src: string, offset = 0, len = dst.length * 2): boolean {
  if (len !== dst.length * 2 || offset < 0 || offset + len > src.length) {
    return false;
  }
  for (let i = 0; i < dst.length; i++) {
    const hi = nibble(src.charCodeAt(offset + i * 2));
    const lo = nibble(src.charCodeAt(offset + i * 2 + 1));
    if (hi < 0 || lo < 0) return false;
    dst[i] = (hi << 4) | lo;
  }
  return true;
}

/**
 * Encodes bytes as strictly lowercase hexadecimal ASCII.
 */
export function encodeLowerHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    out += HEX_CHARS.charAt(b >>> 4) + HEX_CHARS.charAt(b & 0x0f);
  }
  return out;
}

function isAllZero(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

export const TraceId = {
  ZERO: ZERO_TRACE_ID,

  isZero(id: string): boolean {
    return id === ZERO_TRACE_ID;
  },

  fromBytes(bytes: Uint8Array): TraceId | undefined {
    if (bytes.length !== 16 || isAllZero(bytes)) return undefined;
    return unsafeBrand<TraceId>(encodeLowerHex(bytes));
  },

  toBytes(id: TraceId): Uint8Array {
    const out = new Uint8Array(16);
    decodeLowerHex(out, id);
    return out;
  },

  parseHex(raw: string): TraceId | undefined {
    const bytes = new Uint8Array(16);
    if (!decodeLowerHex(bytes, raw) || isAllZero(bytes)) return undefined;
    return unsafeBrand<TraceId>(raw);
  },

  parse(raw: string): Result<TraceId, ParseIdError> {
    const parsed = TraceId.parseHex(raw);
    if (parsed === undefined) {
      return err({
        kind: "trace id",
        reason: "must be 32 lowercase hex characters and not all zero",
      });
    }
    return ok(parsed);
  },
} as const;

export const SpanId = {
  ZERO: ZERO_SPAN_ID,

  isZero(id: string): boolean {
    return id === ZERO_SPAN_ID;
  },

  fromBytes(bytes: Uint8Array): SpanId | undefined {
    if (bytes.length !== 8 || isAllZero(bytes)) return undefined;
    return unsafeBrand<SpanId>(encodeLowerHex(bytes));
  },

  toBytes(id: SpanId): Uint8Array {
    const out = new Uint8Array(8);
    decodeLowerHex(out, id);
    return out;
  },

  parseHex(raw: string): SpanId | undefined {
    const bytes = new Uint8Array(8);
    if (!decodeLowerHex(bytes, raw) || isAllZero(bytes)) return undefined;
    return unsafeBrand<SpanId>(raw);
  },

  parse(raw: string): Result<SpanId, ParseIdError> {
    const parsed = SpanId.parseHex(raw);
    if (parsed === undefined) {
      return err({
        kind: "span id",
        reason: "must be 16 lowercase hex characters and not all zero",
      });
    }
    return ok(parsed);
  },
} as const;

export const TraceFlags = {
  NONE: 0x00,
  SAMPLED: 0x01,

  fromSampled(sampled: boolean): number {
    return sampled ? 0x01 : 0x00;
  },

  isSampled(flags: number): boolean {
    return (flags & 0x01) === 0x01;
  },

  format(flags: number): string {
    return (flags & 0x01) === 0x01 ? "01" : "00";
  },
} as const;

export interface IdGenerator {
  traceId(): TraceId;
  spanId(): SpanId;
}

const MASK_64 = (1n << 64n) - 1n;

function splitMix64Next(state: { value: bigint }): bigint {
  state.value = (state.value + 0x9e3779b97f4a7c15n) & MASK_64;
  let z = state.value;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK_64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK_64;
  return (z ^ (z >> 31n)) & MASK_64;
}

function writeU64Be(dst: Uint8Array, offset: number, val: bigint): void {
  for (let i = 7; i >= 0; i--) {
    dst[offset + i] = Number(val & 0xffn);
    val >>= 8n;
  }
}

/**
 * Creates a cryptographically random non-zero trace/span ID generator backed by OS CSPRNG.
 */
export function randomIdGenerator(): IdGenerator {
  return {
    traceId(): TraceId {
      for (;;) {
        const buf = randomBytes(16);
        if (!isAllZero(buf)) {
          return unsafeBrand<TraceId>(encodeLowerHex(buf));
        }
      }
    },
    spanId(): SpanId {
      for (;;) {
        const buf = randomBytes(8);
        if (!isAllZero(buf)) {
          return unsafeBrand<SpanId>(encodeLowerHex(buf));
        }
      }
    },
  };
}

/**
 * Creates a deterministic non-zero trace/span ID generator from a numeric or byte seed (for tests).
 */
export function seededIdGenerator(seed: number | bigint | Uint8Array): IdGenerator {
  let initial = 0n;
  if (typeof seed === "number") {
    initial = BigInt.asUintN(64, BigInt(Math.trunc(seed)));
  } else if (typeof seed === "bigint") {
    initial = BigInt.asUintN(64, seed);
  } else {
    for (let i = 0; i < seed.length; i++) {
      initial = ((initial * 0x100000001b3n) ^ BigInt(seed[i]!)) & MASK_64;
    }
  }
  const state = { value: initial };

  return {
    traceId(): TraceId {
      const buf = new Uint8Array(16);
      for (;;) {
        writeU64Be(buf, 0, splitMix64Next(state));
        writeU64Be(buf, 8, splitMix64Next(state));
        if (!isAllZero(buf)) {
          return unsafeBrand<TraceId>(encodeLowerHex(buf));
        }
      }
    },
    spanId(): SpanId {
      const buf = new Uint8Array(8);
      for (;;) {
        writeU64Be(buf, 0, splitMix64Next(state));
        if (!isAllZero(buf)) {
          return unsafeBrand<SpanId>(encodeLowerHex(buf));
        }
      }
    },
  };
}
