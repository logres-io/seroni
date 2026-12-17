import type { Declarations, Module } from "@seroni/core";
import type { Migration, MigrationSet } from "@seroni/db";

/** Module id of the partitions migration set. */
export const PARTITIONS_MODULE_ID = "partitions";

/** V0001: manifest of archived partitions (`fw_partition_archives`). */
export const PARTITIONS_V0001_SQL = `CREATE TABLE fw_partition_archives (
    table_name     text        NOT NULL,
    partition_name text        NOT NULL,
    part           int         NOT NULL,
    row_count      bigint      NOT NULL,
    byte_count     bigint      NOT NULL,
    sha256         text        NOT NULL,
    object_key     text        NOT NULL,
    archived_at    timestamptz NOT NULL,
    PRIMARY KEY (table_name, partition_name, part)
);
`;

/** V0002: shared last-pass record (`fw_partition_passes`). */
export const PARTITIONS_V0002_SQL = `CREATE TABLE fw_partition_passes (
    table_name       text        NOT NULL PRIMARY KEY,
    ended_at         timestamptz NOT NULL,
    ensure_status    text        NOT NULL,
    retention_status text        NOT NULL,
    archive_status   text        NOT NULL,
    created          int         NOT NULL,
    dropped          int         NOT NULL,
    archived         int         NOT NULL
);
`;

/** V0003: adds `pass_trigger` and `actor` columns to `fw_partition_passes`. */
export const PARTITIONS_V0003_SQL = `ALTER TABLE fw_partition_passes
    ADD COLUMN pass_trigger text,   -- LOOP | MANUAL; NULL: recorded before this column existed
    ADD COLUMN actor        text;   -- the principal id of a manual pass; NULL for the loop's
`;

export const PARTITIONS_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: "create partition archives table",
    sql: PARTITIONS_V0001_SQL,
  },
  {
    version: 2,
    description: "create partition passes table",
    sql: PARTITIONS_V0002_SQL,
  },
  {
    version: 3,
    description: "add partition pass trigger",
    sql: PARTITIONS_V0003_SQL,
  },
];

export const PARTITIONS_MIGRATION_SET: MigrationSet = {
  module: PARTITIONS_MODULE_ID,
  migrations: PARTITIONS_MIGRATIONS,
};

/**
 * Declares the partitions module on an `App`: contributes the `fw_partition_archives` and
 * `fw_partition_passes` migrations. Declares no configuration settings (tables are code).
 */
export const partitionsModule: Module<void> = {
  id: PARTITIONS_MODULE_ID,
  declare(d: Declarations): void {
    d.migrations(PARTITIONS_MIGRATIONS);
  },
};
