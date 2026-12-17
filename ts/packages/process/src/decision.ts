import { err, formatRfc3339, ok, parseRfc3339, type Instant, type Result } from "@seroni/core";
import { codePointLength, formatGoDuration, goTrimSpace } from "./text.ts";

export type TerminalOutcome = "COMPLETED" | "CANCELLED" | "FAILED";
export type WhenMissing = "START_IF_MISSING" | "DEFER_IF_MISSING" | "IGNORE_IF_MISSING";
export type DecisionOutcome = "TRANSITION" | "NO_OP" | "DEFER" | "FAIL";

export const PROTOCOL_VERSION = 1;

/** `pm_correlations.key_name` and `key_value` column widths (contract section 6.2). */
const MAX_KEY_NAME = 63;
const MAX_KEY_VALUE = 255;
/** `pm_transitions.error_code` column width. */
const MAX_ERROR_CODE = 100;

export interface DecisionError {
  readonly code:
    | "MALFORMED_REQUEST"
    | "DECODE_STATE"
    | "DECODE_EVENT"
    | "HANDLER_FAILED"
    | "INVALID_DECISION";
  /** Never carries event or state data: a handler's own error text stays in `cause`. */
  readonly message: string;
  readonly cause?: unknown;
}

export function decisionError(
  code: DecisionError["code"],
  message: string,
  cause?: unknown,
): DecisionError {
  return cause === undefined ? { code, message } : { code, message, cause };
}

// ---------------------------------------------------------------------------
// Request (contract section 5.2)
// ---------------------------------------------------------------------------

export interface DecisionInstance {
  readonly id: string;
  readonly clientId: string;
  readonly clientCode?: string;
  readonly isNew: boolean;
  readonly state: string;
  readonly version: number;
  readonly correlationId: string;
  readonly keys: Readonly<Record<string, string>>;
  readonly flags: readonly string[];
  readonly data?: unknown;
  readonly createdAt?: string;
}

export interface DecisionTrigger {
  /** `EVENT` or `TIMEOUT`. */
  readonly kind: string;
  readonly eventId?: string;
  readonly eventType?: string;
  readonly occurredAt?: string;
  readonly timeoutLabel?: string;
  readonly data?: unknown;
}

export interface DecisionRequest {
  readonly protocolVersion: number;
  readonly processCode: string;
  readonly processVersion: number;
  readonly scenarioCode?: string;
  readonly instance: DecisionInstance;
  readonly trigger: DecisionTrigger;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Reads a decoded JSON body as a request. An absent field takes the zero value, as Go's decoder does;
 * a field of the wrong type is a problem. All problems are reported together.
 */
export function parseDecisionRequest(raw: unknown): Result<DecisionRequest, readonly string[]> {
  const problems: string[] = [];
  if (!isRecord(raw)) return err(["the request must be a JSON object"]);

  const str = (o: Record<string, unknown>, k: string, path: string): string | undefined => {
    const v = o[k];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") {
      problems.push(`${path}${k} must be a string`);
      return undefined;
    }
    return v;
  };
  const int = (o: Record<string, unknown>, k: string, path: string): number => {
    const v = o[k];
    if (v === undefined || v === null) return 0;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
      problems.push(`${path}${k} must be a non-negative integer`);
      return 0;
    }
    return v;
  };
  const time = (o: Record<string, unknown>, k: string, path: string): string | undefined => {
    const v = str(o, k, path);
    if (v !== undefined && !parseRfc3339(v).ok) problems.push(`${path}${k} must be an RFC 3339 time`);
    return v;
  };

  const protocolVersion = int(raw, "protocolVersion", "");
  const processVersion = int(raw, "processVersion", "");
  const processCode = str(raw, "processCode", "") ?? "";
  const scenarioCode = str(raw, "scenarioCode", "");

  const inst = raw["instance"];
  const trig = raw["trigger"];
  if (!isRecord(inst)) problems.push("instance must be an object");
  if (!isRecord(trig)) problems.push("trigger must be an object");

  let instance: DecisionInstance | undefined;
  if (isRecord(inst)) {
    const keyEntries: (readonly [string, string])[] = [];
    const rawKeys = inst["keys"];
    if (rawKeys !== undefined && rawKeys !== null) {
      if (!isRecord(rawKeys)) problems.push("instance.keys must be an object");
      else {
        for (const [k, v] of Object.entries(rawKeys)) {
          if (typeof v !== "string") problems.push("instance.keys values must be strings");
          else keyEntries.push([k, v]);
        }
      }
    }
    const keys: Record<string, string> = Object.fromEntries(keyEntries);
    const flags: string[] = [];
    const rawFlags = inst["flags"];
    if (rawFlags !== undefined && rawFlags !== null) {
      if (!Array.isArray(rawFlags)) problems.push("instance.flags must be an array");
      else {
        for (const f of rawFlags) {
          if (typeof f !== "string") problems.push("instance.flags entries must be strings");
          else flags.push(f);
        }
      }
    }
    const isNew = inst["isNew"];
    if (isNew !== undefined && isNew !== null && typeof isNew !== "boolean") {
      problems.push("instance.isNew must be a boolean");
    }
    const clientCode = str(inst, "clientCode", "instance.");
    const createdAt = time(inst, "createdAt", "instance.");
    const data = inst["data"];
    instance = {
      id: str(inst, "id", "instance.") ?? "",
      clientId: str(inst, "clientId", "instance.") ?? "",
      ...(clientCode !== undefined ? { clientCode } : {}),
      isNew: isNew === true,
      state: str(inst, "state", "instance.") ?? "",
      version: int(inst, "version", "instance."),
      correlationId: str(inst, "correlationId", "instance.") ?? "",
      keys,
      flags,
      ...(data !== undefined && data !== null ? { data } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
    };
  }

  let trigger: DecisionTrigger | undefined;
  if (isRecord(trig)) {
    const eventId = str(trig, "eventId", "trigger.");
    const eventType = str(trig, "eventType", "trigger.");
    const occurredAt = time(trig, "occurredAt", "trigger.");
    const timeoutLabel = str(trig, "timeoutLabel", "trigger.");
    const data = trig["data"];
    trigger = {
      kind: str(trig, "kind", "trigger.") ?? "",
      ...(eventId !== undefined ? { eventId } : {}),
      ...(eventType !== undefined ? { eventType } : {}),
      ...(occurredAt !== undefined ? { occurredAt } : {}),
      ...(timeoutLabel !== undefined ? { timeoutLabel } : {}),
      ...(data !== undefined && data !== null ? { data } : {}),
    };
  }

  if (problems.length > 0 || instance === undefined || trigger === undefined) return err(problems);
  return ok({
    protocolVersion,
    processCode,
    processVersion,
    ...(scenarioCode !== undefined ? { scenarioCode } : {}),
    instance,
    trigger,
  });
}

// ---------------------------------------------------------------------------
// Response (contract section 5.2)
// ---------------------------------------------------------------------------

export interface DecisionJobOutput {
  readonly code: string;
  readonly messageGroup?: string;
  readonly idempotencyKeySuffix?: string;
  readonly scheduledFor?: string;
  readonly payload?: unknown;
}

export interface DecisionEventOutput {
  readonly eventType: string;
  readonly subject?: string;
  readonly data?: unknown;
}

export interface DecisionTimeout {
  readonly after: string;
  readonly label?: string;
}

/** The wire response. Optional parts are absent, not empty, as in Go's `omitempty`. */
export interface DecisionResponse {
  readonly outcome: DecisionOutcome;
  readonly nextState?: string;
  readonly data?: unknown;
  readonly bindKeys?: Readonly<Record<string, string>>;
  readonly setFlags?: readonly string[];
  readonly attributes?: Readonly<Record<string, string>>;
  readonly dispatchJobs?: readonly DecisionJobOutput[];
  readonly events?: readonly DecisionEventOutput[];
  readonly timeout?: DecisionTimeout;
  readonly delaySeconds?: number;
  readonly reason?: string;
  readonly errorCode?: string;
  readonly message?: string;
}

export interface DispatchOptions {
  readonly messageGroup?: string;
  readonly idempotencyKeySuffix?: string;
  readonly scheduledFor?: Instant;
}

interface JobSpec {
  readonly code: string;
  readonly payload: unknown;
  readonly options: DispatchOptions;
}

interface EventSpec {
  readonly eventType: string;
  readonly subject: string | undefined;
  readonly data: unknown;
}

interface DecisionState<S> {
  readonly outcome: DecisionOutcome;
  readonly nextState?: string;
  readonly data?: S;
  readonly bindKeys: readonly (readonly [string, string])[];
  readonly setFlags: readonly string[];
  readonly attributes: readonly (readonly [string, string])[];
  readonly jobs: readonly JobSpec[];
  readonly events: readonly EventSpec[];
  readonly timeout?: { readonly afterMs: number; readonly label: string };
  readonly delaySeconds: number;
  readonly reason?: string;
  readonly errorCode?: string;
  readonly message?: string;
}

/**
 * What a handler returns. Immutable: every method returns a new decision. `toResponse()` checks it and
 * gives the wire form; nothing is validated before that, so a chain never throws.
 */
export class Decision<S = unknown> {
  readonly #s: DecisionState<S>;

  private constructor(s: DecisionState<S>) {
    this.#s = s;
  }

  /** Moves the instance to `nextState`. `data`, when given, replaces the stored state. */
  static goTo<S = unknown>(nextState: string, data?: S): Decision<S> {
    return new Decision<S>({
      outcome: "TRANSITION",
      nextState,
      ...(data !== undefined ? { data } : {}),
      bindKeys: [],
      setFlags: [],
      attributes: [],
      jobs: [],
      events: [],
      delaySeconds: 0,
    });
  }

  /** Acknowledges the event and leaves the state as it is. */
  static noOp<S = unknown>(): Decision<S> {
    return new Decision<S>(blank<S>("NO_OP"));
  }

  /** Asks the platform to redeliver after `delayMs`; the wire carries whole seconds, at least one. */
  static defer<S = unknown>(delayMs: number, reason = ""): Decision<S> {
    const secs = Math.max(Number.isFinite(delayMs) ? Math.trunc(delayMs / 1000) : 0, 1);
    return new Decision<S>({
      ...blank<S>("DEFER"),
      delaySeconds: secs,
      ...(reason !== "" ? { reason } : {}),
    });
  }

  /** Ends the instance as FAILED with a business error that is not retried. */
  static fail<S = unknown>(errorCode: string, message = ""): Decision<S> {
    return new Decision<S>({
      ...blank<S>("FAIL"),
      errorCode,
      ...(message !== "" ? { message } : {}),
    });
  }

  get outcome(): DecisionOutcome {
    return this.#s.outcome;
  }

  /** Adds a correlation key, so a later event that knows only this key finds the same instance. */
  bindKey(key: string, value: string): Decision<S> {
    return this.#with({ bindKeys: [...this.#s.bindKeys.filter(([k]) => k !== key), [key, value]] });
  }

  /** Sets a join-barrier flag. */
  setFlag(flag: string): Decision<S> {
    return this.#with({ setFlags: [...this.#s.setFlags, flag] });
  }

  attribute(name: string, value: string): Decision<S> {
    return this.#with({
      attributes: [...this.#s.attributes.filter(([k]) => k !== name), [name, value]],
    });
  }

  /** Requests one DispatchJob, committed with the transition. */
  dispatch(code: string, payload?: unknown, options: DispatchOptions = {}): Decision<S> {
    return this.#with({ jobs: [...this.#s.jobs, { code, payload, options }] });
  }

  emitEvent(eventType: string, data?: unknown, subject?: string): Decision<S> {
    return this.#with({ events: [...this.#s.events, { eventType, subject, data }] });
  }

  /** Overrides the timeout of the state being entered. */
  timeout(afterMs: number, label = ""): Decision<S> {
    return this.#with({ timeout: { afterMs, label } });
  }

  #with(patch: Partial<DecisionState<S>>): Decision<S> {
    return new Decision<S>({ ...this.#s, ...patch });
  }

  /** Checks the decision and returns the wire response, or every problem found. */
  toResponse(): Result<DecisionResponse, DecisionError> {
    const s = this.#s;
    const problems: string[] = [];
    const blankText = (v: string): boolean => goTrimSpace(v) === "";

    if (s.outcome === "TRANSITION" && (s.nextState === undefined || blankText(s.nextState))) {
      problems.push("a transition needs a next state");
    }
    if (s.outcome === "FAIL") {
      if (s.errorCode === undefined || blankText(s.errorCode)) problems.push("a failure needs an error code");
      else if (codePointLength(s.errorCode) > MAX_ERROR_CODE) {
        problems.push(`the error code is longer than ${MAX_ERROR_CODE} characters`);
      }
    }
    for (const [k, v] of s.bindKeys) {
      if (blankText(k) || codePointLength(k) > MAX_KEY_NAME) {
        problems.push(`bound key names must be 1 to ${MAX_KEY_NAME} characters`);
      }
      if (v === "" || codePointLength(v) > MAX_KEY_VALUE) {
        problems.push(`bound key values must be 1 to ${MAX_KEY_VALUE} characters`);
      }
    }
    for (const f of s.setFlags) {
      if (blankText(f)) problems.push("a flag name must not be blank");
    }
    for (const [k] of s.attributes) {
      if (blankText(k)) problems.push("an attribute name must not be blank");
    }
    const jobs: DecisionJobOutput[] = [];
    s.jobs.forEach((j, i) => {
      if (blankText(j.code)) problems.push(`dispatch job ${i}: the code must not be blank`);
      const payload = serialisable(j.payload);
      if (!payload.ok) problems.push(`dispatch job ${i}: the payload is not JSON`);
      jobs.push({
        code: j.code,
        ...(j.options.messageGroup ? { messageGroup: j.options.messageGroup } : {}),
        ...(j.options.idempotencyKeySuffix
          ? { idempotencyKeySuffix: j.options.idempotencyKeySuffix }
          : {}),
        ...(j.options.scheduledFor !== undefined
          ? { scheduledFor: formatRfc3339(j.options.scheduledFor) }
          : {}),
        ...(j.payload !== undefined ? { payload: j.payload } : {}),
      });
    });
    s.events.forEach((e, i) => {
      if (blankText(e.eventType)) problems.push(`event ${i}: the event type must not be blank`);
      if (!serialisable(e.data).ok) problems.push(`event ${i}: the data is not JSON`);
    });
    if (s.data !== undefined && !serialisable(s.data).ok) problems.push("the state data is not JSON");
    if (s.timeout !== undefined && !(s.timeout.afterMs > 0)) {
      problems.push("a timeout override must be positive");
    }

    if (problems.length > 0) {
      return err(decisionError("INVALID_DECISION", `invalid decision: ${problems.join("; ")}`));
    }

    return ok({
      outcome: s.outcome,
      ...(s.nextState !== undefined ? { nextState: s.nextState } : {}),
      ...(s.data !== undefined ? { data: s.data } : {}),
      ...(s.bindKeys.length > 0 ? { bindKeys: Object.fromEntries(s.bindKeys) } : {}),
      ...(s.setFlags.length > 0 ? { setFlags: [...s.setFlags] } : {}),
      ...(s.attributes.length > 0 ? { attributes: Object.fromEntries(s.attributes) } : {}),
      ...(jobs.length > 0 ? { dispatchJobs: jobs } : {}),
      ...(s.events.length > 0
        ? {
            events: s.events.map((e) => ({
              eventType: e.eventType,
              ...(e.subject ? { subject: e.subject } : {}),
              ...(e.data !== undefined ? { data: e.data } : {}),
            })),
          }
        : {}),
      ...(s.timeout !== undefined
        ? {
            timeout: {
              after: formatGoDuration(s.timeout.afterMs),
              ...(s.timeout.label !== "" ? { label: s.timeout.label } : {}),
            },
          }
        : {}),
      ...(s.delaySeconds > 0 ? { delaySeconds: s.delaySeconds } : {}),
      ...(s.reason !== undefined ? { reason: s.reason } : {}),
      ...(s.errorCode !== undefined ? { errorCode: s.errorCode } : {}),
      ...(s.message !== undefined ? { message: s.message } : {}),
    });
  }
}

function blank<S>(outcome: DecisionOutcome): DecisionState<S> {
  return {
    outcome,
    bindKeys: [],
    setFlags: [],
    attributes: [],
    jobs: [],
    events: [],
    delaySeconds: 0,
  };
}

function serialisable(v: unknown): Result<true, true> {
  if (v === undefined) return ok(true);
  try {
    return JSON.stringify(v) === undefined ? err(true) : ok(true);
  } catch {
    return err(true);
  }
}

/** The response body, in the field order of Go's struct. */
export function encodeDecisionResponse(resp: DecisionResponse): string {
  return JSON.stringify(resp);
}
