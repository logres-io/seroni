import {
  err,
  ok,
  startupError,
  type Boot,
  type Declarations,
  type Module,
  type Result,
  type StartupError,
} from "@seroni/core";
import type { Db } from "@seroni/db";
import { OUTBOX_MIGRATION_SET } from "./migrations.ts";
import { OutboxWorker, type OutboxWorkerOptions } from "./outbox-worker.ts";

export const OUTBOX_MODULE_ID = "outbox";

/** The worker's tuning is code, with the defaults of the standalone contract section 2.4. */
export type OutboxWorkerTuning = Omit<OutboxWorkerOptions, "clock" | "metrics" | "logger">;

export interface OutboxDeclared {
  /**
   * Builds the standalone outbox worker on `db` and registers its loops (`outbox-worker`,
   * `outbox-worker-recovery`, and `outbox-worker-prune` unless retention is 0) on the application's
   * background; register the handlers on the result. Never run it beside the platform's own
   * outbox processor on the same table.
   */
  buildWorker(boot: Boot, db: Db, tuning?: OutboxWorkerTuning): Result<OutboxWorker, StartupError>;
}

/** Contributes the `outbox_messages` migration set (module `outbox`); the module has no setting. */
export const OutboxModule: Module<OutboxDeclared> = {
  id: OUTBOX_MODULE_ID,
  declare(d: Declarations): OutboxDeclared {
    d.migrations(OUTBOX_MIGRATION_SET.migrations);
    return {
      buildWorker(boot, db, tuning) {
        const problems: string[] = [];
        const positive = (name: string, v: number | undefined): void => {
          if (v !== undefined && !(Number.isFinite(v) && v > 0)) problems.push(`outbox worker: ${name} must be positive`);
        };
        const whole = (name: string, v: number | undefined): void => {
          if (v !== undefined && !(Number.isInteger(v) && v >= 1)) {
            problems.push(`outbox worker: ${name} must be a whole number of at least 1`);
          }
        };
        positive("pollIntervalMs", tuning?.pollIntervalMs);
        whole("batchSize", tuning?.batchSize);
        whole("concurrency", tuning?.concurrency);
        positive("leaseMs", tuning?.leaseMs);
        positive("baseBackoffMs", tuning?.baseBackoffMs);
        positive("maxBackoffMs", tuning?.maxBackoffMs);
        whole("maxRetries", tuning?.maxRetries);
        if (tuning?.retentionMs !== undefined && !(Number.isFinite(tuning.retentionMs) && tuning.retentionMs >= 0)) {
          problems.push("outbox worker: retentionMs must be 0 (no pruning) or positive");
        }
        const base = tuning?.baseBackoffMs ?? 5_000;
        const max = tuning?.maxBackoffMs ?? 5 * 60_000;
        if (max < base) problems.push("outbox worker: maxBackoffMs is shorter than baseBackoffMs");
        if (!boot.migrationSets.some((s) => s.module === OUTBOX_MIGRATION_SET.module)) {
          problems.push("outbox worker: the outbox migration set is not registered (list OutboxModule)");
        }
        if (problems.length > 0) return err(startupError(problems));
        const worker = new OutboxWorker(db, {
          ...tuning,
          clock: boot.clock,
          metrics: boot.metrics,
          logger: boot.logger,
        });
        worker.registerLoops(boot.background);
        return ok(worker);
      },
    };
  },
};
