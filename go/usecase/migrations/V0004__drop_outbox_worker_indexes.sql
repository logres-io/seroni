-- V0003 added four partial indexes for the in-process outbox worker. The worker was removed on
-- 2026-12-18: nothing in a service reads outbox_messages, and the platform's outbox poller reads
-- by the index of V0001. An unused index only slows every insert, so they are dropped.
DROP INDEX IF EXISTS idx_outbox_messages_pending_order;
DROP INDEX IF EXISTS idx_outbox_messages_inflight_lease;
DROP INDEX IF EXISTS idx_outbox_messages_inflight_group;
DROP INDEX IF EXISTS idx_outbox_messages_handled_prune;
