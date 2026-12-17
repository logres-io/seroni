import type { Context, Result } from "@seroni/core";
import type { DbError, Tx } from "@seroni/db";
import type { JsonObject } from "@seroni/usecase";
import { PUSH_TYPE } from "./constants.ts";
import type { EngineCore } from "./core.ts";
import { DbFailure, exec, ts, type Txn } from "./db.ts";
import type { RunRecord } from "./record.ts";

/** One push of a run's change. */
export interface WorkflowPush {
  /** `{application}:workflow:{run}`. */
  readonly topic: string;
  /** Always `workflow.changed`. */
  readonly type: string;
  /** `{id, workflow, state, currentState, stage?, transitions}`: never the input, data, output or an error's text. */
  readonly data: JsonObject;
}

/**
 * The part of the push module this module needs (contract section 9); `pushes.forModules()` of
 * `@seroni/push-server` is one. `publish` writes the push in `tx`, the transaction of the
 * transition, so a push exists exactly when the change committed; an error rolls it back.
 */
export interface WorkflowPushes {
  /** The push module's application code: the first segment of every topic. */
  readonly application: string;
  /** `onCommit` takes what must happen only once `tx` has committed. */
  publish(
    tx: Tx,
    ctx: Context,
    push: WorkflowPush,
    onCommit: (fn: () => void) => void,
  ): Promise<Result<void, DbError | { readonly message: string }>>;
}

const APPLICATION_RE = /^[a-z][a-z0-9-]*$/;
const MARK_PUSHED = "UPDATE fw_workflow_runs SET progress_pushed_at = $3::timestamptz WHERE id = $1 AND client_id = $2";

/**
 * Writes the run's push in `t`. `always` is a change of the run's state; a step from one state of
 * the graph to the next is pushed at most once per `workflow.progress-interval`.
 */
export async function pushChanged(
  core: EngineCore,
  ctx: Context,
  t: Txn,
  rec: RunRecord,
  now: number,
  always: boolean,
): Promise<void> {
  const pushes = core.pushes;
  if (pushes === undefined || !APPLICATION_RE.test(pushes.application)) return;
  if (!always && rec.pushedAt !== undefined && now - rec.pushedAt < core.pushEveryMs) return;
  const data: JsonObject = {
    id: rec.id,
    workflow: rec.workflow,
    state: rec.state,
    currentState: rec.currentState,
    ...(rec.stage !== "" ? { stage: rec.stage } : {}),
    transitions: rec.transitions,
  };
  const res = await pushes.publish(
    t.tx,
    ctx,
    { topic: `${pushes.application}:workflow:${rec.id}`, type: PUSH_TYPE, data },
    (fn) =>
      t.afterCommit(() => {
        try {
          fn();
        } catch (e: unknown) {
          core.logger.error(
            "workflow: a push failed after its transition committed",
            { run: rec.id, error_type: e instanceof Error ? e.name : typeof e },
            ctx,
          );
        }
      }),
  );
  if (!res.ok) {
    if ("kind" in res.error && res.error.kind !== ("invalid-push" as string)) throw new DbFailure(res.error);
    throw new Error(`workflow: the push was refused: ${res.error.message}`);
  }
  await exec(t.tx, MARK_PUSHED, [rec.id, rec.client, ts(now)]);
}
