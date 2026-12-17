import {
  PrincipalId,
  err,
  ok,
  type Context,
  type Result,
} from "@seroni/core";
import type { Tx } from "@seroni/db";
import { checkContentType, checkKey } from "@seroni/objectstore";
import type { JsonObject } from "@seroni/usecase";
import {
  DEFAULT_MAX_ACTIVE,
  DEFAULT_STEP_ATTEMPTS,
  DEFAULT_TIME_LIMIT_MS,
  MAX_PROGRESS_DETAIL_BYTES,
  MAX_TIME_LIMIT_MS,
  MIN_TIME_LIMIT_MS,
  RunErrorCode,
} from "./constants.ts";
import type { RunRecord } from "./record.ts";

declare const TYPES: unique symbol;

const KIND_NAME_RE = /^[a-z][a-z0-9-]{0,62}$/;
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{0,99}$/;

/** Limits of a kind (contract section 4); every one is optional and has a default. */
export interface KindLimits {
  /** Runs of the kind a client may have QUEUED or RUNNING at once: 1 to 1000, default 2. */
  readonly maxActive?: number;
  /** How long after creation an unfinished run is failed: 1 minute to 24 hours, default 1 hour. */
  readonly timeLimitMs?: number;
  /** Failed attempts of one step in a row before the run is failed: 1 to 20, default 5. */
  readonly stepAttempts?: number;
}

export interface KindOptions<P, C> extends KindLimits {
  /** The checkpoint of a run that has not committed a step yet (the type's zero value). */
  readonly initialCheckpoint: () => C;
  /** Turns the stored parameters into `P`; an error fails the run with `PARAMS_INVALID`. */
  readonly parseParams?: (raw: unknown) => Result<P, string>;
  /** Turns the stored checkpoint into `C`; an error fails the run with `CHECKPOINT_INVALID`. */
  readonly parseCheckpoint?: (raw: unknown) => Result<C, string>;
}

/**
 * One sort of long-running work: its name, its limits and the three types it uses. `P` is what a
 * run was asked to do, `C` where the work is, `R` the small result. Each is stored as JSON. Make
 * one with {@link defineKind}.
 */
export interface Kind<P, C, R> {
  readonly name: string;
  readonly maxActive: number;
  readonly timeLimitMs: number;
  readonly stepAttempts: number;
  readonly initialCheckpoint: () => C;
  readonly parseParams?: (raw: unknown) => Result<P, string>;
  readonly parseCheckpoint?: (raw: unknown) => Result<C, string>;
  /** Type-level only. */
  readonly [TYPES]?: { readonly p: P; readonly c: C; readonly r: R };
}

/** Declares a kind. It never throws: a name or limit that breaks a rule is reported by `Runs.handle`. */
export function defineKind<P, C, R>(name: string, opts: KindOptions<P, C>): Kind<P, C, R> {
  return Object.freeze({
    name,
    maxActive: opts.maxActive ?? DEFAULT_MAX_ACTIVE,
    timeLimitMs: opts.timeLimitMs ?? DEFAULT_TIME_LIMIT_MS,
    stepAttempts: opts.stepAttempts ?? DEFAULT_STEP_ATTEMPTS,
    initialCheckpoint: opts.initialCheckpoint,
    ...(opts.parseParams !== undefined ? { parseParams: opts.parseParams } : {}),
    ...(opts.parseCheckpoint !== undefined ? { parseCheckpoint: opts.parseCheckpoint } : {}),
  });
}

/** The rules of section 4 a kind can break; empty when it is fine. */
export function kindProblems(k: Kind<unknown, unknown, unknown>): string[] {
  const out: string[] = [];
  if (!KIND_NAME_RE.test(k.name)) {
    out.push(`the kind's name ${JSON.stringify(k.name)} must match [a-z][a-z0-9-]{0,62}`);
  }
  if (!Number.isInteger(k.maxActive) || k.maxActive < 1 || k.maxActive > 1000) {
    out.push(`maxActive must be 1 to 1000, was ${k.maxActive}`);
  }
  if (!(k.timeLimitMs >= MIN_TIME_LIMIT_MS && k.timeLimitMs <= MAX_TIME_LIMIT_MS)) {
    out.push(`timeLimitMs must be 1 minute to 24 hours, was ${k.timeLimitMs}`);
  }
  if (!Number.isInteger(k.stepAttempts) || k.stepAttempts < 1 || k.stepAttempts > 20) {
    out.push(`stepAttempts must be 1 to 20, was ${k.stepAttempts}`);
  }
  if (typeof k.initialCheckpoint !== "function") {
    out.push("initialCheckpoint must be a function");
  }
  return out;
}

/**
 * How far a run is: a count done and the whole (0 when unknown), and an optional detail of the
 * application's own, a JSON object of at most 4,096 bytes. A push carries the two counts only.
 */
export interface Progress {
  readonly done: number;
  readonly total: number;
  readonly detail?: JsonObject;
}

/**
 * The large result of a run: a value the step wrote to an object store itself. `fileName`
 * (`[A-Za-z0-9][A-Za-z0-9._-]{0,99}`) is what a download is called.
 */
export interface ResultObject {
  readonly store: string;
  readonly key: string;
  readonly contentType?: string;
  readonly fileName?: string;
  readonly bytes: number;
}

/** What a step decided; make one with `step.continue`, `step.done`, `step.doneWithObject` or `step.fail`. */
export type Outcome<C, R> =
  | { readonly kind: "continue"; readonly checkpoint: C; readonly progress: Progress }
  | { readonly kind: "done"; readonly result: R; readonly object?: ResultObject }
  | { readonly kind: "fail"; readonly code: string; readonly message: string };

/**
 * What a step function is given. What it writes through `tx` commits with the checkpoint or not
 * at all; anything it does outside `tx` (an object-store write, an HTTP call) can happen again
 * when the step is repeated and must be safe to repeat. The step never commits or rolls back `tx`.
 */
export interface Step<P, C, R> {
  /** The run's id. */
  readonly run: string;
  readonly params: P;
  /** What the step before returned with `continue`; the kind's initial checkpoint for the first. */
  readonly checkpoint: C;
  /** How many steps have committed: 0 for the first. */
  readonly number: number;
  /** 1, or more when this step failed before. */
  readonly attempt: number;
  /** The principal that started the run, a fact about it: the step runs as the service principal. */
  readonly startedBy: PrincipalId | undefined;
  readonly tx: Tx;
  /** Ends when the delivery that runs this step is cut short. */
  readonly signal: AbortSignal | undefined;
  /** More to do: `next` is where the next step starts, `progress` how far the run is. */
  continue(next: C, progress: Progress): Outcome<C, R>;
  /** Ends the run SUCCEEDED with its result. */
  done(result: R): Outcome<C, R>;
  /** Ends the run SUCCEEDED with its result and an object the step has already written. */
  doneWithObject(result: R, object: ResultObject): Outcome<C, R>;
  /** Ends the run FAILED for good with a code (`[A-Z][A-Z0-9_]*`) and a message for the reader. */
  fail(code: string, message: string): Outcome<C, R>;
}

/**
 * The work of a kind: one bounded step (aim for a second or two). A thrown error rolls the step's
 * transaction back and has the step tried again after a wait, up to the kind's `stepAttempts`.
 */
export type StepFunction<P, C, R> = (ctx: Context, step: Step<P, C, R>) => Promise<Outcome<C, R>>;

/** Throws the error of a failed result, for a step that wants a failed statement to be a failed attempt. */
export function orThrow<T>(res: Result<T, { readonly message: string }>): T {
  if (res.ok) return res.value;
  throw new Error(res.error.message);
}

/** A step output with its values encoded. */
export type StepOutput =
  | {
      readonly kind: "continue";
      readonly checkpoint: string;
      readonly done: number;
      readonly total: number;
      readonly detail: string | undefined;
    }
  | { readonly kind: "done"; readonly result: string; readonly object: ResultObject | undefined }
  | { readonly kind: "fail"; readonly code: string; readonly message: string };

/** A stored value that no longer decodes, or an outcome a step may not return: never retried. */
export class FatalStepError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "FatalStepError";
    this.code = code;
  }
}

/** A kind with its types erased: what the worker holds. */
export interface Work {
  readonly kind: Kind<unknown, unknown, unknown>;
  run(
    ctx: Context,
    input: { readonly rec: RunRecord; readonly tx: Tx; readonly signal: AbortSignal | undefined },
  ): Promise<StepOutput>;
}

export interface Limits {
  readonly maxCheckpoint: number;
  readonly maxResult: number;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function encode(value: unknown): Result<string, string> {
  try {
    const text = JSON.stringify(value === undefined ? null : value);
    if (text === undefined) return err("the value cannot be written as JSON");
    return ok(text);
  } catch (e: unknown) {
    return err(e instanceof Error ? e.message : String(e));
  }
}

function decode<T>(
  code: string,
  text: string,
  parse: ((raw: unknown) => Result<T, string>) | undefined,
): T {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e: unknown) {
    throw new FatalStepError(code, e instanceof Error ? e.message : String(e));
  }
  if (parse === undefined) return raw as T;
  const parsed = parse(raw);
  if (!parsed.ok) throw new FatalStepError(code, parsed.error);
  return parsed.value;
}

/** Checks a result object against section 11; returns the problem, if any. */
export function checkResultObject(o: ResultObject): string | undefined {
  if (typeof o.store !== "string" || o.store.length === 0) {
    return "a result object needs the name of its store";
  }
  const key = checkKey(o.key);
  if (!key.ok) return key.error.message;
  const ct = checkContentType(o.contentType ?? "");
  if (!ct.ok) return ct.error.message;
  if (o.fileName !== undefined && o.fileName !== "" && !FILE_NAME_RE.test(o.fileName)) {
    return "a result object's file name must match [A-Za-z0-9][A-Za-z0-9._-]{0,99}";
  }
  if (!Number.isInteger(o.bytes) || o.bytes < 0) {
    return "a result object's size must be a non-negative integer";
  }
  return undefined;
}

function encodeOutcome<C, R>(out: Outcome<C, R>, limits: Limits): StepOutput {
  switch (out.kind) {
    case "continue": {
      const cp = encode(out.checkpoint);
      if (!cp.ok) throw new FatalStepError(RunErrorCode.CHECKPOINT_INVALID, cp.error);
      const size = byteLength(cp.value);
      if (size > limits.maxCheckpoint) {
        throw new FatalStepError(
          RunErrorCode.CHECKPOINT_TOO_LARGE,
          `the checkpoint is ${size} bytes, more than ${limits.maxCheckpoint} (longrun.max-checkpoint-bytes)`,
        );
      }
      const p = out.progress;
      if (!Number.isInteger(p.done) || !Number.isInteger(p.total) || p.done < 0 || p.total < 0) {
        throw new FatalStepError(
          RunErrorCode.PROGRESS_INVALID,
          "a progress count must be a non-negative integer",
        );
      }
      let detail: string | undefined;
      if (p.detail !== undefined) {
        const enc = encode(p.detail);
        if (!enc.ok) throw new FatalStepError(RunErrorCode.PROGRESS_INVALID, enc.error);
        if (!enc.value.startsWith("{")) {
          throw new FatalStepError(RunErrorCode.PROGRESS_INVALID, "the progress detail must be a JSON object");
        }
        if (byteLength(enc.value) > MAX_PROGRESS_DETAIL_BYTES) {
          throw new FatalStepError(
            RunErrorCode.PROGRESS_INVALID,
            `the progress detail is ${byteLength(enc.value)} bytes, more than ${MAX_PROGRESS_DETAIL_BYTES}`,
          );
        }
        detail = enc.value;
      }
      return { kind: "continue", checkpoint: cp.value, done: p.done, total: p.total, detail };
    }
    case "done": {
      const res = encode(out.result);
      if (!res.ok) throw new FatalStepError(RunErrorCode.RESULT_INVALID, res.error);
      const size = byteLength(res.value);
      if (size > limits.maxResult) {
        throw new FatalStepError(
          RunErrorCode.RESULT_TOO_LARGE,
          `the result is ${size} bytes, more than ${limits.maxResult} (longrun.max-result-bytes)`,
        );
      }
      if (out.object !== undefined) {
        const problem = checkResultObject(out.object);
        if (problem !== undefined) throw new FatalStepError(RunErrorCode.RESULT_INVALID, problem);
      }
      return { kind: "done", result: res.value, object: out.object };
    }
    case "fail": {
      if (typeof out.code !== "string" || !ERROR_CODE_RE.test(out.code)) {
        throw new Error("the step failed the run without a code of the form [A-Z][A-Z0-9_]*");
      }
      return { kind: "fail", code: out.code, message: out.message };
    }
    default:
      throw new Error("the step returned no outcome");
  }
}

/** Wraps a typed step function: decodes the record's values, calls the step, encodes what it returned. */
export function erase<P, C, R>(
  kind: Kind<P, C, R>,
  step: StepFunction<P, C, R>,
  limits: Limits,
): Work {
  return {
    kind: kind as unknown as Kind<unknown, unknown, unknown>,
    async run(ctx, input) {
      const rec = input.rec;
      const params = decode(RunErrorCode.PARAMS_INVALID, rec.params, kind.parseParams);
      const checkpoint =
        rec.checkpoint === undefined
          ? kind.initialCheckpoint()
          : decode(RunErrorCode.CHECKPOINT_INVALID, rec.checkpoint, kind.parseCheckpoint);
      let startedBy: PrincipalId | undefined;
      if (rec.principal !== undefined) {
        const p = PrincipalId.parse(rec.principal);
        if (p.ok) startedBy = p.value;
      }
      const s: Step<P, C, R> = {
        run: rec.id,
        params,
        checkpoint,
        number: rec.steps,
        attempt: rec.stepFailures + 1,
        startedBy,
        tx: input.tx,
        signal: input.signal,
        continue: (next, progress) => ({ kind: "continue", checkpoint: next, progress }),
        done: (result) => ({ kind: "done", result }),
        doneWithObject: (result, object) => ({ kind: "done", result, object }),
        fail: (code, message) => ({ kind: "fail", code, message }),
      };
      const out = await step(ctx, s);
      return encodeOutcome(out, limits);
    },
  };
}

/** The key the module proposes for a run's result object: `long-runs/{client}/{run}/{fileName}`. */
export function objectKey(client: string, run: string, fileName: string): string {
  return `${objectPrefix(client)}${run}/${fileName}`;
}

/** The prefix of every key {@link objectKey} gives for `client`; ends with `/`. */
export function objectPrefix(client: string): string {
  return `long-runs/${client}/`;
}
