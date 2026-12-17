/**
 * Advisory quota checks, bounded TTL cache, and HTTP refusal mapping
 * (`docs/contracts/metering.md` section 5).
 */

import { formatRfc3339, type Instant } from "@seroni/core";
import {
  CODE_QUOTA_EXCEEDED,
  CODE_UNAVAILABLE,
  type QuotaRefusalError,
} from "./errors.ts";
import type { CheckReply, QuotaWindow, RemainingLimit } from "./platform.ts";

/** Maximum cached `(client, meter)` entries per process (`docs/contracts/metering.md` section 15.5). */
export const MAX_CACHE_ENTRIES = 10_000;

/** Metric outcome labels for `fw_usage_checks_total{meter,outcome}`. */
export const CheckOutcome = {
  ALLOWED: "allowed",
  ALLOWED_CACHED: "allowed_cached",
  EXCEEDED: "exceeded",
  EXCEEDED_CACHED: "exceeded_cached",
  UNAVAILABLE: "unavailable",
} as const;

export type CheckOutcome = (typeof CheckOutcome)[keyof typeof CheckOutcome];

/**
 * What `Meters.check` decides when the platform cannot be asked
 * (`docs/contracts/metering.md` section 5).
 *
 * Required on every check with no default: allowing or refusing work during a platform outage is
 * an explicit commercial decision made at each call site.
 */
export const WhenUnavailable = {
  /** Let the work proceed (`notAsked: true`). Some usage over quota is possible during outages. */
  ALLOW: "allow",
  /** Refuse the work (`unavailable`, mapping to HTTP `503 UNAVAILABLE`). */
  REFUSE: "refuse",
} as const;

export type WhenUnavailable = (typeof WhenUnavailable)[keyof typeof WhenUnavailable];

/** Allowed answer to an advisory quota check. */
export interface AllowedAnswer {
  readonly kind: "allowed";
  /** Remaining allowance in the tightest configured window, or `undefined` when unlimited. */
  readonly limit: RemainingLimit | undefined;
  /** `true` when the platform could not be asked and `WhenUnavailable.ALLOW` was chosen. */
  readonly notAsked: boolean;
  /** `true` when the answer was served from the in-process cache. */
  readonly cached: boolean;
  readonly isAllowed: true;
  /** Always returns `undefined`: work may proceed. */
  refusal(): undefined;
}

/** Exceeded answer to an advisory quota check. */
export interface ExceededAnswer {
  readonly kind: "exceeded";
  /** Declared meter code. */
  readonly meter: string;
  /** Configured quota limit for the exceeded window. */
  readonly quota: number;
  /** Current usage recorded in the exceeded window. */
  readonly used: number;
  /** Exceeded UTC window (the one that ends last). */
  readonly window: QuotaWindow;
  /** Instant at which `window` ends (UTC). */
  readonly windowEndsAt: Instant;
  /** Wait in milliseconds from the check instant until `windowEndsAt` (clamped at zero). */
  readonly retryAfterMs: number;
  /** `true` when the answer was served from the in-process cache. */
  readonly cached: boolean;
  readonly isAllowed: false;
  /** Returns `429 QUOTA_EXCEEDED` with `Retry-After` and details `meter`, `window`, `windowEndsAt`. */
  refusal(): QuotaRefusalError;
}

/** Unavailable answer to an advisory quota check (when `WhenUnavailable.REFUSE` was chosen). */
export interface UnavailableAnswer {
  readonly kind: "unavailable";
  /** Declared meter code. */
  readonly meter: string;
  readonly isAllowed: false;
  /** Returns `503 UNAVAILABLE` with `Retry-After: 1`. */
  refusal(): QuotaRefusalError;
}

/** Answer to an advisory quota check (`Meters.check`). */
export type CheckAnswer = AllowedAnswer | ExceededAnswer | UnavailableAnswer;

/**
 * Computes whole `Retry-After` seconds rounded up, at least 1
 * (`docs/contracts/metering.md` section 16.4).
 */
export function retryAfterSeconds(retryAfterMs: number): number {
  if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) {
    return 1;
  }
  return Math.max(1, Math.ceil(retryAfterMs / 1000));
}

export function createAllowedAnswer(
  limit: RemainingLimit | undefined,
  notAsked: boolean,
  cached: boolean,
): AllowedAnswer {
  return Object.freeze({
    kind: "allowed" as const,
    limit,
    notAsked,
    cached,
    isAllowed: true as const,
    refusal: () => undefined,
  });
}

export function createExceededAnswer(
  meter: string,
  quota: number,
  used: number,
  window: QuotaWindow,
  windowEndsAt: Instant,
  retryAfterMs: number,
  cached: boolean,
): ExceededAnswer {
  const clampedMs = Math.max(0, retryAfterMs);
  return Object.freeze({
    kind: "exceeded" as const,
    meter,
    quota,
    used,
    window,
    windowEndsAt,
    retryAfterMs: clampedMs,
    cached,
    isAllowed: false as const,
    refusal(): QuotaRefusalError {
      const secs = retryAfterSeconds(clampedMs);
      return {
        httpStatus: 429,
        code: CODE_QUOTA_EXCEEDED,
        message: "The quota for this is used up; try again when its window ends.",
        details: {
          meter,
          window,
          windowEndsAt: formatRfc3339(windowEndsAt),
        },
        retryAfterSeconds: secs,
        headers: {
          "Retry-After": String(secs),
        },
      };
    },
  });
}

export function createUnavailableAnswer(meter: string): UnavailableAnswer {
  return Object.freeze({
    kind: "unavailable" as const,
    meter,
    isAllowed: false as const,
    refusal(): QuotaRefusalError {
      return {
        httpStatus: 503,
        code: CODE_UNAVAILABLE,
        message: "a service this request needs is unavailable",
        details: {},
        retryAfterSeconds: 1,
        headers: {
          "Retry-After": "1",
        },
      };
    },
  });
}

/** Converts a platform {@link CheckReply} into a {@link CheckAnswer}. */
export function answerOf(
  meter: string,
  reply: CheckReply,
  now: Instant,
  cached: boolean,
): CheckAnswer {
  if (reply.kind === "allowed") {
    return createAllowedAnswer(reply.limit, false, cached);
  }
  const waitMs = Math.max(0, reply.windowEndsAt - now);
  return createExceededAnswer(
    meter,
    reply.quota,
    reply.used,
    reply.window,
    reply.windowEndsAt,
    waitMs,
    cached,
  );
}

interface CachedEntry {
  readonly untilMs: number;
  readonly reply: CheckReply;
  readonly headroom: number;
}

/** Bounded in-process TTL cache of quota-check replies keyed by `(client, meter)`. */
export class CheckCache {
  readonly #entries = new Map<string, CachedEntry>();

  #key(client: string, meter: string): string {
    return `${client}\0${meter}`;
  }

  get size(): number {
    return this.#entries.size;
  }

  clear(): void {
    this.#entries.clear();
  }

  store(
    client: string,
    meter: string,
    quantity: number,
    reply: CheckReply,
    ttlMs: number,
    now: Instant,
  ): void {
    if (ttlMs <= 0) return;

    let untilMs = now + ttlMs;
    if (reply.kind === "exceeded" && reply.windowEndsAt < untilMs) {
      untilMs = reply.windowEndsAt;
    }
    if (untilMs <= now) {
      return;
    }

    const headroom =
      reply.kind === "allowed" && reply.limit !== undefined
        ? reply.limit.remaining + quantity
        : 0;

    if (this.#entries.size >= MAX_CACHE_ENTRIES) {
      for (const [k, v] of this.#entries.entries()) {
        if (v.untilMs <= now) {
          this.#entries.delete(k);
        }
      }
      if (this.#entries.size >= MAX_CACHE_ENTRIES) {
        this.#entries.clear();
      }
    }

    this.#entries.set(this.#key(client, meter), {
      untilMs,
      reply,
      headroom,
    });
  }

  lookup(
    client: string,
    meter: string,
    quantity: number,
    ttlMs: number,
    now: Instant,
  ): CheckAnswer | undefined {
    if (ttlMs <= 0) return undefined;

    const k = this.#key(client, meter);
    const entry = this.#entries.get(k);
    if (entry === undefined) return undefined;

    if (entry.untilMs <= now) {
      this.#entries.delete(k);
      return undefined;
    }

    const reply = entry.reply;
    if (reply.kind === "exceeded") {
      if (reply.used > reply.quota - quantity) {
        return createExceededAnswer(
          meter,
          reply.quota,
          reply.used,
          reply.window,
          reply.windowEndsAt,
          Math.max(0, reply.windowEndsAt - now),
          true,
        );
      }
      return undefined;
    }

    if (reply.limit === undefined) {
      return createAllowedAnswer(undefined, false, true);
    }

    if (quantity <= entry.headroom) {
      return createAllowedAnswer(
        {
          remaining: entry.headroom - quantity,
          window: reply.limit.window,
          windowEndsAt: reply.limit.windowEndsAt,
        },
        false,
        true,
      );
    }

    return undefined;
  }
}
