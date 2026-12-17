import { CorrelationId, eventTypeCode, formatRfc3339, instantFromMillis, withCorrelation, type Context } from "@seroni/core";
import type { Tx } from "@seroni/db";
import type { JsonObject } from "@seroni/usecase";
import type { EngineCore } from "./core.ts";
import { DbFailure } from "./db.ts";
import type { RunRecord } from "./record.ts";
import { preciseOf } from "./jobs.ts";

const rfc = (ms: number): string => formatRfc3339(instantFromMillis(ms));

/**
 * The data of the end event. It carries ids, states and instants; never the input, the data, the
 * output, a resume payload or an error message.
 */
export function endedData(rec: RunRecord, code: string, finishedMs: number): JsonObject {
  return {
    id: rec.id,
    workflow: rec.workflow,
    version: rec.version,
    state: rec.state,
    currentState: rec.currentState,
    ...(code !== "" ? { errorCode: code } : {}),
    ...(rec.startedBy !== "" ? { startedBy: rec.startedBy } : {}),
    createdAt: rfc(rec.createdAt),
    ...(rec.startedAt !== undefined ? { startedAt: rfc(rec.startedAt) } : {}),
    finishedAt: rfc(finishedMs),
  };
}

/** Writes the run's end event in `tx`, the transaction that moved the run into its terminal state. */
export async function emitEnded(
  core: EngineCore,
  ctx: Context,
  tx: Tx,
  rec: RunRecord,
  code: string,
  finishedMs: number,
): Promise<void> {
  const corr = CorrelationId.parse(rec.correlation);
  const cx = corr.ok ? withCorrelation(ctx, corr.value) : ctx;
  const event = core.events.of(
    cx,
    eventTypeCode(`${core.application}:workflow:run:ended`),
    rec.id,
    endedData(rec, code, finishedMs),
  );
  const written = await core.outbox.writeEvents(tx, cx, [event], preciseOf(finishedMs));
  if (!written.ok) throw new DbFailure(written.error);
}
