import {
  err,
  noopLogger,
  nodeCrypto,
  ok,
  startupError,
  type CryptoPort,
  type Logger,
  type Result,
  type StartupError,
} from "@seroni/core";
import type { Db } from "./databases.ts";
import type { DbError, SqlTx } from "./sql-client.ts";

export interface Migration {
  readonly version: number;
  readonly description: string;
  readonly sql: string;
}

export interface MigrationSet {
  readonly module: string;
  readonly migrations: readonly Migration[];
}

export interface AppliedMigration {
  readonly module: string;
  readonly version: number;
  readonly description: string;
  readonly checksum: string;
}

const MIGRATION_FILE_RE = /^V(\d+)__(.+)\.sql$/;

/**
 * Parses a migration filename like `V0001__create_outbox_messages.sql` into version and description.
 */
export function parseMigrationFilename(
  filename: string,
): Result<{ readonly version: number; readonly description: string }, string> {
  const m = MIGRATION_FILE_RE.exec(filename);
  if (!m) {
    return err(`Invalid migration filename '${filename}': expected V<version>__<description>.sql`);
  }
  const version = Number(m[1]);
  if (!Number.isInteger(version) || version <= 0) {
    return err(`Invalid migration version in '${filename}': must be a positive integer`);
  }
  const description = (m[2] ?? "").replace(/_/g, " ");
  return ok({ version, description });
}

export function migrationChecksum(sql: string | Uint8Array, cryptoPort: CryptoPort = nodeCrypto()): string {
  return cryptoPort.sha256Hex(sql);
}

/** The bytes of "FW_MIGRA": the lock that the Go and Java runners take on the same database. */
export const MIGRATION_LOCK_KEY = 0x46575f4d49475241n;

/**
 * How often a runner tries the advisory lock while another holds it (database contract section 2). It tries
 * (`pg_try_advisory_lock`) rather than waits in `pg_advisory_lock`: a session waiting inside a statement holds a
 * snapshot, a concurrent index build of the holder's waits for that snapshot, and the deadlock detector then ends
 * one of the two.
 */
const LOCK_POLL_MS = 200;

/**
 * The line that, first in a migration file, makes the runner apply the file outside a transaction (database
 * contract section 2): for a statement PostgreSQL refuses in one, such as `CREATE INDEX CONCURRENTLY`. The file
 * holds one statement, safe to run again (`IF NOT EXISTS`): its history row is written after it, not with it.
 * It is sqlx's marker as well.
 */
export const NO_TRANSACTION_MARKER = "-- no-transaction";

/** Whether a file's first line is {@link NO_TRANSACTION_MARKER} (trailing blanks and a CR allowed). */
export function isNoTransaction(sql: string): boolean {
  const nl = sql.indexOf("\n");
  return (nl < 0 ? sql : sql.slice(0, nl)).replace(/[ \t\r]+$/, "") === NO_TRANSACTION_MARKER;
}

const INSERT_HISTORY_SQL =
  "INSERT INTO fw_schema_history (module, version, description, checksum, applied_at) VALUES ($1, $2, $3, $4, now())";

/**
 * The indexes of the current schema that are INVALID and that no session is building: what a failed or cancelled
 * `CREATE INDEX CONCURRENTLY` leaves, and what `IF NOT EXISTS` then passes over. A partitioned index (relkind `I`)
 * is left out: one made `ON ONLY` a parent is invalid by design until every partition's index is attached.
 */
const INVALID_INDEXES_SQL = `SELECT quote_ident(c.relname) AS name FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE NOT i.indisvalid AND c.relkind = 'i' AND n.nspname = current_schema()
   AND NOT EXISTS (SELECT 1 FROM pg_stat_progress_create_index p WHERE p.index_relid = i.indexrelid)
 ORDER BY c.relname`;

/** The problem for INVALID indexes found after a file without a transaction; the text is the same in every language. */
export function invalidIndexesMessage(names: readonly string[]): string {
  const drops = names.map((n) => `DROP INDEX CONCURRENTLY ${n}; `).join("");
  return (
    `INVALID index ${names.join(", ")}: a CREATE INDEX CONCURRENTLY that failed or was cancelled leaves one, ` +
    `and IF NOT EXISTS passes over it. The file is not recorded as applied; run ${drops}and start again`
  );
}

const CREATE_HISTORY_SQL = `
CREATE TABLE IF NOT EXISTS fw_schema_history (
  module      TEXT        NOT NULL,
  version     INTEGER     NOT NULL,
  description TEXT        NOT NULL,
  checksum    TEXT        NOT NULL,
  applied_at  TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (module, version)
);
`;

/**
 * Runs Seroni migrations on `fw_schema_history`, compatible byte-for-byte with Java, Go, and Rust.
 * - Holds the PostgreSQL session advisory lock for the entire run, taken by trying every 200 ms.
 * - Validates duplicate versions, changed checksums, missing applied files, and out-of-order unapplied files.
 * - Runs each unapplied migration file in its own transaction alongside its `fw_schema_history` row; a file whose
 *   first line is {@link NO_TRANSACTION_MARKER} runs outside one, then the INVALID-index check, then its row.
 * - `logger` hears of a lock it could not give back; the lock ends with the connection.
 */
export async function runMigrations(
  db: Db,
  sets: readonly MigrationSet[],
  cryptoPort: CryptoPort = nodeCrypto(),
  logger: Logger = noopLogger(),
): Promise<Result<readonly AppliedMigration[], StartupError>> {
  const problems: string[] = [];

  // Validate sets statically first
  const seenModules = new Set<string>();
  const normalizedSets: {
    module: string;
    migrations: { version: number; description: string; sql: string; checksum: string }[];
  }[] = [];

  for (const set of sets) {
    if (seenModules.has(set.module)) {
      problems.push(`migrations: duplicate module '${set.module}'`);
      continue;
    }
    seenModules.add(set.module);

    const seenVersions = new Set<number>();
    const items: { version: number; description: string; sql: string; checksum: string }[] = [];
    for (const mig of set.migrations) {
      if (!Number.isInteger(mig.version) || mig.version <= 0) {
        problems.push(
          `migrations[${set.module}]: invalid version ${mig.version} (must be positive integer)`,
        );
        continue;
      }
      if (seenVersions.has(mig.version)) {
        problems.push(
          `migrations[${set.module}]: duplicate migration version ${mig.version}`,
        );
        continue;
      }
      seenVersions.add(mig.version);
      items.push({
        version: mig.version,
        description: mig.description,
        sql: mig.sql,
        checksum: migrationChecksum(mig.sql, cryptoPort),
      });
    }
    items.sort((a, b) => a.version - b.version);
    normalizedSets.push({ module: set.module, migrations: items });
  }

  if (problems.length > 0) {
    return err(startupError(problems));
  }

  // Everything runs on one connection, so a pool of one is enough and no transaction stays idle
  // while a migration runs. `begin` is the only way to pin a connection; its transaction ends at
  // once, and the session lock is what serializes the replicas.
  const pinned = await db._client.begin("read committed");
  if (!pinned.ok) {
    return err(startupError([`migrations: failed to acquire lock connection: ${pinned.error.message}`]));
  }
  const conn = pinned.value;
  try {
    const started = await conn.execSimple("COMMIT");
    if (!started.ok) {
      return err(startupError([`migrations: failed to acquire advisory lock: ${started.error.message}`]));
    }
    const locked = await lock(conn);
    if (!locked.ok) {
      return err(startupError([`migrations: failed to acquire advisory lock: ${locked.error.message}`]));
    }
    return await migrateOn(conn, normalizedSets);
  } catch (thrown: unknown) {
    return err(
      startupError([
        `migrations: unexpected failure: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
      ]),
    );
  } finally {
    // as Go: logged, and the session's lock ends when the pool closes the connection
    const unlocked = await conn.execSimple(`SELECT pg_advisory_unlock(${MIGRATION_LOCK_KEY})`);
    if (!unlocked.ok) logger.warn("could not release the migration advisory lock", { error: unlocked.error.message });
    await conn.rollback();
  }
}

/** Takes the advisory lock, trying every {@link LOCK_POLL_MS} until it is free (see there for why it never waits). */
async function lock(conn: SqlTx): Promise<Result<void, DbError>> {
  for (;;) {
    const tried = await conn.query(`SELECT pg_try_advisory_lock(${MIGRATION_LOCK_KEY}) AS locked`);
    if (!tried.ok) return err(tried.error);
    if (tried.value.rows[0]?.["locked"] === true) return ok(undefined);
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }
}

/**
 * Ends the transaction of a migration that failed, whose failure is what is reported. A ROLLBACK
 * that fails leaves the session in its transaction; the unlock after it fails then, and is logged.
 */
async function abandon(conn: SqlTx): Promise<void> {
  // seroni-lint-ignore handled-outcome: the migration's own failure is returned; this one is logged by the unlock
  await conn.execSimple("ROLLBACK");
}

interface NormalizedSet {
  readonly module: string;
  readonly migrations: readonly NormalizedMigration[];
}

interface NormalizedMigration {
  readonly version: number;
  readonly description: string;
  readonly sql: string;
  readonly checksum: string;
}

/**
 * Applies a file marked with {@link NO_TRANSACTION_MARKER}: the statement alone, then the INVALID-index check,
 * then its history row, each in auto-commit. Nothing is rolled back: a file that fails, or an INVALID index,
 * leaves no history row, so the file runs again at the next start. A problem names the file, as for any other.
 */
async function applyWithoutTransaction(conn: SqlTx, module: string, mig: NormalizedMigration): Promise<string | undefined> {
  const at = `migrations[${module}]: V${mig.version} (${mig.description})`;
  // One simple-protocol request: PostgreSQL runs a request of several statements in one transaction, so a
  // statement that refuses a transaction must be the file's only one.
  const ran = await conn.execSimple(mig.sql);
  if (!ran.ok) return `${at}: migration failed; it ran outside a transaction, so nothing was rolled back: ${ran.error.message}`;
  const invalid = await conn.query(INVALID_INDEXES_SQL);
  if (!invalid.ok) return `${at}: cannot check for invalid indexes: ${invalid.error.message}`;
  const names = invalid.value.rows.map((r) => String(r["name"]));
  if (names.length > 0) return `${at}: ${invalidIndexesMessage(names)}`;
  const recorded = await conn.execute(INSERT_HISTORY_SQL, [module, mig.version, mig.description, mig.checksum]);
  if (!recorded.ok) {
    return `${at}: migration ran but its history row could not be written (it runs again at the next start): ${recorded.error.message}`;
  }
  return undefined;
}

async function migrateOn(
  conn: SqlTx,
  normalizedSets: readonly NormalizedSet[],
): Promise<Result<readonly AppliedMigration[], StartupError>> {
  const problems: string[] = [];
  const newlyApplied: AppliedMigration[] = [];

  const createRes = await conn.execSimple(CREATE_HISTORY_SQL);
  if (!createRes.ok) {
    return err(
      startupError([`migrations: failed to create fw_schema_history: ${createRes.error.message}`]),
    );
  }

  // Read existing history
  const histRes = await conn.query(
    "SELECT module, version, description, checksum FROM fw_schema_history ORDER BY module, version",
  );
  if (!histRes.ok) {
    return err(
      startupError([`migrations: failed to read fw_schema_history: ${histRes.error.message}`]),
    );
  }

  const appliedByModule = new Map<
    string,
    Map<number, { description: string; checksum: string }>
  >();
  for (const row of histRes.value.rows) {
    const mod = String(row["module"]);
    const ver = Number(row["version"]);
    const desc = String(row["description"]);
    const csum = String(row["checksum"]);
    let modMap = appliedByModule.get(mod);
    if (!modMap) {
      modMap = new Map();
      appliedByModule.set(mod, modMap);
    }
    modMap.set(ver, { description: desc, checksum: csum });
  }

  // Validate all sets against existing history before applying any pending migration
  const pendingBySet: {
    module: string;
    migrations: { version: number; description: string; sql: string; checksum: string }[];
  }[] = [];

  for (const set of normalizedSets) {
    const applied = appliedByModule.get(set.module) ?? new Map();
    const fileByVer = new Map(set.migrations.map((m) => [m.version, m]));

    let highestApplied = 0;
    for (const [ver, hist] of applied.entries()) {
      if (ver > highestApplied) highestApplied = ver;
      const file = fileByVer.get(ver);
      if (!file) {
        problems.push(
          `migrations[${set.module}]: applied version ${ver} ('${hist.description}') is missing from migration set`,
        );
      } else if (file.checksum !== hist.checksum) {
        problems.push(
          `migrations[${set.module}]: version ${ver} ('${file.description}') checksum mismatch: expected ${hist.checksum}, found ${file.checksum}`,
        );
      }
    }

    const pending: { version: number; description: string; sql: string; checksum: string }[] = [];
    for (const mig of set.migrations) {
      if (applied.has(mig.version)) continue;
      if (mig.version < highestApplied) {
        problems.push(
          `migrations[${set.module}]: unapplied version ${mig.version} ('${mig.description}') is below highest applied version ${highestApplied}`,
        );
        continue;
      }
      pending.push(mig);
    }

    if (pending.length > 0) {
      pendingBySet.push({ module: set.module, migrations: pending });
    }
  }

  if (problems.length > 0) {
    return err(startupError(problems));
  }

  // Apply each pending migration in its own transaction along with its fw_schema_history row
  for (const set of pendingBySet) {
    for (const mig of set.migrations) {
      if (isNoTransaction(mig.sql)) {
        const problem = await applyWithoutTransaction(conn, set.module, mig);
        if (problem !== undefined) return err(startupError([problem]));
        newlyApplied.push({ module: set.module, version: mig.version, description: mig.description, checksum: mig.checksum });
        continue;
      }
      const txRes = await conn.execSimple("BEGIN ISOLATION LEVEL READ COMMITTED");
      if (!txRes.ok) {
        return err(
          startupError([
            `migrations[${set.module}]: failed to begin transaction for V${mig.version} (${mig.description}): ${txRes.error.message}`,
          ]),
        );
      }
      const execRes = await conn.execSimple(mig.sql);
      if (!execRes.ok) {
        await abandon(conn);
        return err(
          startupError([
            `migrations[${set.module}]: V${mig.version} (${mig.description}) failed: ${execRes.error.message}`,
          ]),
        );
      }
      const insRes = await conn.execute(INSERT_HISTORY_SQL, [set.module, mig.version, mig.description, mig.checksum]);
      if (!insRes.ok) {
        await abandon(conn);
        return err(
          startupError([
            `migrations[${set.module}]: failed to record history for V${mig.version}: ${insRes.error.message}`,
          ]),
        );
      }
      const commitRes = await conn.execSimple("COMMIT");
      if (!commitRes.ok) {
        await abandon(conn);
        return err(
          startupError([
            `migrations[${set.module}]: failed to commit V${mig.version}: ${commitRes.error.message}`,
          ]),
        );
      }
      newlyApplied.push({
        module: set.module,
        version: mig.version,
        description: mig.description,
        checksum: mig.checksum,
      });
    }
  }

  return ok(newlyApplied);
}

export async function readSchemaHistory(
  db: Db,
  module?: string,
): Promise<Result<readonly AppliedMigration[], StartupError>> {
  const sql =
    module !== undefined
      ? "SELECT module, version, description, checksum FROM fw_schema_history WHERE module = $1 ORDER BY version"
      : "SELECT module, version, description, checksum FROM fw_schema_history ORDER BY module, version";
  const res = await db.query(sql, module !== undefined ? [module] : []);
  if (!res.ok) {
    return err(startupError([`failed to read fw_schema_history: ${res.error.message}`]));
  }
  return ok(
    res.value.rows.map((r) => ({
      module: String(r["module"]),
      version: Number(r["version"]),
      description: String(r["description"]),
      checksum: String(r["checksum"]),
    })),
  );
}
