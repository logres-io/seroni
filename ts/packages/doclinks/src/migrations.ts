import type { Migration, MigrationSet } from "@seroni/db";
import { Interval, byId, dropAfter, type TableDeclaration } from "@seroni/partitions";
import { ID_PREFIX, MODULE_ID, RETENTION_MS, TABLE_NAME } from "./constants.ts";

/**
 * Exact V0001 SQL matching Go (`go/doclinks/migrations/V0001__create_document_links.sql`),
 * Rust (`rust/crates/seroni-doclinks/migrations/V0001__create_document_links.sql`),
 * and Java byte-for-byte.
 */
export const DOCLINKS_V0001_SQL = `-- Document links (docs/contracts/document-links.md section 6): one row per link. Partitioned on the
-- id (dl_<TSID>, time ordered), so the primary key stays the id and a read by id prunes to one
-- partition; the partitions are created and dropped by the partition manager (doclinks.Table: by
-- week, dropped after 105 days). The secret is never stored: token_hash is its SHA-256.
CREATE TABLE fw_document_links (
    id                     TEXT COLLATE "C" NOT NULL PRIMARY KEY,
    client_id              VARCHAR(100) NOT NULL,
    token_hash             BYTEA        NOT NULL CHECK (octet_length(token_hash) = 32),
    store                  VARCHAR(63)  NOT NULL,
    object_key             VARCHAR(512) NOT NULL,
    download_name          VARCHAR(255),
    reference              VARCHAR(255) NOT NULL,
    created_at             TIMESTAMPTZ  NOT NULL,
    expires_at             TIMESTAMPTZ  NOT NULL,
    max_uses               INTEGER CHECK (max_uses BETWEEN 1 AND 1000),
    uses                   INTEGER      NOT NULL DEFAULT 0,
    first_used_at          TIMESTAMPTZ,
    last_used_at           TIMESTAMPTZ,
    revoked_at             TIMESTAMPTZ,
    revoked_correlation_id TEXT,
    principal_id           TEXT,
    correlation_id         TEXT         NOT NULL
) PARTITION BY RANGE (id);

-- revocation by reference, and the client purge's deletes by client
CREATE INDEX fw_document_links_reference ON fw_document_links (client_id, reference);
`;

export const DOCLINKS_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: "create document links",
    sql: DOCLINKS_V0001_SQL,
  },
];

export const DOCLINKS_MIGRATION_SET: MigrationSet = {
  module: MODULE_ID,
  migrations: DOCLINKS_MIGRATIONS,
};

/** Returns the module's migration set creating `fw_document_links`. */
export function migrationSet(): MigrationSet {
  return DOCLINKS_MIGRATION_SET;
}

/**
 * Returns the partition declaration of `fw_document_links` for `Partitions`:
 * partitioned on `id` (`dl_<TSID>`), by week, 4 weeks created ahead, dropped after 105 days.
 */
export function table(): TableDeclaration {
  return {
    name: TABLE_NAME,
    by: byId(ID_PREFIX),
    interval: Interval.WEEK,
    ahead: 4,
    retention: dropAfter(RETENTION_MS),
  };
}
