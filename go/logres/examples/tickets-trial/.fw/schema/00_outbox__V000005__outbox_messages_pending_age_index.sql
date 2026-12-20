-- no-transaction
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
