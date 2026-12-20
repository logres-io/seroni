import {
  Secret,
  carryOrigin,
  comparePreciseInstant,
  err,
  errorKindToHttpStatus,
  hasPermission,
  isCanonicalTsid,
  ok,
  parseRfc3339Precise,
  withOrigin,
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
  /**
   * What went wrong underneath, for the log only (write-path contract section 5). Not enumerable, so
   * it is never part of a copy, of JSON or of the HTTP envelope.
   */
  readonly cause?: unknown;
}

const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]*$/;

/** Throws on a code that is not UPPER_SNAKE, a mistake in the code that made it; no code is `UNSPECIFIED`. */
export function useCaseError(
  kind: ErrorKind,
  code: string,
  message: string,
  details: Readonly<Record<string, string>> = {},
): UseCaseError {
  return make(useCaseError, kind, code, message, details);
}

/** `maker` is the exported constructor, so the error's origin is where that one was called. */
function make(
  maker: (...args: never[]) => unknown,
  kind: ErrorKind,
  code: string,
  message: string,
  details: Readonly<Record<string, string>> = {},
): UseCaseError {
  if (code !== "" && !ERROR_CODE_RE.test(code)) throw new TypeError(`an error code must be UPPER_SNAKE: "${code}"`);
  const error: UseCaseError = {
    kind,
    httpStatus: errorKindToHttpStatus(kind),
    code: code === "" ? "UNSPECIFIED" : code,
    message,
    details,
  };
  withOrigin(error, maker);
  return error;
}

export function validationUseCaseError(
  code: string,
  message: string,
  details: Readonly<Record<string, string>> = {},
): UseCaseError {
  return make(validationUseCaseError, "VALIDATION", code, message, details);
}

export function authorizationError(
  code: string,
  message: string,
  details: Readonly<Record<string, string>> = {},
): UseCaseError {
  return make(authorizationError, "AUTHORIZATION", code, message, details);
}

export function notFoundError(code: string, message: string): UseCaseError {
  return make(notFoundError, "NOT_FOUND", code, message);
}

export function conflictError(
  code: string,
  message: string,
  details: Readonly<Record<string, string>> = {},
): UseCaseError {
  return make(conflictError, "CONFLICT", code, message, details);
}

export function businessRuleError(
  code: string,
  message: string,
  details: Readonly<Record<string, string>> = {},
): UseCaseError {
  return make(businessRuleError, "BUSINESS_RULE", code, message, details);
}

/**
 * An `INTERNAL` error (500). Its message is fixed text naming the code; what went wrong is `cause`,
 * which the runner logs and no caller sees.
 */
export function internalUseCaseError(code: string, cause?: unknown): UseCaseError {
  const error = make(internalUseCaseError, "INTERNAL", code, `The operation could not be completed (${code}).`);
  return cause === undefined ? error : _withCause(error, cause);
}

export function _withCause(error: UseCaseError, cause: unknown): UseCaseError {
  return Object.defineProperty(carryOrigin({ ...error }, error), "cause", { value: cause, enumerable: false });
}

/**
 * `CONFLICT` / `STALE_AGGREGATE` for a version the caller read that is not the stored one
 * (`current` 0: the record does not exist yet). The runner never retries it.
 */
export function staleAggregateError(expected: Version, current: Version): UseCaseError {
  return conflictError(
    "STALE_AGGREGATE",
    current === 0
      ? `The record does not exist yet (expected version ${expected}).`
      : `The record changed since version ${expected} (current version is ${current}); reload and try again.`,
    { expected: String(expected), current: String(current) },
  );
}

/**
 * Checks the version a command carries against the record found, for an edit made from a page read
 * earlier (write-path contract section 2a). No `expected` is no check; a missing record is version 0.
 */
export function requireVersion(
  expected: Version | undefined,
  found: Loaded<unknown> | undefined,
): Result<void, UseCaseError> {
  const current = found?.version ?? 0;
  return expected === undefined || expected === current ? ok(undefined) : err(staleAggregateError(expected, current));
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
  /** The audit row's entity type. */
  readonly entityType?: string;
  /** The audit row's entity id; without it, the aggregate's own `id`, and only without one the event's subject. */
  entityId?(aggregate: A): string;
  find?(db: Db | Tx, client: ClientId, id: I): Promise<Result<Loaded<A> | undefined, DbError>>;
  insert(tx: Tx, client: ClientId, aggregate: A): Promise<Result<void, DbError>>;
  update(tx: Tx, client: ClientId, aggregate: A, check: VersionCheck): Promise<Result<number, DbError>>;
  delete(tx: Tx, client: ClientId, aggregate: A, check: VersionCheck): Promise<Result<number, DbError>>;
}

/** Stores rows that are only ever inserted; a row carries its own client. */
export interface Appender<R> {
  append(tx: Tx, row: R): Promise<Result<void, UseCaseError | DbError>>;
}

// --- Sealed command / result / grant tokens ---

export interface Valid<C> {
  readonly [VALID_SYM]: C;
}

export interface Authorized<C> {
  readonly [AUTHORIZED_SYM]: C;
}

/**
 * A run that succeeded: a committed plan, or (`changed` false) a use case that answered `noChange`
 * and wrote nothing. Read the event with {@link committed} or {@link committedEvent}.
 */
export interface Committed<E extends DomainEvent = DomainEvent> {
  readonly [COMMITTED_SYM]: E | undefined;
  readonly changed: boolean;
  readonly noChangeReason?: string;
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
  code = "PERMISSION_REQUIRED",
): Result<Grant, UseCaseError> {
  if (!hasPermission(ctx, required)) {
    return err(authorizationError(code, `The permission ${required} is required.`));
  }
  return ok(Object.freeze({ [GRANT_SYM]: "permission" as const }));
}

/**
 * Grants only a service principal (a delivery, a scheduled job, the application's own service),
 * whatever permissions anyone else holds.
 */
export function requireService(ctx: Context): Result<Grant, UseCaseError> {
  return ctx.principal?.kind === "service"
    ? ok(Grant.service())
    : err(authorizationError("SERVICE_REQUIRED", "Only a service may do this."));
}

export function _isGrant(value: unknown): value is Grant {
  return typeof value === "object" && value !== null && GRANT_SYM in value;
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
  return { [COMMITTED_SYM]: event, changed: true };
}

export function _sealUnchanged<E extends DomainEvent>(reason?: string): Committed<E> {
  return { [COMMITTED_SYM]: undefined, changed: false, ...(reason !== undefined ? { noChangeReason: reason } : {}) };
}

export function validCommand<C>(v: Valid<C>): C {
  return v[VALID_SYM];
}

export function command<C>(a: Authorized<C>): C {
  return a[AUTHORIZED_SYM];
}

/** The committed event. Throws when nothing changed: check `changed`, or use {@link committedEvent}. */
export function committed<E extends DomainEvent>(c: Committed<E>): E {
  const event = c[COMMITTED_SYM];
  if (event === undefined) throw new Error("the use case changed nothing, so there is no committed event");
  return event;
}

/** The committed event, or `undefined` when nothing changed. */
export function committedEvent<E extends DomainEvent>(c: Committed<E>): E | undefined {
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
      for (const [key, rule] of entries) {
        if (rule === "omit") continue;
        const raw = record[key];
        if (raw === undefined || raw instanceof Secret) continue;
        if (rule === "include") {
          out[key] = raw as JsonValue;
        } else {
          const mapped = rule(raw);
          if (mapped !== undefined && !(mapped instanceof Secret)) {
            out[key] = mapped;
          }
        }
      }
      return out;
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
  /**
   * The job's id, which must be a TSID (13 upper-case Crockford base-32 characters, the first at
   * most `7`). Leave it unset and the outbox writer makes one. Set it only when the application
   * must know the id before commit, for example to store it on its own record, and then generate
   * it with the framework's TSID generator (`boot.ids.generate()`). The platform reads
   * the job's creation time from the id and treats a repeated id as the same job, so a batch sent
   * again creates nothing new.
   */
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

const JOB_CODE_RE = /^([a-z][a-z0-9-]*):[^ \t\n\v\f\r][^\n\r\u0085\u2028\u2029]*$/;
const JOB_ID_RE = /^[0-9A-Za-z_-]{1,17}$/;
/** The error for a job id that is not a canonical TSID; shared with Go, Java and Rust. */
const JOB_ID_NOT_TSID =
  "id must be a TSID (13 upper-case Crockford base-32 characters, as the framework's TSID generator makes them): " +
  "the platform reads the job's creation time from it and treats a repeated id as the same job";
/** Blank as the other languages read it; a no-break space is not blank. */
const BLANK_RE = /^[\t-\r\x1c-\x20\u1680\u2000-\u2006\u2008-\u200a\u2028\u2029\u205f\u3000]*$/;
const JOB_METADATA_MAX = 100;

function badLength(v: string, max: number): boolean {
  return v.length > max || BLANK_RE.test(v);
}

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

/** Escapes as the other languages do: `\\u001F`, with upper-case hex digits. */
function jsonString(s: string): string {
  const text = JSON.stringify(s);
  return text.includes("\\u")
    ? text.replace(/\\(?:u([0-9a-f]{4})|.)/g, (all, hex: string | undefined) =>
        hex === undefined ? all : `\\u${hex.toUpperCase()}`,
      )
    : text;
}

/** A fraction below 0.001 or from 10 million is written as Java's `Double.toString` does (`1.23456789E7`). */
function jsonNumber(n: number): string {
  if (!Number.isFinite(n)) throw new TypeError("NaN and infinities cannot be written as JSON");
  const abs = Math.abs(n);
  if (Number.isInteger(n) || (abs >= 1e-3 && abs < 1e7)) return JSON.stringify(n);
  const [digits = "", exponent = ""] = n.toExponential().split("e");
  return `${digits.includes(".") ? digits : `${digits}.0`}E${Number(exponent)}`;
}

/**
 * Deterministic compact JSON serializer matching Jackson / Go / Rust outbox conformance:
 * omits `undefined` values (and optionally omits `null` values in event data when requested).
 */
export function serializeJson(value: unknown, omitNullObjectValues = false): string {
  if (value === null) return "null";
  if (typeof value === "string") return jsonString(value);
  if (typeof value === "number") return jsonNumber(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) {
    return `[${value.map((v) => serializeJson(v, omitNullObjectValues)).join(",")}]`;
  }
  if (typeof value === "object") {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (omitNullObjectValues && v === null) continue;
      parts.push(`${jsonString(k)}:${serializeJson(v, omitNullObjectValues)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(value);
}

function validTargetUrl(raw: string): boolean {
  const authority = /^https?:\/\/([^/?#]+)/i.exec(raw)?.[1];
  return authority !== undefined && !authority.includes("@") && URL.canParse(raw);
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

  if (!validTargetUrl(input.targetUrl)) {
    return err("dispatch job targetUrl must be an absolute http(s) URL with a host and no user info");
  }

  const source = input.source ?? appSegment;
  for (const [name, v] of [
    ["source", source],
    ["subject", input.subject],
    ["externalId", input.externalId],
    ["messageGroup", input.messageGroup],
    ["descriptor", input.descriptor],
  ] as const) {
    if (v !== undefined && badLength(v, 255)) return err(`${name} must be 1 to 255 characters`);
  }

  let payload = "{}";
  let contentType = input.contentType ?? "application/json";
  if (input.payloadText !== undefined) {
    payload = input.payloadText;
    contentType = input.contentType ?? "text/plain";
  } else if (input.jsonPayload !== undefined) {
    try {
      payload = serializeJson(input.jsonPayload, false);
    } catch (e: unknown) {
      return err(`dispatch job payload: ${e instanceof Error ? e.message : "not writable as JSON"}`);
    }
  }
  if (badLength(contentType, 100)) return err("payloadContentType must be 1 to 100 characters");

  if (input.id !== undefined && !isCanonicalTsid(input.id)) return err(JOB_ID_NOT_TSID);
  for (const name of [
    "eventId",
    "platformClientId",
    "subscriptionId",
    "serviceAccountId",
    "dispatchPoolId",
    "connectionId",
  ] as const) {
    const v = input[name];
    if (v !== undefined && !JOB_ID_RE.test(v)) return err(`${name} must match [0-9A-Za-z_-]{1,17}`);
  }

  for (const name of ["sequence", "timeoutSeconds", "maxRetries"] as const) {
    const v = input[name];
    if (v !== undefined && (!Number.isInteger(v) || v < 1)) {
      return err(`${name} must be at least 1 (the platform turns 0 into its default)`);
    }
  }

  const { kind = "TASK", mode, queue } = input;
  if (kind !== "EVENT" && kind !== "TASK") {
    return err(`dispatch job kind must be EVENT or TASK: ${String(kind)}`);
  }
  if (mode !== undefined && mode !== "IMMEDIATE" && mode !== "NEXT_ON_ERROR" && mode !== "BLOCK_ON_ERROR") {
    return err(`dispatch job mode must be IMMEDIATE, NEXT_ON_ERROR or BLOCK_ON_ERROR: ${String(mode)}`);
  }
  if (queue !== undefined && queue !== "DEFAULT" && queue !== "HIGH_PRIORITY") {
    return err(`dispatch job queue must be DEFAULT or HIGH_PRIORITY: ${queue}`);
  }

  if (input.idempotencyKey !== undefined) {
    if (BLANK_RE.test(input.idempotencyKey) || Buffer.byteLength(input.idempotencyKey, "utf8") > 100) {
      return err("idempotencyKey must not be blank and at most 100 bytes (UTF-8)");
    }
  }

  for (const [idName, id, codeName, code] of [
    ["dispatchPoolId", input.dispatchPoolId, "dispatchPoolCode", input.dispatchPoolCode],
    ["connectionId", input.connectionId, "connectionCode", input.connectionCode],
  ] as const) {
    if (code === undefined) continue;
    if (id !== undefined) return err(`${idName} and ${codeName} cannot both be set`);
    if (badLength(code, 100)) return err(`${codeName} must be 1 to 100 characters`);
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

  // a key given again keeps its first position and takes the new value
  const metadata = [...new Map(input.metadata ?? [])].map(([key, value]) => ({ key, value }));
  if (metadata.length > JOB_METADATA_MAX) return err(`at most ${JOB_METADATA_MAX} metadata entries`);
  if (metadata.some((m) => BLANK_RE.test(m.key))) return err("metadata keys must not be blank");

  return ok({
    ...(input.id !== undefined ? { id: input.id } : {}),
    kind,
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
    ...(metadata.length > 0 ? { metadata } : {}),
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
 * callback after the commit, or both. It is the audit subject only when it names an `auditEntity` and the plan has no aggregate write.
 *
 * Applications call the owning module (`@seroni/mail`, `@seroni/workflow`, ...) instead of making
 * one directly.
 */
export interface ModuleStep {
  /** The client the step was made for; another client than the run's is `CROSS_CLIENT_WRITE`. */
  readonly client: ClientId;
  /**
   * The step code of an unexpected failure: `persist` (default, `PERSIST`); `outbox` (`OUTBOX`) for
   * a step that writes an outbox row of its own type; `push` (`PUSH`). Every step runs in plan order
   * with the aggregate writes, before the events and the dispatch jobs.
   */
  readonly stage?: "persist" | "outbox" | "push";
  /**
   * Set by a module whose step starts a record of its own that is the point of the use case (a long
   * run): the audit row names it, but only when the plan has no aggregate write, whatever the order;
   * the first step that names one wins. Both parts must be non-empty (`INTERNAL` / `INVALID_STATEMENT`).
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
   * Runs once after the commit, in plan order; a promise it returns is awaited. A throw or a
   * rejection is logged and the run stays committed.
   *
   * In a run of its own it runs after the run's commit and before `run` resolves. In a joined run
   * (`runJoined`) it runs after the **caller's** commit, in the order the runs were applied, and
   * so after `runJoined` has resolved: the run queues it on the caller's transaction when its
   * savepoint is released. It never runs when the caller rolls back or the commit fails, and never
   * for a run that was rolled back to its savepoint.
   */
  afterCommit?(): void | Promise<void>;
}

export type WriteStep =
  | { readonly kind: "module"; readonly step: ModuleStep }
  | { readonly kind: "append"; readonly row: unknown; readonly appender: Appender<unknown> }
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

function ownId(aggregate: unknown): string | undefined {
  const id = (aggregate as { readonly id?: unknown } | null | undefined)?.id;
  return typeof id === "number" || (typeof id === "string" && id !== "") ? String(id) : undefined;
}

/** The audit subject an aggregate step gives. */
function aggregateSubject<A>(
  repo: Repository<A, unknown>,
  aggregate: A,
  event: DomainEvent | undefined,
): { readonly auditEntityType?: string; readonly auditEntityId?: string } {
  const id = repo.entityId?.(aggregate) ?? ownId(aggregate) ?? event?.meta.subjectId;
  return {
    ...(repo.entityType !== undefined ? { auditEntityType: repo.entityType } : {}),
    ...(id !== undefined ? { auditEntityId: id } : {}),
  };
}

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
    ...aggregateSubject(repo, wrapper.value, event),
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
    ...aggregateSubject(repo, wrapper.value, event),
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
    ...(hasAggregateWrite(plan) ? {} : aggregateSubject(repo, wrapper.value, event)),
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
    ...(hasAggregateWrite(plan) ? {} : aggregateSubject(repo, wrapper.value, event)),
  };
}

/**
 * Adds a row that is only ever inserted, written in plan order: never version-checked and never the
 * audit subject. It belongs to an aggregate change, so a plan of appends with no aggregate step is
 * refused (`INTERNAL` / `APPEND_ONLY_PLAN`).
 */
export function andAppend<R, E extends DomainEvent>(plan: Plan<E>, row: R, appender: Appender<R>): Plan<E> {
  return {
    ...plan,
    writes: [...plan.writes, { kind: "append", row, appender: appender as Appender<unknown> }],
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

/**
 * Adds a framework module's step after the steps added so far. A step that names an `auditEntity`
 * is the audit subject only when the plan has no aggregate write at all, whatever the order.
 */
export function andStep<E extends DomainEvent>(plan: Plan<E>, step: ModuleStep): Plan<E> {
  return {
    ...plan,
    writes: [...plan.writes, { kind: "module", step }],
  };
}

function hasAggregateWrite(plan: Plan<DomainEvent>): boolean {
  return plan.writes.some((w) => w.kind === "insert" || w.kind === "update" || w.kind === "delete");
}

/**
 * The subject of the plan's audit row (write-path contract section 7): the first aggregate write
 * wherever it sits; else the subject the first module step that names one gives; else the
 * event's subject. A module step is never an aggregate write. Used by the runner.
 */
export function planAuditSubject(plan: Plan<DomainEvent>): { readonly type?: string; readonly id: string } {
  if (!hasAggregateWrite(plan)) {
    for (const w of plan.writes) {
      if (w.kind === "module" && w.step.auditEntity !== undefined) {
        return { type: w.step.auditEntity.type, id: w.step.auditEntity.id };
      }
    }
  }
  const type = plan.auditEntityType ?? plan.primaryEvent.meta.entityType;
  return {
    ...(type !== undefined ? { type } : {}),
    id: plan.auditEntityId ?? plan.primaryEvent.meta.subjectId,
  };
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
  const adoptAudit = !hasAggregateWrite(plan) && hasAggregateWrite(other);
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
