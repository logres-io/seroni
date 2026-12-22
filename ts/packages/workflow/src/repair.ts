import { ClientId, CorrelationId, PrincipalId, createContext, type Context } from "@seroni/core";
import { MAX_STEP_TIMEOUT_MS, REPAIR_PAGE, REPAIR_PRINCIPAL } from "./constants.ts";
import type { EngineCore } from "./core.ts";
import { num, str, ts } from "./db.ts";
import { SELECT_OVERDUE } from "./record.ts";
import { deliverRun } from "./worker.ts";

interface Overdue {
  readonly id: string;
  readonly client: string;
  readonly workflow: string;
  readonly correlation: string;
  readonly seq: number;
}

/**
 * One pass of the repair loop: every active run overdue by more than `workflow.repair-grace`
 * (wake time, deadline, a queued start, a lost hand-over or an unconsumed signal that nothing acted on) is given the
 * delivery its lost wake job would have made. Returns how many runs it advanced and the failures
 * of single runs, after every run was tried.
 */
export async function repairPass(
  core: EngineCore,
  signal?: AbortSignal,
): Promise<{ readonly repaired: number; readonly failures: readonly string[] }> {
  const overdue = core.clock.now() - core.repairGraceMs;
  const before = ts(overdue);
  const runningBefore = ts(overdue - MAX_STEP_TIMEOUT_MS);
  let repaired = 0;
  let after = "";
  const failures: string[] = [];
  while (signal?.aborted !== true) {
    const res = await core.db.query(SELECT_OVERDUE, [before, after, REPAIR_PAGE, runningBefore]);
    if (!res.ok) {
      failures.push(res.error.message);
      break;
    }
    const page: Overdue[] = res.value.rows.map((row) => ({
      id: str(row["id"]),
      client: str(row["client_id"]),
      workflow: str(row["workflow"]),
      correlation: str(row["correlation_id"]),
      seq: num(row["dispatch_seq"]),
    }));
    for (const o of page) {
      after = o.id;
      const done = await repairOne(core, o, signal);
      if (typeof done === "string") failures.push(`run ${o.id}: ${done}`);
      else if (done) repaired++;
    }
    if (page.length < REPAIR_PAGE) break;
  }
  return { repaired, failures };
}

async function repairOne(core: EngineCore, o: Overdue, signal: AbortSignal | undefined): Promise<boolean | string> {
  const client = ClientId.parse(o.client);
  if (!client.ok) return client.error.message;
  const corr = CorrelationId.parse(o.correlation);
  const ctx: Context = createContext({
    client: client.value,
    correlation: corr.ok ? corr.value : CorrelationId.of(core.ids.generate()),
    principal: { id: PrincipalId.of(REPAIR_PRINCIPAL), kind: "service", permissions: [] },
  });
  const out = await deliverRun(core, ctx, { run: o.id, seq: o.seq }, signal);
  if (!out.ok) {
    core.logger.warn(
      "workflow: the repair loop could not advance a stranded run; it is tried at the next pass",
      { run: o.id, workflow: o.workflow, error: out.error.kind },
      ctx,
    );
    return out.error.message;
  }
  if (!out.value.changed) return false;
  core.metrics.repaired.labels(o.workflow).inc();
  core.logger.warn(
    "workflow repaired: a stranded run was advanced by the repair loop (its dispatch job may have been lost)",
    { run: o.id, workflow: o.workflow },
    ctx,
  );
  return true;
}
