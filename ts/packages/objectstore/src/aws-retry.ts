import { err, ok, type Result } from "@seroni/core";

/** What went wrong with one attempt of a call to AWS. */
export interface AwsFailure {
  readonly message: string;
  /** The HTTP status; missing when no answer came. */
  readonly status?: number;
  /** AWS's error code, or the runtime's for a request that got no answer (`ECONNREFUSED`). */
  readonly code?: string;
  /** The `x-amz-retry-after` header. */
  readonly retryAfter?: string;
  /** Says whether to retry whatever the status and code are. */
  readonly retry?: boolean;
  readonly cause?: unknown;
}

const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504]);

const RETRYABLE_CODES: ReadonlySet<string> = new Set(["RequestTimeout", "RequestTimeoutException"]);

const THROTTLE_CODES: ReadonlySet<string> = new Set([
  "Throttling",
  "ThrottlingException",
  "ThrottledException",
  "RequestThrottledException",
  "TooManyRequestsException",
  "ProvisionedThroughputExceededException",
  "TransactionInProgressException",
  "RequestLimitExceeded",
  "BandwidthLimitExceeded",
  "LimitExceededException",
  "RequestThrottled",
  "SlowDown",
  "PriorRequestNotComplete",
  "EC2ThrottledException",
]);

const DEFAULT_MAX_ATTEMPTS = 3;
const RETRY_TOKENS = 500;
const RETRY_COST = 14;
const THROTTLE_RETRY_COST = 5;

function isThrottle(f: AwsFailure): boolean {
  return f.status === 429 || (f.code !== undefined && THROTTLE_CODES.has(f.code));
}

function isRetryable(f: AwsFailure): boolean {
  if (f.retry !== undefined) return f.retry;
  if (f.status === undefined) return f.code !== "ENOTFOUND"; // no such host
  if (RETRYABLE_STATUSES.has(f.status)) return true;
  return f.code !== undefined && (RETRYABLE_CODES.has(f.code) || THROTTLE_CODES.has(f.code));
}

export interface AwsRetryOptions {
  /** Attempts in all, the first included (default 3); below 1 is the default, as in the SDK. */
  readonly maxAttempts?: number;
  /** The longest backoff in ms (default 20 s). */
  readonly maxBackoffMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** 0 to 1: the share of the backoff that is waited. */
  readonly random?: () => number;
}

/**
 * The standard retry mode of the AWS SDK for Go v2 (v1.48), which Go's store uses: up to three
 * attempts; a random wait below 50 ms, doubling, or 1 s, doubling, when AWS asked to slow down,
 * and never over 20 s; `x-amz-retry-after` can lengthen it by at most 5 s. The retries of all
 * calls draw on 500 tokens, so when everything fails the retries stop and the calls go on.
 */
export class AwsRetryer {
  readonly #maxAttempts: number;
  readonly #maxBackoffMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #random: () => number;
  #tokens = RETRY_TOKENS;

  constructor(opts: AwsRetryOptions = {}) {
    const max = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.#maxAttempts = max < 1 ? DEFAULT_MAX_ATTEMPTS : max;
    this.#maxBackoffMs = opts.maxBackoffMs ?? 20_000;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#random = opts.random ?? Math.random;
  }

  async run<T>(
    attempt: (number: number) => Promise<Result<T, AwsFailure>>,
  ): Promise<Result<T, AwsFailure>> {
    let spent = 0;
    for (let n = 1; ; n++) {
      const res = await attempt(n);
      if (res.ok) {
        this.#tokens = Math.min(RETRY_TOKENS, this.#tokens + (n === 1 ? 1 : spent));
        return ok(res.value);
      }
      const failure = res.error;
      if (!isRetryable(failure) || n >= this.#maxAttempts) return err(failure);
      const throttled = isThrottle(failure);
      spent = throttled ? THROTTLE_RETRY_COST : RETRY_COST;
      if (this.#tokens < spent) return err(failure);
      this.#tokens -= spent;
      const bound = Math.min((throttled ? 1000 : 50) * 2 ** (n - 1), this.#maxBackoffMs);
      await this.#sleep(atLeastRetryAfter(this.#random() * bound, failure.retryAfter));
    }
  }
}

function atLeastRetryAfter(backoffMs: number, header: string | undefined): number {
  if (header === undefined || !/^\d+$/.test(header)) return backoffMs;
  return Math.min(Math.max(Number(header), backoffMs), backoffMs + 5000);
}

/** The failure of a request that got no answer. */
export function networkFailure(thrown: unknown): AwsFailure {
  const e = thrown as { message?: unknown; code?: unknown; cause?: { code?: unknown; message?: unknown } };
  const code = e?.cause?.code ?? e?.code;
  const message = typeof e?.message === "string" ? e.message : String(thrown);
  return {
    message: typeof code === "string" && !message.includes(code) ? `${message} (${code})` : message,
    ...(typeof code === "string" ? { code } : {}),
    cause: thrown,
  };
}
