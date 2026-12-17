import { CorrelationId, eventTypeCode, withCorrelation, type Context } from "@seroni/core";
import type { Tx } from "@seroni/db";
import type { JsonObject } from "@seroni/usecase";
import type { RunsInner } from "./inner.ts";
import { preciseOf } from "./jobs.ts";
import type { RunRecord, RunState } from "./record.ts";
import { formatMs } from "./util.ts";

/**
 * The type of the event written when a run ends: `{application}:long-run:run:ended`, where
 * application is the application's code on the platform.
 */
export function endedType(application: string): string {
  return `${application}:long-run:run:ended`;
}

/**
 * The data of the end event. It carries ids, the state and instants; never the parameters, the
 * checkpoint, the progress detail, the result or the error message.
 */
export interface RunEnded {
  readonly id: string;
  readonly kind: string;
  readonly state: Extract<RunState, "SUCCEEDED" | "FAILED" | "CANCELLED">;
  readonly errorCode?: string;
  readonly startedBy?: string;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly finishedAt: string;
}

function endedData(rec: RunRecord, code: string | undefined, nowMs: number): RunEnded {
  return {
    id: rec.id,
    kind: rec.kind,
    state: rec.state as RunEnded["state"],
    ...(code !== undefined && code !== "" ? { errorCode: code } : {}),
    ...(rec.principal !== undefined ? { startedBy: rec.principal } : {}),
    createdAt: formatMs(rec.createdAt),
    ...(rec.startedAt !== undefined ? { startedAt: formatMs(rec.startedAt) } : {}),
    finishedAt: formatMs(nowMs),
  };
}

/**
 * Writes the run's end event in `tx`, the transaction whose guarded update just ended the run.
 * Its subject is the run and its correlation id is the run's, whoever delivered the job that
 * ended it. Throws only when the type cannot be an event type (an invalid application code).
 */
export async function emitEnded(
  r: RunsInner,
  ctx: Context,
  tx: Tx,
  rec: RunRecord,
  code: string | undefined,
  nowMs: number,
): Promise<{ readonly message: string } | undefined> {
  const corr = CorrelationId.parse(rec.correlation);
  const cx = corr.ok ? withCorrelation(ctx, corr.value) : ctx;
  const data = endedData(rec, code, nowMs) as unknown as JsonObject;
  const event = r.events.of(cx, eventTypeCode(endedType(r.application)), rec.id, data);
  const written = await r.outbox.writeEvents(tx, cx, [event], preciseOf(nowMs));
  return written.ok ? undefined : { message: written.error.message };
}
