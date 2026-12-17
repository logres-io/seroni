import {
  err,
  formatRfc3339,
  instantFromMillis,
  ok,
  parseRfc3339,
  systemClock,
  type Clock,
  type Context,
  type Instant,
  type Result,
  type ServiceError,
} from "@seroni/core";
import {
  withTransaction,
  type Db,
  type DbError,
  type Migration,
  type MigrationSet,
  type SqlRow,
  type Tx,
} from "@seroni/db";
import {
  validateRule,
  type ClientOverride,
  type FlagState,
  type Rule,
  type Snapshot,
} from "./eval.ts";
import {
  MODULE_ID,
  ValueType,
  isValidFlagValue,
  parseGovernance,
  parseLifecycle,
  parseValueType,
  validateFlagDefinition,
  type FlagDefinition,
  type FlagValue,
} from "./flag.ts";
import {
  flagNotFoundError,
  flagUnavailableError,
  flagValidationError,
  type ClientOverrideInput,
  type FlagManager,
  type FlagsDriver,
  type LoadSnapshotResult,
  type ManagedFlag,
  type SnapshotSource,
  type UpdateFlagInput,
  type WatchError,
} from "./source.ts";

/** PostgreSQL LISTEN/NOTIFY channel for cross-replica flag invalidation (`docs/contracts/flags.md` §6). */
export const FLAGS_NOTIFY_CHANNEL = "fw_flags_changed";

/**
 * Shared byte-for-byte PostgreSQL migration SQL (`go/flags/flagsdb/migrations/V0001__create_feature_flags.sql`,
 * `docs/contracts/flags.md` §6).
 */
export const FLAGS_V0001_SQL = `-- Feature flags: code-declared metadata + runtime kill switch, global default and targeting rules.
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
`;

export const FLAGS_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: "create feature flags",
    sql: FLAGS_V0001_SQL,
  },
];

export const FLAGS_MIGRATION_SET: MigrationSet = {
  module: MODULE_ID,
  migrations: FLAGS_MIGRATIONS,
};

/** Optional custom LISTEN adapter for environments providing a dedicated pg LISTEN connection. */
export type PostgresListenFn = (
  channel: string,
  onNotify: (payload: string) => void,
  signal: AbortSignal,
) => Promise<void>;

export interface PostgresFlagStoreOptions {
  readonly clock?: Clock;
  readonly listen?: PostgresListenFn;
}

const SELECT_FLAG_COLS = `
  flag_key,
  value_type,
  allowed_values::text AS allowed_values,
  code_default::text AS code_default,
  description,
  lifecycle,
  governance,
  expose_to_client,
  to_char(review_after, 'YYYY-MM-DD') AS review_after,
  in_code,
  killed,
  default_override::text AS default_override,
  rules::text AS rules,
  salt,
  version,
  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
`;

function mapDbErr(prefix: string, e: DbError): ServiceError {
  return flagUnavailableError(`${prefix}: ${e.message}`);
}

function parseJsonText<T>(raw: unknown, label: string): Result<T, ServiceError> {
  if (typeof raw !== "string") {
    return ok(raw as T);
  }
  try {
    return ok(JSON.parse(raw) as T);
  } catch (e: unknown) {
    return err(
      flagUnavailableError(
        `flagsdb: decode ${label}: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
  }
}

function parseTimestamp(raw: unknown): Instant {
  if (raw instanceof Date) {
    return instantFromMillis(raw.getTime());
  }
  if (typeof raw === "string") {
    const parsed = parseRfc3339(raw);
    if (parsed.ok) return parsed.value;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return instantFromMillis(ms);
  }
  return instantFromMillis(0);
}

function decodeFlagRow(row: SqlRow): Result<ManagedFlag, ServiceError> {
  const key = String(row["flag_key"] ?? "");
  const vtRaw = String(row["value_type"] ?? "");
  const vt = parseValueType(vtRaw);
  if (!vt) {
    return err(flagUnavailableError(`flagsdb: invalid value_type '${vtRaw}' for '${key}'`));
  }
  const lcRaw = String(row["lifecycle"] ?? "");
  const lc = parseLifecycle(lcRaw);
  if (!lc) {
    return err(flagUnavailableError(`flagsdb: invalid lifecycle '${lcRaw}' for '${key}'`));
  }
  const govRaw = String(row["governance"] ?? "");
  const gov = parseGovernance(govRaw);
  if (!gov) {
    return err(flagUnavailableError(`flagsdb: invalid governance '${govRaw}' for '${key}'`));
  }

  const allowedRes = parseJsonText<string[]>(row["allowed_values"] ?? "[]", `allowed_values for '${key}'`);
  if (!allowedRes.ok) return allowedRes;
  const allowedValues = Array.isArray(allowedRes.value) ? allowedRes.value.map(String) : [];

  const codeDefRes = parseJsonText<unknown>(row["code_default"], `code_default for '${key}'`);
  if (!codeDefRes.ok) return codeDefRes;
  const defaultValue: FlagValue =
    vt === ValueType.BOOL
      ? typeof codeDefRes.value === "boolean"
        ? codeDefRes.value
        : false
      : typeof codeDefRes.value === "string"
        ? codeDefRes.value
        : "";

  let defaultOverride: unknown = undefined;
  if (row["default_override"] !== null && row["default_override"] !== undefined) {
    const defOvRes = parseJsonText<unknown>(
      row["default_override"],
      `default_override for '${key}'`,
    );
    if (!defOvRes.ok) return defOvRes;
    if (defOvRes.value !== null) {
      defaultOverride = defOvRes.value;
    }
  }

  let rules: Rule[] = [];
  if (row["rules"] !== null && row["rules"] !== undefined) {
    const rulesRes = parseJsonText<Rule[]>(row["rules"], `rules for '${key}'`);
    if (!rulesRes.ok) return rulesRes;
    if (Array.isArray(rulesRes.value)) {
      rules = rulesRes.value;
    }
  }

  const reviewAfterRaw = row["review_after"];
  const reviewAfter =
    typeof reviewAfterRaw === "string" && reviewAfterRaw.length > 0 ? reviewAfterRaw : undefined;

  const def: FlagDefinition = {
    key,
    valueType: vt,
    allowedValues,
    defaultValue,
    description: String(row["description"] ?? ""),
    lifecycle: lc,
    governance: gov,
    exposeToClient: Boolean(row["expose_to_client"]),
    ...(reviewAfter !== undefined ? { reviewAfter } : {}),
  };

  return ok({
    definition: def,
    inCode: Boolean(row["in_code"]),
    state: {
      key,
      valueType: vt,
      killed: Boolean(row["killed"]),
      ...(defaultOverride !== undefined ? { defaultValue: defaultOverride } : {}),
      salt: String(row["salt"] ?? key),
      rules,
      clientOverrides: {},
    },
    version: Number(row["version"] ?? 1),
    updatedAt: parseTimestamp(row["updated_at"]),
  });
}

function decodeOverrideRow(row: SqlRow): Result<ClientOverride, ServiceError> {
  let value: unknown = undefined;
  if (row["value"] !== null && row["value"] !== undefined) {
    const valRes = parseJsonText<unknown>(row["value"], "override value");
    if (!valRes.ok) return valRes;
    if (valRes.value !== null) {
      value = valRes.value;
    }
  }

  let subRules: Rule[] = [];
  if (row["sub_rules"] !== null && row["sub_rules"] !== undefined) {
    const subRes = parseJsonText<Rule[]>(row["sub_rules"], "override sub_rules");
    if (!subRes.ok) return subRes;
    if (Array.isArray(subRes.value)) {
      subRules = subRes.value;
    }
  }

  return ok({
    locked: Boolean(row["locked"]),
    ...(value !== undefined ? { value } : {}),
    subRules,
  });
}

async function bumpAndNotify(tx: Tx, nowIso: string): Promise<Result<string, ServiceError>> {
  const revRes = await tx.query(
    `INSERT INTO fw_feature_flag_revisions (singleton, revision, updated_at)
     VALUES (1, 1, $1::text::timestamptz)
     ON CONFLICT (singleton) DO UPDATE SET
         revision   = fw_feature_flag_revisions.revision + 1,
         updated_at = EXCLUDED.updated_at
     RETURNING revision`,
    [nowIso],
  );
  if (!revRes.ok) {
    return err(mapDbErr("flagsdb: bump revision", revRes.error));
  }
  const rev = String(revRes.value.rows[0]?.["revision"] ?? "1");
  const notifyRes = await tx.query(`SELECT pg_notify($1, $2)`, [FLAGS_NOTIFY_CHANNEL, rev]);
  if (!notifyRes.ok) {
    return err(mapDbErr("flagsdb: notify", notifyRes.error));
  }
  return ok(rev);
}

/**
 * PostgreSQL feature-flag driver (`docs/contracts/flags.md` §5–§6):
 * uses `fw_feature_flags`, `fw_feature_flag_overrides`, `fw_feature_flag_revisions`
 * with transactional `pg_notify('fw_flags_changed', revision::text)`.
 */
export class PostgresFlagStore implements SnapshotSource, FlagManager {
  readonly driverName = "database";
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #listen: PostgresListenFn | undefined;

  constructor(db: Db, opts?: PostgresFlagStoreOptions) {
    this.#db = db;
    this.#clock = opts?.clock ?? systemClock();
    this.#listen = opts?.listen;
  }

  async load(sinceRevision: string): Promise<Result<LoadSnapshotResult, ServiceError>> {
    const revRes = await this.#db.query(
      `SELECT revision FROM fw_feature_flag_revisions WHERE singleton = 1`,
    );
    if (!revRes.ok) {
      return err(mapDbErr("flagsdb: read revision", revRes.error));
    }
    const revStr =
      revRes.value.rows.length > 0 ? String(revRes.value.rows[0]?.["revision"] ?? "1") : "1";
    if (sinceRevision.length > 0 && sinceRevision === revStr) {
      return ok({ changed: false });
    }
    const listRes = await this.listFlags();
    if (!listRes.ok) return listRes;
    const states: FlagState[] = listRes.value.map((m) => m.state);
    const snapshot: Snapshot = {
      revision: revStr,
      flags: states,
    };
    return ok({ changed: true, snapshot });
  }

  async watch(onChange: () => void, signal: AbortSignal): Promise<Result<void, WatchError>> {
    if (!this.#listen) {
      return err({ kind: "unsupported" });
    }
    try {
      await this.#listen(
        FLAGS_NOTIFY_CHANNEL,
        () => {
          onChange();
        },
        signal,
      );
      return ok(undefined);
    } catch (e: unknown) {
      if (signal.aborted) {
        return ok(undefined);
      }
      return err({
        kind: "error",
        error: flagUnavailableError(
          `flagsdb: listen on ${FLAGS_NOTIFY_CHANNEL}: ${e instanceof Error ? e.message : String(e)}`,
        ),
      });
    }
  }

  async syncDefinitions(defs: readonly FlagDefinition[]): Promise<Result<void, ServiceError>> {
    const validated: FlagDefinition[] = [];
    for (const d of defs) {
      const v = validateFlagDefinition(d);
      if (!v.ok) return v;
      validated.push(v.value);
    }

    const nowIso = formatRfc3339(this.#clock.now());
    return withTransaction<void, ServiceError>(
      this.#db,
      async (tx) => {
        const keys: string[] = [];
        for (const d of validated) {
          keys.push(d.key);
          const ins = await tx.execute(
            `INSERT INTO fw_feature_flags (
               flag_key, value_type, allowed_values, code_default, description,
               lifecycle, governance, expose_to_client, review_after, in_code, salt, updated_at
             ) VALUES (
               $1, $2, $3::text::jsonb, $4::text::jsonb, $5,
               $6, $7, $8, $9::text::date, TRUE, $1, $10::text::timestamptz
             )
             ON CONFLICT (flag_key) DO UPDATE SET
               value_type       = EXCLUDED.value_type,
               allowed_values   = EXCLUDED.allowed_values,
               code_default     = EXCLUDED.code_default,
               description      = EXCLUDED.description,
               lifecycle        = EXCLUDED.lifecycle,
               governance       = EXCLUDED.governance,
               expose_to_client = EXCLUDED.expose_to_client,
               review_after     = EXCLUDED.review_after,
               in_code          = TRUE,
               updated_at       = EXCLUDED.updated_at`,
            [
              d.key,
              d.valueType,
              JSON.stringify(d.allowedValues),
              JSON.stringify(d.defaultValue),
              d.description,
              d.lifecycle,
              d.governance,
              d.exposeToClient,
              d.reviewAfter ?? null,
              nowIso,
            ],
          );
          if (!ins.ok) {
            return err(mapDbErr(`flagsdb: upsert flag '${d.key}'`, ins.error));
          }
        }

        if (keys.length === 0) {
          const orphanRes = await tx.execute(
            `UPDATE fw_feature_flags
                SET in_code = FALSE, updated_at = $1::text::timestamptz
              WHERE in_code = TRUE`,
            [nowIso],
          );
          if (!orphanRes.ok) {
            return err(mapDbErr("flagsdb: mark orphaned flags", orphanRes.error));
          }
        } else {
          const orphanRes = await tx.execute(
            `UPDATE fw_feature_flags
                SET in_code = FALSE, updated_at = $1::text::timestamptz
              WHERE in_code = TRUE
                AND flag_key NOT IN (SELECT jsonb_array_elements_text($2::text::jsonb))`,
            [nowIso, JSON.stringify(keys)],
          );
          if (!orphanRes.ok) {
            return err(mapDbErr("flagsdb: mark orphaned flags", orphanRes.error));
          }
        }

        const bump = await bumpAndNotify(tx, nowIso);
        if (!bump.ok) return bump;
        return ok(undefined);
      },
      (dbErr) => mapDbErr("flagsdb: sync definitions", dbErr),
    );
  }

  async listFlags(): Promise<Result<readonly ManagedFlag[], ServiceError>> {
    const flagsRes = await this.#db.query(
      `SELECT ${SELECT_FLAG_COLS} FROM fw_feature_flags ORDER BY flag_key`,
    );
    if (!flagsRes.ok) {
      return err(mapDbErr("flagsdb: list flags", flagsRes.error));
    }

    const out: ManagedFlag[] = [];
    const byKey = new Map<string, Record<string, ClientOverride>>();
    for (const row of flagsRes.value.rows) {
      const dec = decodeFlagRow(row);
      if (!dec.ok) return dec;
      const overrides: Record<string, ClientOverride> = {};
      byKey.set(dec.value.definition.key, overrides);
      out.push({
        ...dec.value,
        state: {
          ...dec.value.state,
          clientOverrides: overrides,
        },
      });
    }
    if (out.length === 0) {
      return ok(out);
    }

    const ovRes = await this.#db.query(
      `SELECT flag_key, client_id, value::text AS value, sub_rules::text AS sub_rules, locked
         FROM fw_feature_flag_overrides
        ORDER BY flag_key, client_id`,
    );
    if (!ovRes.ok) {
      return err(mapDbErr("flagsdb: list overrides", ovRes.error));
    }
    for (const row of ovRes.value.rows) {
      const fk = String(row["flag_key"] ?? "");
      const cid = String(row["client_id"] ?? "");
      const map = byKey.get(fk);
      if (!map) continue;
      const decOv = decodeOverrideRow(row);
      if (!decOv.ok) return decOv;
      map[cid] = decOv.value;
    }

    return ok(out);
  }

  async getFlag(key: string): Promise<Result<ManagedFlag, ServiceError>> {
    const flagRes = await this.#db.query(
      `SELECT ${SELECT_FLAG_COLS} FROM fw_feature_flags WHERE flag_key = $1`,
      [key],
    );
    if (!flagRes.ok) {
      return err(mapDbErr(`flagsdb: get flag '${key}'`, flagRes.error));
    }
    const first = flagRes.value.rows[0];
    if (!first) {
      return err(flagNotFoundError(key));
    }
    const dec = decodeFlagRow(first);
    if (!dec.ok) return dec;

    const ovRes = await this.#db.query(
      `SELECT client_id, value::text AS value, sub_rules::text AS sub_rules, locked
         FROM fw_feature_flag_overrides
        WHERE flag_key = $1
        ORDER BY client_id`,
      [key],
    );
    if (!ovRes.ok) {
      return err(mapDbErr(`flagsdb: get overrides for '${key}'`, ovRes.error));
    }
    const overrides: Record<string, ClientOverride> = {};
    for (const row of ovRes.value.rows) {
      const cid = String(row["client_id"] ?? "");
      const decOv = decodeOverrideRow(row);
      if (!decOv.ok) return decOv;
      overrides[cid] = decOv.value;
    }

    return ok({
      ...dec.value,
      state: {
        ...dec.value.state,
        clientOverrides: overrides,
      },
    });
  }

  async updateFlag(
    _ctx: Context,
    key: string,
    input: UpdateFlagInput,
  ): Promise<Result<ManagedFlag, ServiceError>> {
    const nowIso = formatRfc3339(this.#clock.now());
    const txRes = await withTransaction<void, ServiceError>(
      this.#db,
      async (tx) => {
        const rowRes = await tx.query(
          `SELECT ${SELECT_FLAG_COLS} FROM fw_feature_flags WHERE flag_key = $1 FOR UPDATE`,
          [key],
        );
        if (!rowRes.ok) {
          return err(mapDbErr(`flagsdb: lock flag '${key}'`, rowRes.error));
        }
        const first = rowRes.value.rows[0];
        if (!first) {
          return err(flagNotFoundError(key));
        }
        const dec = decodeFlagRow(first);
        if (!dec.ok) return dec;
        const mf = dec.value;

        if (input.setDefault && !isValidFlagValue(mf.definition, input.defaultValue)) {
          return err(flagValidationError(`invalid default value for '${key}'`));
        }
        if (input.setRules && input.rules) {
          for (const r of input.rules) {
            const v = validateRule(r, mf.definition);
            if (!v.ok) return v;
          }
        }

        const killed = input.killed !== undefined ? input.killed : (mf.state.killed ?? false);
        const defVal = input.clearDefault
          ? null
          : input.setDefault
            ? input.defaultValue
            : (mf.state.defaultValue ?? null);
        const rules = input.setRules ? (input.rules ?? []) : (mf.state.rules ?? []);

        const upd = await tx.execute(
          `UPDATE fw_feature_flags
              SET killed = $2,
                  default_override = $3::text::jsonb,
                  rules = $4::text::jsonb,
                  version = version + 1,
                  updated_at = $5::text::timestamptz
            WHERE flag_key = $1`,
          [
            key,
            killed,
            defVal !== null && defVal !== undefined ? JSON.stringify(defVal) : null,
            JSON.stringify(rules),
            nowIso,
          ],
        );
        if (!upd.ok) {
          return err(mapDbErr(`flagsdb: update flag '${key}'`, upd.error));
        }

        const bump = await bumpAndNotify(tx, nowIso);
        if (!bump.ok) return bump;
        return ok(undefined);
      },
      (dbErr) => mapDbErr(`flagsdb: update flag '${key}'`, dbErr),
    );
    if (!txRes.ok) return txRes;
    return this.getFlag(key);
  }

  async setClientOverride(
    _ctx: Context,
    key: string,
    clientId: string,
    input: ClientOverrideInput,
  ): Promise<Result<ManagedFlag, ServiceError>> {
    if (clientId.trim().length === 0) {
      return err(flagValidationError("client id is required"));
    }
    const nowIso = formatRfc3339(this.#clock.now());
    const txRes = await withTransaction<void, ServiceError>(
      this.#db,
      async (tx) => {
        const rowRes = await tx.query(
          `SELECT ${SELECT_FLAG_COLS} FROM fw_feature_flags WHERE flag_key = $1 FOR UPDATE`,
          [key],
        );
        if (!rowRes.ok) {
          return err(mapDbErr(`flagsdb: lock flag '${key}'`, rowRes.error));
        }
        const first = rowRes.value.rows[0];
        if (!first) {
          return err(flagNotFoundError(key));
        }
        const dec = decodeFlagRow(first);
        if (!dec.ok) return dec;
        const mf = dec.value;

        if (input.setValue && !isValidFlagValue(mf.definition, input.value)) {
          return err(flagValidationError(`invalid override value for '${key}'`));
        }
        if (input.setSubRules && input.subRules) {
          for (const r of input.subRules) {
            const v = validateRule(r, mf.definition);
            if (!v.ok) return v;
          }
        }

        const existingRes = await tx.query(
          `SELECT value::text AS value, sub_rules::text AS sub_rules, locked
             FROM fw_feature_flag_overrides
            WHERE flag_key = $1 AND client_id = $2`,
          [key, clientId],
        );
        if (!existingRes.ok) {
          return err(mapDbErr("flagsdb: read override", existingRes.error));
        }
        let existing: ClientOverride = { locked: false, subRules: [] };
        if (existingRes.value.rows[0]) {
          const decOv = decodeOverrideRow(existingRes.value.rows[0]);
          if (!decOv.ok) return decOv;
          existing = decOv.value;
        }

        const nextVal = input.clearValue
          ? null
          : input.setValue
            ? input.value
            : (existing.value ?? null);
        const nextSubRules = input.setSubRules
          ? (input.subRules ?? [])
          : (existing.subRules ?? []);
        const nextLocked = input.locked !== undefined ? input.locked : (existing.locked ?? false);

        const upsert = await tx.execute(
          `INSERT INTO fw_feature_flag_overrides
             (flag_key, client_id, value, sub_rules, locked, version, updated_at)
           VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb, $5, 1, $6::text::timestamptz)
           ON CONFLICT (flag_key, client_id) DO UPDATE SET
             value      = EXCLUDED.value,
             sub_rules  = EXCLUDED.sub_rules,
             locked     = EXCLUDED.locked,
             version    = fw_feature_flag_overrides.version + 1,
             updated_at = EXCLUDED.updated_at`,
          [
            key,
            clientId,
            nextVal !== null && nextVal !== undefined ? JSON.stringify(nextVal) : null,
            JSON.stringify(nextSubRules),
            nextLocked,
            nowIso,
          ],
        );
        if (!upsert.ok) {
          return err(mapDbErr("flagsdb: upsert override", upsert.error));
        }

        const bump = await bumpAndNotify(tx, nowIso);
        if (!bump.ok) return bump;
        return ok(undefined);
      },
      (dbErr) => mapDbErr(`flagsdb: set client override '${key}'`, dbErr),
    );
    if (!txRes.ok) return txRes;
    return this.getFlag(key);
  }

  async deleteClientOverride(
    _ctx: Context,
    key: string,
    clientId: string,
  ): Promise<Result<ManagedFlag, ServiceError>> {
    const nowIso = formatRfc3339(this.#clock.now());
    const txRes = await withTransaction<void, ServiceError>(
      this.#db,
      async (tx) => {
        const existsRes = await tx.query(
          `SELECT 1 AS ok FROM fw_feature_flags WHERE flag_key = $1`,
          [key],
        );
        if (!existsRes.ok) {
          return err(mapDbErr("flagsdb: check flag", existsRes.error));
        }
        if (existsRes.value.rows.length === 0) {
          return err(flagNotFoundError(key));
        }
        const del = await tx.execute(
          `DELETE FROM fw_feature_flag_overrides WHERE flag_key = $1 AND client_id = $2`,
          [key, clientId],
        );
        if (!del.ok) {
          return err(mapDbErr("flagsdb: delete override", del.error));
        }
        const bump = await bumpAndNotify(tx, nowIso);
        if (!bump.ok) return bump;
        return ok(undefined);
      },
      (dbErr) => mapDbErr(`flagsdb: delete client override '${key}'`, dbErr),
    );
    if (!txRes.ok) return txRes;
    return this.getFlag(key);
  }

  async deleteOrphan(_ctx: Context, key: string): Promise<Result<void, ServiceError>> {
    const nowIso = formatRfc3339(this.#clock.now());
    return withTransaction<void, ServiceError>(
      this.#db,
      async (tx) => {
        const res = await tx.query(
          `SELECT in_code FROM fw_feature_flags WHERE flag_key = $1 FOR UPDATE`,
          [key],
        );
        if (!res.ok) {
          return err(mapDbErr(`flagsdb: read flag '${key}'`, res.error));
        }
        const row = res.value.rows[0];
        if (!row) {
          return err(flagNotFoundError(key));
        }
        if (Boolean(row["in_code"])) {
          return err(flagValidationError(`cannot delete flag '${key}' still declared in code`));
        }
        const del = await tx.execute(`DELETE FROM fw_feature_flags WHERE flag_key = $1`, [key]);
        if (!del.ok) {
          return err(mapDbErr(`flagsdb: delete flag '${key}'`, del.error));
        }
        const bump = await bumpAndNotify(tx, nowIso);
        if (!bump.ok) return bump;
        return ok(undefined);
      },
      (dbErr) => mapDbErr(`flagsdb: delete orphan '${key}'`, dbErr),
    );
  }
}

/** Wraps a `PostgresFlagStore` as a `FlagsDriver` for `buildFlags`. */
export function postgresFlagsDriver(db: Db, opts?: PostgresFlagStoreOptions): FlagsDriver {
  const store = new PostgresFlagStore(db, opts);
  return {
    name: "database",
    source: store,
    manager: store,
  };
}
