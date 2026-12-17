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
   * `outbox-recovery`, and `outbox-prune` unless retention is 0) on the application's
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
        const range = (name: string, v: number | undefined, lo: number, hi: number, what: string): void => {
          if (v !== undefined && !(Number.isInteger(v) && v >= lo && v <= hi)) problems.push(`outbox worker: ${name} must be ${what}`);
        };
        range("pollIntervalMs", tuning?.pollIntervalMs, 50, 60_000, "from 50 to 60000");
        range("batchSize", tuning?.batchSize, 1, 256, "a whole number from 1 to 256");
        range("concurrency", tuning?.concurrency, 1, 64, "a whole number from 1 to 64");
        range("leaseMs", tuning?.leaseMs, 10_000, Infinity, "at least 10000");
        range("baseBackoffMs", tuning?.baseBackoffMs, 1, Infinity, "positive");
        range("maxBackoffMs", tuning?.maxBackoffMs, 1, Infinity, "positive");
        range("maxRetries", tuning?.maxRetries, 1, Infinity, "a whole number of at least 1");
        range("retentionMs", tuning?.retentionMs, 0, Infinity, "0 (no pruning) or positive");
        const base = tuning?.baseBackoffMs ?? 5_000;
        const max = tuning?.maxBackoffMs ?? 5 * 60_000;
        if (max < base) problems.push("outbox worker: maxBackoffMs is shorter than baseBackoffMs");
        if (!boot.migrationSets.some((s) => s.module === OUTBOX_MIGRATION_SET.module)) {
          problems.push("outbox worker: the outbox migration set is not registered (list OutboxModule)");
        }
        if (problems.length > 0) return err(startupError(problems));
        const worker = new OutboxWorker(db, {
          application: boot.appName,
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
