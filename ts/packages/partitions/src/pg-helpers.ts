import { instantFromMillis, parseRfc3339, type Instant } from "@seroni/core";

/**
 * In-process async mutex supporting non-blocking `tryLock` (for manual passes) and
 * queueing `lock` (for the background loop).
 */
export class AsyncMutex {
  #locked = false;
  readonly #waiters: (() => void)[] = [];

  tryLock(): boolean {
    if (this.#locked) {
      return false;
    }
    this.#locked = true;
    return true;
  }

  async lock(): Promise<void> {
    if (!this.#locked) {
      this.#locked = true;
      return;
    }
    await new Promise<void>((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  unlock(): void {
    const next = this.#waiters.shift();
    if (next) {
      // Ownership transfers directly to the next waiter while remaining locked.
      next();
    } else {
      this.#locked = false;
    }
  }
}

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

export function asNullableNumber(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "bigint") return Number(val);
  if (typeof val === "string") {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function asBoolean(val: unknown): boolean {
  if (typeof val === "boolean") return val;
  if (val === "t" || val === "true" || val === 1 || val === "1") return true;
  return false;
}

/**
 * Parses a PostgreSQL `timestamptz` value returned by either `Bun.SQL` (Date) or `postgres.js` (string).
 */
export function parsePgTimestamptz(val: unknown): Instant {
  if (val instanceof Date) {
    return instantFromMillis(val.getTime());
  }
  if (typeof val === "number") {
    return instantFromMillis(val);
  }
  const raw = String(val).trim();
  // Normalize PostgreSQL text format "YYYY-MM-DD HH:MM:SS(.frac)+00" -> RFC 3339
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
