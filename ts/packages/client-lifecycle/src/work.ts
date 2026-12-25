import { formatRfc3339, parseRfc3339, type ClientId, type Context, type Instant } from "@seroni/core";
import type { Tx } from "@seroni/db";
import { FatalStepError, objectPrefix, orThrow, type Outcome, type Step } from "@seroni/longrun";
import { listObjects, type ObjectStore, type ObjectStores } from "@seroni/objectstore";
import {
  ExportFiles,
  HookPoints,
  type ErasedHookOutcome,
  type ExportFile,
  type HookCallError,
  type HookCount,
  type HookPoint,
  type Manifest,
  type RegisteredHook,
} from "./hooks.ts";
import type { LifecycleInner } from "./inner.ts";
import {
  FRAMEWORK_TABLE_SPECS,
  PURGE_BATCH_SIZE,
  checkPrefix,
  exportPrefix,
  manifestKey,
  type ExportCheckpoint,
  type ExportParams,
  type ExportResult,
  type FrameworkTableSpec,
  type TransitionCheckpoint,
  type TransitionParams,
  type TransitionResult,
} from "./runs.ts";
import { ERROR_CODE_RE, type PurgePrefixConfig } from "./settings.ts";
import {
  TRANSITION_ONBOARD,
  TRANSITION_PURGE,
  TRANSITION_RESUME,
  TRANSITION_SUSPEND,
  type Client,
} from "./state.ts";
import { hookCountJson, parseHookCounts, readRow, updateClientRow } from "./store.ts";
import type { LifecycleUseCases } from "./usecases.ts";

type TransitionStep = Step<TransitionParams, TransitionCheckpoint, TransitionResult>;
type TransitionOutcome = Outcome<TransitionCheckpoint, TransitionResult>;
type ExportStepInput = Step<ExportParams, ExportCheckpoint, ExportResult>;
type ExportOutcome = Outcome<ExportCheckpoint, ExportResult>;

/** One piece of a transition's work: a step of its run does one unit, or a page of one. */
type WorkUnit =
  | { readonly kind: "hook"; readonly hook: RegisteredHook }
  | { readonly kind: "destroy-key" }
  | { readonly kind: "run-objects" }
  | { readonly kind: "run-prefix"; readonly store: string }
  | { readonly kind: "table"; readonly table: FrameworkTableSpec }
  | { readonly kind: "prefix"; readonly prefix: PurgePrefixConfig };

/** The stores of the long runs' result objects: the long-run module's, or this module's when it has none. */
function resultStores(i: LifecycleInner): ObjectStores | undefined {
  return i.runs.objectStores() ?? i.stores;
}

/** The work of a transition in its order, that of contract section 9.4 for a purge. */
function unitsOf(i: LifecycleInner, transition: string): readonly WorkUnit[] {
  const hooks = (point: HookPoint): WorkUnit[] => i.hooks.at(point).map((hook) => ({ kind: "hook", hook }));
  switch (transition) {
    case TRANSITION_ONBOARD:
      return hooks(HookPoints.ON_ONBOARD);
    case TRANSITION_SUSPEND:
      return hooks(HookPoints.ON_SUSPEND);
    case TRANSITION_RESUME:
      return hooks(HookPoints.ON_RESUME);
    case TRANSITION_PURGE: {
      const prefixes =
        i.exportStore === undefined ? i.prefixes : [...i.prefixes, { store: i.exportStore, of: exportPrefix }];
      return [
        ...hooks(HookPoints.BEFORE_ERASE),
        ...(i.protector !== undefined ? [{ kind: "destroy-key" } as const] : []),
        ...hooks(HookPoints.ON_PURGE),
        { kind: "run-objects" },
        ...(resultStores(i)?.names() ?? []).map((store) => ({ kind: "run-prefix", store }) as const),
        ...FRAMEWORK_TABLE_SPECS.map((table) => ({ kind: "table", table }) as const),
        ...prefixes.map((prefix) => ({ kind: "prefix", prefix }) as const),
      ];
    }
    default:
      return [];
  }
}

const unitKey = (point: string, name: string): string => `${point} ${name}`;

/**
 * Names a unit in a checkpoint: the point and name of its count, and for a prefix also the prefix,
 * because a store can have several.
 */
function keyOf(unit: WorkUnit, client: ClientId): string {
  switch (unit.kind) {
    case "hook":
      return unitKey(unit.hook.point, unit.hook.name);
    case "destroy-key":
      return unitKey("key", "data-key");
    case "run-objects":
      return unitKey("framework", "fw_long_runs:objects");
    case "run-prefix":
      return unitKey("objects", `long-runs:${unit.store}`);
    case "table":
      return unitKey("framework", unit.table.name);
    case "prefix":
      return unitKey("objects", `objects:${unit.prefix.store} ${unit.prefix.of(client)}`);
  }
}

/** A checkpoint at the unit to work on: `index` is that of the first key that is not done, or how many there are. */
export interface TakenUp<C> {
  readonly index: number;
  readonly done: readonly string[];
  readonly checkpoint: C;
}

/** What the checkpoint holds of a unit that is not the one to work on is dropped: that one begins again. */
export function takeUpTransition(cp: TransitionCheckpoint, keys: readonly string[]): TakenUp<TransitionCheckpoint> {
  // without keys it was written by a version that kept an index: the counts name the units done
  const done = cp.done ?? (cp.hooks ?? []).map((h) => unitKey(h.point, h.name));
  const index = firstNotIn(keys, done);
  const at = keys[index];
  const { inner, counted, after, at: _, ...rest } = cp;
  const same = cp.at === undefined || cp.at === at;
  return {
    index,
    done,
    checkpoint: {
      ...rest,
      done,
      ...(at !== undefined ? { at } : {}),
      ...(same && inner !== undefined ? { inner } : {}),
      ...(same && counted !== undefined ? { counted } : {}),
      ...(same && after !== undefined ? { after } : {}),
    },
  };
}

export function takeUpExport(cp: ExportCheckpoint, names: readonly string[]): TakenUp<ExportCheckpoint> {
  const done = cp.done ?? names.slice(0, cp.hook);
  const index = firstNotIn(names, done);
  const at = names[index];
  const { inner, at: _, ...rest } = cp;
  const same = cp.at === undefined || cp.at === at;
  return {
    index,
    done,
    checkpoint: { ...rest, done, ...(at !== undefined ? { at } : {}), ...(same && inner !== undefined ? { inner } : {}) },
  };
}

function firstNotIn(keys: readonly string[], done: readonly string[]): number {
  const index = keys.findIndex((k) => !done.includes(k));
  return index < 0 ? keys.length : index;
}

function errorCode(code: string): string {
  return ERROR_CODE_RE.test(code) ? code : "HOOK_FAILED";
}

function storeOf(stores: ObjectStores | undefined, name: string): ObjectStore {
  const store = stores?.get(name);
  if (!store) throw new Error(`clientlifecycle: object store '${name}' is not configured`);
  return store;
}

interface Page {
  readonly count: number;
  /** The cursor of the next page, "" when the listing is complete. */
  readonly next: string;
}

/** Deletes one page of the keys under a client's prefix in `store`. */
async function deletePage(store: ObjectStore, prefix: string, client: ClientId, after: string): Promise<Page> {
  const problem = checkPrefix(prefix, client);
  if (problem !== null) throw new FatalStepError("PURGE_PREFIX_INVALID", problem);
  const page = orThrow(
    await listObjects(store, { prefix, ...(after !== "" ? { after } : {}), limit: PURGE_BATCH_SIZE }),
  );
  for (const entry of page.entries) orThrow(await store.delete(entry.key));
  return { count: page.entries.length, next: page.next };
}

/** Deletes every export of a client. */
export async function deleteExports(i: LifecycleInner, client: ClientId): Promise<void> {
  if (i.exportStore === undefined) return;
  const store = storeOf(i.stores, i.exportStore);
  let after = "";
  do {
    after = (await deletePage(store, exportPrefix(client), client, after)).next;
  } while (after !== "");
}

/**
 * Deletes one batch of the result objects of the client's other runs, found through their records
 * whatever their keys, and those records. The objects whose records a dropped partition took are
 * found by their key's prefix, the unit after this one.
 */
async function deleteRunObjects(i: LifecycleInner, ctx: Context, tx: Tx, current: string): Promise<Page> {
  const limit = 100;
  const { rows } = orThrow(
    await tx.query(
      `SELECT id, result_store, result_key FROM fw_long_runs
       WHERE client_id = $1 AND id <> $2 AND result_key IS NOT NULL ORDER BY id LIMIT ${limit}`,
      [ctx.client, current],
    ),
  );
  for (const row of rows) {
    const store = storeOf(resultStores(i), String(row["result_store"]));
    orThrow(await store.delete(String(row["result_key"])));
    orThrow(
      await tx.execute("DELETE FROM fw_long_runs WHERE client_id = $1 AND id = $2", [ctx.client, String(row["id"])]),
    );
  }
  return { count: rows.length, next: rows.length < limit ? "" : "more" };
}

async function deleteTableRows(table: FrameworkTableSpec, ctx: Context, tx: Tx, current: string): Promise<Page> {
  const found = orThrow(await tx.query("SELECT to_regclass($1) IS NOT NULL AS exists", [table.name]));
  if (!found.rows[0]?.["exists"]) return { count: 0, next: "" };
  const count = orThrow(await tx.execute(table.deleteSql, [ctx.client, current]));
  return { count, next: count < PURGE_BATCH_SIZE ? "" : "more" };
}

/** Deletes a page of what a built-in unit of the purge covers; `name` is its line on the proof. */
async function purgePage(
  i: LifecycleInner,
  ctx: Context,
  s: TransitionStep,
  unit: Exclude<WorkUnit, { readonly kind: "hook" | "destroy-key" }>,
  after: string,
): Promise<{ readonly name: string; readonly point: string; readonly page: Page }> {
  switch (unit.kind) {
    case "run-objects":
      return {
        name: "fw_long_runs:objects",
        point: "framework",
        page: await deleteRunObjects(i, ctx, s.tx, s.run),
      };
    case "table":
      return {
        name: unit.table.name,
        point: "framework",
        page: await deleteTableRows(unit.table, ctx, s.tx, s.run),
      };
    case "run-prefix": {
      const store = storeOf(resultStores(i), unit.store);
      return {
        name: `long-runs:${unit.store}`,
        point: "objects",
        // a store that cannot list: its result objects were deleted through their records only
        page: store.asLister?.()
          ? await deletePage(store, objectPrefix(ctx.client), ctx.client, after)
          : { count: 0, next: "" },
      };
    }
    case "prefix":
      return {
        name: `objects:${unit.prefix.store}`,
        point: "objects",
        page: await deletePage(storeOf(i.stores, unit.prefix.store), unit.prefix.of(ctx.client), ctx.client, after),
      };
  }
}

/**
 * The step function of the kind `client-lifecycle` (contract section 6): one unit of the
 * transition's work, or a page of it, per step; the last step changes the row.
 */
export async function transitionStep(
  i: LifecycleInner,
  uc: LifecycleUseCases,
  ctx: Context,
  s: TransitionStep,
): Promise<TransitionOutcome> {
  const found = orThrow(await readRow(s.tx, ctx.client));
  if (found === undefined || found.client.runId !== s.run) {
    // the row moved on: a failure was recorded, or the client is new
    return s.done({ hooks: [] });
  }
  const units = unitsOf(i, s.params.transition);
  const keys = units.map((u) => keyOf(u, ctx.client));
  const { index, done, checkpoint: cp } = takeUpTransition(s.checkpoint, keys);
  const unit = units[index];
  if (unit === undefined) return finishRun(i, uc, ctx, s, found.client, found.version);

  const again = (more: Partial<TransitionCheckpoint>): TransitionOutcome =>
    s.continue({ ...cp, ...more }, { done: Math.min(done.length, units.length), total: units.length });
  const unitDone = (count: HookCount, keyDestroyedAt = cp.keyDestroyedAt): TransitionOutcome =>
    s.continue(
      {
        done: [...done, keys[index]!],
        unit: done.length + 1,
        hooks: [...(cp.hooks ?? []), hookCountJson(count)],
        ...(keyDestroyedAt !== undefined ? { keyDestroyedAt } : {}),
      },
      { done: Math.min(done.length + 1, units.length), total: units.length },
    );

  if (unit.kind === "hook") {
    const called = await unit.hook.call({
      client: found.client,
      ctx,
      tx: s.tx,
      checkpoint: cp.inner,
      runId: s.run,
      number: s.number + 1,
    });
    const out = hookOutcome(called, "The client's transition could not be completed.");
    if (out.kind === "fail") return s.fail(out.code, out.message);
    if (out.kind === "continue") return again({ inner: out.next });
    if ((out.count.remaining ?? 0) > (out.count.kept ?? 0)) {
      return s.fail("PURGE_INCOMPLETE", "A purge hook left rows it did not account for as kept.");
    }
    return unitDone(out.count);
  }
  if (unit.kind === "destroy-key") {
    const destroyed = orThrow(await i.protector!.destroy(ctx));
    return unitDone(
      { name: "data-key", point: "key", count: 1 },
      formatRfc3339(destroyed.at ?? i.clock.now()),
    );
  }
  const { name, point, page } = await purgePage(i, ctx, s, unit, cp.after ?? "");
  const counted = (cp.counted ?? 0) + page.count;
  return page.next === "" ? unitDone({ name, point, count: counted }) : again({ counted, after: page.next });
}

/** A hook's answer as a step uses it: a failed attempt is thrown, a fatal error fails the run. */
function hookOutcome(
  called: Awaited<ReturnType<RegisteredHook["call"]>>,
  fatalMessage: string,
): ErasedHookOutcome {
  if (called.ok) {
    const out = called.value;
    return out.kind === "fail" ? { ...out, code: errorCode(out.code) } : out;
  }
  const error: HookCallError = called.error;
  if (error.kind === "transient") throw new Error(error.message);
  return { kind: "fail", code: errorCode(error.code), message: fatalMessage };
}

/** The last step of a transition's run: the change of the row, in the step's transaction. */
async function finishRun(
  i: LifecycleInner,
  uc: LifecycleUseCases,
  ctx: Context,
  s: TransitionStep,
  row: Client,
  version: number,
): Promise<TransitionOutcome> {
  const hooks = s.checkpoint.hooks ?? [];
  const destroyed = s.checkpoint.keyDestroyedAt;
  const { transition } = s.params;
  const outcome = orThrow(
    await i.runner.runJoined(
      uc.finish,
      ctx,
      {
        client: ctx.client,
        runId: s.run,
        transition,
        ...(destroyed !== undefined ? { keyDestroyedAt: instantOf(destroyed) } : {}),
        hooks: checked(parseHookCounts(hooks)),
        cause: "run",
      },
      s.tx,
    ),
  );
  if (outcome.kind === "no-change") {
    // no change of state: the run's mark on the row is cleared without a use case
    const now = i.clock.now();
    const cleared: Client = {
      ...row,
      runId: undefined,
      updatedAt: now,
      // the failure was the run's and it is over; a failure of another kind stays for an operator
      ...(row.failures > 0 ? { failures: 0, failureCode: undefined, failureAt: undefined } : {}),
      // adopted ACTIVE: its onboarding hooks have now run
      ...(transition === TRANSITION_ONBOARD && row.onboardedAt === undefined ? { onboardedAt: now } : {}),
    };
    if (!orThrow(await updateClientRow(s.tx, cleared, version))) {
      throw new Error("clientlifecycle: the client's row changed while its run ended; the step is repeated");
    }
    i.forget(ctx.client);
  }
  return s.done({ hooks });
}

function checked<T>(res: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }): T {
  if (!res.ok) throw new FatalStepError("CHECKPOINT_INVALID", res.error);
  return res.value;
}

function instantOf(text: string): Instant {
  return checked(parseRfc3339(text));
}

/** The step function of the kind `client-export` (contract section 9.2): the hooks in order, then the manifest. */
export async function exportStep(
  i: LifecycleInner,
  uc: LifecycleUseCases,
  ctx: Context,
  s: ExportStepInput,
): Promise<ExportOutcome> {
  const store = storeOf(i.stores, i.exportStore ?? "");
  const found = orThrow(await readRow(s.tx, ctx.client));
  if (found === undefined) return s.fail("CLIENT_NOT_FOUND", "The client is not in the registry.");
  const { offboardingId } = s.params;
  const cancelled = (row: { readonly client: { readonly offboardingId?: string | undefined } } | undefined): boolean =>
    offboardingId !== undefined && row?.client.offboardingId !== offboardingId;
  if (cancelled(found)) return abandonExport(store, ctx.client, s);
  const hooks = i.hooks.at(HookPoints.ON_EXPORT);
  const { index, done, checkpoint: cp } = takeUpExport(s.checkpoint, hooks.map((h) => h.name));
  const soFar = cp.files ?? [];
  const hook = hooks[index];
  if (hook !== undefined) {
    const files = new ExportFiles(store, ctx.client, s.run, hook.name);
    const called = await hook.call({
      client: found.client,
      ctx,
      tx: s.tx,
      checkpoint: cp.inner,
      runId: s.run,
      number: s.number + 1,
      files,
    });
    const out = hookOutcome(called, "The export could not be completed.");
    if (out.kind === "fail") return s.fail(out.code, out.message);
    const written = merged(soFar, files._takeWritten());
    const now = out.kind === "done" ? [...done, hook.name] : done;
    return s.continue(
      {
        done: now,
        hook: now.length,
        files: written,
        ...(out.kind === "continue" ? { at: hook.name, inner: out.next } : {}),
      },
      { done: Math.min(now.length, hooks.length), total: hooks.length },
    );
  }

  const manifest: Manifest = {
    client: ctx.client,
    run: s.run,
    createdAt: formatRfc3339(i.clock.now()),
    files: soFar,
  };
  const key = manifestKey(ctx.client, s.run);
  orThrow(await store.putObject(key, new TextEncoder().encode(JSON.stringify(manifest)), "application/json"));
  if (offboardingId !== undefined) {
    orThrow(
      await i.runner.runJoined(
        uc.recordExport,
        ctx,
        { client: ctx.client, offboardingId, exportRunId: s.run },
        s.tx,
      ),
    );
    if (cancelled(orThrow(await readRow(s.tx, ctx.client)))) return abandonExport(store, ctx.client, s);
  }
  return s.done({ manifest: key, files: soFar.length, bytes: soFar.reduce((sum, f) => sum + f.bytes, 0) });
}

/**
 * Ends the export of an offboarding that was cancelled meanwhile. The clean-up of the cancellation may have run
 * already, so what this run wrote is deleted here.
 */
async function abandonExport(store: ObjectStore, client: ClientId, s: ExportStepInput): Promise<ExportOutcome> {
  let after = "";
  do {
    after = (await deletePage(store, `${exportPrefix(client)}${s.run}/`, client, after)).next;
  } while (after !== "");
  return s.fail("OFFBOARDING_CANCELLED", "The offboarding that this export was for was cancelled.");
}

/** A file written again, by a repeated step or a later one, replaces the one before it. */
function merged(files: readonly ExportFile[], more: readonly ExportFile[]): readonly ExportFile[] {
  return [...files.filter((f) => !more.some((m) => m.key === f.key)), ...more];
}
