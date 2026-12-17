import {
  ApplicationCode,
  CausationId,
  ClientId,
  CorrelationId,
  ExecutionId,
  Ids,
  LockKey,
  PrincipalId,
  createContext,
  err,
  formatRfc3339,
  noopLogger,
  ok,
  activeSpan,
  parseRfc3339,
  serviceError,
  spanErrorType,
  systemClock,
  trustVerifiedCaller,
  withActiveSpan,
  type ActiveSpan,
  type Clock,
  type Context,
  type Logger,
  type Principal,
  type Result,
} from "@seroni/core";
import type { Db, DbError, Tx } from "@seroni/db";
import type { Lease, LockStore } from "@seroni/locks";
import { json, problem, route, type Route } from "@seroni/http";
import { parseJsonNoDuplicateKeys } from "./json-strict.ts";
import { runDispatchOnce, type OnceResult } from "./migrations.ts";
import {
  HEADER_LEGACY_CLIENT,
  HEADER_LOGRES_CLIENT,
  gateFailureToServiceError,
  isVerifiedDelivery,
  resolveDualHeader,
  resolveSingleHeader,
  verifyReceiverGate,
  type HeaderEntry,
  type ReceiverGateConfig,
} from "./signature.ts";

const JOB_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const EVENT_TYPE_RE = /^[A-Za-z0-9._:-]{1,255}$/;
const CLIENT_PART_RE = /^[A-Za-z0-9._-]{1,100}$/;
const ENDPOINT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SCHEDULED_JOB_CODE_RE = /^[A-Za-z0-9._:-]{1,186}$/;
const CORRELATION_PRINTABLE_RE = /^[\x21-\x7e]{1,200}$/;
const PATTERN_RE = /^(\*|[A-Za-z0-9._:-]+(\*?)?)$/;

const DEFAULT_DEFER_MS = 30_000;
const MAX_REJECT_REASON_LEN = 500;
const MAX_JOB_RESULT_JSON_CHARS = 10_000;
const DEFAULT_DISPATCH_TIMEOUT_MS = 30_000;
const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_JOB_LOCK_LEASE_MS = 10 * 60_000;
const DEFAULT_COMPLETION_RETRY_DELAY_MS = 1_000;

export const PLATFORM_CLIENT = ClientId.PLATFORM;

// ---------------------------------------------------------------------------
// Dispatch types
// ---------------------------------------------------------------------------

export interface DispatchClientRef {
  readonly id: string;
  readonly code: string;
}

export interface ContextDataEntry {
  readonly key: string;
  readonly value: string;
}

export interface DispatchDelivery {
  readonly jobId: string;
  readonly eventType: string;
  readonly attemptNumber: number | null;
  readonly dataOnly: boolean;
  readonly source: string | null;
  readonly subject: string | null;
  readonly messageGroup: string | null;
  readonly data: unknown;
  readonly client: DispatchClientRef | null;
  readonly contextData: readonly ContextDataEntry[];
  readonly rawBody: string;
  readonly rawBodyBytes: Uint8Array;
  contextValue(key: string): string | undefined;
  once<T>(db: Db, handlerName: string, work: (tx: Tx) => Promise<T>): Promise<Result<OnceResult<T>, DbError>>;
}

export type DispatchResult =
  | { readonly kind: "ack" }
  | { readonly kind: "defer"; readonly delayMs?: number }
  | { readonly kind: "reject"; readonly reason: string };

export const DispatchResults = {
  ack(): DispatchResult {
    return { kind: "ack" };
  },
  defer(delayMs?: number): DispatchResult {
    return delayMs !== undefined ? { kind: "defer", delayMs } : { kind: "defer" };
  },
  reject(reason: string): DispatchResult {
    return { kind: "reject", reason };
  },
} as const;

export type DispatchHandler = (
  ctx: Context,
  delivery: DispatchDelivery,
  signal: AbortSignal,
) => Promise<DispatchResult | null | undefined> | DispatchResult | null | undefined;

// ---------------------------------------------------------------------------
// Scheduled Job types
// ---------------------------------------------------------------------------

export interface ScheduledJobFiring {
  readonly jobId: string;
  readonly jobCode: string;
  readonly instanceId: string;
  readonly scheduledFor: string | null;
  readonly firedAt: string;
  readonly triggerKind: "CRON" | "MANUAL";
  readonly payload: unknown;
  readonly tracksCompletion: boolean;
  readonly timeoutSeconds: number | null;
  readonly concurrent: boolean;
  readonly fencingToken: bigint | null;
  readonly correlationId: string;
}

export type ScheduledJobResult =
  | { readonly status: "SUCCESS"; readonly result?: unknown }
  | { readonly status: "FAILURE"; readonly error: string };

export const JobResults = {
  success(result?: unknown): ScheduledJobResult {
    return result !== undefined ? { status: "SUCCESS", result } : { status: "SUCCESS" };
  },
  failure(error: string): ScheduledJobResult {
    return { status: "FAILURE", error };
  },
} as const;

export interface ScheduledJobHandlerOptions {
  readonly alwaysConcurrent?: boolean;
}

export type ScheduledJobHandler = (
  ctx: Context,
  firing: ScheduledJobFiring,
  signal: AbortSignal,
) => Promise<ScheduledJobResult | null | undefined> | ScheduledJobResult | null | undefined;

// ---------------------------------------------------------------------------
// Service Principal resolution & Completion Reporter ports
// ---------------------------------------------------------------------------

export type ServiceTokenProvider = () => Promise<Result<string, string>>;

export interface ScheduledJobCompletionReporter {
  complete(
    instanceId: string,
    payload: { readonly status: "SUCCESS" | "FAILURE"; readonly result?: unknown },
  ): Promise<Result<void, string>>;
}

export interface ReceiversOptions {
  readonly application: string;
  readonly prefix?: string;
  readonly subscriptionTargetBaseUrl?: string;
  /** What a delivery to either receiver must prove. */
  readonly gate: ReceiverGateConfig;
  /** Replaces `gate` for the dispatch receiver (its deliveries may be signed by another service account). */
  readonly dispatchGate?: ReceiverGateConfig;
  /** Replaces `gate` for the scheduled-job receiver. */
  readonly scheduledJobsGate?: ReceiverGateConfig;
  readonly tokenProvider?: ServiceTokenProvider;
  /** Optional pre-resolved service principal (convenience for tests/standalone). */
  readonly servicePrincipal?: Principal;
  readonly lockStore?: LockStore;
  readonly completionReporter?: ScheduledJobCompletionReporter;
  readonly dispatchTimeoutMs?: number;
  readonly jobTimeoutMs?: number;
  readonly jobLockLeaseMs?: number;
  readonly completionRetryDelayMs?: number;
  readonly clock?: Clock;
  readonly ids?: Ids;
  readonly logger?: Logger;
  readonly ready?: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim();
  if (!trimmed.startsWith("/") || (trimmed.length > 1 && trimmed.endsWith("/"))) {
    throw new Error(`Invalid receivers prefix '${prefix}' (must start with '/' and have no trailing '/')`);
  }
  return trimmed;
}

function cleanRejectReason(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length && out.length < MAX_REJECT_REASON_LEN; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      out += " ";
    } else {
      out += raw[i]!;
    }
  }
  return out;
}

function formatDurationCompact(ms: number): string {
  if (ms % 1000 === 0) {
    return `${ms / 1000}s`;
  }
  return `${ms}ms`;
}

function validatePattern(pattern: string): void {
  if (!pattern || pattern.length > 255) {
    throw new Error(`Invalid dispatch pattern '${pattern}'`);
  }
  if (pattern === "*") return;
  if (pattern.endsWith(":*")) {
    const prefix = pattern.slice(0, -2);
    if (!prefix || !EVENT_TYPE_RE.test(prefix)) {
      throw new Error(`Invalid dispatch pattern '${pattern}'`);
    }
    return;
  }
  if (!EVENT_TYPE_RE.test(pattern) || !PATTERN_RE.test(pattern)) {
    throw new Error(`Invalid dispatch pattern '${pattern}'`);
  }
}

function matchPattern(
  handlers: ReadonlyMap<string, DispatchHandler>,
  eventType: string,
): { readonly pattern: string; readonly handler: DispatchHandler } | null {
  const exact = handlers.get(eventType);
  if (exact) return { pattern: eventType, handler: exact };

  let bestPrefixLen = -1;
  let bestPattern: string | null = null;
  let bestHandler: DispatchHandler | null = null;

  for (const [pat, h] of handlers.entries()) {
    if (pat === "*") continue;
    if (pat.endsWith(":*")) {
      const prefixWithColon = pat.slice(0, -1); // includes trailing ":"
      if (eventType.startsWith(prefixWithColon) && eventType.length > prefixWithColon.length) {
        if (prefixWithColon.length > bestPrefixLen) {
          bestPrefixLen = prefixWithColon.length;
          bestPattern = pat;
          bestHandler = h;
        }
      }
    }
  }

  if (bestPattern && bestHandler) {
    return { pattern: bestPattern, handler: bestHandler };
  }

  const star = handlers.get("*");
  if (star) return { pattern: "*", handler: star };
  return null;
}

function decodeServicePrincipalFromJwt(token: string): Principal | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const jsonStr = Buffer.from(padded, "base64").toString("utf8");
    const claims = JSON.parse(jsonStr) as Record<string, unknown>;
    if (claims["type"] !== "SERVICE") return null;
    const sub = claims["sub"];
    if (typeof sub !== "string" || sub.trim().length === 0) return null;
    const parsedSub = PrincipalId.parse(sub);
    if (!parsedSub.ok) return null;
    return Object.freeze({
      id: parsedSub.value,
      kind: "service",
      permissions: Object.freeze([]),
    });
  } catch {
    return null;
  }
}

function collectHeaderMap(headers: Headers | readonly HeaderEntry[]): {
  readonly map: Map<string, string[]>;
  readonly fromWhatwg: boolean;
} {
  const map = new Map<string, string[]>();
  const fromWhatwg = !Array.isArray(headers);
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      const lower = k.toLowerCase();
      const list = map.get(lower);
      if (list) list.push(v);
      else map.set(lower, [v]);
    }
  } else {
    (headers as Headers).forEach((v, k) => {
      const lower = k.toLowerCase();
      const list = map.get(lower);
      if (list) list.push(v);
      else map.set(lower, [v]);
    });
  }
  return { map, fromWhatwg };
}

function formatNormalizedUtcIso(epochMs: number): string {
  const base = formatRfc3339(epochMs as ReturnType<Clock["now"]>);
  // Trim trailing .000Z -> Z to match RFC 3339 conformance expectations, keep non-zero ms (e.g. .250Z)
  return base.endsWith(".000Z") ? `${base.slice(0, -5)}Z` : base;
}

/** The first outcome of a run goes on the job's span: a failure is an error, a skip because another run holds the lock is an outcome. */
function recordJobOutcome(
  span: ActiveSpan | undefined,
  payload: { readonly status: "SUCCESS" | "FAILURE"; readonly result?: unknown },
): void {
  if (span === undefined) return;
  if (payload.status === "SUCCESS") {
    span.setAttributes({ "fw.job.outcome": "success" });
    return;
  }
  const r = payload.result;
  if (typeof r === "object" && r !== null && (r as { skipped?: unknown }).skipped === true) {
    span.setAttributes({ "fw.job.outcome": "skipped" });
    return;
  }
  span.setAttributes({ "fw.job.outcome": "failure" });
  span.markFailed("the job failed", "JobFailure");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Receivers
// ---------------------------------------------------------------------------

export class Receivers {
  readonly application: ApplicationCode;
  readonly prefix: string;
  readonly #subscriptionTargetBaseUrl: string | undefined;
  readonly #dispatchGate: ReceiverGateConfig;
  readonly #jobsGate: ReceiverGateConfig;
  readonly #tokenProvider: ServiceTokenProvider | undefined;
  readonly #staticPrincipal: Principal | undefined;
  readonly #lockStore: LockStore | undefined;
  readonly #completionReporter: ScheduledJobCompletionReporter | undefined;
  readonly #dispatchTimeoutMs: number;
  readonly #jobTimeoutMs: number;
  readonly #jobLockLeaseMs: number;
  readonly #completionRetryDelayMs: number;
  readonly #clock: Clock;
  readonly #ids: Ids;
  readonly #logger: Logger;

  #ready: boolean;
  readonly #defaultDispatchHandlers = new Map<string, DispatchHandler>();
  readonly #namedDispatchHandlers = new Map<string, Map<string, DispatchHandler>>();
  readonly #scheduledJobHandlers = new Map<
    string,
    { readonly handler: ScheduledJobHandler; readonly alwaysConcurrent: boolean }
  >();
  readonly #backgroundTasks = new Set<Promise<void>>();

  constructor(opts: ReceiversOptions) {
    this.application = ApplicationCode.of(opts.application);
    this.prefix = normalizePrefix(opts.prefix ?? "/fc");
    this.#subscriptionTargetBaseUrl = opts.subscriptionTargetBaseUrl?.replace(/\/+$/, "");
    this.#dispatchGate = opts.dispatchGate ?? opts.gate;
    this.#jobsGate = opts.scheduledJobsGate ?? opts.gate;
    this.#tokenProvider = opts.tokenProvider;
    this.#staticPrincipal = opts.servicePrincipal;
    this.#lockStore = opts.lockStore;
    this.#completionReporter = opts.completionReporter;
    this.#dispatchTimeoutMs = opts.dispatchTimeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS;
    this.#jobTimeoutMs = opts.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
    this.#jobLockLeaseMs = opts.jobLockLeaseMs ?? DEFAULT_JOB_LOCK_LEASE_MS;
    this.#completionRetryDelayMs = opts.completionRetryDelayMs ?? DEFAULT_COMPLETION_RETRY_DELAY_MS;
    this.#clock = opts.clock ?? systemClock();
    this.#ids = opts.ids ?? new Ids(this.#clock);
    this.#logger = opts.logger ?? noopLogger();
    this.#ready = opts.ready ?? true;
  }

  setReady(ready: boolean): void {
    this.#ready = ready;
  }

  onDispatch(pattern: string, handler: DispatchHandler): this {
    validatePattern(pattern);
    if (this.#defaultDispatchHandlers.has(pattern)) {
      throw new Error(`Duplicate dispatch handler pattern '${pattern}'`);
    }
    this.#defaultDispatchHandlers.set(pattern, handler);
    return this;
  }

  onDispatchNamed(endpoint: string, pattern: string, handler: DispatchHandler): this {
    if (!ENDPOINT_NAME_RE.test(endpoint)) {
      throw new Error(`Invalid dispatch endpoint name '${endpoint}'`);
    }
    validatePattern(pattern);
    let map = this.#namedDispatchHandlers.get(endpoint);
    if (!map) {
      map = new Map();
      this.#namedDispatchHandlers.set(endpoint, map);
    }
    if (map.has(pattern)) {
      throw new Error(`Duplicate dispatch handler pattern '${pattern}' on endpoint '${endpoint}'`);
    }
    map.set(pattern, handler);
    return this;
  }

  onScheduledJob(
    jobCode: string,
    handler: ScheduledJobHandler,
    opts?: ScheduledJobHandlerOptions,
  ): this {
    if (!SCHEDULED_JOB_CODE_RE.test(jobCode)) {
      throw new Error(`Invalid scheduled job code '${jobCode}'`);
    }
    if (this.#scheduledJobHandlers.has(jobCode)) {
      throw new Error(`Duplicate scheduled job handler '${jobCode}'`);
    }
    this.#scheduledJobHandlers.set(jobCode, {
      handler,
      alwaysConcurrent: opts?.alwaysConcurrent === true,
    });
    return this;
  }

  hasScheduledJobHandlers(): boolean {
    return this.#scheduledJobHandlers.size > 0;
  }

  /** The registered dispatch patterns; one of a named endpoint is `{endpoint}/{pattern}`. */
  dispatchPatterns(): readonly string[] {
    return [
      ...this.#defaultDispatchHandlers.keys(),
      ...[...this.#namedDispatchHandlers].flatMap(([e, table]) => [...table.keys()].map((p) => `${e}/${p}`)),
    ];
  }

  scheduledJobCodes(): readonly string[] {
    return [...this.#scheduledJobHandlers.keys()];
  }

  /** The jobs that may need the overlap lock: all but those registered `alwaysConcurrent`. */
  exclusiveJobCodes(): readonly string[] {
    return [...this.#scheduledJobHandlers].filter(([, r]) => !r.alwaysConcurrent).map(([code]) => code);
  }

  /**
   * Computes the absolute dispatch target URL for the default or a named endpoint
   * per `docs/contracts/flowcatalyst.md` §4 ("dispatchTarget").
   */
  dispatchTarget(endpoint?: string): string {
    if (!this.#subscriptionTargetBaseUrl) {
      throw new Error(
        "flowcatalyst.subscription-target-base-url must be set to compute a dispatch target URL",
      );
    }
    if (endpoint === undefined || endpoint === "") {
      return `${this.#subscriptionTargetBaseUrl}${this.prefix}/dispatch`;
    }
    if (!ENDPOINT_NAME_RE.test(endpoint)) {
      throw new Error(`Invalid dispatch endpoint name '${endpoint}'`);
    }
    return `${this.#subscriptionTargetBaseUrl}${this.prefix}/dispatch/${endpoint}`;
  }

  /**
   * Waits for all in-flight asynchronous scheduled-job tasks to settle (for graceful shutdown / tests).
   */
  async drainBackground(): Promise<void> {
    while (this.#backgroundTasks.size > 0) {
      await Promise.allSettled([...this.#backgroundTasks]);
    }
  }

  async #resolveServicePrincipal(): Promise<Principal | null> {
    if (this.#staticPrincipal) {
      return this.#staticPrincipal.kind === "service" ? this.#staticPrincipal : null;
    }
    if (!this.#tokenProvider) return null;
    const tokRes = await this.#tokenProvider();
    if (!tokRes.ok) return null;
    return decodeServicePrincipalFromJwt(tokRes.value);
  }

  #resolveCorrelation(raw: string | null | undefined): CorrelationId {
    if (raw && CORRELATION_PRINTABLE_RE.test(raw)) {
      const parsed = CorrelationId.parse(raw);
      if (parsed.ok) return parsed.value;
    }
    return CorrelationId.of(this.#ids.next("cor"));
  }

  /**
   * Direct dispatch handler entrypoint (also used by mounted HTTP routes and conformance tests
   * that supply exact ordered header tuples).
   */
  async handleDispatch(
    headers: Headers | readonly HeaderEntry[],
    bodyBytes: Uint8Array,
    endpoint?: string,
  ): Promise<Response> {
    const table = endpoint
      ? this.#namedDispatchHandlers.get(endpoint)
      : this.#defaultDispatchHandlers;

    // 1. No handlers at all -> 404 before any signature work
    if (!table || table.size === 0) {
      return problem(serviceError(404, "NOT_FOUND", "no route for this path"));
    }

    // 2. Not ready -> 503
    if (!this.#ready) {
      return problem(serviceError(503, "UNAVAILABLE", "the receivers are not ready"));
    }

    // 3. Signature + optional Bearer gate
    const gateRes = verifyReceiverGate(
      { ...this.#dispatchGate, clock: this.#dispatchGate.clock ?? this.#clock },
      headers,
      bodyBytes,
    );
    if (!gateRes.ok) {
      this.#logger.warn("receiver authentication refused", { reason: gateRes.error.reason });
      return problem(gateFailureToServiceError(gateRes.error));
    }
    // a delivery whose signature (or bearer) passed may keep the trace its caller kept
    if (isVerifiedDelivery(this.#dispatchGate, headers)) trustVerifiedCaller();

    // 4. Required dispatch headers + optional dual client header
    const { map, fromWhatwg } = collectHeaderMap(headers);
    const jobIdHdr = resolveSingleHeader(map, "x-dispatch-job-id", fromWhatwg);
    if (jobIdHdr.kind !== "present" || !JOB_ID_RE.test(jobIdHdr.value)) {
      return problem(serviceError(400, "VALIDATION", "invalid or missing X-Dispatch-Job-Id header"));
    }
    const eventTypeHdr = resolveSingleHeader(map, "x-event-type", fromWhatwg);
    if (eventTypeHdr.kind !== "present" || !EVENT_TYPE_RE.test(eventTypeHdr.value)) {
      return problem(serviceError(400, "VALIDATION", "invalid or missing X-Event-Type header"));
    }

    const clientHdr = resolveDualHeader(map, HEADER_LOGRES_CLIENT, HEADER_LEGACY_CLIENT, fromWhatwg);
    if (clientHdr.kind === "duplicate") {
      return problem(serviceError(400, "VALIDATION", "duplicate client header"));
    }

    let headerClient: DispatchClientRef | null = null;
    if (clientHdr.kind === "present") {
      const colonIdx = clientHdr.value.indexOf(":");
      if (colonIdx <= 0 || clientHdr.value.indexOf(":", colonIdx + 1) >= 0) {
        return problem(serviceError(400, "VALIDATION", "malformed client header"));
      }
      const cid = clientHdr.value.slice(0, colonIdx);
      const ccode = clientHdr.value.slice(colonIdx + 1);
      if (!CLIENT_PART_RE.test(cid) || !CLIENT_PART_RE.test(ccode)) {
        return problem(serviceError(400, "VALIDATION", "malformed client header parts"));
      }
      headerClient = { id: cid, code: ccode };
    }

    const jobId = jobIdHdr.value;
    const eventType = eventTypeHdr.value;
    const rawBody = new TextDecoder("utf-8").decode(bodyBytes);

    // 5. Parse envelope vs data-only
    let dataOnly = true;
    let attemptNumber: number | null = null;
    let source: string | null = null;
    let subject: string | null = null;
    let messageGroup: string | null = null;
    let envelopeCorrelation: string | null = null;
    let data: unknown = null;
    let contextData: ContextDataEntry[] = [];

    // Peek with standard JSON.parse to detect envelope vs data-only
    let looseParsed: unknown = undefined;
    let isJson = false;
    if (rawBody.length > 0) {
      try {
        looseParsed = JSON.parse(rawBody);
        isJson = true;
      } catch {
        isJson = false;
      }
    }

    const looksLikeEnvelope =
      isJson &&
      looseParsed !== null &&
      typeof looseParsed === "object" &&
      !Array.isArray(looseParsed) &&
      (looseParsed as Record<string, unknown>)["id"] === jobId &&
      (looseParsed as Record<string, unknown>)["type"] === eventType;

    if (looksLikeEnvelope) {
      dataOnly = false;
      const strictRes = parseJsonNoDuplicateKeys(rawBody);
      if (!strictRes.ok || typeof strictRes.value !== "object" || strictRes.value === null) {
        return problem(serviceError(400, "VALIDATION", "malformed dispatch envelope"));
      }
      const env = strictRes.value as Record<string, unknown>;

      // attemptNumber must be a positive integer
      const att = env["attemptNumber"];
      if (typeof att !== "number" || !Number.isInteger(att) || att < 1) {
        return problem(serviceError(400, "VALIDATION", "attemptNumber must be a positive integer"));
      }
      attemptNumber = att;

      const optStr = (field: string): Result<string | null, string> => {
        const v = env[field];
        if (v === undefined || v === null) return ok(null);
        if (typeof v !== "string") return err(`${field} must be a string`);
        return ok(v);
      };

      const srcRes = optStr("source");
      const subRes = optStr("subject");
      const mgRes = optStr("messageGroup");
      const corrRes = optStr("correlationId");
      const cidRes = optStr("clientId");
      const ccodeRes = optStr("clientCode");
      if (!srcRes.ok || !subRes.ok || !mgRes.ok || !corrRes.ok || !cidRes.ok || !ccodeRes.ok) {
        return problem(serviceError(400, "VALIDATION", "invalid optional envelope field"));
      }
      source = srcRes.value;
      subject = subRes.value;
      messageGroup = mgRes.value;
      envelopeCorrelation = corrRes.value;

      // Cross-check envelope clientCode vs header client code (only when BOTH are present)
      if (headerClient && ccodeRes.value && ccodeRes.value.length > 0) {
        if (headerClient.code !== ccodeRes.value) {
          return problem(
            serviceError(400, "CLIENT_MISMATCH", "client header does not match envelope clientCode"),
          );
        }
      }

      // contextData validation
      if (env["contextData"] !== undefined && env["contextData"] !== null) {
        const rawCd = env["contextData"];
        if (!Array.isArray(rawCd)) {
          return problem(serviceError(400, "VALIDATION", "contextData must be an array"));
        }
        const entries: ContextDataEntry[] = [];
        for (const item of rawCd) {
          if (item === null || typeof item !== "object" || Array.isArray(item)) {
            return problem(serviceError(400, "VALIDATION", "contextData entry must be an object"));
          }
          const rec = item as Record<string, unknown>;
          if (typeof rec["key"] !== "string" || typeof rec["value"] !== "string") {
            return problem(serviceError(400, "VALIDATION", "contextData entry must have string key and value"));
          }
          entries.push({ key: rec["key"], value: rec["value"] });
        }
        contextData = entries;
      }

      data = env["data"] !== undefined ? env["data"] : null;
    } else {
      dataOnly = true;
      data = isJson ? looseParsed : null;
    }

    // 6. Match handler BEFORE resolving service principal (per context.json!)
    const matched = matchPattern(table, eventType);
    if (!matched) {
      this.#logger.warn("no dispatch handler registered", { event_type: eventType, job_id: jobId });
      return problem(serviceError(422, "REJECTED", `no handler for ${eventType}`), {
        "FlowCatalyst-Outcome": "reject",
      });
    }

    // 7. Resolve service principal
    const principal = await this.#resolveServicePrincipal();
    if (!principal) {
      return problem(
        serviceError(503, "UNAVAILABLE", "the application's service principal is not available"),
      );
    }

    // 8. Build Context & DispatchDelivery
    const client = headerClient ? ClientId.of(headerClient.code) : PLATFORM_CLIENT;
    const correlation = this.#resolveCorrelation(envelopeCorrelation);
    const ctx = createContext({
      client,
      principal,
      application: this.application,
      correlation,
      causation: CausationId.of(jobId),
      execution: ExecutionId.of(jobId),
    });

    const delivery: DispatchDelivery = {
      jobId,
      eventType,
      attemptNumber,
      dataOnly,
      source,
      subject,
      messageGroup,
      data,
      client: headerClient,
      contextData,
      rawBody,
      rawBodyBytes: bodyBytes,
      contextValue(key: string): string | undefined {
        for (const entry of contextData) {
          if (entry.key === key) return entry.value;
        }
        return undefined;
      },
      once<T>(db: Db, handlerName: string, work: (tx: Tx) => Promise<T>) {
        return runDispatchOnce(db, handlerName, jobId, work);
      },
    };

    // 9. Execute handler with timeout
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<"__timeout__">((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve("__timeout__");
      }, this.#dispatchTimeoutMs);
    });

    // the handler is a CONSUMER span inside the request's (tracing contract section 6.1)
    const span = activeSpan()?.startChild(
      "CONSUMER",
      endpoint ? `dispatch ${endpoint} ${matched.pattern}` : `dispatch ${matched.pattern}`,
      {
        "fw.dispatch.job_id": jobId,
        "fw.dispatch.event_type": eventType,
        "fw.client": ctx.client,
        "fw.correlation_id": ctx.correlation,
        "fw.application": ctx.application,
        "fw.principal": ctx.principal?.id,
      },
    );
    const run = (): Promise<DispatchResult | null | undefined> =>
      Promise.resolve().then(() => matched.handler(ctx, delivery, controller.signal));

    let result: DispatchResult | null | undefined | "__timeout__";
    try {
      result = await Promise.race([
        span !== undefined ? withActiveSpan(span, run) : run(),
        timeoutPromise,
      ]);
    } catch (thrown: unknown) {
      span?.markFailed("the handler failed", spanErrorType(thrown));
      span?.end();
      if (timer !== undefined) clearTimeout(timer);
      this.#logger.error("dispatch handler threw", {
        job_id: jobId,
        correlation,
        error: thrown instanceof Error ? thrown.name : "Error",
      });
      return problem(serviceError(503, "UNAVAILABLE", "the handler failed"));
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    if (timedOut || result === "__timeout__") {
      span?.markFailed("the handler did not finish in time");
      span?.end();
      this.#logger.error("dispatch handler timed out", { job_id: jobId, correlation });
      return problem(serviceError(503, "UNAVAILABLE", "the handler did not finish in time"));
    }

    if (!result) {
      span?.markFailed("the handler failed");
      span?.end();
      this.#logger.error("dispatch handler returned null", { job_id: jobId, correlation });
      return problem(serviceError(503, "UNAVAILABLE", "the handler failed"));
    }

    span?.setAttributes({ "fw.dispatch.result": result.kind });
    span?.end();
    if (result.kind === "ack") {
      return json(200, { ack: true });
    }
    if (result.kind === "defer") {
      const ms = result.delayMs ?? DEFAULT_DEFER_MS;
      const delaySeconds = Math.max(0, Math.min(0xffffffff, Math.ceil(ms / 1000)));
      return json(200, { ack: false, delaySeconds });
    }
    // reject
    const cleaned = cleanRejectReason(result.reason);
    return problem(serviceError(422, "REJECTED", cleaned), {
      "FlowCatalyst-Outcome": "reject",
    });
  }

  /**
   * Direct scheduled-job receiver entrypoint (`POST {prefix}/scheduled-jobs`).
   */
  async handleScheduledJob(
    headers: Headers | readonly HeaderEntry[],
    bodyBytes: Uint8Array,
  ): Promise<Response> {
    if (this.#scheduledJobHandlers.size === 0) {
      return problem(serviceError(404, "NOT_FOUND", "no route for this path"));
    }
    if (!this.#ready) {
      return problem(serviceError(503, "UNAVAILABLE", "the receivers are not ready"));
    }

    // 1. Signature gate
    const gateRes = verifyReceiverGate(
      { ...this.#jobsGate, clock: this.#jobsGate.clock ?? this.#clock },
      headers,
      bodyBytes,
    );
    if (!gateRes.ok) {
      this.#logger.warn("receiver authentication refused", { reason: gateRes.error.reason });
      return problem(gateFailureToServiceError(gateRes.error));
    }
    if (isVerifiedDelivery(this.#jobsGate, headers)) trustVerifiedCaller();

    // 2. Strict JSON body with unique keys
    const rawBody = new TextDecoder("utf-8").decode(bodyBytes);
    if (rawBody.trim().length === 0) {
      return problem(serviceError(400, "VALIDATION", "empty request body"));
    }
    const parsedRes = parseJsonNoDuplicateKeys(rawBody);
    if (!parsedRes.ok || parsedRes.value === null || typeof parsedRes.value !== "object" || Array.isArray(parsedRes.value)) {
      return problem(serviceError(400, "VALIDATION", "body must be a JSON object with unique keys"));
    }
    const env = parsedRes.value as Record<string, unknown>;

    const jobId = env["jobId"];
    const jobCode = env["jobCode"];
    const instanceId = env["instanceId"];
    const firedAtRaw = env["firedAt"];
    const triggerKind = env["triggerKind"];
    const tracksCompletion = env["tracksCompletion"];

    if (typeof jobId !== "string" || !JOB_ID_RE.test(jobId)) {
      return problem(serviceError(400, "VALIDATION", "invalid jobId"));
    }
    if (typeof jobCode !== "string" || !SCHEDULED_JOB_CODE_RE.test(jobCode)) {
      return problem(serviceError(400, "VALIDATION", "invalid jobCode"));
    }
    if (typeof instanceId !== "string" || !JOB_ID_RE.test(instanceId)) {
      return problem(serviceError(400, "VALIDATION", "invalid instanceId"));
    }
    if (typeof firedAtRaw !== "string") {
      return problem(serviceError(400, "VALIDATION", "invalid firedAt"));
    }
    const firedAtParsed = parseRfc3339(firedAtRaw);
    if (!firedAtParsed.ok) {
      return problem(serviceError(400, "VALIDATION", "firedAt must be RFC 3339"));
    }
    if (triggerKind !== "CRON" && triggerKind !== "MANUAL") {
      return problem(serviceError(400, "VALIDATION", "triggerKind must be CRON or MANUAL"));
    }
    if (typeof tracksCompletion !== "boolean") {
      return problem(serviceError(400, "VALIDATION", "tracksCompletion must be a boolean"));
    }

    let scheduledFor: string | null = null;
    if (env["scheduledFor"] !== undefined && env["scheduledFor"] !== null) {
      if (typeof env["scheduledFor"] !== "string") {
        return problem(serviceError(400, "VALIDATION", "scheduledFor must be RFC 3339"));
      }
      const sfParsed = parseRfc3339(env["scheduledFor"]);
      if (!sfParsed.ok) {
        return problem(serviceError(400, "VALIDATION", "scheduledFor must be RFC 3339"));
      }
      scheduledFor = formatNormalizedUtcIso(Number(sfParsed.value));
    }

    let concurrent = false;
    if (env["concurrent"] !== undefined && env["concurrent"] !== null) {
      if (typeof env["concurrent"] !== "boolean") {
        return problem(serviceError(400, "VALIDATION", "concurrent must be a boolean"));
      }
      concurrent = env["concurrent"];
    }

    let timeoutSeconds: number | null = null;
    if (env["timeoutSeconds"] !== undefined && env["timeoutSeconds"] !== null) {
      const ts = env["timeoutSeconds"];
      if (typeof ts !== "number" || !Number.isInteger(ts) || ts < 1) {
        return problem(serviceError(400, "VALIDATION", "timeoutSeconds must be a positive integer"));
      }
      timeoutSeconds = ts;
    }

    let rawCorrelation: string | null = null;
    if (env["correlationId"] !== undefined && env["correlationId"] !== null) {
      if (typeof env["correlationId"] !== "string") {
        return problem(serviceError(400, "VALIDATION", "correlationId must be a string"));
      }
      rawCorrelation = env["correlationId"];
    }

    const payload = env["payload"] !== undefined ? env["payload"] : null;

    // 3. Look up registered job handler
    const reg = this.#scheduledJobHandlers.get(jobCode);
    if (!reg) {
      return problem(serviceError(404, "NOT_FOUND", `unknown scheduled job '${jobCode}'`));
    }

    // 4. Resolve service principal before accepting
    const principal = await this.#resolveServicePrincipal();
    if (!principal) {
      return problem(
        serviceError(503, "UNAVAILABLE", "the application's service principal is not available"),
      );
    }

    const correlation = this.#resolveCorrelation(rawCorrelation);
    const ctx = createContext({
      client: PLATFORM_CLIENT,
      principal,
      application: this.application,
      correlation,
      causation: CausationId.of(instanceId),
      execution: ExecutionId.of(instanceId),
    });

    const firingBase = {
      jobId,
      jobCode,
      instanceId,
      scheduledFor,
      firedAt: formatNormalizedUtcIso(Number(firedAtParsed.value)),
      triggerKind,
      payload,
      tracksCompletion,
      timeoutSeconds,
      concurrent,
      correlationId: correlation,
    } as const;

    // 5. Launch asynchronous execution and immediately return 202 {"ok":true}.
    // The run outlives the 202, so it is a root of its own that links to this request and is kept
    // when the request was (tracing contract section 6.1).
    const jobSpan = activeSpan()?.startLinkedRoot("CONSUMER", `job ${jobCode}`, {
      "fw.job.code": jobCode,
      "fw.job.instance_id": instanceId,
      "fw.client": ctx.client,
      "fw.correlation_id": ctx.correlation,
      "fw.application": ctx.application,
      "fw.principal": ctx.principal?.id,
    });
    const task =
      jobSpan === undefined
        ? this.#runScheduledJobAsync(ctx, reg, firingBase)
        : withActiveSpan(jobSpan, () => this.#runScheduledJobAsync(ctx, reg, firingBase)).finally(() =>
            jobSpan.end(),
          );
    this.#backgroundTasks.add(task);
    void task.finally(() => this.#backgroundTasks.delete(task));

    return json(202, { ok: true });
  }

  async #reportCompletion(
    instanceId: string,
    tracksCompletion: boolean,
    payload: { readonly status: "SUCCESS" | "FAILURE"; readonly result?: unknown },
  ): Promise<void> {
    recordJobOutcome(activeSpan(), payload);
    if (!tracksCompletion || !this.#completionReporter) return;
    // 1 initial attempt + 3 retries = 4 total attempts
    for (let attempt = 1; attempt <= 4; attempt++) {
      const res = await this.#completionReporter.complete(instanceId, payload);
      if (res.ok) return;
      if (attempt < 4) {
        await sleep(this.#completionRetryDelayMs * 2 ** (attempt - 1));
      }
    }
    this.#logger.error("scheduled job completion report failed after retries", {
      instance_id: instanceId,
    });
  }

  async #runScheduledJobAsync(
    ctx: Context,
    reg: { readonly handler: ScheduledJobHandler; readonly alwaysConcurrent: boolean },
    base: Omit<ScheduledJobFiring, "fencingToken">,
  ): Promise<void> {
    // alwaysConcurrent handler rejects exclusive firing
    if (reg.alwaysConcurrent && !base.concurrent) {
      await this.#reportCompletion(base.instanceId, base.tracksCompletion, {
        status: "FAILURE",
        result: { skipped: true, reason: "not-registered-for-exclusive-run" },
      });
      return;
    }

    let lease: Lease | null = null;
    let fencingToken: bigint | null = null;

    if (!base.concurrent) {
      if (!this.#lockStore) {
        await this.#reportCompletion(base.instanceId, base.tracksCompletion, {
          status: "FAILURE",
          result: { error: "the overlap lock could not be taken; the job did not run" },
        });
        return;
      }

      const key = LockKey.service(`scheduled-job:${base.jobCode}`);
      const acq = await this.#lockStore.tryAcquire(key, this.#jobLockLeaseMs);
      if (!acq.ok) {
        await this.#reportCompletion(base.instanceId, base.tracksCompletion, {
          status: "FAILURE",
          result: { error: "the overlap lock could not be taken; the job did not run" },
        });
        return;
      }
      if (acq.value.kind === "busy") {
        await this.#reportCompletion(base.instanceId, base.tracksCompletion, {
          status: "FAILURE",
          result: { skipped: true, reason: "lock-held" },
        });
        return;
      }
      lease = acq.value.lease;
      fencingToken = lease.fencingToken;
    }

    const firing: ScheduledJobFiring = { ...base, fencingToken };
    const timeoutMs =
      base.timeoutSeconds !== null ? base.timeoutSeconds * 1000 : this.#jobTimeoutMs;

    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<"__timeout__">((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve("__timeout__");
      }, timeoutMs);
    });

    // Periodic lease refresh while running
    let lockLost = false;
    let refreshTimer: ReturnType<typeof setInterval> | undefined;
    let resolveLockLost: (() => void) | undefined;
    const lockLostPromise = new Promise<"__lock_lost__">((resolve) => {
      resolveLockLost = () => resolve("__lock_lost__");
    });

    if (lease && this.#lockStore) {
      const store = this.#lockStore;
      const intervalMs = Math.max(50, Math.floor(this.#jobLockLeaseMs / 3));
      refreshTimer = setInterval(() => {
        if (!lease || lockLost) return;
        void store.refresh(lease, this.#jobLockLeaseMs).then((r) => {
          if (!r.ok || r.value.kind === "lost") {
            lockLost = true;
            controller.abort();
            resolveLockLost?.();
          } else {
            lease = r.value.lease;
          }
        });
      }, intervalMs);
    }

    let handlerRes: ScheduledJobResult | null | undefined | "__timeout__" | "__lock_lost__";
    let thrownError: unknown = undefined;
    let didThrow = false;

    try {
      handlerRes = await Promise.race([
        Promise.resolve().then(() => reg.handler(ctx, firing, controller.signal)),
        timeoutPromise,
        lockLostPromise,
      ]);
    } catch (e: unknown) {
      didThrow = true;
      thrownError = e;
      handlerRes = undefined;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (refreshTimer !== undefined) clearInterval(refreshTimer);
    }

    // Check if lock was lost before releasing
    if (lease && this.#lockStore) {
      if (!lockLost) {
        const stillValid = await this.#lockStore.refresh(lease, this.#jobLockLeaseMs);
        if (!stillValid.ok || stillValid.value.kind === "lost") {
          lockLost = true;
        } else {
          lease = stillValid.value.lease;
        }
      }
      await this.#lockStore.release(lease);
    }

    if (lockLost || handlerRes === "__lock_lost__") {
      await this.#reportCompletion(base.instanceId, base.tracksCompletion, {
        status: "FAILURE",
        result: { error: "the overlap lock was lost while the job ran" },
      });
      return;
    }

    if (timedOut || handlerRes === "__timeout__") {
      await this.#reportCompletion(base.instanceId, base.tracksCompletion, {
        status: "FAILURE",
        result: { error: `timed out after ${formatDurationCompact(timeoutMs)}` },
      });
      return;
    }

    if (didThrow) {
      let msg = "Error";
      if (thrownError instanceof Error) {
        msg = thrownError.message && thrownError.message.trim().length > 0
          ? thrownError.message
          : thrownError.name || "Error";
      } else if (typeof thrownError === "string" && thrownError.trim().length > 0) {
        msg = thrownError;
      }
      await this.#reportCompletion(base.instanceId, base.tracksCompletion, {
        status: "FAILURE",
        result: { error: msg },
      });
      return;
    }

    if (!handlerRes) {
      await this.#reportCompletion(base.instanceId, base.tracksCompletion, {
        status: "FAILURE",
        result: { error: "the handler returned no result" },
      });
      return;
    }

    if (handlerRes.status === "FAILURE") {
      await this.#reportCompletion(base.instanceId, base.tracksCompletion, {
        status: "FAILURE",
        result: { error: handlerRes.error },
      });
      return;
    }

    // SUCCESS
    if (handlerRes.result === undefined) {
      await this.#reportCompletion(base.instanceId, base.tracksCompletion, {
        status: "SUCCESS",
      });
      return;
    }

    let serialized: string;
    try {
      serialized = JSON.stringify(handlerRes.result);
      if (serialized === undefined) {
        throw new Error("undefined json");
      }
    } catch {
      await this.#reportCompletion(base.instanceId, base.tracksCompletion, {
        status: "SUCCESS",
        result: { unserialisable: true },
      });
      return;
    }

    if (serialized.length > MAX_JOB_RESULT_JSON_CHARS) {
      await this.#reportCompletion(base.instanceId, base.tracksCompletion, {
        status: "SUCCESS",
        result: {
          truncated: true,
          preview: serialized.slice(0, MAX_JOB_RESULT_JSON_CHARS),
        },
      });
      return;
    }

    await this.#reportCompletion(base.instanceId, base.tracksCompletion, {
      status: "SUCCESS",
      result: handlerRes.result,
    });
  }

  /**
   * Returns HTTP routes to mount on `@seroni/http` (`compileApp`).
   */
  routes(): readonly Route[] {
    const out: Route[] = [
      route({
        method: "POST",
        path: `${this.prefix}/dispatch`,
        module: "flowcatalyst",
        auth: "public",
        handler: async (req) => {
          const bytes = new Uint8Array(await req.arrayBuffer());
          return this.handleDispatch(req.headers, bytes);
        },
      }),
      route({
        method: "POST",
        path: `${this.prefix}/dispatch/:endpoint`,
        module: "flowcatalyst",
        auth: "public",
        handler: async (req, c) => {
          const bytes = new Uint8Array(await req.arrayBuffer());
          return this.handleDispatch(req.headers, bytes, c.params["endpoint"]);
        },
      }),
      route({
        method: "POST",
        path: `${this.prefix}/scheduled-jobs`,
        module: "flowcatalyst",
        auth: "public",
        handler: async (req) => {
          const bytes = new Uint8Array(await req.arrayBuffer());
          return this.handleScheduledJob(req.headers, bytes);
        },
      }),
    ];
    return out;
  }
}
