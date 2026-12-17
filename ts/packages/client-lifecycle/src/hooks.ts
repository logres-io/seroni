import { createHash } from "node:crypto";
import {
  err,
  ok,
  startupError,
  type ClientId,
  type Context,
  type Instant,
  type Result,
  type StartupError,
} from "@seroni/core";
import type { Tx } from "@seroni/db";
import {
  writeStream,
  type ObjectStore,
  type ObjectStoreError,
} from "@seroni/objectstore";
import { MODULE_ID } from "./migrations.ts";
import type { Client } from "./state.ts";

/** Lifecycle hook points (`docs/contracts/tenant-lifecycle.md` §6). */
export const HookPoints = {
  ON_ONBOARD: "on-onboard",
  ON_SUSPEND: "on-suspend",
  ON_RESUME: "on-resume",
  ON_EXPORT: "on-export",
  BEFORE_ERASE: "before-erase",
  ON_PURGE: "on-purge",
} as const;

export type HookPoint = (typeof HookPoints)[keyof typeof HookPoints];

export const HOOK_NAME_RE = /^[a-z][a-z0-9-]{0,62}$/;
export const EXPORT_FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** Rows legally retained by a purge hook (contract §9.4). */
export interface Kept {
  readonly count: number;
  readonly basis: string;
  readonly until: Instant;
}

/** Summary of what one hook (or built-in purge unit) did, recorded on the run result and purge proof. */
export interface HookCount {
  readonly name: string;
  readonly point: string;
  readonly count: number;
  readonly kept?: number;
  readonly basis?: string;
  readonly until?: Instant;
  readonly remaining?: number;
}

/** Decision returned by a lifecycle hook step. */
export type HookOutcome<C> =
  | { readonly kind: "continue"; readonly next: C }
  | {
      readonly kind: "done";
      readonly count: number;
      readonly kept?: Kept;
      readonly remaining?: number;
    }
  | {
      readonly kind: "fail";
      readonly code: string;
      readonly message: string;
    };

export const HookOutcomes = {
  continue<C>(next: C): HookOutcome<C> {
    return { kind: "continue", next };
  },
  done<C = never>(
    count: number,
    opts?: { readonly kept?: Kept; readonly remaining?: number },
  ): HookOutcome<C> {
    return {
      kind: "done",
      count,
      ...(opts?.kept !== undefined ? { kept: opts.kept } : {}),
      ...(opts?.remaining !== undefined ? { remaining: opts.remaining } : {}),
    };
  },
  fail<C = never>(code: string, message: string): HookOutcome<C> {
    return { kind: "fail", code, message };
  },
} as const;

/**
 * Execution context passed to a lifecycle hook step (contract §6).
 * Writes performed through `tx` commit atomically with the checkpoint.
 * Delete and read strictly by `ctx.client`, never by anything stored in `checkpoint`.
 */
export interface HookStep<C> {
  readonly client: Client;
  readonly ctx: Context;
  readonly tx: Tx;
  readonly checkpoint: C | undefined;
  readonly first: boolean;
  readonly runId: string;
  readonly number: number;
  continue(next: C): HookOutcome<C>;
  done(count: number, opts?: { readonly kept?: Kept; readonly remaining?: number }): HookOutcome<C>;
  fail(code: string, message: string): HookOutcome<C>;
}

/** One file written by an export hook, recorded in `manifest.json` (contract §9.2). */
export interface ExportFile {
  readonly hook: string;
  readonly name: string;
  readonly key: string;
  readonly contentType?: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** Export `manifest.json` written at the end of a `client-export` run. */
export interface Manifest {
  readonly client: string;
  readonly run: string;
  readonly createdAt: string;
  readonly files: readonly ExportFile[];
}

/** File writer handed to an `onExport` hook step. */
export class ExportFiles {
  readonly #store: ObjectStore;
  readonly #client: ClientId;
  readonly #runId: string;
  readonly #hook: string;
  #written: ExportFile[] = [];

  constructor(store: ObjectStore, client: ClientId, runId: string, hook: string) {
    this.#store = store;
    this.#client = client;
    this.#runId = runId;
    this.#hook = hook;
  }

  /**
   * Writes one export file under `clients/{client}/exports/{run}/{hook}/{name}`,
   * recording its byte length and lowercase hex SHA-256 digest for `manifest.json`.
   * Repeating a step overwrites the same key idempotently.
   */
  async write(
    name: string,
    contentType: string,
    content: Uint8Array | string,
  ): Promise<Result<ExportFile, ObjectStoreError>> {
    if (!EXPORT_FILE_NAME_RE.test(name) || name === "manifest.json") {
      return err({
        kind: "invalid-argument",
        code: "INVALID_ARGUMENT",
        message:
          "clientlifecycle: an export file's name must match [A-Za-z0-9][A-Za-z0-9._-]{0,99} and not be manifest.json",
      });
    }
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    const key = `clients/${this.#client}/exports/${this.#runId}/${this.#hook}/${name}`;
    const sha256 = createHash("sha256").update(bytes).digest("hex");

    const streamRes = await writeStream(this.#store, key, bytes, {
      contentType,
      size: bytes.byteLength,
    });
    if (!streamRes.ok) {
      if (streamRes.error.kind === "unsupported") {
        const putRes = await this.#store.putObject(key, bytes, contentType);
        if (!putRes.ok) return putRes;
      } else {
        return streamRes;
      }
    }

    const file: ExportFile = {
      hook: this.#hook,
      name,
      key,
      ...(contentType.length > 0 ? { contentType } : {}),
      bytes: bytes.byteLength,
      sha256,
    };
    this.#written = this.#written.filter((e) => e.key !== key);
    this.#written.push(file);
    return ok(file);
  }

  /** @internal */
  _takeWritten(): ExportFile[] {
    const out = this.#written;
    this.#written = [];
    return out;
  }
}

/** Execution context passed to an `onExport` hook step. */
export interface ExportStep<C> extends HookStep<C> {
  readonly files: ExportFiles;
  write(
    name: string,
    contentType: string,
    content: Uint8Array | string,
  ): Promise<Result<ExportFile, ObjectStoreError>>;
}

export type HookStepFn<C> = (
  step: HookStep<C>,
) => Promise<HookOutcome<C> | Result<HookOutcome<C>, string>> | HookOutcome<C> | Result<HookOutcome<C>, string>;

export type ExportHookStepFn<C> = (
  step: ExportStep<C>,
) => Promise<HookOutcome<C> | Result<HookOutcome<C>, string>> | HookOutcome<C> | Result<HookOutcome<C>, string>;

export type HookCallError =
  | { readonly kind: "fatal"; readonly code: string; readonly message: string }
  | { readonly kind: "transient"; readonly message: string };

export type ErasedHookOutcome =
  | { readonly kind: "continue"; readonly next: unknown }
  | { readonly kind: "done"; readonly count: HookCount }
  | { readonly kind: "fail"; readonly code: string; readonly message: string };

export interface HookInput {
  readonly client: Client;
  readonly ctx: Context;
  readonly tx: Tx;
  /** What the hook's step before continued with, as JSON gives it back; undefined for its first step. */
  readonly checkpoint: unknown;
  readonly runId: string;
  readonly number: number;
  readonly files?: ExportFiles;
}

export interface RegisteredHook {
  readonly name: string;
  readonly point: HookPoint;
  call(input: HookInput): Promise<Result<ErasedHookOutcome, HookCallError>>;
}

/** The hooks of the application, in registration order per hook point; closed when it starts. */
export class HookTable {
  readonly #hooks = new Map<HookPoint, RegisteredHook[]>();
  readonly #hasExportStore: boolean;
  #sealed = false;

  constructor(hasExportStore: boolean) {
    this.#hasExportStore = hasExportStore;
  }

  seal(): void {
    this.#sealed = true;
  }

  add(hook: RegisteredHook): Result<void, StartupError> {
    const refuse = (message: string): Result<void, StartupError> =>
      err(startupError([{ module: MODULE_ID, key: `${hook.point} ${hook.name}`, message }]));
    if (!HOOK_NAME_RE.test(hook.name)) return refuse("a hook's name must match [a-z][a-z0-9-]{0,62}");
    if (this.#sealed) {
      return refuse("hooks are registered in the build function, before the application starts");
    }
    if (hook.point === HookPoints.ON_EXPORT && !this.#hasExportStore) {
      return refuse("an export hook needs the store the export is written to (exportStore)");
    }
    const list = this.#hooks.get(hook.point) ?? [];
    if (list.some((h) => h.name === hook.name)) {
      return refuse("two hooks with one name at one hook point");
    }
    this.#hooks.set(hook.point, [...list, hook]);
    return ok(undefined);
  }

  /** The hooks of a point in the order they run: the order of registration, reversed for a purge. */
  at(point: HookPoint): readonly RegisteredHook[] {
    const list = this.#hooks.get(point) ?? [];
    return point === HookPoints.ON_PURGE ? [...list].reverse() : list;
  }

  has(point: HookPoint): boolean {
    return this.#hooks.has(point);
  }
}

function isResultOutcome<C>(
  val: HookOutcome<C> | Result<HookOutcome<C>, string>,
): val is Result<HookOutcome<C>, string> {
  return typeof val === "object" && val !== null && "ok" in val;
}

function baseStep<C>(input: HookInput): HookStep<C> {
  return {
    client: input.client,
    ctx: input.ctx,
    tx: input.tx,
    checkpoint: input.checkpoint as C | undefined,
    first: input.checkpoint === undefined,
    runId: input.runId,
    number: input.number,
    continue: (next) => HookOutcomes.continue(next),
    done: (count, opts) => HookOutcomes.done(count, opts),
    fail: (code, message) => HookOutcomes.fail(code, message),
  };
}

const fatal = (code: string, message: string): Result<never, HookCallError> =>
  err({ kind: "fatal", code, message });

function encodeOutcome<C>(
  point: HookPoint,
  name: string,
  outcome: HookOutcome<C>,
): Result<ErasedHookOutcome, HookCallError> {
  switch (outcome.kind) {
    case "continue": {
      try {
        // the next step sees what JSON gives back, in a run and in process alike
        return ok({ kind: "continue", next: JSON.parse(JSON.stringify(outcome.next ?? null)) as unknown });
      } catch (e: unknown) {
        return fatal("CHECKPOINT_INVALID", e instanceof Error ? e.message : String(e));
      }
    }
    case "done": {
      const { count, kept } = outcome;
      const remaining = outcome.remaining ?? 0;
      if (count < 0 || remaining < 0 || (kept !== undefined && kept.count < 0)) {
        return fatal("OUTCOME_INVALID", "a count cannot be negative");
      }
      if (kept !== undefined && kept.count > 0 && kept.basis.trim().length === 0) {
        return fatal("OUTCOME_INVALID", "kept rows need a basis and a date");
      }
      if (
        point !== HookPoints.ON_PURGE &&
        (remaining !== 0 || (kept !== undefined && (kept.count !== 0 || kept.basis.length > 0)))
      ) {
        return fatal("OUTCOME_INVALID", "only a purge hook may say what it kept or what is left");
      }
      const hc: HookCount = {
        name,
        point,
        count,
        ...(kept !== undefined && kept.count > 0 ? { kept: kept.count } : {}),
        ...(kept !== undefined && kept.basis.length > 0 ? { basis: kept.basis } : {}),
        ...(kept !== undefined ? { until: kept.until } : {}),
        ...(remaining > 0 ? { remaining } : {}),
      };
      return ok({ kind: "done", count: hc });
    }
    case "fail":
      return ok({ kind: "fail", code: outcome.code, message: outcome.message });
  }
}

type HookAnswer<C> = HookOutcome<C> | Result<HookOutcome<C>, string>;

/** A throw and an `err` are a failed attempt; a value that cannot be used ends the run. */
async function callHook<C>(
  point: HookPoint,
  name: string,
  answer: () => Promise<HookAnswer<C>> | HookAnswer<C>,
): Promise<Result<ErasedHookOutcome, HookCallError>> {
  let raw: HookAnswer<C>;
  try {
    raw = await answer();
  } catch (e: unknown) {
    return err({ kind: "transient", message: e instanceof Error ? e.message : String(e) });
  }
  if (!isResultOutcome(raw)) return encodeOutcome(point, name, raw);
  return raw.ok ? encodeOutcome(point, name, raw.value) : err({ kind: "transient", message: raw.error });
}

export function eraseStepHook<C>(
  name: string,
  point: HookPoint,
  fn: HookStepFn<C>,
): RegisteredHook {
  return { name, point, call: (input) => callHook(point, name, () => fn(baseStep<C>(input))) };
}

export function eraseExportHook<C>(name: string, fn: ExportHookStepFn<C>): RegisteredHook {
  const point = HookPoints.ON_EXPORT;
  return {
    name,
    point,
    async call(input) {
      const { files } = input;
      if (!files) return fatal("OUTCOME_INVALID", "export hook invoked without export file writer");
      return callHook(point, name, () =>
        fn({
          ...baseStep<C>(input),
          files,
          write: (fileName, contentType, content) => files.write(fileName, contentType, content),
        }),
      );
    },
  };
}
