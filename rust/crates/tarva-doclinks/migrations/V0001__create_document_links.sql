-- Document links (docs/contracts/document-links.md section 6): one row per link. Partitioned on the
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
