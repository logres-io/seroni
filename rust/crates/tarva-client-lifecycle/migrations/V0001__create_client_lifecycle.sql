-- The client lifecycle (docs/contracts/tenant-lifecycle.md sections 4.1 and 9.5). The same file is
-- applied by Go and, when it is built, by Java.
--
-- fw_clients: one row per client the application serves or has served, the registry. Bounded by the
-- number of clients, so not partitioned. Everything a query filters on is a column. It holds no
-- name, no reason and no note: those stay on the platform.
CREATE TABLE fw_clients (
    client_id                VARCHAR(100) COLLATE "C" NOT NULL PRIMARY KEY,
    platform_id              VARCHAR(17)  NOT NULL,
    state                    VARCHAR(16)  NOT NULL
        CHECK (state IN ('ONBOARDING', 'ACTIVE', 'SUSPENDED', 'OFFBOARDING', 'PURGING', 'PURGED')),
    version                  BIGINT       NOT NULL,
    platform_entitled        BOOLEAN      NOT NULL,
    platform_status          VARCHAR(16)  NOT NULL
        CHECK (platform_status IN ('ACTIVE', 'SUSPENDED', 'INACTIVE', 'GONE')),
    platform_revision        BIGINT       NOT NULL,
    platform_checked_at      TIMESTAMPTZ  NOT NULL,
    first_seen_at            TIMESTAMPTZ  NOT NULL,
    onboarded_at             TIMESTAMPTZ,
    suspended_at             TIMESTAMPTZ,
    resumed_at               TIMESTAMPTZ,
    offboarding_id           VARCHAR(17),
    offboarding_announced_at TIMESTAMPTZ,
    offboard_date            TIMESTAMPTZ,
    purge_at                 TIMESTAMPTZ,
    date_confirmed_by        TEXT,
    exported_at              TIMESTAMPTZ,
    export_run_id            TEXT,
    latest_export_run_id     TEXT,
    purge_forced_by          TEXT,
    purge_started_at         TIMESTAMPTZ,
    key_destroyed_at         TIMESTAMPTZ,
    purged_at                TIMESTAMPTZ,
    run_id                   TEXT,
    run_transition           VARCHAR(16),
    pending_transition       VARCHAR(16),
    failure_code             VARCHAR(100),
    failure_at               TIMESTAMPTZ,
    failures                 INTEGER      NOT NULL DEFAULT 0,
    created_at               TIMESTAMPTZ  NOT NULL,
    updated_at               TIMESTAMPTZ  NOT NULL
);

CREATE INDEX fw_clients_state ON fw_clients (state);

-- fw_client_purges: one row per completed purge, kept for ever. Bounded by the number of clients
-- that ever left and must outlive every partition's retention, so not partitioned (contract
-- section 19, decision 18). It carries no data of the client's: its code, ids, instants and counts.
CREATE TABLE fw_client_purges (
    id               TEXT COLLATE "C" NOT NULL PRIMARY KEY,
    client_id        VARCHAR(100) NOT NULL,
    platform_id      VARCHAR(17)  NOT NULL,
    offboarding_id   VARCHAR(17)  NOT NULL UNIQUE,
    announced_at     TIMESTAMPTZ  NOT NULL,
    offboard_date    TIMESTAMPTZ  NOT NULL,
    export_run_id    TEXT,
    exported_at      TIMESTAMPTZ,
    purge_run_id     TEXT         NOT NULL,
    purge_started_at TIMESTAMPTZ  NOT NULL,
    key_destroyed_at TIMESTAMPTZ,
    purged_at        TIMESTAMPTZ  NOT NULL,
    no_copy_after    TIMESTAMPTZ  NOT NULL,
    hooks            JSONB        NOT NULL CHECK (jsonb_typeof(hooks) = 'array'),
    forced_by        TEXT,
    reported_at      TIMESTAMPTZ,
    created_at       TIMESTAMPTZ  NOT NULL
);

CREATE INDEX fw_client_purges_client ON fw_client_purges (client_id, id DESC);
CREATE INDEX fw_client_purges_unreported ON fw_client_purges (id) WHERE reported_at IS NULL;
