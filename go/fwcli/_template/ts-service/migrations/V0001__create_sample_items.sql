-- The sample items of every client. A list is filtered by client and status and paged by id, so
-- those are indexed columns of their own. Rows are changed and kept, not appended forever, so the
-- table is not partitioned.
CREATE TABLE sample_items (
    id         TEXT        NOT NULL PRIMARY KEY,
    client_id  TEXT        NOT NULL,
    version    BIGINT      NOT NULL,
    title      TEXT        NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
    status     TEXT        NOT NULL CHECK (status IN ('OPEN', 'CLOSED')),
    flagged    BOOLEAN     NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_sample_items_client_id ON sample_items (client_id, id);
CREATE INDEX idx_sample_items_client_status_id ON sample_items (client_id, status, id);
