import type { Migration, MigrationSet } from "@seroni/db";

/**
 * Exact shared SQL bytes matching `conformance/migrations/outbox.json` (SHA-256 verified).
 */
export const OUTBOX_V0001_SQL = `CREATE TABLE outbox_messages (
    -- Columns required by the Java outbox-processor
    id VARCHAR(26) PRIMARY KEY,
    type VARCHAR(20) NOT NULL,
    message_group VARCHAR(255),
    payload TEXT NOT NULL,
    status SMALLINT NOT NULL DEFAULT 0,
    retry_count SMALLINT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    error_message TEXT,

    -- SDK-specific columns (ignored by the processor)
    client_id VARCHAR(26),
    payload_size INTEGER,
    headers JSONB
);

-- Partial index for fetching pending items (matches processor expectation)
CREATE INDEX idx_outbox_messages_pending
    ON outbox_messages(status, message_group, created_at)
    WHERE status = 0;

-- Partial index for crash recovery (stuck in-progress items)
CREATE INDEX idx_outbox_messages_stuck
    ON outbox_messages(status, created_at)
    WHERE status = 9;

-- SDK-specific: polling by client
CREATE INDEX idx_outbox_client_pending
    ON outbox_messages(client_id, status, created_at);
`;

export const OUTBOX_V0002_SQL = `-- The SDK table holds client_id as VARCHAR(26), but a client id (a platform client
-- identifier) may be up to 100 characters. Widening keeps V0001 byte-identical to the SDK file.
ALTER TABLE outbox_messages ALTER COLUMN client_id TYPE VARCHAR(100);
`;

export const OUTBOX_V0003_SQL = `-- Partial indexes supporting OutboxWorker claim order, stuck-lease recovery,
-- message_group in-flight checks, and retention pruning without full table scans.
CREATE INDEX IF NOT EXISTS idx_outbox_messages_pending_order
    ON outbox_messages(created_at, id)
    WHERE status = 0;

CREATE INDEX IF NOT EXISTS idx_outbox_messages_inflight_lease
    ON outbox_messages(updated_at)
    WHERE status = 9;

CREATE INDEX IF NOT EXISTS idx_outbox_messages_inflight_group
    ON outbox_messages(message_group)
    WHERE status = 9 AND message_group IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_outbox_messages_handled_prune
    ON outbox_messages(updated_at)
    WHERE status = 1;
`;

export const OUTBOX_V0004_SQL = `-- V0003 added four partial indexes for the in-process outbox worker. The worker was removed on
-- 2026-12-18: nothing in a service reads outbox_messages, and the platform's outbox poller reads
-- by the index of V0001. An unused index only slows every insert, so they are dropped.
DROP INDEX IF EXISTS idx_outbox_messages_pending_order;
DROP INDEX IF EXISTS idx_outbox_messages_inflight_lease;
DROP INDEX IF EXISTS idx_outbox_messages_inflight_group;
DROP INDEX IF EXISTS idx_outbox_messages_handled_prune;
`;

export const OUTBOX_V0005_SQL = `-- no-transaction
-- The index the Logres outbox poller needs to serve a backlog oldest first. It finds the index by
-- its definition, (created_at, id) WHERE status = 0; without one it serves message groups in name
-- order and warns. The platform's SDK migrations create the same index under the same name.
--
-- The table can be large, so the index is built CONCURRENTLY and the service keeps writing while
-- it builds. CREATE INDEX CONCURRENTLY cannot run inside a transaction: the first line makes the
-- runner apply this file outside one and write its history row after it, so the statement must be
-- safe to run again (IF NOT EXISTS). A failed or cancelled build leaves an INVALID index, which
-- IF NOT EXISTS passes over: the runner then refuses to record the file and names the index to
-- drop (DROP INDEX CONCURRENTLY idx_outbox_messages_pending_age;) before the next start.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_outbox_messages_pending_age
    ON outbox_messages (created_at, id)
    WHERE status = 0;
`;

export const OUTBOX_MIGRATIONS: readonly Migration[] = [
  { version: 1, description: "create outbox messages", sql: OUTBOX_V0001_SQL },
  { version: 2, description: "widen outbox client id", sql: OUTBOX_V0002_SQL },
  { version: 3, description: "outbox worker indexes", sql: OUTBOX_V0003_SQL },
  { version: 4, description: "drop outbox worker indexes", sql: OUTBOX_V0004_SQL },
  { version: 5, description: "outbox messages pending age index", sql: OUTBOX_V0005_SQL },
];

export const OUTBOX_MIGRATION_SET: MigrationSet = {
  module: "outbox",
  migrations: OUTBOX_MIGRATIONS,
};

/** Exact shared SQL bytes from `conformance/sql/outbox/insert.sql`. */
export const OUTBOX_INSERT_SQL =
  "INSERT INTO outbox_messages (\n" +
  "  id, type, message_group, payload, status, created_at, updated_at,\n" +
  "  client_id, payload_size, headers\n" +
  ")\n" +
  "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

/**
 * The same insert for a row that carries the writer's trace context in `headers`. Bound as text and
 * cast, because Bun.SQL JSON-encodes a string bound straight to a `jsonb` parameter a second time.
 * A row written outside a trace uses `OUTBOX_INSERT_SQL` unchanged.
 */
export const OUTBOX_INSERT_WITH_HEADERS_SQL =
  OUTBOX_INSERT_SQL.slice(0, OUTBOX_INSERT_SQL.lastIndexOf("?")) + "?::text::jsonb)";
