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
  publish(tx: Tx, ctx: Context, push: WorkflowPush): Promise<Result<void, DbError | { readonly message: string }>>;
}

const APPLICATION_RE = /^[a-z][a-z0-9-]*$/;
const SEGMENT_RE = /^[0-9A-Za-z_.-]+$/;
const MAX_TOPIC_LENGTH = 255;

/**
 * `{application}:workflow:{run}`: the push topic of a run's changes, when the module has pushes and the topic passes
 * the push module's topic rules (Go `topic()`: `push.CheckTopic`; the rules of `@seroni/push-server`'s `checkTopic`,
 * which this package does not depend on). `undefined` otherwise: nothing is pushed and the run view has no topic.
 */
export function runTopic(core: EngineCore, runId: string): string | undefined {
  const pushes = core.pushes;
  if (pushes === undefined) return undefined;
  const topic = `${pushes.application}:workflow:${runId}`;
  return isPushTopic(topic) ? topic : undefined;
}

/**
 * Whether `topic` passes the push module's topic rules: `{application}:{segment}(:{segment})*`, at most 255
 * characters. A copy of `@seroni/push-server`'s `checkTopic`, pinned to the same vector
 * (`conformance/push/topics.json`) by this package's tests.
 */
export function isPushTopic(topic: string): boolean {
  if (topic.length > MAX_TOPIC_LENGTH) return false;
  const segs = topic.split(":");
  return segs.length >= 2 && APPLICATION_RE.test(segs[0] as string) && segs.slice(1).every((s) => SEGMENT_RE.test(s));
}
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
  const topic = runTopic(core, rec.id);
  if (pushes === undefined || topic === undefined) return;
  if (!always && rec.pushedAt !== undefined && now - rec.pushedAt < core.pushEveryMs) return;
  const data: JsonObject = {
    id: rec.id,
    workflow: rec.workflow,
    state: rec.state,
    currentState: rec.currentState,
    ...(rec.stage !== "" ? { stage: rec.stage } : {}),
    transitions: rec.transitions,
  };
  const res = await pushes.publish(t.tx, ctx, { topic, type: PUSH_TYPE, data });
  if (!res.ok) {
    if ("kind" in res.error && res.error.kind !== ("invalid-push" as string)) throw new DbFailure(res.error);
    throw new Error(`workflow: the push was refused: ${res.error.message}`);
  }
  await exec(t.tx, MARK_PUSHED, [rec.id, rec.client, ts(now)]);
}
