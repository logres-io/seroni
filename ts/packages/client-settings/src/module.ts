import type { Declarations, Module } from "@seroni/core";
import type { Db, MigrationSet, Tx } from "@seroni/db";
import {
  CLIENT_SETTINGS_MIGRATIONS,
  CLIENT_SETTINGS_MIGRATION_SET,
  CLIENT_SETTINGS_MODULE_ID,
} from "./migrations.ts";
import { ClientSettingsRepository } from "./repository.ts";
import { ClientSettingsStore } from "./store.ts";

export interface ClientSettingsHandles {
  readonly moduleId: typeof CLIENT_SETTINGS_MODULE_ID;
  readonly migrationSet: MigrationSet;
  readonly repository: ClientSettingsRepository;
  store(db: Db | Tx): ClientSettingsStore;
}

/**
 * Seroni application module contributing the `client-settings` migration set
 * (`fw_client_settings`) and providing `ClientSettingsRepository` and `ClientSettingsStore`.
 */
export const ClientSettingsModule: Module<ClientSettingsHandles> = {
  id: CLIENT_SETTINGS_MODULE_ID,
  declare(d: Declarations): ClientSettingsHandles {
    d.migrations(CLIENT_SETTINGS_MIGRATIONS);
    const repository = new ClientSettingsRepository();
    return {
      moduleId: CLIENT_SETTINGS_MODULE_ID,
      migrationSet: CLIENT_SETTINGS_MIGRATION_SET,
      repository,
      store(db: Db | Tx): ClientSettingsStore {
        return new ClientSettingsStore(db, repository);
      },
    };
  },
};
