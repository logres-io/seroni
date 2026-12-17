import { ClientId, CorrelationId, PrincipalId, createContext, type Context } from "@seroni/core";
import { REPAIR_PAGE, REPAIR_PRINCIPAL } from "./constants.ts";
import type { RunsInner } from "./inner.ts";
import { SELECT_OVERDUE, str } from "./record.ts";
import { deliverRun } from "./worker.ts";
import { formatMs } from "./util.ts";

interface Overdue {
  readonly id: string;
  readonly client: string;
  readonly kind: string;
  readonly correlation: string;
}

/**
 * One pass of the repair loop (contract section 9.1): the runs still QUEUED or RUNNING longer than
 * `longrun.repair-grace` after their deadline are given the delivery of their deadline timer, so
 * each is ended the way the timer ends it, under the run's lock, by the guarded update. Returns how
 * many it ended and the failures of single runs, after every run was tried.
 */
export async function repairPass(
  r: RunsInner,
  signal?: AbortSignal,
): Promise<{ readonly repaired: number; readonly failures: readonly string[] }> {
  const before = formatMs(r.clock.now() - r.repairGraceMs);
  let repaired = 0;
  let after = "";
  const failures: string[] = [];
  while (signal?.aborted !== true) {
    const res = await r.db.query(SELECT_OVERDUE, [before, after, REPAIR_PAGE]);
    if (!res.ok) {
      failures.push(res.error.message);
      break;
    }
    const page: Overdue[] = res.value.rows.map((row) => ({
      id: str(row["id"]),
      client: str(row["client_id"]),
      kind: str(row["kind"]),
      correlation: str(row["correlation_id"]),
    }));
    for (const o of page) {
      after = o.id;
      const done = await repairOne(r, o, signal);
      if (typeof done === "string") failures.push(`run ${o.id}: ${done}`);
      else if (done) repaired++;
    }
    if (page.length < REPAIR_PAGE) break;
  }
  return { repaired, failures };
}

async function repairOne(r: RunsInner, o: Overdue, signal: AbortSignal | undefined): Promise<boolean | string> {
  const client = ClientId.parse(o.client);
  if (!client.ok) return client.error.message;
  const corr = CorrelationId.parse(o.correlation);
  const ctx: Context = createContext({
    client: client.value,
    correlation: corr.ok ? corr.value : CorrelationId.of(r.ids.next("cor")),
    principal: { id: PrincipalId.of(REPAIR_PRINCIPAL), kind: "service", permissions: [] },
  });
  // the delivery of the run's deadline timer: the one way a run is timed out
  const out = await deliverRun(r, ctx, { run: o.id, deadline: true }, signal);
  if (!out.ok) {
    r.logger.warn(
      "long run: the repair loop could not end an overdue run; it is tried at the next pass",
      { run: o.id, kind: o.kind, error: out.error.message },
      ctx,
    );
    return out.error.message;
  }
  if (!out.value.ended) {
    // finished in the meantime, or a delivery holds it and will time it out itself
    return false;
  }
  r.metrics.repaired.labels(o.kind).inc();
  r.logger.warn(
    "long run repaired: nothing had ended it at its deadline, so its dispatch jobs were lost",
    { run: o.id, kind: o.kind },
    ctx,
  );
  return true;
}
