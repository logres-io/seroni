import { ok, type Context, type Result } from "@seroni/core";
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
   * Writes the push's `PUSH` row for `ctx`'s client in `tx`, so the push exists exactly when `tx`
   * commits. An error means the transaction must be rolled back.
   */
  publish(
    tx: Tx,
    ctx: Context,
    push: { readonly topic: string; readonly type: string; readonly data: JsonObject },
  ): Promise<Result<void, DbError | { readonly message: string }>>;
}

/** {@link ModulePushes} over `pushes`. */
export function modulePushes(pushes: Pushes): ModulePushes {
  return {
    application: pushes.application,
    async publish(tx, ctx, p) {
      const made = pushOf(p.topic, p.type, p.data);
      if (!made.ok) return made;
      const written = await pushes.publish(tx, ctx, made.value);
      return written.ok ? ok(undefined) : written;
    },
  };
}
