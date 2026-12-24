-- Feature flags: code-declared metadata + runtime kill switch, global default and targeting rules.
-- Shared byte-for-byte between framework-flags-database (Java) and go/flags/flagsdb (Go).
CREATE TABLE fw_feature_flags (
    flag_key         TEXT        PRIMARY KEY,
    value_type       TEXT        NOT NULL CHECK (value_type IN ('BOOL', 'ENUM')),
    allowed_values   JSONB       NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(allowed_values) = 'array'),
    code_default     JSONB       NOT NULL,
    description      TEXT        NOT NULL DEFAULT '',
    lifecycle        TEXT        NOT NULL DEFAULT 'RELEASE' CHECK (lifecycle IN ('RELEASE', 'EXPERIMENT', 'KILL_SWITCH', 'PERMANENT')),
    governance       TEXT        NOT NULL DEFAULT 'OPERATORS_ONLY' CHECK (governance IN ('OPERATORS_ONLY', 'CLIENT_MANAGED')),
    expose_to_client BOOLEAN     NOT NULL DEFAULT FALSE,
    review_after     DATE,
    in_code          BOOLEAN     NOT NULL DEFAULT TRUE,
    killed           BOOLEAN     NOT NULL DEFAULT FALSE,
    default_override JSONB,
    rules            JSONB       NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(rules) = 'array'),
    salt             TEXT        NOT NULL,
    version          BIGINT      NOT NULL DEFAULT 1,
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE fw_feature_flag_overrides (
    flag_key   TEXT        NOT NULL REFERENCES fw_feature_flags(flag_key) ON DELETE CASCADE,
    client_id  TEXT        NOT NULL,
    value      JSONB,
    sub_rules  JSONB       NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(sub_rules) = 'array'),
    locked     BOOLEAN     NOT NULL DEFAULT FALSE,
    version    BIGINT      NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (flag_key, client_id)
);

CREATE TABLE fw_feature_flag_revisions (
    singleton  SMALLINT    PRIMARY KEY CHECK (singleton = 1),
    revision   BIGINT      NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO fw_feature_flag_revisions (singleton, revision, updated_at)
VALUES (1, 1, NOW())
ON CONFLICT (singleton) DO NOTHING;
