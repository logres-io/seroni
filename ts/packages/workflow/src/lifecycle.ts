import { err, formatRfc3339, instantFromMillis, ok, type Context, type Result, type StartupError } from "@seroni/core";
import type { Tx } from "@seroni/db";
import { PARTITIONED_TABLES, TABLE_RUNS, TABLE_UNIQUE_KEYS, TABLE_WAITS } from "./constants.ts";
import { DbFailure, bool, exec, ms, num, optNum, optStr, rows, str } from "./db.ts";

/** The name both hooks are registered under, and the export's folder. */
export const LIFECYCLE_HOOK = "workflows";
const BATCH = 200;

export interface LifecycleCheckpoint {
  /** Export: the last run written. */
  readonly afterId?: string;
  readonly total: number;
}

export type LifecycleOutcome =
  | { readonly kind: "continue"; readonly next: LifecycleCheckpoint }
  | { readonly kind: "done"; readonly count: number; readonly remaining?: number };

/** One step of a hook. `ctx` names the client; `tx` commits with the checkpoint. */
export interface LifecycleStep {
  readonly ctx: Context;
  readonly tx: Tx;
  readonly checkpoint: LifecycleCheckpoint | undefined;
  readonly number: number;
}

export interface LifecycleExportStep extends LifecycleStep {
  write(name: string, contentType: string, content: string): Promise<Result<unknown, { readonly message: string }>>;
}

/**
 * The part of the client-lifecycle registry this module registers with. The registry of
 * `@seroni/client-lifecycle` satisfies it; neither package depends on the other.
 */
export interface LifecycleHooks {
  onExport(
    name: string,
    step: (s: LifecycleExportStep) => Promise<Result<LifecycleOutcome, string>>,
  ): Result<void, StartupError>;
  onPurge(name: string, step: (s: LifecycleStep) => Promise<Result<LifecycleOutcome, string>>): Result<void, StartupError>;
}

export function registerLifecycle(hooks: LifecycleHooks): Result<void, StartupError> {
  const exported = hooks.onExport(LIFECYCLE_HOOK, (s) => guarded(() => exportStep(s)));
  return exported.ok ? hooks.onPurge(LIFECYCLE_HOOK, (s) => guarded(() => purgeStep(s))) : exported;
}

async function guarded(
  body: () => Promise<Result<LifecycleOutcome, string>>,
): Promise<Result<LifecycleOutcome, string>> {
  try {
    return await body();
  } catch (e: unknown) {
    if (e instanceof DbFailure) return err(e.dbError.message);
    throw e;
  }
}

const rfc = (v: number | undefined): string | undefined =>
  v === undefined ? undefined : formatRfc3339(instantFromMillis(v));
const ndjson = (items: readonly object[]): string => items.map((i) => `${JSON.stringify(i)}\n`).join("");

/** One page of runs and their transitions, as two NDJSON files: never the input, data, output or an error's text. */
async function exportStep(s: LifecycleExportStep): Promise<Result<LifecycleOutcome, string>> {
  const client = s.ctx.client;
  const page = await rows(
    s.tx,
    `SELECT id, workflow, version, state, current_state, started_by, correlation_id, error_code,
            ${ms("created_at")}, ${ms("started_at")}, ${ms("finished_at")}
     FROM ${TABLE_RUNS} WHERE client_id = $1 AND id > $2 ORDER BY id ASC LIMIT $3`,
    [client, s.checkpoint?.afterId ?? "", BATCH],
  );
  const total = (s.checkpoint?.total ?? 0) + page.length;
  const last = page.at(-1);
  if (last === undefined) return ok({ kind: "done", count: total });

  const ids = page.map((r) => str(r["id"]));
  const steps = await rows(
    s.tx,
    `SELECT run_id, seq, state_name, state_kind, outcome, next_state, signal_token, attempts, error_code, actor_id,
            ${ms("started_at")}, ${ms("finished_at")}, duration_ms
     FROM fw_workflow_transitions
     WHERE client_id = $1 AND run_id IN (${ids.map((_, i) => `$${i + 2}`).join(", ")})
     ORDER BY run_id, seq`,
    [client, ...ids],
  );
  const runs = page.map((r) => ({
    id: str(r["id"]),
    workflow: str(r["workflow"]),
    version: num(r["version"]),
    state: str(r["state"]),
    currentState: str(r["current_state"]),
    startedBy: optStr(r["started_by"]),
    correlationId: str(r["correlation_id"]),
    createdAt: rfc(num(r["created_at"])),
    startedAt: rfc(optNum(r["started_at"])),
    finishedAt: rfc(optNum(r["finished_at"])),
    errorCode: optStr(r["error_code"]),
  }));
  const transitions = steps.map((t) => ({
    runId: str(t["run_id"]),
    seq: num(t["seq"]),
    stateName: str(t["state_name"]),
    stateKind: str(t["state_kind"]),
    outcome: str(t["outcome"]),
    nextState: optStr(t["next_state"]),
    signalToken: optStr(t["signal_token"]),
    attempts: num(t["attempts"]),
    errorCode: optStr(t["error_code"]),
    actorId: optStr(t["actor_id"]),
    startedAt: rfc(num(t["started_at"])),
    finishedAt: rfc(num(t["finished_at"])),
    durationMs: num(t["duration_ms"]),
  }));
  const suffix = `${String(s.number).padStart(4, "0")}.ndjson`;
  for (const [name, items] of [
    [`runs-${suffix}`, runs],
    [`transitions-${suffix}`, transitions],
  ] as const) {
    if (items.length === 0) continue;
    const written = await s.write(name, "application/x-ndjson", ndjson(items));
    if (!written.ok) return err(written.error.message);
  }
  if (page.length === BATCH) return ok({ kind: "continue", next: { afterId: str(last["id"]), total } });
  return ok({ kind: "done", count: total });
}

/** Every table of the module, the runs last. */
const TABLES = [TABLE_WAITS, TABLE_UNIQUE_KEYS, ...PARTITIONED_TABLES.filter((t) => t !== TABLE_RUNS), TABLE_RUNS];

/**
 * Deletes one page of the client's runs with everything of theirs. Taking the lock of each active
 * run first waits for a delivery that is running it and turns away the next one, which then finds
 * no run: deleting an active run is what cancels it. The last step sweeps all six tables.
 */
async function purgeStep(s: LifecycleStep): Promise<Result<LifecycleOutcome, string>> {
  const client = s.ctx.client;
  const before = s.checkpoint?.total ?? 0;
  const page = await rows(
    s.tx,
    `SELECT id, state IN ('COMPLETED', 'FAILED', 'CANCELLED') AS ended FROM ${TABLE_RUNS}
     WHERE client_id = $1 ORDER BY id ASC LIMIT $2`,
    [client, BATCH],
  );
  for (const r of page) {
    if (bool(r["ended"])) continue;
    await rows(s.tx, "SELECT pg_advisory_xact_lock(hashtext('fw_workflow_run'), hashtext($1))", [str(r["id"])]);
  }
  const more = page.length === BATCH;
  const ids = more ? page.map((r) => str(r["id"])) : [];
  const list = ids.map((_, i) => `$${i + 2}`).join(", ");
  let deleted = 0;
  for (const table of TABLES) {
    const only = more ? ` AND ${table === TABLE_RUNS ? "id" : "run_id"} IN (${list})` : "";
    deleted = await exec(s.tx, `DELETE FROM ${table} WHERE client_id = $1${only}`, [client, ...ids]);
  }
  if (more) return ok({ kind: "continue", next: { total: before + deleted } });
  const left = await rows(s.tx, `SELECT COUNT(*) AS n FROM ${TABLE_RUNS} WHERE client_id = $1`, [client]);
  return ok({ kind: "done", count: before + deleted, remaining: num(left[0]?.["n"]) });
}
