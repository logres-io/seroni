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
  errorFields,
  formatRfc3339,
  noopLogger,
  ok,
  activeSpan,
  parseJsonNoDuplicateKeys,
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
import type { LockStore } from "@seroni/locks";
import { json, problem, readBody, route, type Route } from "@seroni/http";
import { validateSchema } from "@seroni/schema";
import { isJobType, type JobType } from "@seroni/usecase";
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
const ENDPOINT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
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

const malformedEndpoint = (endpoint: string): string =>
  `dispatch endpoint '${endpoint.slice(0, 200)}' is malformed: use [a-z0-9][a-z0-9._-]{0,63}`;

/**
 * The Context of a receiver run (contract section 4b): the service principal acts, the delivered
 * job or scheduled-job instance is the cause and the execution, and it has no permissions.
 */
function deliveryContext(
  clientCode: string | undefined,
  principal: Principal,
  application: ApplicationCode,
  correlation: CorrelationId,
  cause: string,
): Result<Context, string> {
  const client = clientCode === undefined ? ok(PLATFORM_CLIENT) : ClientId.parse(clientCode);
  if (!client.ok) return err(client.error.message);
  const causation = CausationId.parse(cause);
  if (!causation.ok) return err(causation.error.message);
  const execution = ExecutionId.parse(cause);
  if (!execution.ok) return err(execution.error.message);
  return ok(createContext({ client: client.value, principal, application, correlation, causation: causation.value, execution: execution.value }));
}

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
  /**
   * Runs `work` once per delivered job and `handlerName`, its writes and the record of it in one transaction.
   * Work that fails is not done: an `err` rolls back and is returned, a throw rolls back and is thrown on, and
   * a redelivery runs the work again. A failure that can never succeed is the handler's to answer with
   * `DispatchResults.reject`.
   */
  once<T, E>(
    db: Db,
    handlerName: string,
    work: (tx: Tx) => Promise<Result<T, E>>,
  ): Promise<Result<OnceResult<T>, E | DbError>>;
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

/** A delivery of a declared job type: its data decoded by the job type's schema; `null` when the job carries none. */
export type JobDelivery<T> = Omit<DispatchDelivery, "data"> & { readonly data: T | null };

/** The handler of a declared job type (`Receivers.onJob`). */
export type JobHandler<T> = (
  ctx: Context,
  delivery: JobDelivery<T>,
  signal: AbortSignal,
) => Promise<DispatchResult | null | undefined> | DispatchResult | null | undefined;

/** One job type of the application, as `Receivers.jobTypes` and the module's `jobTypes` list it (write-path contract section 7b). */
export interface JobTypeEntry {
  readonly code: string;
  /** The job type's `payloadName`. */
  readonly payloadName: string;
  /** The payload's JSON Schema, from the job type's schema. */
  readonly payloadSchema: Readonly<Record<string, unknown>>;
  /** The definitions declared it (`definitions.jobTypes`); `false` when it is only received. */
  readonly declared: boolean;
  /** The dispatch endpoints that receive it, sorted, `""` for the default one; empty when it is only sent. */
  readonly endpoints: readonly string[];
}

/** What the receivers know of one job type code. */
interface KnownJobType {
  readonly type: JobType<unknown>;
  declared: boolean;
  readonly endpoints: string[];
}

function endpointList(endpoints: readonly string[]): string {
  return endpoints.map((e) => (e === "" ? "the default endpoint" : `endpoint '${e}'`)).join(", ");
}

const NOT_DECLARED = "not a declared job type: declare it with jobType or parseJobType of @seroni/usecase";

/** Asked before a dispatch handler runs (the client lifecycle's gate); set by `Receivers.gateClients`. */
export interface DeliveryGate {
  /** A delivery the gate is not asked about; `endpoint` is empty for the default one. */
  exempt(endpoint: string, eventType: string): boolean;
  /** `undefined` runs the handler, a result is the answer without running it. A throw is a 503. */
  admit(ctx: Context): Promise<DispatchResult | undefined>;
}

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

type JobCompletion = { readonly status: "SUCCESS" | "FAILURE"; readonly result?: unknown };

export interface ScheduledJobCompletionReporter {
  complete(instanceId: string, payload: JobCompletion): Promise<Result<void, string>>;
}

type JobRunFields = { readonly job_code: string; readonly instance_id: string; readonly correlation: string };

/** How a job's handler ended; `cut-short` was reported while the handler still ran. */
type JobEnd =
  | { readonly kind: "returned"; readonly result: ScheduledJobResult | null | undefined }
  | { readonly kind: "threw"; readonly thrown: unknown }
  | { readonly kind: "cut-short"; readonly reported: Promise<void> };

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
  readonly servicePrincipal?: Principal | undefined;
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

const SERVICE_SUB_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * The application's service principal: the `sub` of its own client-credentials token (flowcatalyst
 * contract section 4b). The token comes straight from the platform's token endpoint, so its
 * signature is not checked. The error says why it names none, never the token.
 */
export function servicePrincipalOf(token: string): Result<Principal, string> {
  const refused = (why: string): Result<never, string> => err(`the platform access token names no service principal: ${why}`);
  const parts = token.split(".");
  if (parts.length !== 3 || parts.includes("")) return refused("it is not a JWT (three non-empty dot-separated segments)");
  const payload = parts[1]!.replace(/=+$/, "");
  if (!/^[A-Za-z0-9_-]+$/.test(payload)) return refused("its payload is not base64url");
  const text = strictText(Buffer.from(payload, "base64url"));
  const claims = text === undefined ? undefined : parseJsonNoDuplicateKeys(text);
  if (claims?.ok !== true || claims.value === null || typeof claims.value !== "object" || Array.isArray(claims.value)) {
    return refused("its payload is not one JSON object with unique keys");
  }
  const { sub, type } = claims.value as { readonly sub?: unknown; readonly type?: unknown };
  const id = typeof sub === "string" && SERVICE_SUB_RE.test(sub) ? PrincipalId.parse(sub) : undefined;
  if (id?.ok !== true) return refused("its sub claim is missing or is not a principal id ([A-Za-z0-9._:-]{1,128})");
  if (type !== "SERVICE") {
    return refused(
      "its type claim is not SERVICE: the configured credentials (logres.client-id) must be the application's service account, not a user's",
    );
  }
  return ok(Object.freeze({ id: id.value, kind: "service" as const, permissions: Object.freeze([]) }));
}

/** The bytes as text, or undefined when they are not UTF-8. A byte order mark is kept: JSON does not allow one. */
function strictText(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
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
  payload: JobCompletion,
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

/** The HTTP answer the platform reads a dispatch result from. */
function dispatchAnswer(result: DispatchResult): Response {
  switch (result.kind) {
    case "ack":
      return json(200, { ack: true });
    case "defer": {
      const ms = result.delayMs ?? DEFAULT_DEFER_MS;
      return json(200, { ack: false, delaySeconds: Math.max(0, Math.min(0xffffffff, Math.ceil(ms / 1000))) });
    }
    case "reject":
      return problem(serviceError(422, "REJECTED", cleanRejectReason(result.reason)), {
        "FlowCatalyst-Outcome": "reject",
      });
  }
}

/** Resolves when `signal` aborts; it stops listening once `until` has. */
function whenAborted(signal: AbortSignal, until: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true, signal: until }));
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
  #clientGate: DeliveryGate | undefined;
  readonly #defaultDispatchHandlers = new Map<string, DispatchHandler>();
  readonly #namedDispatchHandlers = new Map<string, Map<string, DispatchHandler>>();
  readonly #scheduledJobHandlers = new Map<
    string,
    { readonly handler: ScheduledJobHandler; readonly alwaysConcurrent: boolean }
  >();
  readonly #backgroundTasks = new Set<Promise<void>>();
  readonly #stopping = new AbortController();
  /** The declared job types it receives (`onJob`) or the definitions declare, by code. */
  readonly #jobTypes = new Map<string, KnownJobType>();

  constructor(opts: ReceiversOptions) {
    // seroni-lint-ignore literal-of: a malformed code is a mistake in the code that builds this; the module has checked its setting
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
    if (!ENDPOINT_NAME_RE.test(endpoint)) throw new Error(malformedEndpoint(endpoint));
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

  /**
   * Registers the handler of a declared job type on the default endpoint (POST {receivers path}/dispatch):
   * exactly the job type's code, never a pattern, so the sender's `JobType.job` and this handler cannot disagree on
   * the code or the payload (write-path contract section 7b, flowcatalyst contract section 4). The data is decoded
   * with the job type's schema; data that does not decode is rejected (422, `FlowCatalyst-Outcome: reject`). A code
   * has one payload schema in the application: a code the definitions declare, or received elsewhere, with another
   * schema throws, and so does a second handler for the code on the same endpoint. The job type is listed by
   * `jobTypes()` with the endpoint; it need not be declared as well.
   */
  onJob<T>(type: JobType<T>, handler: JobHandler<T>): this {
    this.#registerJob("", type, handler);
    return this;
  }

  /** `onJob` on the named endpoint POST {receivers path}/dispatch/{endpoint}, the name as `onDispatchNamed` takes it. */
  onJobNamed<T>(endpoint: string, type: JobType<T>, handler: JobHandler<T>): this {
    if (!ENDPOINT_NAME_RE.test(endpoint)) throw new Error(malformedEndpoint(endpoint));
    this.#registerJob(endpoint, type, handler);
    return this;
  }

  #registerJob<T>(endpoint: string, type: JobType<T>, handler: JobHandler<T>): void {
    if (!isJobType(type)) throw new Error(NOT_DECLARED);
    const code = type.code;
    const known = this.#jobTypes.get(code);
    if (known !== undefined && known.type.schema !== type.schema) {
      const origin = known.declared ? "declared in the definitions" : `received on ${endpointList(known.endpoints)}`;
      throw new Error(`job type '${code}' is ${origin} with ${known.type.payloadName} and cannot be received with another schema (${type.payloadName}): one code has one payload schema`);
    }
    const run: DispatchHandler = (ctx, delivery, signal) => {
      let data: T | null = null;
      if (delivery.data !== null && delivery.data !== undefined) {
        const decoded = validateSchema(type.schema, delivery.data);
        if (!decoded.ok) return DispatchResults.reject(`the data of ${delivery.eventType} does not decode into ${type.payloadName}`);
        data = decoded.value as T;
      }
      return handler(ctx, { ...delivery, data }, signal);
    };
    if (endpoint === "") this.onDispatch(code, run);
    else this.onDispatchNamed(endpoint, code, run);
    if (known === undefined) this.#jobTypes.set(code, { type: type as JobType<unknown>, declared: false, endpoints: [endpoint] });
    else known.endpoints.push(endpoint);
  }

  /**
   * Records the job types the definitions declare (`definitions.jobTypes`), before any handler is registered: the
   * integration module calls it once they are validated.
   */
  declareJobTypes(types: readonly JobType<unknown>[]): void {
    for (const t of types) {
      if (!isJobType(t)) throw new Error(NOT_DECLARED);
      const known = this.#jobTypes.get(t.code);
      if (known === undefined) {
        this.#jobTypes.set(t.code, { type: t, declared: true, endpoints: [] });
      } else if (known.type.schema !== t.schema) {
        throw new Error(`job type '${t.code}' is received on ${endpointList(known.endpoints)} with ${known.type.payloadName} and cannot be declared with another schema (${t.payloadName}): one code has one payload schema`);
      } else {
        known.declared = true;
      }
    }
  }

  /**
   * The application's declared job types, sorted by code: those the definitions declare and those the handlers
   * receive, one entry per code. Complete once every handler is registered. Nothing is found by scanning: a job
   * type is listed only when it was given to the receivers or the definitions.
   */
  jobTypes(): readonly JobTypeEntry[] {
    return [...this.#jobTypes]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([code, k]) => ({
        code,
        payloadName: k.type.payloadName,
        payloadSchema: k.type.schema.toJsonSchema(),
        declared: k.declared,
        endpoints: [...k.endpoints].sort(),
      }));
  }

  /** Puts `gate` in front of every dispatch delivery that names a client; a second one replaces the first. */
  gateClients(gate: DeliveryGate): this {
    this.#clientGate = gate;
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

  /** Whether `logres.subscription-target-base-url` is set, which `dispatchTarget` needs. */
  get hasTargetBase(): boolean {
    return this.#subscriptionTargetBaseUrl !== undefined && this.#subscriptionTargetBaseUrl !== "";
  }

  /**
   * Computes the absolute dispatch target URL for the default or a named endpoint
   * per `docs/contracts/flowcatalyst.md` §4 ("dispatchTarget").
   */
  dispatchTarget(endpoint?: string): string {
    if (!this.#subscriptionTargetBaseUrl) {
      throw new Error(
        "logres.subscription-target-base-url must be set to compute a dispatch target URL",
      );
    }
    if (endpoint === undefined || endpoint === "") {
      return `${this.#subscriptionTargetBaseUrl}${this.prefix}/dispatch`;
    }
    if (!ENDPOINT_NAME_RE.test(endpoint)) throw new Error(malformedEndpoint(endpoint));
    return `${this.#subscriptionTargetBaseUrl}${this.prefix}/dispatch/${endpoint}`;
  }

  /**
   * Waits for all in-flight asynchronous scheduled-job tasks to settle, without stopping them.
   */
  async drainBackground(): Promise<void> {
    while (this.#backgroundTasks.size > 0) {
      await Promise.allSettled([...this.#backgroundTasks]);
    }
  }

  /**
   * Shutdown: takes no more deliveries, interrupts the scheduled jobs that run (each is reported as failed,
   * "interrupted") and resolves when their handlers have returned. `launch` bounds that wait by
   * `app.shutdown.drain`, as it does for every shutdown hook.
   */
  async stop(): Promise<void> {
    this.#ready = false;
    this.#stopping.abort();
    await this.drainBackground();
  }

  async #resolveServicePrincipal(): Promise<Result<Principal, string>> {
    if (this.#staticPrincipal) {
      return this.#staticPrincipal.kind === "service" ? ok(this.#staticPrincipal) : err("the configured principal is not a service");
    }
    if (!this.#tokenProvider) return err("no platform access token is configured");
    const token = await this.#tokenProvider();
    return token.ok ? servicePrincipalOf(token.value) : err(`no platform access token: ${errorFields(token.error)["error"] ?? ""}`);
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
    const text = strictText(bodyBytes);
    const rawBody = text ?? new TextDecoder("utf-8", { ignoreBOM: true }).decode(bodyBytes);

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
    if (text !== undefined && text.length > 0) {
      try {
        looseParsed = JSON.parse(text);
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
    const acting = await this.#resolveServicePrincipal();
    if (!acting.ok) {
      this.#logger.error("dispatch job not run: no service principal", {
        job_id: jobId,
        event_type: eventType,
        error: acting.error,
      });
      return problem(
        serviceError(503, "UNAVAILABLE", "the application's service principal is not available"),
      );
    }

    // 8. Build Context & DispatchDelivery
    const principal = acting.value;
    const correlation = this.#resolveCorrelation(envelopeCorrelation);
    const made = deliveryContext(headerClient?.code, principal, this.application, correlation, jobId);
    if (!made.ok) {
      this.#logger.error("dispatch job not run: its context could not be made", { job_id: jobId, event_type: eventType, error: made.error });
      return problem(serviceError(503, "UNAVAILABLE", "the handler failed"));
    }
    const ctx = made.value;
    const { client } = ctx;

    const gate = this.#clientGate;
    if (gate !== undefined && client !== PLATFORM_CLIENT && !gate.exempt(endpoint ?? "", eventType)) {
      let answer: DispatchResult | undefined;
      try {
        answer = await gate.admit(ctx);
      } catch (thrown: unknown) {
        this.#logger.error("dispatch job not run: the client's state could not be read", {
          job_id: jobId,
          event_type: eventType,
          ...errorFields(thrown),
        });
        return problem(serviceError(503, "UNAVAILABLE", "the client's state could not be read"));
      }
      if (answer !== undefined) return dispatchAnswer(answer);
    }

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
      once<T, E>(db: Db, handlerName: string, work: (tx: Tx) => Promise<Result<T, E>>) {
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
        event_type: eventType,
        correlation,
        ...errorFields(thrown),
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
    return dispatchAnswer(result);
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
    const rawBody = strictText(bodyBytes);
    if (rawBody === undefined) {
      return problem(serviceError(400, "VALIDATION", "body must be a JSON object with unique keys"));
    }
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
    const acting = await this.#resolveServicePrincipal();
    if (!acting.ok) {
      this.#logger.error("scheduled job not run: no service principal", {
        job_code: jobCode,
        instance_id: instanceId,
        error: acting.error,
      });
      return problem(
        serviceError(503, "UNAVAILABLE", "the application's service principal is not available"),
      );
    }

    // `stop` may have come while the principal was awaited
    if (!this.#ready) {
      return problem(serviceError(503, "UNAVAILABLE", "the receivers are not ready"));
    }

    const correlation = this.#resolveCorrelation(rawCorrelation);
    const made = deliveryContext(undefined, acting.value, this.application, correlation, instanceId);
    if (!made.ok) {
      this.#logger.error("scheduled job not run: its context could not be made", { job_code: jobCode, instance_id: instanceId, error: made.error });
      return problem(serviceError(503, "UNAVAILABLE", "the handler failed"));
    }
    const ctx = made.value;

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
    payload: JobCompletion,
  ): Promise<void> {
    recordJobOutcome(activeSpan(), payload);
    if (!tracksCompletion || !this.#completionReporter) return;
    // 1 initial attempt + 3 retries = 4 total attempts
    for (let attempt = 1; attempt <= 4; attempt++) {
      if (await this.#sendCompletion(this.#completionReporter, instanceId, payload)) return;
      if (attempt < 4) {
        await sleep(this.#completionRetryDelayMs * 2 ** (attempt - 1));
      }
    }
    this.#logger.error("scheduled job completion report failed after retries", {
      instance_id: instanceId,
    });
  }

  async #sendCompletion(reporter: ScheduledJobCompletionReporter, instanceId: string, payload: JobCompletion): Promise<boolean> {
    try {
      return (await reporter.complete(instanceId, payload)).ok;
    } catch {
      return false;
    }
  }

  async #runScheduledJobAsync(
    ctx: Context,
    reg: { readonly handler: ScheduledJobHandler; readonly alwaysConcurrent: boolean },
    base: Omit<ScheduledJobFiring, "fencingToken">,
  ): Promise<void> {
    const run: JobRunFields = { job_code: base.jobCode, instance_id: base.instanceId, correlation: base.correlationId };
    const report = (payload: JobCompletion): Promise<void> =>
      this.#reportCompletion(base.instanceId, base.tracksCompletion, payload);
    // alwaysConcurrent handler rejects exclusive firing
    if (reg.alwaysConcurrent && !base.concurrent) {
      this.#logger.error("scheduled job not run: it is registered alwaysConcurrent, and the platform asked for an exclusive run", run, ctx);
      return report({ status: "FAILURE", result: { skipped: true, reason: "not-registered-for-exclusive-run" } });
    }
    if (base.concurrent) {
      const end = await this.#runJobHandler(ctx, reg.handler, { ...base, fencingToken: null }, run, report);
      return this.#reportJobEnd(ctx, end, run, report);
    }

    const locked = await this.#lockStore?.withLock(
      LockKey.service(`scheduled-job:${base.jobCode}`),
      this.#jobLockLeaseMs,
      0,
      (lease, lost) => this.#runJobHandler(ctx, reg.handler, { ...base, fencingToken: lease.fencingToken }, run, report, lost),
    );
    if (locked?.ok !== true) {
      if (locked !== undefined) {
        this.#logger.error("scheduled job not run: the overlap lock could not be taken", { ...run, ...errorFields(locked.error) }, ctx);
      }
      return report({ status: "FAILURE", result: { error: "the overlap lock could not be taken; the job did not run" } });
    }
    const outcome = locked.value;
    if (outcome.kind === "not-acquired") {
      this.#logger.info("scheduled job skipped: another run holds its lock", run, ctx);
      return report({ status: "FAILURE", result: { skipped: true, reason: "lock-held" } });
    }
    if (outcome.kind === "lost" && outcome.value?.kind !== "cut-short") return this.#reportLockLost(ctx, run, report);
    if (outcome.value !== undefined) return this.#reportJobEnd(ctx, outcome.value, run, report);
  }

  /**
   * Runs the handler until it returns. A run that is cut short (its time is up, its lock is lost, the
   * application stops) is reported at once and its handler told to stop, but this still waits for the
   * handler: until then the overlap lock must be held, or the next firing would run beside it.
   */
  async #runJobHandler(
    ctx: Context,
    handler: ScheduledJobHandler,
    firing: ScheduledJobFiring,
    run: JobRunFields,
    report: (payload: JobCompletion) => Promise<void>,
    lockLost?: AbortSignal,
  ): Promise<JobEnd> {
    const interrupted = (): Promise<void> => {
      this.#logger.warn("scheduled job interrupted: the application is stopping", run, ctx);
      return report({ status: "FAILURE", result: { error: "interrupted: the application is stopping" } });
    };
    if (this.#stopping.signal.aborted) return { kind: "cut-short", reported: interrupted() };

    const timeoutMs = firing.timeoutSeconds !== null ? firing.timeoutSeconds * 1000 : this.#jobTimeoutMs;
    const cancel = new AbortController();
    const decided = new AbortController();
    const ended = (async (): Promise<JobEnd> => {
      try {
        return { kind: "returned", result: await handler(ctx, firing, cancel.signal) };
      } catch (thrown: unknown) {
        return { kind: "threw", thrown };
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const first = await Promise.race([
      ended,
      new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), timeoutMs))),
      whenAborted(this.#stopping.signal, decided.signal).then(() => "stopping" as const),
      ...(lockLost !== undefined ? [whenAborted(lockLost, decided.signal).then(() => "lock-lost" as const)] : []),
    ]);
    clearTimeout(timer);
    decided.abort();
    if (typeof first !== "string") return first;

    cancel.abort();
    let reported: Promise<void>;
    switch (first) {
      case "timeout":
        this.#logger.error("scheduled job timed out", { ...run, timeout_ms: timeoutMs }, ctx);
        reported = report({ status: "FAILURE", result: { error: `timed out after ${formatDurationCompact(timeoutMs)}` } });
        break;
      case "stopping":
        reported = interrupted();
        break;
      case "lock-lost":
        reported = this.#reportLockLost(ctx, run, report);
        break;
    }
    await ended;
    return { kind: "cut-short", reported };
  }

  #reportLockLost(ctx: Context, run: JobRunFields, report: (payload: JobCompletion) => Promise<void>): Promise<void> {
    this.#logger.error("scheduled job lost its overlap lock while running; the run is reported as failed", run, ctx);
    return report({ status: "FAILURE", result: { error: "the overlap lock was lost while the job ran" } });
  }

  /** Reports how a run ended, unless it was cut short and so reported already. */
  async #reportJobEnd(
    ctx: Context,
    end: JobEnd,
    run: JobRunFields,
    report: (payload: JobCompletion) => Promise<void>,
  ): Promise<void> {
    if (end.kind === "cut-short") return end.reported;
    if (end.kind === "threw") {
      const { thrown } = end;
      this.#logger.error("scheduled job failed", { ...run, ...errorFields(thrown) }, ctx);
      let msg = "Error";
      if (thrown instanceof Error) {
        msg = thrown.message && thrown.message.trim().length > 0 ? thrown.message : thrown.name || "Error";
      } else if (typeof thrown === "string" && thrown.trim().length > 0) {
        msg = thrown;
      }
      return report({ status: "FAILURE", result: { error: msg } });
    }
    const { result } = end;
    if (!result) {
      this.#logger.error("scheduled job handler returned no result", run, ctx);
      return report({ status: "FAILURE", result: { error: "the handler returned no result" } });
    }
    if (result.status === "FAILURE") return report({ status: "FAILURE", result: { error: result.error } });
    if (result.result === undefined) return report({ status: "SUCCESS" });

    let serialized: string;
    try {
      serialized = JSON.stringify(result.result);
      if (serialized === undefined) {
        throw new Error("undefined json");
      }
    } catch {
      return report({ status: "SUCCESS", result: { unserialisable: true } });
    }
    if (serialized.length > MAX_JOB_RESULT_JSON_CHARS) {
      return report({
        status: "SUCCESS",
        result: { truncated: true, preview: serialized.slice(0, MAX_JOB_RESULT_JSON_CHARS) },
      });
    }
    return report({ status: "SUCCESS", result: result.result });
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
        handler: async (req, c) => {
          const bytes = await readBody(req, c.maxBodyBytes);
          if (!bytes.ok) return bytes;
          return this.handleDispatch(req.headers, bytes.value);
        },
      }),
      route({
        method: "POST",
        path: `${this.prefix}/dispatch/:endpoint`,
        module: "flowcatalyst",
        auth: "public",
        handler: async (req, c) => {
          const bytes = await readBody(req, c.maxBodyBytes);
          if (!bytes.ok) return bytes;
          return this.handleDispatch(req.headers, bytes.value, c.params["endpoint"]);
        },
      }),
      route({
        method: "POST",
        path: `${this.prefix}/scheduled-jobs`,
        module: "flowcatalyst",
        auth: "public",
        handler: async (req, c) => {
          const bytes = await readBody(req, c.maxBodyBytes);
          if (!bytes.ok) return bytes;
          return this.handleScheduledJob(req.headers, bytes.value);
        },
      }),
    ];
    return out;
  }
}
