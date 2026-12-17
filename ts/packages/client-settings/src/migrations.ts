import type { Migration, MigrationSet } from "@seroni/db";

/**
 * Module identifier for the `fw_client_settings` migration set.
 */
export const CLIENT_SETTINGS_MODULE_ID = "client-settings" as const;

/**
 * Exact shared SQL bytes matching `conformance/migrations/client-settings.json`
 * (SHA-256: `56db3dca15215f718c8833a96d8348f98009c6875dd528fb12ef111b40e547ca`).
 */
export const CLIENT_SETTINGS_V0001_SQL =
  "-- Per-client settings (docs/contracts/client-settings.md section 3): one row per client, one\n" +
  "-- aggregate; `settings` is an object from setting key to the value's JSON.\n" +
  "CREATE TABLE fw_client_settings (\n" +
  "    client_id TEXT   PRIMARY KEY,\n" +
  "    version   BIGINT NOT NULL,\n" +
  "    settings  JSONB  NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object')\n" +
  ");\n";

export const CLIENT_SETTINGS_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: "create client settings",
    sql: CLIENT_SETTINGS_V0001_SQL,
  },
];

export const CLIENT_SETTINGS_MIGRATION_SET: MigrationSet = {
  module: CLIENT_SETTINGS_MODULE_ID,
  migrations: CLIENT_SETTINGS_MIGRATIONS,
};

/**
 * Returns the migration set creating `fw_client_settings`.
 */
export function clientSettingsMigrationSet(): MigrationSet {
  return CLIENT_SETTINGS_MIGRATION_SET;
}
