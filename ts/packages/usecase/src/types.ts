import {
  Secret,
  comparePreciseInstant,
  err,
  errorKindToHttpStatus,
  hasPermission,
  ok,
  parseRfc3339Precise,
  type ClientId,
  type Clock,
  type Context,
  type ErrorKind,
  type EventTypeCode,
  type Ids,
  type Instant,
  type Permission,
  type PreciseInstant,
  type Result,
  type ServiceError,
} from "@seroni/core";
import type { Db, DbError, Tx } from "@seroni/db";

// --- Sealed symbols (module-private) ---
const FRESH_SYM: unique symbol = Symbol("seroni.Fresh");
const LOADED_SYM: unique symbol = Symbol("seroni.Loaded");
const VALID_SYM: unique symbol = Symbol("seroni.Valid");
const AUTHORIZED_SYM: unique symbol = Symbol("seroni.Authorized");
const COMMITTED_SYM: unique symbol = Symbol("seroni.Committed");
const GRANT_SYM: unique symbol = Symbol("seroni.Grant");
const PLAN_SYM: unique symbol = Symbol("seroni.Plan");
const AUDIT_SPEC_SYM: unique symbol = Symbol("seroni.AuditSpec");

export type Version = number;

export interface VersionCheck {
  readonly expected: Version;
  readonly next: Version;
}

export interface UseCaseError extends ServiceError {
  readonly kind: ErrorKind;
}

export function useCaseError(
  kind: ErrorKind,
  code: string,
  message: string,
  details: Readonly<Record<string, string>> = {},
): UseCaseError {
  return {
    kind,
    httpStatus: errorKindToHttpStatus(kind),
    code,
    message,
    details,
  };
}

export function validationUseCaseError(
  code: string,
  message: string,
  details: Readonly<Record<string, string>> = {},
): UseCaseError {
  return useCaseError("VALIDATION", code, message, details);
}

export function authorizationError(
  code: string,
  message: string,
  details: Readonly<Record<string, string>> = {},
): UseCaseError {
  return useCaseError("AUTHORIZATION", code, message, details);
}

export function notFoundError(code: string, message: string): UseCaseError {
  return useCaseError("NOT_FOUND", code, message);
}

export function conflictError(
  code: string,
  message: string,
  details: Readonly<Record<string, string>> = {},
): UseCaseError {
  return useCaseError("CONFLICT", code, message, details);
}

export function businessRuleError(
  code: string,
  message: string,
  details: Readonly<Record<string, string>> = {},
): UseCaseError {
  return useCaseError("BUSINESS_RULE", code, message, details);
}

export function internalUseCaseError(code: string, message: string): UseCaseError {
  return useCaseError("INTERNAL", code, message);
}

// --- Persistence wrappers (Fresh / Loaded) ---

export interface Fresh<A> {
  readonly [FRESH_SYM]: true;
  readonly kind: "fresh";
  readonly client: ClientId;
  readonly value: A;
}

export interface Loaded<A> {
  readonly [LOADED_SYM]: true;
  readonly kind: "loaded";
  readonly client: ClientId;
  readonly version: Version;
  readonly value: A;
}

export function freshFor<A>(ctx: Context, value: A): Fresh<A> {
  return Object.freeze({
    [FRESH_SYM]: true as const,
    kind: "fresh" as const,
    client: ctx.client,
    value,
  });
}

export function loaded<A>(client: ClientId, version: Version, value: A): Loaded<A> {
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`Loaded aggregate version must be >= 1, got ${version}`);
  }
  return Object.freeze({
    [LOADED_SYM]: true as const,
    kind: "loaded" as const,
    client,
    version,
    value,
  });
}

export function mapLoaded<A>(l: Loaded<A>, fn: (value: A) => A): Loaded<A> {
  return Object.freeze({
    [LOADED_SYM]: true as const,
    kind: "loaded" as const,
    client: l.client,
    version: l.version,
    value: fn(l.value),
  });
}

export interface Repository<A, I = unknown> {
  readonly entityType?: string;
  find?(db: Db | Tx, client: ClientId, id: I): Promise<Result<Loaded<A> | undefined, DbError>>;
  insert(tx: Tx, client: ClientId, aggregate: A): Promise<Result<void, DbError>>;
  update(tx: Tx, client: ClientId, aggregate: A, check: VersionCheck): Promise<Result<number, DbError>>;
  delete(tx: Tx, client: ClientId, aggregate: A, check: VersionCheck): Promise<Result<number, DbError>>;
}

// --- Sealed command / result / grant tokens ---

export interface Valid<C> {
  readonly [VALID_SYM]: C;
}

export interface Authorized<C> {
  readonly [AUTHORIZED_SYM]: C;
}

export interface Committed<E extends DomainEvent = DomainEvent> {
  readonly [COMMITTED_SYM]: E;
}

export interface NoChange {
  readonly kind: "no-change";
  readonly reason?: string;
}

export type RunOutcome<E extends DomainEvent> =
  | { readonly kind: "committed"; readonly committed: Committed<E> }
  | NoChange;

export interface Grant {
  readonly [GRANT_SYM]: "public" | "permission" | "service" | "custom";
}

export const Grant = {
  public(): Grant {
    return Object.freeze({ [GRANT_SYM]: "public" as const });
  },
  service(): Grant {
    return Object.freeze({ [GRANT_SYM]: "service" as const });
  },
  custom(): Grant {
    return Object.freeze({ [GRANT_SYM]: "custom" as const });
  },
} as const;

export function requirePermission(
  ctx: Context,
  required: Permission,
  code = "FORBIDDEN",
): Result<Grant, UseCaseError> {
  if (!hasPermission(ctx, required)) {
    return err(authorizationError(code, `Missing required permission '${required}'.`));
  }
  return ok(Object.freeze({ [GRANT_SYM]: "permission" as const }));
}

/** Internal seals used only by UseCaseRunner. */
export function _sealValid<C>(cmd: C): Valid<C> {
  return { [VALID_SYM]: cmd };
}

export function _sealAuthorized<C>(cmd: C): Authorized<C> {
  return { [AUTHORIZED_SYM]: cmd };
}

export function _isAuthorized(value: unknown): value is Authorized<unknown> {
  return typeof value === "object" && value !== null && AUTHORIZED_SYM in value;
}

export function _sealCommitted<E extends DomainEvent>(event: E): Committed<E> {
  return { [COMMITTED_SYM]: event };
}

export function validCommand<C>(v: Valid<C>): C {
  return v[VALID_SYM];
}

export function command<C>(a: Authorized<C>): C {
  return a[AUTHORIZED_SYM];
}

export function committed<E extends DomainEvent>(c: Committed<E>): E {
  return c[COMMITTED_SYM];
}

// --- Events, Audit, DispatchJob ---

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue | undefined };
export type JsonObject = { readonly [key: string]: JsonValue | undefined };

/**
 * Per-field audit classification rule for a command property of type `V`.
 * - Fields whose type includes `Secret` may ONLY be `"omit"` (refused at compile time otherwise).
 * - JSON-serializable fields may be `"include"`, `"omit"`, or a custom formatter `(value) => JsonValue | undefined`.
 * - Non-JSON fields (such as `Date`, `bigint`, or custom objects) must be `"omit"` or explicitly formatted.
 */
export type AuditFieldRule<V> = Extract<V, Secret> extends never
  ? NonNullable<V> extends JsonValue
    ? "include" | "omit" | ((value: V) => JsonValue | undefined)
    : "omit" | ((value: V) => JsonValue | undefined)
  : "omit";

/**
 * Exhaustive compile-time audit policy covering every key of command `C` (required and optional).
 * Adding a field to `C` causes a TypeScript error until it is explicitly classified here.
 */
export type AuditPolicy<C> = {
  readonly [K in keyof C]-?: AuditFieldRule<C[K]>;
};

/**
 * Sealed specification of how a use case extracts optional `operationData` from its command.
 * Construct with `auditCommand<Cmd>({ ... })` or `auditNone()`.
 */
export interface AuditSpec<C> {
  readonly [AUDIT_SPEC_SYM]: (cmd: C) => JsonObject | undefined;
}

/**
 * Builds an exhaustive, compile-time checked `AuditSpec<C>` from a per-field policy.
 * Every key of `C` must be classified as `"include"`, `"omit"`, or a formatter function;
 * `Secret` fields are rejected at compile time (and skipped defensively at runtime) if not `"omit"`.
 */
export function auditCommand<C extends object>(policy: AuditPolicy<C>): AuditSpec<C> {
  const entries = Object.entries(policy) as readonly [
    string,
    "include" | "omit" | ((value: unknown) => JsonValue | undefined),
  ][];
  return Object.freeze({
    [AUDIT_SPEC_SYM](cmd: C): JsonObject | undefined {
      const record = cmd as Record<string, unknown>;
      const out: Record<string, JsonValue> = {};
      let hasAny = false;
      for (const [key, rule] of entries) {
        if (rule === "omit") continue;
        const raw = record[key];
        if (raw === undefined || raw instanceof Secret) continue;
        if (rule === "include") {
          out[key] = raw as JsonValue;
          hasAny = true;
        } else {
          const mapped = rule(raw);
          if (mapped !== undefined && !(mapped instanceof Secret)) {
            out[key] = mapped;
            hasAny = true;
          }
        }
      }
      return hasAny ? out : undefined;
    },
  });
}

const AUDIT_NONE_SPEC: AuditSpec<unknown> = Object.freeze({
  [AUDIT_SPEC_SYM]: () => undefined,
});

/**
 * Explicit opt-out indicating a use case records no command fields in `operationData`
 * (the standard audit row with `entityType`, `entityId`, `operation`, `principalId`,
 * `performedAt`, `correlationId`, and `clientCode` is still written automatically).
 */
export function auditNone(): AuditSpec<unknown> {
  return AUDIT_NONE_SPEC;
}

/** Internal extractor used by `UseCaseRunner`. */
export function _extractAuditData<C>(spec: AuditSpec<C>, cmd: C): JsonObject | undefined {
  return spec[AUDIT_SPEC_SYM](cmd);
}

export interface EventMetadata {
  readonly id: string;
  readonly source: string;
  readonly subject: string;
  readonly subjectId: string;
  readonly entityType?: string;
  readonly time: Instant;
  readonly messageGroup: string;
}

export interface DomainEvent<T extends EventTypeCode = EventTypeCode> {
  readonly type: T;
  readonly meta: EventMetadata;
  readonly data: JsonObject;
}

export class Events {
  readonly #ids: Ids;
  readonly #clock: Clock;

  constructor(ids: Ids, clock: Clock) {
    this.#ids = ids;
    this.#clock = clock;
  }

  of<T extends EventTypeCode>(
    _ctx: Context,
    type: T,
    subjectId: string,
    data: JsonObject,
    opts?: {
      readonly eventId?: string;
      readonly messageGroup?: string;
      readonly entityType?: string;
    },
  ): DomainEvent<T> {
    const parts = type.split(":");
    const app = parts[0] ?? "";
    const domain = parts[1] ?? "";
    const aggregate = parts[2] ?? "";
    const id = opts?.eventId ?? this.#ids.generate();
    const source = `${app}:${domain}`;
    const subject = `${domain}.${aggregate}.${subjectId}`;
    const messageGroup = opts?.messageGroup ?? `${domain}:${aggregate}:${subjectId}`;
    return {
      type,
      meta: {
        id,
        source,
        subject,
        subjectId,
        ...(opts?.entityType !== undefined ? { entityType: opts.entityType } : {}),
        time: this.#clock.now(),
        messageGroup,
      },
      data,
    };
  }
}

export interface AuditRow {
  readonly entityType: string;
  readonly entityId: string;
  readonly operation: string;
  readonly data?: JsonObject;
  readonly source: string;
}

export type DispatchJobKind = "TASK" | "EVENT";
export type DispatchJobMode = "IMMEDIATE" | "NEXT_ON_ERROR" | "BLOCK_ON_ERROR";

export interface DispatchJobInput {
  readonly id?: string;
  readonly kind?: DispatchJobKind;
  readonly code: string;
  readonly source?: string;
  readonly subject?: string;
  readonly targetUrl: string;
  readonly jsonPayload?: JsonValue;
  readonly payloadText?: string;
  readonly contentType?: string;
  readonly dataOnly?: boolean;
  readonly externalId?: string;
  readonly eventId?: string;
  readonly platformClientId?: string;
  readonly subscriptionId?: string;
  readonly serviceAccountId?: string;
  readonly dispatchPoolId?: string;
  readonly messageGroup?: string;
  readonly mode?: DispatchJobMode;
  readonly sequence?: number;
  readonly timeoutSeconds?: number;
  readonly maxRetries?: number;
  readonly metadata?: readonly (readonly [string, string])[];
  readonly queue?: string;
  readonly descriptor?: string;
  readonly connectionId?: string;
  readonly idempotencyKey?: string;
  readonly scheduledFor?: Instant | PreciseInstant | string;
  readonly expiresAt?: Instant | PreciseInstant | string;
  /** Names a dispatch pool by its code; not together with `dispatchPoolId`. */
  readonly dispatchPoolCode?: string;
  /** Names a connection by its code; not together with `connectionId`. */
  readonly connectionCode?: string;
}

export interface DispatchJob {
  readonly id?: string;
  readonly kind: DispatchJobKind;
  readonly code: string;
  readonly source: string;
  readonly subject?: string;
  readonly targetUrl: string;
  readonly payload: string;
  readonly payloadContentType: string;
  readonly dataOnly: boolean;
  readonly externalId?: string;
  readonly eventId?: string;
  readonly platformClientId?: string;
  readonly subscriptionId?: string;
  readonly serviceAccountId?: string;
  readonly dispatchPoolId?: string;
  readonly messageGroup?: string;
  readonly mode?: DispatchJobMode;
  readonly sequence?: number;
  readonly timeoutSeconds?: number;
  readonly maxRetries?: number;
  readonly metadata?: readonly { readonly key: string; readonly value: string }[];
  readonly queue?: string;
  readonly descriptor?: string;
  readonly connectionId?: string;
  readonly idempotencyKey?: string;
  readonly scheduledFor?: PreciseInstant;
  readonly expiresAt?: PreciseInstant;
  readonly dispatchPoolCode?: string;
  readonly connectionCode?: string;
}

const JOB_CODE_RE = /^([a-z][a-z0-9-]*):(.+)$/;
const JOB_ID_RE = /^[0-9A-Za-z_-]{1,17}$/;

function toPreciseInstant(input: Instant | PreciseInstant | string): Result<PreciseInstant, string> {
  if (typeof input === "string") {
    return parseRfc3339Precise(input);
  }
  if (typeof input === "number") {
    const ms = Math.trunc(input);
    const secs = Math.floor(ms / 1000);
    const remMs = ms - secs * 1000;
    return ok({ epochSeconds: BigInt(secs), nanos: remMs * 1_000_000 });
  }
  return ok(input);
}

/**
 * Deterministic compact JSON serializer matching Jackson / Go / Rust outbox conformance:
 * omits `undefined` values (and optionally omits `null` values in event data when requested).
 */
export function serializeJson(value: unknown, omitNullObjectValues = false): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => serializeJson(v, omitNullObjectValues)).join(",")}]`;
  }
  if (typeof value === "object") {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (omitNullObjectValues && v === null) continue;
      parts.push(`${JSON.stringify(k)}:${serializeJson(v, omitNullObjectValues)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Validates and constructs a `DispatchJob` matching `conformance/outbox/outbox.json`
 * and `conformance/outbox/outbox-timers.json` rules byte-for-byte.
 */
export function createDispatchJob(input: DispatchJobInput): Result<DispatchJob, string> {
  const codeMatch = JOB_CODE_RE.exec(input.code);
  if (!codeMatch || input.code.length > 255) {
    return err(
      `dispatch job code must be {application}:{rest} (application [a-z][a-z0-9-]*), at most 255 characters: ${input.code}`,
    );
  }
  const appSegment = codeMatch[1]!;

  // targetUrl: absolute http(s) URL with host and no user info
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(input.targetUrl);
  } catch {
    return err("dispatch job targetUrl must be an absolute http(s) URL with a host and no user info");
  }
  if (
    (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") ||
    parsedUrl.hostname.length === 0 ||
    parsedUrl.username.length > 0 ||
    parsedUrl.password.length > 0
  ) {
    return err("dispatch job targetUrl must be an absolute http(s) URL with a host and no user info");
  }

  if (input.id !== undefined && !JOB_ID_RE.test(input.id)) {
    return err("id must match [0-9A-Za-z_-]{1,17}");
  }

  if (input.sequence !== undefined && (!Number.isInteger(input.sequence) || input.sequence < 1)) {
    return err("sequence must be at least 1 (the platform turns 0 into its default)");
  }

  const source = input.source !== undefined ? input.source : appSegment;
  if (source.trim().length === 0 || source.length > 255) {
    return err("source must be 1 to 255 characters");
  }

  let metadata: { key: string; value: string }[] | undefined;
  if (input.metadata !== undefined && input.metadata.length > 0) {
    metadata = [];
    for (const [k, v] of input.metadata) {
      if (k.trim().length === 0) {
        return err("metadata keys must not be blank");
      }
      metadata.push({ key: k, value: v });
    }
  }

  let payload: string;
  let contentType: string;
  if (input.payloadText !== undefined) {
    payload = input.payloadText;
    contentType = input.contentType !== undefined ? input.contentType : "text/plain";
  } else if (input.jsonPayload !== undefined) {
    payload = serializeJson(input.jsonPayload, false);
    contentType = input.contentType ?? "application/json";
  } else {
    payload = "{}";
    contentType = input.contentType ?? "application/json";
  }
  if (contentType.trim().length === 0 || contentType.length > 100) {
    return err("payloadContentType must be 1 to 100 characters");
  }

  if (input.idempotencyKey !== undefined) {
    const byteLen = Buffer.byteLength(input.idempotencyKey, "utf8");
    if (input.idempotencyKey.trim().length === 0 || byteLen > 100) {
      return err("idempotencyKey must not be blank and at most 100 bytes (UTF-8)");
    }
  }

  if (input.connectionId !== undefined && !JOB_ID_RE.test(input.connectionId)) {
    return err("connectionId must match [0-9A-Za-z_-]{1,17}");
  }

  for (const [idName, id, codeName, code] of [
    ["dispatchPoolId", input.dispatchPoolId, "dispatchPoolCode", input.dispatchPoolCode],
    ["connectionId", input.connectionId, "connectionCode", input.connectionCode],
  ] as const) {
    if (code === undefined) continue;
    if (id !== undefined) return err(`${idName} and ${codeName} cannot both be set`);
    if (code.trim().length === 0 || code.length > 100) {
      return err(`${codeName} must be 1 to 100 characters`);
    }
  }

  let scheduledFor: PreciseInstant | undefined;
  if (input.scheduledFor !== undefined) {
    const r = toPreciseInstant(input.scheduledFor);
    if (!r.ok) return r;
    scheduledFor = r.value;
  }

  let expiresAt: PreciseInstant | undefined;
  if (input.expiresAt !== undefined) {
    const r = toPreciseInstant(input.expiresAt);
    if (!r.ok) return r;
    expiresAt = r.value;
  }

  if (scheduledFor !== undefined && expiresAt !== undefined) {
    if (comparePreciseInstant(expiresAt, scheduledFor) <= 0) {
      return err("expiresAt must be after scheduledFor");
    }
  }

  return ok({
    ...(input.id !== undefined ? { id: input.id } : {}),
    kind: input.kind ?? "TASK",
    code: input.code,
    source,
    ...(input.subject !== undefined ? { subject: input.subject } : {}),
    targetUrl: input.targetUrl,
    payload,
    payloadContentType: contentType,
    dataOnly: input.dataOnly ?? false,
    ...(input.externalId !== undefined ? { externalId: input.externalId } : {}),
    ...(input.eventId !== undefined ? { eventId: input.eventId } : {}),
    ...(input.platformClientId !== undefined ? { platformClientId: input.platformClientId } : {}),
    ...(input.subscriptionId !== undefined ? { subscriptionId: input.subscriptionId } : {}),
    ...(input.serviceAccountId !== undefined ? { serviceAccountId: input.serviceAccountId } : {}),
    ...(input.dispatchPoolId !== undefined ? { dispatchPoolId: input.dispatchPoolId } : {}),
    ...(input.messageGroup !== undefined ? { messageGroup: input.messageGroup } : {}),
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    ...(input.sequence !== undefined ? { sequence: input.sequence } : {}),
    ...(input.timeoutSeconds !== undefined ? { timeoutSeconds: input.timeoutSeconds } : {}),
    ...(input.maxRetries !== undefined ? { maxRetries: input.maxRetries } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(input.queue !== undefined ? { queue: input.queue } : {}),
    ...(input.descriptor !== undefined ? { descriptor: input.descriptor } : {}),
    ...(input.connectionId !== undefined ? { connectionId: input.connectionId } : {}),
    ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
    ...(scheduledFor !== undefined ? { scheduledFor } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(input.dispatchPoolCode !== undefined ? { dispatchPoolCode: input.dispatchPoolCode } : {}),
    ...(input.connectionCode !== undefined ? { connectionCode: input.connectionCode } : {}),
  });
}

// --- Plans & Steps ---

/**
 * A step a framework module adds to a {@link Plan} with {@link andStep} (write-path contract
 * section 7, amendments 2026-12-04): the module's own statement in the attempt's transaction, a
 * callback after the commit, or both. It is the audit subject only when it names an `auditEntity`.
 *
 * Applications call the owning module (`@seroni/mail`, `@seroni/workflow`, ...) instead of making
 * one directly.
 */
export interface ModuleStep {
  /** The client the step was made for; another client than the run's is `CROSS_CLIENT_WRITE`. */
  readonly client: ClientId;
  /**
   * When `write` runs: `persist` (default) in plan order with the aggregate writes, `push` after
   * the events and the dispatch jobs. It also names the step code of an unexpected failure.
   */
  readonly stage?: "persist" | "push";
  /**
   * Set by a module whose step inserts or changes a record of its own (a workflow run, a long run):
   * the run's audit row names it, unless an aggregate or another such step comes before it.
   */
  readonly auditEntity?: { readonly type: string; readonly id: string };
  /** Runs before the transaction opens, for a mistake that can be found without the database. */
  check?(): Result<void, UseCaseError>;
  /**
   * Writes inside the attempt's transaction. A `UseCaseError` refuses the run and is its result
   * (contract section 4); a `DbError` is mapped as a failed aggregate write is.
   */
  write?(tx: Tx): Promise<Result<void, UseCaseError | DbError>>;
  /**
   * Runs once after the commit (after the savepoint is released in a joined run), in plan order.
   * A throw is logged and the run stays committed.
   */
  afterCommit?(): void;
}

export type WriteStep =
  | { readonly kind: "module"; readonly step: ModuleStep }
  | {
      readonly kind: "insert";
      readonly aggregate: Fresh<unknown>;
      readonly repo: Repository<unknown, unknown>;
    }
  | {
      readonly kind: "update";
      readonly aggregate: Loaded<unknown>;
      readonly repo: Repository<unknown, unknown>;
    }
  | {
      readonly kind: "delete";
      readonly aggregate: Loaded<unknown>;
      readonly repo: Repository<unknown, unknown>;
    };

export interface Plan<E extends DomainEvent = DomainEvent> {
  readonly [PLAN_SYM]: true;
  readonly kind: "plan";
  readonly primaryEvent: E;
  readonly writes: readonly WriteStep[];
  readonly events: readonly DomainEvent[];
  readonly dispatchJobs: readonly DispatchJob[];
  readonly auditEntityType?: string;
  readonly auditEntityId?: string;
}

export type ExecutionDecision<E extends DomainEvent> = Plan<E> | NoChange;

export function noChange(reason?: string): NoChange {
  return reason !== undefined ? { kind: "no-change", reason } : { kind: "no-change" };
}

export function save<A, E extends DomainEvent>(
  wrapper: Fresh<A> | Loaded<A>,
  repo: Repository<A, unknown>,
  event: E,
): Plan<E> {
  const step: WriteStep =
    wrapper.kind === "fresh"
      ? { kind: "insert", aggregate: wrapper as Fresh<unknown>, repo: repo as Repository<unknown, unknown> }
      : { kind: "update", aggregate: wrapper as Loaded<unknown>, repo: repo as Repository<unknown, unknown> };
  return {
    [PLAN_SYM]: true,
    kind: "plan",
    primaryEvent: event,
    writes: [step],
    events: [event],
    dispatchJobs: [],
    ...(repo.entityType !== undefined ? { auditEntityType: repo.entityType } : {}),
    auditEntityId: event.meta.subjectId,
  };
}

export function remove<A, E extends DomainEvent>(
  wrapper: Loaded<A>,
  repo: Repository<A, unknown>,
  event: E,
): Plan<E> {
  const step: WriteStep = {
    kind: "delete",
    aggregate: wrapper as Loaded<unknown>,
    repo: repo as Repository<unknown, unknown>,
  };
  return {
    [PLAN_SYM]: true,
    kind: "plan",
    primaryEvent: event,
    writes: [step],
    events: [event],
    dispatchJobs: [],
    ...(repo.entityType !== undefined ? { auditEntityType: repo.entityType } : {}),
    auditEntityId: event.meta.subjectId,
  };
}

export function emit<E extends DomainEvent>(event: E): Plan<E> {
  return {
    [PLAN_SYM]: true,
    kind: "plan",
    primaryEvent: event,
    writes: [],
    events: [event],
    dispatchJobs: [],
    ...(event.meta.entityType !== undefined ? { auditEntityType: event.meta.entityType } : {}),
    auditEntityId: event.meta.subjectId,
  };
}

export function andSave<A, E extends DomainEvent>(
  plan: Plan<E>,
  wrapper: Fresh<A> | Loaded<A>,
  repo: Repository<A, unknown>,
  event?: DomainEvent,
): Plan<E> {
  const step: WriteStep =
    wrapper.kind === "fresh"
      ? { kind: "insert", aggregate: wrapper as Fresh<unknown>, repo: repo as Repository<unknown, unknown> }
      : { kind: "update", aggregate: wrapper as Loaded<unknown>, repo: repo as Repository<unknown, unknown> };
  return {
    ...plan,
    writes: [...plan.writes, step],
    events: event ? [...plan.events, event] : plan.events,
  };
}

export function andRemove<A, E extends DomainEvent>(
  plan: Plan<E>,
  wrapper: Loaded<A>,
  repo: Repository<A, unknown>,
  event?: DomainEvent,
): Plan<E> {
  const step: WriteStep = {
    kind: "delete",
    aggregate: wrapper as Loaded<unknown>,
    repo: repo as Repository<unknown, unknown>,
  };
  return {
    ...plan,
    writes: [...plan.writes, step],
    events: event ? [...plan.events, event] : plan.events,
  };
}

export function andEmit<E extends DomainEvent>(plan: Plan<E>, event: DomainEvent): Plan<E> {
  return {
    ...plan,
    events: [...plan.events, event],
  };
}

export function andDispatch<E extends DomainEvent>(plan: Plan<E>, job: DispatchJob): Plan<E> {
  return {
    ...plan,
    dispatchJobs: [...plan.dispatchJobs, job],
  };
}

/** Adds a framework module's step after the steps added so far. */
export function andStep<E extends DomainEvent>(plan: Plan<E>, step: ModuleStep): Plan<E> {
  const entity = hasAuditSubject(plan) ? undefined : step.auditEntity;
  return {
    ...plan,
    writes: [...plan.writes, { kind: "module", step }],
    ...(entity !== undefined ? { auditEntityType: entity.type, auditEntityId: entity.id } : {}),
  };
}

function hasAuditSubject(plan: Plan<DomainEvent>): boolean {
  return plan.writes.some((w) => w.kind !== "module" || w.step.auditEntity !== undefined);
}

/**
 * Merges another decision into `plan`, preserving `plan.primaryEvent` and appending the other
 * plan's writes, events, and dispatch jobs in order so all commit atomically in one transaction.
 * Merging a `NoChange` decision returns `plan` unchanged. Neither plan is mutated.
 */
export function andPlan<E extends DomainEvent>(
  plan: Plan<E>,
  other: ExecutionDecision<DomainEvent>,
): Plan<E> {
  if (other.kind === "no-change") {
    return plan;
  }
  const adoptAudit = !hasAuditSubject(plan) && hasAuditSubject(other);
  return {
    ...plan,
    writes: [...plan.writes, ...other.writes],
    events: [...plan.events, ...other.events],
    dispatchJobs: [...plan.dispatchJobs, ...other.dispatchJobs],
    ...(adoptAudit && other.auditEntityType !== undefined ? { auditEntityType: other.auditEntityType } : {}),
    ...(adoptAudit && other.auditEntityId !== undefined ? { auditEntityId: other.auditEntityId } : {}),
  };
}

// --- ConflictPolicy ---

export type ConflictPolicy =
  | { readonly kind: "fail" }
  | { readonly kind: "retry"; readonly maxAttempts: number; readonly backoffMs: number };

export function failOnConflict(): ConflictPolicy {
  return { kind: "fail" };
}

export function retryOnConflict(maxAttempts: number, backoffMs = 25): ConflictPolicy {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 2 || maxAttempts > 10) {
    throw new RangeError(`Retry attempts must be between 2 and 10, got ${maxAttempts}`);
  }
  if (!Number.isFinite(backoffMs) || backoffMs < 0) {
    throw new RangeError(`Retry backoffMs must be non-negative, got ${backoffMs}`);
  }
  return { kind: "retry", maxAttempts, backoffMs };
}
