import type { Migration, MigrationSet } from "@seroni/db";
import {
  Interval,
  byId,
  byIdColumn,
  dropAfter,
  type Retention,
  type TableDeclaration,
} from "@seroni/partitions";
import {
  DEFAULT_RETENTION_MS,
  ID_PREFIX,
  MODULE_ID,
  TABLE_ATTRIBUTES,
  TABLE_RESUMES,
  TABLE_RUNS,
  TABLE_TRANSITIONS,
} from "./constants.ts";

/** Byte-identical to `go/workflow/migrations/V0001__create_workflows.sql` and the Rust copy. */
export const WORKFLOW_V0001_SQL = `-- Durable workflows (docs/contracts/workflows.md section 3): explicit finite state machine runs.
-- The four append-mostly tables (runs, transitions, resumes, attributes) are range-partitioned by
-- week on the time-ordered run id (wfr_<TSID>) and managed by the partition manager
-- (workflow.Tables). The two active-only tables (unique_keys, waits) require global uniqueness
-- without run_id and delete their rows atomically when a run ends, staying bounded by active runs.

CREATE TABLE fw_workflow_runs (
    id                  TEXT COLLATE "C" NOT NULL PRIMARY KEY,
    client_id           VARCHAR(100) NOT NULL,
    workflow            VARCHAR(63)  NOT NULL,
    version             INTEGER      NOT NULL DEFAULT 1,
    state               VARCHAR(16)  NOT NULL
        CHECK (state IN ('QUEUED', 'RUNNING', 'SLEEPING', 'WAITING', 'RETRYING', 'COMPLETED', 'FAILED', 'CANCELLED')),
    current_state       VARCHAR(63)  NOT NULL,
    stage               VARCHAR(63),
    started_by          TEXT,
    correlation_id      TEXT         NOT NULL,
    start_traceparent   TEXT,
    dispatch_seq        INTEGER      NOT NULL DEFAULT 1,
    transitions         INTEGER      NOT NULL DEFAULT 0,
    state_attempts      INTEGER      NOT NULL DEFAULT 0,
    wake_at             TIMESTAMPTZ,
    created_at          TIMESTAMPTZ  NOT NULL,
    updated_at          TIMESTAMPTZ  NOT NULL,
    started_at          TIMESTAMPTZ,
    finished_at         TIMESTAMPTZ,
    deadline_at         TIMESTAMPTZ,
    cancel_requested_at TIMESTAMPTZ,
    cancel_requested_by TEXT,
    cancel_reason       TEXT,
    purge_when_finished BOOLEAN      NOT NULL DEFAULT FALSE,
    purged_at           TIMESTAMPTZ,
    progress_pushed_at  TIMESTAMPTZ,
    input               JSONB,
    data                JSONB,
    pinned_flags        JSONB,
    output              JSONB,
    error_code          VARCHAR(100),
    error_step          VARCHAR(63),
    error_message       TEXT
) PARTITION BY RANGE (id);

-- a client's runs, newest first
CREATE INDEX fw_workflow_runs_client ON fw_workflow_runs (client_id, id DESC);
-- a client's runs of one workflow kind, newest first
CREATE INDEX fw_workflow_runs_workflow ON fw_workflow_runs (client_id, workflow, id DESC);
-- active runs: limit counting, overdue filtering, and the repair loop
CREATE INDEX fw_workflow_runs_active
    ON fw_workflow_runs (client_id, workflow, state, wake_at)
    WHERE state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED');

CREATE TABLE fw_workflow_transitions (
    run_id        TEXT COLLATE "C" NOT NULL,
    seq           INTEGER      NOT NULL,
    client_id     VARCHAR(100) NOT NULL,
    state_name    VARCHAR(63)  NOT NULL,
    state_kind    VARCHAR(16)  NOT NULL
        CHECK (state_kind IN ('TX', 'EXTERNAL', 'WAIT', 'SLEEP', 'SYSTEM')),
    outcome       VARCHAR(24)  NOT NULL
        CHECK (outcome IN ('GOTO', 'SLEEP', 'WAIT', 'RESUMED', 'TIMED_OUT', 'COMPLETED', 'FAILED', 'RETRY', 'CANCELLED', 'OPERATOR_RETRY', 'OPERATOR_SIGNAL')),
    next_state    VARCHAR(63),
    signal_token  VARCHAR(255),
    attempts      INTEGER      NOT NULL DEFAULT 1,
    error_code    VARCHAR(100),
    error_message TEXT,
    detail        JSONB,
    actor_id      TEXT,
    started_at    TIMESTAMPTZ  NOT NULL,
    finished_at   TIMESTAMPTZ  NOT NULL,
    duration_ms   BIGINT       NOT NULL DEFAULT 0,
    PRIMARY KEY (run_id, seq)
) PARTITION BY RANGE (run_id);

CREATE INDEX fw_workflow_transitions_client ON fw_workflow_transitions (client_id, run_id, seq);

CREATE TABLE fw_workflow_resumes (
    run_id      TEXT COLLATE "C" NOT NULL,
    token       VARCHAR(255) NOT NULL,
    seq         BIGINT       NOT NULL,
    client_id   VARCHAR(100) NOT NULL,
    payload     JSONB,
    resumed_by  TEXT,
    traceparent TEXT,
    consumed_at TIMESTAMPTZ,
    created_at  TIMESTAMPTZ  NOT NULL,
    PRIMARY KEY (run_id, token, seq)
) PARTITION BY RANGE (run_id);

CREATE INDEX fw_workflow_resumes_unconsumed
    ON fw_workflow_resumes (run_id, token, seq)
    WHERE consumed_at IS NULL;

CREATE TABLE fw_workflow_attributes (
    run_id     TEXT COLLATE "C" NOT NULL,
    name       VARCHAR(63)  NOT NULL,
    client_id  VARCHAR(100) NOT NULL,
    value      VARCHAR(255) NOT NULL,
    updated_at TIMESTAMPTZ  NOT NULL,
    PRIMARY KEY (run_id, name)
) PARTITION BY RANGE (run_id);

CREATE INDEX fw_workflow_attributes_lookup
    ON fw_workflow_attributes (client_id, name, value, run_id DESC);

-- Active-only uniqueness keys: deleted atomically on terminal transition.
CREATE TABLE fw_workflow_unique_keys (
    client_id  VARCHAR(100) NOT NULL,
    workflow   VARCHAR(63)  NOT NULL,
    unique_key VARCHAR(255) NOT NULL,
    run_id     TEXT COLLATE "C" NOT NULL,
    created_at TIMESTAMPTZ  NOT NULL,
    PRIMARY KEY (client_id, workflow, unique_key)
);

CREATE INDEX fw_workflow_unique_keys_run ON fw_workflow_unique_keys (run_id);

-- Active-only wait tokens and pre-claimed tokens: deleted atomically on consume/timeout/terminal.
CREATE TABLE fw_workflow_waits (
    client_id          VARCHAR(100) NOT NULL,
    token              VARCHAR(255) NOT NULL,
    run_id             TEXT COLLATE "C" NOT NULL,
    state_name         VARCHAR(63),
    waiting            BOOLEAN      NOT NULL DEFAULT FALSE,
    timeout_at         TIMESTAMPTZ,
    assignee_role      VARCHAR(100),
    assignee_principal TEXT,
    label              VARCHAR(255),
    created_at         TIMESTAMPTZ  NOT NULL,
    PRIMARY KEY (client_id, token)
);

CREATE INDEX fw_workflow_waits_run ON fw_workflow_waits (run_id);
CREATE INDEX fw_workflow_waits_role
    ON fw_workflow_waits (client_id, assignee_role, timeout_at)
    WHERE waiting = TRUE AND assignee_role IS NOT NULL;
CREATE INDEX fw_workflow_waits_principal
    ON fw_workflow_waits (client_id, assignee_principal, timeout_at)
    WHERE waiting = TRUE AND assignee_principal IS NOT NULL;
`;

export const WORKFLOW_MIGRATIONS: readonly Migration[] = [
  { version: 1, description: "create workflows", sql: WORKFLOW_V0001_SQL },
];

export const WORKFLOW_MIGRATION_SET: MigrationSet = {
  module: MODULE_ID,
  migrations: WORKFLOW_MIGRATIONS,
};

/** The module's migration set (`V0001__create_workflows.sql`). */
export function migrationSet(): MigrationSet {
  return WORKFLOW_MIGRATION_SET;
}

/**
 * Partition declarations of the four weekly TSID-partitioned tables. Register every one with
 * `buildPartitions`; `Workflows` refuses to build unless all four are registered.
 */
export function tables(retention: Retention = dropAfter(DEFAULT_RETENTION_MS)): readonly TableDeclaration[] {
  const decl = (name: string, by: TableDeclaration["by"]): TableDeclaration => ({
    name,
    by,
    interval: Interval.WEEK,
    ahead: 4,
    retention,
  });
  return [
    decl(TABLE_RUNS, byId(ID_PREFIX)),
    decl(TABLE_TRANSITIONS, byIdColumn("run_id", ID_PREFIX)),
    decl(TABLE_RESUMES, byIdColumn("run_id", ID_PREFIX)),
    decl(TABLE_ATTRIBUTES, byIdColumn("run_id", ID_PREFIX)),
  ];
}
