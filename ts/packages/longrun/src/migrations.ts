import type { Migration, MigrationSet } from "@seroni/db";
import { Interval, byId, type Retention, type TableDeclaration } from "@seroni/partitions";
import { ID_PREFIX, MODULE_ID, TABLE_NAME } from "./constants.ts";

/**
 * The V0001 SQL, byte for byte the file Go, Rust and Java carry
 * (`go/longrun/migrations/V0001__create_long_runs.sql`); a test compares them.
 */
export const LONGRUN_V0001_SQL = `-- Long-running operations (docs/contracts/long-running-operations.md section 3): one row per run.
-- Partitioned on the id (run_<TSID>, time ordered), so the primary key stays the id and a read by
-- id prunes to one partition; the partitions are created and dropped by the partition manager
-- (longrun.Table). Everything a query filters or orders on is a column; JSONB holds the four values
-- the framework never looks inside.
CREATE TABLE fw_long_runs (
    id                  TEXT COLLATE "C" NOT NULL PRIMARY KEY,
    client_id           VARCHAR(100) NOT NULL,
    kind                VARCHAR(63)  NOT NULL,
    state               VARCHAR(16)  NOT NULL
        CHECK (state IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED')),
    principal_id        TEXT,
    correlation_id      TEXT         NOT NULL,
    created_at          TIMESTAMPTZ  NOT NULL,
    updated_at          TIMESTAMPTZ  NOT NULL,
    started_at          TIMESTAMPTZ,
    finished_at         TIMESTAMPTZ,
    deadline_at         TIMESTAMPTZ  NOT NULL,
    cancel_requested_at TIMESTAMPTZ,
    cancel_requested_by TEXT,
    dispatch_seq        INTEGER      NOT NULL DEFAULT 1,
    steps               INTEGER      NOT NULL DEFAULT 0,
    step_failures       INTEGER      NOT NULL DEFAULT 0,
    next_attempt_at     TIMESTAMPTZ,
    progress_done       BIGINT       NOT NULL DEFAULT 0,
    progress_total      BIGINT       NOT NULL DEFAULT 0,
    progress_detail     JSONB,
    progress_pushed_at  TIMESTAMPTZ,
    params              JSONB        NOT NULL,
    checkpoint          JSONB,
    result              JSONB,
    result_store        VARCHAR(63),
    result_key          VARCHAR(512),
    result_content_type VARCHAR(255),
    result_filename     VARCHAR(100),
    result_bytes        BIGINT,
    error_code          VARCHAR(100),
    error_message       TEXT
) PARTITION BY RANGE (id);

-- a client's runs, newest first
CREATE INDEX fw_long_runs_client ON fw_long_runs (client_id, id DESC);
-- a person's own runs, newest first
CREATE INDEX fw_long_runs_principal ON fw_long_runs (client_id, principal_id, id DESC);
-- the runs that count against a kind's limit
CREATE INDEX fw_long_runs_active ON fw_long_runs (client_id, kind) WHERE state IN ('QUEUED', 'RUNNING');
`;

export const LONGRUN_MIGRATIONS: readonly Migration[] = [
  { version: 1, description: "create long runs", sql: LONGRUN_V0001_SQL },
];

export const LONGRUN_MIGRATION_SET: MigrationSet = {
  module: MODULE_ID,
  migrations: LONGRUN_MIGRATIONS,
};

/** The module's migration set: the table `fw_long_runs`. */
export function migrationSet(): MigrationSet {
  return LONGRUN_MIGRATION_SET;
}

/**
 * Declaration of `fw_long_runs` for the partition manager: partitioned on the id, by week, four
 * weeks created ahead. The retention is the application's choice and has no default; the module
 * refuses to build unless the manager has the table.
 */
export function table(retention: Retention): TableDeclaration {
  return {
    name: TABLE_NAME,
    by: byId(ID_PREFIX),
    interval: Interval.WEEK,
    ahead: 4,
    retention,
  };
}
