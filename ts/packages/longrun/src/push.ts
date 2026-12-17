import type { Context } from "@seroni/core";
import type { Tx } from "@seroni/db";
import { NO_PRINCIPAL, PUSH_TYPE } from "./constants.ts";
import type { RunsInner } from "./inner.ts";
import { MARK_PUSHED, type RunRecord } from "./record.ts";
import { formatMs } from "./util.ts";

export { PUSH_TYPE };

const SEGMENT_RE = /^[0-9A-Za-z_.-]+$/;

/**
 * The push topic pattern of the runs a subscriber started itself:
 * `{application}:long-run:{principal}:{run}`. Declare it with the push module to let each
 * principal follow its own runs and nobody else's.
 */
export function ownTopicPattern(application: string): string {
  return `${application}:long-run:{principal}:{run}`;
}

/**
 * The push topic pattern of every run of the subscriber's client:
 * `{application}:long-run:{owner}:{run}`. Declare it with the read-all permission required.
 */
export function anyTopicPattern(application: string): string {
  return `${application}:long-run:{owner}:{run}`;
}

/**
 * The topic of a run's pushes; undefined when none are written for it: the module has no push
 * module, or the principal's id cannot be a topic segment.
 */
export function topicOf(r: RunsInner, principal: string | undefined, run: string): string | undefined {
  if (r.pushes === undefined) return undefined;
  const who = principal === undefined || principal === "" ? NO_PRINCIPAL : principal;
  if (!SEGMENT_RE.test(who)) return undefined;
  return `${r.pushes.application}:long-run:${who}:${run}`;
}

/** What a push carries: counts and a state, never a value of the application's. */
export function pushDataOf(rec: RunRecord): {
  readonly id: string;
  readonly kind: string;
  readonly state: string;
  readonly done: number;
  readonly total: number;
  readonly steps: number;
} {
  return { id: rec.id, kind: rec.kind, state: rec.state, done: rec.done, total: rec.total, steps: rec.steps };
}

/** A failure of the push write: the transaction it was part of is rolled back. */
export interface PushFailure {
  readonly message: string;
}

/**
 * Writes the run's push in `tx`. `always` is a change of state; progress alone is pushed at most
 * once per `longrun.progress-interval`.
 */
export async function pushRun(
  r: RunsInner,
  ctx: Context,
  tx: Tx,
  rec: RunRecord,
  nowMs: number,
  always: boolean,
  onCommit: (fn: () => void) => void,
): Promise<PushFailure | undefined> {
  const topic = topicOf(r, rec.principal, rec.id);
  if (topic === undefined || r.pushes === undefined) return undefined;
  if (!always && rec.pushedAt !== undefined && nowMs - rec.pushedAt < r.pushEveryMs) return undefined;
  const published = await r.pushes.publish(tx, ctx, { topic, type: PUSH_TYPE, data: pushDataOf(rec) }, (fn) =>
    onCommit(() => {
      try {
        fn();
      } catch (e: unknown) {
        r.logger.error(
          "long run: a push failed after its change committed",
          { run: rec.id, error_type: e instanceof Error ? e.name : typeof e },
          ctx,
        );
      }
    }),
  );
  if (!published.ok) return { message: published.error.message };
  const marked = await tx.execute(MARK_PUSHED, [rec.id, rec.client, formatMs(nowMs)]);
  if (!marked.ok) return { message: marked.error.message };
  return undefined;
}
