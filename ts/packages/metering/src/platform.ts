/**
 * Platform quota-check contract (`POST /api/usage/check`) and HTTP client implementation
 * (`docs/contracts/metering.md` section 5).
 */

import {
  childSpan,
  err,
  ok,
  parseRfc3339,
  type ActiveSpan,
  type Instant,
  type Result,
  type Secret,
} from "@seroni/core";
import {
  platformRefusedError,
  platformUnavailableError,
  type PlatformCheckError,
} from "./errors.ts";

/** Platform quota-check endpoint path. */
export const USAGE_CHECK_PATH = "/api/usage/check" as const;

/** Quota window in UTC (`docs/contracts/metering.md` section 5). */
export const QuotaWindow = {
  HOUR: "HOUR",
  DAY: "DAY",
  MONTH: "MONTH",
} as const;

export type QuotaWindow = (typeof QuotaWindow)[keyof typeof QuotaWindow];

function parseQuotaWindow(raw: string): QuotaWindow | undefined {
  switch (raw) {
    case "HOUR":
      return QuotaWindow.HOUR;
    case "DAY":
      return QuotaWindow.DAY;
    case "MONTH":
      return QuotaWindow.MONTH;
    default:
      return undefined;
  }
}

/** Request body sent to `POST /api/usage/check`. */
export interface CheckQuestion {
  /** Declared meter code. */
  readonly meter: string;
  /** Positive quantity about to be consumed. */
  readonly quantity: number;
  /** Client code from `Context`. */
  readonly clientCode: string;
}

/** Tightest quota window remaining after an allowed check. */
export interface RemainingLimit {
  /** Quantity remaining in `window` after this check's quantity. */
  readonly remaining: number;
  /** Tightest UTC quota window. */
  readonly window: QuotaWindow;
  /** Instant at which `window` ends (UTC). */
  readonly windowEndsAt: Instant;
}

/** Platform answer to a {@link CheckQuestion}. */
export type CheckReply =
  | {
      readonly kind: "allowed";
      /** Tightest remaining window, when a quota is set; `undefined` when unlimited. */
      readonly limit: RemainingLimit | undefined;
    }
  | {
      readonly kind: "exceeded";
      /** Configured quota limit. */
      readonly quota: number;
      /** Usage already recorded in the window. */
      readonly used: number;
      /** Exceeded UTC window (the one that ends last). */
      readonly window: QuotaWindow;
      /** Instant at which the exceeded window ends (UTC). */
      readonly windowEndsAt: Instant;
    };

/** Convenience constructors for {@link CheckReply}. */
export const CheckReply = {
  /** Allowed with no configured quota. */
  unlimited(): CheckReply {
    return { kind: "allowed", limit: undefined };
  },
  /** Allowed with a configured quota reporting remaining allowance in the tightest window. */
  allowed(remaining: number, window: QuotaWindow, windowEndsAt: Instant): CheckReply {
    return {
      kind: "allowed",
      limit: { remaining, window, windowEndsAt },
    };
  },
  /** Exceeded a configured quota. */
  exceeded(
    quota: number,
    used: number,
    window: QuotaWindow,
    windowEndsAt: Instant,
  ): CheckReply {
    return {
      kind: "exceeded",
      quota,
      used,
      window,
      windowEndsAt,
    };
  },
} as const;

/**
 * Platform integration used by `Meters` for start-up application verification and
 * advisory quota checks (`POST /api/usage/check`).
 *
 * Use {@link HttpMeteringPlatform} against a live platform endpoint, or
 * `TestMeteringPlatform` in tests.
 */
export interface MeteringPlatform {
  /** Application code registered on the platform (first segment of every declared meter). */
  application(): string;
  /** Whether the platform integration is enabled (`false` fails start-up under `platform` driver). */
  enabled(): boolean;
  /** Asks the platform (`POST /api/usage/check`) within `timeoutMs`. */
  check(
    question: CheckQuestion,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Result<CheckReply, PlatformCheckError>>;
}

function truncateChars(s: string, maxChars: number): string {
  let out = "";
  let count = 0;
  for (const ch of s) {
    if (count >= maxChars) break;
    out += ch;
    count += 1;
  }
  return out;
}

/** Parses the JSON response body of `POST /api/usage/check`. */
export function parseCheckReply(raw: string | Uint8Array): Result<CheckReply, PlatformCheckError> {
  const text = typeof raw === "string" ? raw : new TextDecoder("utf-8", { ignoreBOM: true }).decode(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return err(
      platformUnavailableError(`the platform's answer to the usage check cannot be read: ${msg}`),
    );
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return err(
      platformUnavailableError("the platform's answer to the usage check is not a JSON object"),
    );
  }

  const obj = parsed as Record<string, unknown>;
  const outcome = obj["outcome"];
  if (typeof outcome !== "string") {
    return err(
      platformUnavailableError("the platform's answer to the usage check is missing outcome"),
    );
  }

  const rawWindowEndsAt = obj["windowEndsAt"];
  let endsAt: Instant | undefined;
  if (rawWindowEndsAt !== undefined && rawWindowEndsAt !== null && rawWindowEndsAt !== "") {
    if (typeof rawWindowEndsAt !== "string") {
      return err(
        platformUnavailableError(
          "the platform's answer to the usage check has a malformed windowEndsAt",
        ),
      );
    }
    const inst = parseRfc3339(rawWindowEndsAt);
    if (!inst.ok) {
      return err(
        platformUnavailableError(
          `the platform's answer to the usage check has a malformed windowEndsAt: ${inst.error}`,
        ),
      );
    }
    endsAt = inst.value;
  }

  const rawWindow = obj["window"];
  let window: QuotaWindow | undefined;
  if (rawWindow !== undefined && rawWindow !== null && rawWindow !== "") {
    if (typeof rawWindow !== "string") {
      return err(
        platformUnavailableError(
          "the platform's answer to the usage check has a malformed window",
        ),
      );
    }
    const w = parseQuotaWindow(rawWindow);
    if (w === undefined) {
      return err(
        platformUnavailableError(
          `the platform's answer to the usage check has an unknown window '${truncateChars(rawWindow, 40)}'`,
        ),
      );
    }
    window = w;
  }

  if (outcome === "ALLOWED") {
    const remaining = obj["remaining"];
    if (remaining === undefined || remaining === null) {
      return ok(CheckReply.unlimited());
    }
    if (typeof remaining !== "number" || !Number.isInteger(remaining)) {
      return err(
        platformUnavailableError(
          "the platform's answer to the usage check has a non-integer remaining value",
        ),
      );
    }
    if (window === undefined || endsAt === undefined) {
      return err(
        platformUnavailableError("the platform's answer to the usage check names no window"),
      );
    }
    return ok(CheckReply.allowed(remaining, window, endsAt));
  }

  if (outcome === "EXCEEDED") {
    if (window === undefined || endsAt === undefined) {
      return err(
        platformUnavailableError("the platform's answer to the usage check names no window"),
      );
    }
    const rawQuota = obj["quota"] ?? 0;
    const rawUsed = obj["used"] ?? 0;
    if (
      typeof rawQuota !== "number" ||
      !Number.isInteger(rawQuota) ||
      typeof rawUsed !== "number" ||
      !Number.isInteger(rawUsed)
    ) {
      return err(
        platformUnavailableError(
          "the platform's answer to the usage check has non-integer quota or used",
        ),
      );
    }
    return ok(CheckReply.exceeded(rawQuota, rawUsed, window, endsAt));
  }

  return err(
    platformUnavailableError(
      `the platform's answer to the usage check has the unknown outcome '${truncateChars(outcome, 40)}'`,
    ),
  );
}

export interface HttpMeteringPlatformOptions {
  readonly application: string;
  readonly baseUrl: string;
  readonly bearerToken?: Secret;
  readonly enabled?: boolean;
  readonly fetch?: typeof globalThis.fetch;
}

const MAX_ANSWER_BYTES = 16 * 1024 * 1024;

/** The body as it was sent: `Response.text()` has no limit and drops a byte order mark. */
async function answerText(resp: Response): Promise<string> {
  if (resp.body === null) return "";
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new TextDecoder("utf-8", { ignoreBOM: true }).decode(Buffer.concat(chunks));
    total += value.byteLength;
    if (total > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error("the platform's answer is too long");
    }
    chunks.push(value);
  }
}

function callHeaders(span: ActiveSpan | undefined): Record<string, string> {
  const carrier = span?.carrier("call");
  if (carrier === undefined) return {};
  return {
    traceparent: carrier.traceparent,
    ...(carrier.tracestate !== "" ? { tracestate: carrier.tracestate } : {}),
  };
}

/** HTTP implementation of {@link MeteringPlatform} calling `POST {baseUrl}/api/usage/check`. */
export class HttpMeteringPlatform implements MeteringPlatform {
  readonly #application: string;
  readonly #baseUrl: string;
  readonly #bearerToken: Secret | undefined;
  readonly #enabled: boolean;
  readonly #fetch: typeof globalThis.fetch;

  constructor(opts: HttpMeteringPlatformOptions) {
    this.#application = opts.application;
    this.#baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.#bearerToken = opts.bearerToken;
    this.#enabled = opts.enabled ?? true;
    this.#fetch = opts.fetch ?? globalThis.fetch;
  }

  /**
   * Creates a disabled HTTP metering platform placeholder (causes `platform` driver to refuse
   * start-up unless `metering.driver=log`).
   */
  static disabled(application: string): HttpMeteringPlatform {
    return new HttpMeteringPlatform({
      application,
      baseUrl: "",
      enabled: false,
    });
  }

  application(): string {
    return this.#application;
  }

  enabled(): boolean {
    return this.#enabled;
  }

  async check(
    question: CheckQuestion,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Result<CheckReply, PlatformCheckError>> {
    if (!this.#enabled) {
      return err(platformUnavailableError("platform metering client is disabled"));
    }
    const attrs = {
      "http.request.method": "POST",
      "server.address": URL.canParse(this.#baseUrl) ? new URL(this.#baseUrl).host : "",
      "fw.http.service": "flowcatalyst",
      "fw.http.path": USAGE_CHECK_PATH,
      "fw.http.attempt": 1,
    };
    return childSpan("CLIENT", "POST flowcatalyst", attrs, async (span) => {
      const res = await this.#ask(question, timeoutMs, signal, span);
      if (res.ok) {
        span?.setAttributes({ "http.response.status_code": 200 });
      } else if (res.error.kind === "refused") {
        span?.setAttributes({ "http.response.status_code": res.error.status });
      } else {
        span?.markFailed("the usage check was not answered");
      }
      return res;
    });
  }

  async #ask(
    question: CheckQuestion,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    span: ActiveSpan | undefined,
  ): Promise<Result<CheckReply, PlatformCheckError>> {
    const url = `${this.#baseUrl}${USAGE_CHECK_PATH}`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...callHeaders(span),
    };
    if (this.#bearerToken !== undefined) {
      headers["Authorization"] = `Bearer ${this.#bearerToken.reveal()}`;
    }

    const controller = new AbortController();
    let timedOut = false;
    const onParentAbort = (): void => {
      controller.abort();
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        return err(platformUnavailableError("quota check cancelled"));
      }
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(1, timeoutMs));

    let resp: Response;
    try {
      resp = await this.#fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          meter: question.meter,
          quantity: question.quantity,
          clientCode: question.clientCode,
        }),
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (e: unknown) {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
      if (timedOut) {
        return err(platformUnavailableError(`quota check timed out after ${timeoutMs}ms`));
      }
      const msg = e instanceof Error ? e.message : String(e);
      return err(platformUnavailableError(msg));
    }

    let bodyText: string;
    try {
      bodyText = await answerText(resp);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return err(platformUnavailableError(msg));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    }

    const status = resp.status;
    if (status === 200) {
      return parseCheckReply(bodyText);
    }

    if (status >= 400 && status < 500) {
      let code = `HTTP_${status}`;
      try {
        const errBody = JSON.parse(bodyText) as Record<string, unknown>;
        if (typeof errBody["code"] === "string" && errBody["code"].length > 0) {
          code = errBody["code"];
        } else if (typeof errBody["error"] === "string" && errBody["error"].length > 0) {
          code = errBody["error"];
        }
      } catch {
        // Keep HTTP_<status> fallback
      }
      return err(platformRefusedError(status, code));
    }

    return err(platformUnavailableError(`platform usage check returned HTTP ${status}`));
  }
}
