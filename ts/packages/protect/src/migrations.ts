import type { Migration, MigrationSet } from "@seroni/db";
import { MODULE_ID } from "./errors.ts";

/**
 * Migration V0001 for the optional PostgreSQL key store (`fw_protect_keys`).
 *
 * Stores per-client key rings (optionally envelope-encrypted at rest with a master KEK) and
 * erasure markers (`erased:<instant>`), keyed by `(client_id, secret_name)`.
 */
export const PROTECT_V0001_SQL = `CREATE TABLE IF NOT EXISTS fw_protect_keys (
    client_id   VARCHAR(100) NOT NULL,
    secret_name VARCHAR(100) NOT NULL,
    secret_data TEXT         NOT NULL,
    wrapped     BOOLEAN      NOT NULL DEFAULT FALSE,
    created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    PRIMARY KEY (client_id, secret_name)
);

CREATE INDEX IF NOT EXISTS idx_fw_protect_keys_updated_at
    ON fw_protect_keys(updated_at);
`;

export const PROTECT_MIGRATIONS: readonly Migration[] = [
  { version: 1, description: "create protect keys", sql: PROTECT_V0001_SQL },
];

export const PROTECT_MIGRATION_SET: MigrationSet = {
  module: MODULE_ID,
  migrations: PROTECT_MIGRATIONS,
};
