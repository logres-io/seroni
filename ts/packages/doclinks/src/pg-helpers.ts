import { instantFromMillis, parseRfc3339, type Instant } from "@seroni/core";

export function asString(val: unknown, fallback = ""): string {
  if (val === null || val === undefined) return fallback;
  return String(val);
}

export function asOptionalString(val: unknown): string | undefined {
  if (val === null || val === undefined) return undefined;
  return String(val);
}

export function asNumber(val: unknown, fallback = 0): number {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  if (typeof val === "bigint") return Number(val);
  if (typeof val === "string") {
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

export function asOptionalNumber(val: unknown): number | undefined {
  if (val === null || val === undefined) return undefined;
  if (typeof val === "number") return Number.isFinite(val) ? val : undefined;
  if (typeof val === "bigint") return Number(val);
  if (typeof val === "string") {
    const n = Number(val);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * Parses a PostgreSQL `timestamptz` value returned by either `Bun.SQL` (`Date`) or `postgres.js` (`string`).
 */
export function parsePgTimestamptz(val: unknown): Instant {
  if (val instanceof Date) {
    return instantFromMillis(val.getTime());
  }
  if (typeof val === "number") {
    return instantFromMillis(val);
  }
  const raw = String(val).trim();
  let normalized = raw.replace(" ", "T");
  if (/[+-]\d{2}$/.test(normalized)) {
    normalized += ":00";
  } else if (/[+-]\d{2}\d{2}$/.test(normalized)) {
    normalized = `${normalized.slice(0, -2)}:${normalized.slice(-2)}`;
  }
  const parsed = parseRfc3339(normalized);
  if (parsed.ok) {
    return parsed.value;
  }
  const ms = Date.parse(normalized);
  return instantFromMillis(Number.isFinite(ms) ? ms : 0);
}

export function parseOptionalPgTimestamptz(val: unknown): Instant | undefined {
  if (val === null || val === undefined) return undefined;
  return parsePgTimestamptz(val);
}

/**
 * Parses a PostgreSQL `bytea` column returned by either `Bun.SQL` or `postgres.js`.
 */
export function parsePgBytea(val: unknown): Uint8Array | undefined {
  if (val instanceof Uint8Array) {
    return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  }
  if (typeof val === "string") {
    if (val.startsWith("\\x") || val.startsWith("\\X")) {
      const buf = Buffer.from(val.slice(2), "hex");
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
  }
  return undefined;
}
