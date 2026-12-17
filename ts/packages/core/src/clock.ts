import { unsafeBrand, type Brand } from "./brand.ts";
import { err, ok, type Result } from "./result.ts";

/** Epoch milliseconds as a branded number. */
export type Instant = Brand<number, "Instant">;

/** High-precision instant with exact nanosecond component (for RFC 3339 conformance). */
export type PreciseInstant = {
  readonly epochSeconds: bigint;
  readonly nanos: number; // 0..999_999_999
};

export function instantFromMillis(ms: number): Instant {
  return unsafeBrand<Instant>(Math.trunc(ms));
}

export function instantToMillis(instant: Instant): number {
  return instant;
}

export interface Clock {
  now(): Instant;
  monotonicMs(): number;
  monotonicNanos(): bigint;
}

export function systemClock(): Clock {
  return {
    now(): Instant {
      // seroni-lint-ignore injected-clock: this is the system Clock that the others are injected in place of
      return instantFromMillis(Date.now());
    },
    monotonicMs(): number {
      // seroni-lint-ignore injected-clock: this is the system Clock that the others are injected in place of
      return performance.now();
    },
    monotonicNanos(): bigint {
      if (typeof process !== "undefined" && typeof process.hrtime?.bigint === "function") {
        return process.hrtime.bigint();
      }
      // seroni-lint-ignore injected-clock: this is the system Clock that the others are injected in place of
      return BigInt(Math.round(performance.now() * 1_000_000));
    },
  };
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function pad4(n: number): string {
  if (n >= 1000) return String(n);
  if (n >= 100) return `0${n}`;
  if (n >= 10) return `00${n}`;
  return `000${n}`;
}

function padN(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

/**
 * Formats an Instant (or PreciseInstant) to RFC 3339 UTC matching Java's Instant.toString():
 * 0, 3, 6, or 9 fractional digits.
 */
export function formatRfc3339(input: Instant | PreciseInstant): string {
  let epochSeconds: bigint;
  let nanos: number;
  if (typeof input === "number") {
    const ms = Math.trunc(input);
    const secs = Math.floor(ms / 1000);
    const remMs = ms - secs * 1000;
    epochSeconds = BigInt(secs);
    nanos = remMs * 1_000_000;
  } else {
    epochSeconds = input.epochSeconds;
    nanos = input.nanos;
  }

  const d = new Date(Number(epochSeconds) * 1000);
  const year = pad4(d.getUTCFullYear());
  const month = pad2(d.getUTCMonth() + 1);
  const day = pad2(d.getUTCDate());
  const hour = pad2(d.getUTCHours());
  const minute = pad2(d.getUTCMinutes());
  const second = pad2(d.getUTCSeconds());

  if (nanos === 0) {
    return `${year}-${month}-${day}T${hour}:${minute}:${second}Z`;
  }
  if (nanos % 1_000_000 === 0) {
    return `${year}-${month}-${day}T${hour}:${minute}:${second}.${padN(nanos / 1_000_000, 3)}Z`;
  }
  if (nanos % 1_000 === 0) {
    return `${year}-${month}-${day}T${hour}:${minute}:${second}.${padN(nanos / 1_000, 6)}Z`;
  }
  return `${year}-${month}-${day}T${hour}:${minute}:${second}.${padN(nanos, 9)}Z`;
}

/**
 * Formats a PreciseInstant or Instant with exactly 6 microsecond digits (PostgreSQL UTC text format).
 */
export function formatUtcMicros(input: Instant | PreciseInstant): string {
  let epochSeconds: bigint;
  let nanos: number;
  if (typeof input === "number") {
    const ms = Math.trunc(input);
    const secs = Math.floor(ms / 1000);
    const remMs = ms - secs * 1000;
    epochSeconds = BigInt(secs);
    nanos = remMs * 1_000_000;
  } else {
    epochSeconds = input.epochSeconds;
    nanos = input.nanos;
  }
  const d = new Date(Number(epochSeconds) * 1000);
  const year = pad4(d.getUTCFullYear());
  const month = pad2(d.getUTCMonth() + 1);
  const day = pad2(d.getUTCDate());
  const hour = pad2(d.getUTCHours());
  const minute = pad2(d.getUTCMinutes());
  const second = pad2(d.getUTCSeconds());
  const micros = Math.trunc(nanos / 1000);
  return `${year}-${month}-${day}T${hour}:${minute}:${second}.${padN(micros, 6)}Z`;
}

/**
 * Epoch milliseconds of a UTC calendar time, as `Date.UTC` but for every year: `Date.UTC` reads the
 * years 0 to 99 as 1900 to 1999. Out-of-range fields roll over as they do there.
 */
export function utcMillis(year: number, monthIndex: number, day: number, hour = 0, minute = 0, second = 0, ms = 0): number {
  const d = new Date(0);
  d.setUTCFullYear(year, monthIndex, day);
  d.setUTCHours(hour, minute, second, ms);
  return d.getTime();
}

// Go's time.Parse: any number of fraction digits, the ones past nanoseconds dropped
const RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|([+-])(\d{2}):(\d{2}))$/;

export function parseRfc3339Precise(text: string): Result<PreciseInstant, string> {
  const m = RFC3339_RE.exec(text.trim());
  if (!m) {
    return err(`Invalid RFC 3339 instant: ${text}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const fracRaw = m[7] ?? "";
  const tz = m[8] ?? "Z";

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return err(`Out-of-range RFC 3339 instant: ${text}`);
  }
  const utcMs = utcMillis(year, month - 1, day, hour, minute, second);
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return err(`Invalid calendar date in RFC 3339 instant: ${text}`);
  }

  let offsetSeconds = 0;
  if (tz !== "Z" && tz !== "z") {
    const sign = m[9] === "-" ? -1 : 1;
    const offH = Number(m[10]);
    const offM = Number(m[11]);
    if (offH > 23 || offM > 59) {
      return err(`Invalid timezone offset in RFC 3339 instant: ${text}`);
    }
    offsetSeconds = sign * (offH * 3600 + offM * 60);
  }

  const nanos = fracRaw.length > 0 ? Number(fracRaw.slice(0, 9).padEnd(9, "0")) : 0;
  const epochSeconds = BigInt(Math.trunc(utcMs / 1000) - offsetSeconds);
  return ok({ epochSeconds, nanos });
}

export function parseRfc3339(text: string): Result<Instant, string> {
  const parsed = parseRfc3339Precise(text);
  if (!parsed.ok) return parsed;
  const ms = Number(parsed.value.epochSeconds) * 1000 + Math.trunc(parsed.value.nanos / 1_000_000);
  return ok(instantFromMillis(ms));
}

export function comparePreciseInstant(a: PreciseInstant, b: PreciseInstant): number {
  if (a.epochSeconds < b.epochSeconds) return -1;
  if (a.epochSeconds > b.epochSeconds) return 1;
  if (a.nanos < b.nanos) return -1;
  if (a.nanos > b.nanos) return 1;
  return 0;
}

const DURATION_ERR = "a duration such as 500ms, 30s, 5m, 2h, 1d or PT30S";
const SHORT_DURATION_RE = /^(\d+)(ms|s|m|h|d)$/;
const ISO_DURATION_RE =
  /^([+-])?P(?:([+-]?\d+)D)?(?:T(?:([+-]?\d+)H)?(?:([+-]?\d+)M)?(?:([+-]?\d+)(?:\.(\d{1,9}))?S)?)?$/i;

const NS_PER_MS = 1_000_000n;
const NS_PER_SEC = 1_000_000_000n;
const NS_PER_MIN = 60n * NS_PER_SEC;
const NS_PER_HOUR = 60n * NS_PER_MIN;
const NS_PER_DAY = 24n * NS_PER_HOUR;

/**
 * Parses a Seroni duration string into non-negative nanoseconds (bigint).
 * Supports short forms (`500ms`, `30s`, `5m`, `2h`, `1d`) and ISO-8601 (`PT30S`, `pt0.5s`,
 * `P1DT2H3M4.000000005S`, `PT1H-30M`). Refuses negative results, empty strings, bare `PT`, etc.
 */
export function parseDurationNanos(raw: string): Result<bigint, string> {
  const s = raw.trim();
  if (s.length === 0) {
    return err(DURATION_ERR);
  }
  const short = SHORT_DURATION_RE.exec(s);
  if (short) {
    const qty = BigInt(short[1] ?? "0");
    const unit = short[2];
    switch (unit) {
      case "ms":
        return ok(qty * NS_PER_MS);
      case "s":
        return ok(qty * NS_PER_SEC);
      case "m":
        return ok(qty * NS_PER_MIN);
      case "h":
        return ok(qty * NS_PER_HOUR);
      case "d":
        return ok(qty * NS_PER_DAY);
    }
  }

  const iso = ISO_DURATION_RE.exec(s);
  if (iso) {
    const overallSign = iso[1] === "-" ? -1n : 1n;
    const daysStr = iso[2];
    const hoursStr = iso[3];
    const minsStr = iso[4];
    const secsStr = iso[5];
    const fracStr = iso[6];

    // Must have at least one component; if T is present, must have at least one time component
    const hasT = /[Tt]/.test(s);
    const hasDatePart = daysStr !== undefined;
    const hasTimePart = hoursStr !== undefined || minsStr !== undefined || secsStr !== undefined;
    if (!hasDatePart && !hasTimePart) {
      return err(DURATION_ERR);
    }
    if (hasT && !hasTimePart) {
      return err(DURATION_ERR);
    }

    let total = 0n;
    if (daysStr !== undefined) total += BigInt(daysStr) * NS_PER_DAY;
    if (hoursStr !== undefined) total += BigInt(hoursStr) * NS_PER_HOUR;
    if (minsStr !== undefined) total += BigInt(minsStr) * NS_PER_MIN;
    if (secsStr !== undefined) {
      const secSign = secsStr.startsWith("-") ? -1n : 1n;
      const absSecs = BigInt(secsStr.replace(/^[+-]/, ""));
      const fracNanos = fracStr !== undefined ? BigInt(fracStr.padEnd(9, "0")) : 0n;
      total += secSign * (absSecs * NS_PER_SEC + fracNanos);
    }
    total *= overallSign;
    if (total < 0n) {
      return err(DURATION_ERR);
    }
    return ok(total);
  }

  return err(DURATION_ERR);
}

export function parseDurationMs(raw: string): Result<number, string> {
  const ns = parseDurationNanos(raw);
  if (!ns.ok) return ns;
  return ok(Number(ns.value / NS_PER_MS));
}
