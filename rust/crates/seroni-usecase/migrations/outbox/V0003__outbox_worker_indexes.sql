-- Partial indexes supporting OutboxWorker claim order, stuck-lease recovery,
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
