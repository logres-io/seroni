import { err, ok, type Context, type Result } from "@seroni/core";
import type { DbError, Tx } from "@seroni/db";
import type { JsonObject } from "@seroni/usecase";
import type { Pushes } from "./pushes.ts";
import { pushOf } from "./topics.ts";

/**
 * What a framework module that pushes its own changes is given. It satisfies `RunPushes` of
 * `@seroni/longrun` and `WorkflowPushes` of `@seroni/workflow`, which do not depend on this package.
 */
export interface ModulePushes {
  /** The application code: the first segment of every topic. */
  readonly application: string;
  /**
   * Writes a push for `ctx`'s client in `tx`; an error means the transaction must be rolled back.
   * Only the `memory` driver has work to do after the commit. It registers that work with
   * `onCommit`; a caller that passes none has its push sent at once, before its commit, and also
   * when it then rolls back.
   */
  publish(
    tx: Tx,
    ctx: Context,
    push: { readonly topic: string; readonly type: string; readonly data: JsonObject },
    onCommit?: (fn: () => void) => void,
  ): Promise<Result<void, DbError | { readonly message: string }>>;
}

export function modulePushes(pushes: Pushes): ModulePushes {
  return {
    application: pushes.application,
    async publish(tx, ctx, p, onCommit) {
      const made = pushOf(p.topic, p.type, p.data);
      if (!made.ok) return made;
      const step = await pushes.publish(tx, ctx, made.value);
      if (!step.ok) return err(step.error);
      const after = (): void => step.value.afterCommit?.();
      if (onCommit === undefined) after();
      else onCommit(after);
      return ok(undefined);
    },
  };
}
