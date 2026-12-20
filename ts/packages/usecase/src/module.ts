import type { Declarations, Module } from "@seroni/core";
import { OUTBOX_MIGRATION_SET } from "./migrations.ts";

export const OUTBOX_MODULE_ID = "outbox";

/**
 * Contributes the `outbox_messages` migration set (module `outbox`); the module has no setting.
 *
 * A use case writes its rows to the outbox in its own transaction. Nothing in the service reads,
 * delivers or deletes them: the Logres outbox poller does, run beside the service's database and
 * posting to the platform or to any service that implements the platform's ingestion endpoints
 * (standalone contract section 2).
 */
export const OutboxModule: Module<void> = {
  id: OUTBOX_MODULE_ID,
  declare(d: Declarations): void {
    d.migrations(OUTBOX_MIGRATION_SET.migrations);
  },
};
