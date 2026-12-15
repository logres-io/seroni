import {
  err,
  nodeCrypto,
  ok,
  startupError,
  type CryptoPort,
  type Result,
  type StartupError,
} from "@seroni/core";
import type { Db } from "./databases.ts";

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

// Fixed 64-bit PostgreSQL advisory lock key for fw_schema_history migrations.
const MIGRATION_ADVISORY_LOCK_KEY = "74617276615f6d69"; // hex -> signed bigint via parseInt
const MIGRATION_LOCK_BIGINT = BigInt(`0x${MIGRATION_ADVISORY_LOCK_KEY}`).toString();

const CREATE_HISTORY_SQL = `
CREATE TABLE IF NOT EXISTS fw_schema_history (
  module      TEXT        NOT NULL,
  version     INTEGER     NOT NULL,
  description TEXT        NOT NULL,
  checksum    TEXT        NOT NULL,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (module, version)
);
`;

/**
 * Runs Seroni migrations on `fw_schema_history`, compatible byte-for-byte with Java, Go, and Rust.
 * - Acquires PostgreSQL session advisory lock for the entire run.
 * - Validates duplicate versions, changed checksums, missing applied files, and out-of-order unapplied files.
 * - Runs each unapplied migration file in its own transaction alongside its `fw_schema_history` row.
 */
export async function runMigrations(
  db: Db,
  sets: readonly MigrationSet[],
  cryptoPort: CryptoPort = nodeCrypto(),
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

  // Acquire advisory lock on a dedicated transaction/connection so concurrent replicas serialize.
  // Use pg_advisory_lock / pg_advisory_unlock on a dedicated held transaction for lock lifetime,
  // OR run history check + apply under a session lock. Because `SqlClient` pools connections,
  // acquiring `pg_advisory_xact_lock` inside a dedicated lock connection kept open during migration
  // guarantees the lock stays pinned to that exact session until we commit/release it!
  const lockTxRes = await db._client.begin("read committed");
  if (!lockTxRes.ok) {
    return err(startupError([`migrations: failed to acquire lock connection: ${lockTxRes.error.message}`]));
  }
  const lockTx = lockTxRes.value;

  const newlyApplied: AppliedMigration[] = [];

  try {
    const lockRes = await lockTx.query(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_BIGINT})`);
    if (!lockRes.ok) {
      await lockTx.rollback();
      return err(startupError([`migrations: failed to acquire advisory lock: ${lockRes.error.message}`]));
    }

    // Ensure history table exists
    const createRes = await db._client.execSimple(CREATE_HISTORY_SQL);
    if (!createRes.ok) {
      await lockTx.rollback();
      return err(
        startupError([`migrations: failed to create fw_schema_history: ${createRes.error.message}`]),
      );
    }

    // Read existing history
    const histRes = await db._client.query(
      "SELECT module, version, description, checksum FROM fw_schema_history ORDER BY module, version",
    );
    if (!histRes.ok) {
      await lockTx.rollback();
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
      await lockTx.rollback();
      return err(startupError(problems));
    }

    // Apply each pending migration in its own transaction along with its fw_schema_history row
    for (const set of pendingBySet) {
      for (const mig of set.migrations) {
        const txRes = await db._client.begin("read committed");
        if (!txRes.ok) {
          await lockTx.rollback();
          return err(
            startupError([
              `migrations[${set.module}]: failed to begin transaction for V${mig.version} (${mig.description}): ${txRes.error.message}`,
            ]),
          );
        }
        const tx = txRes.value;
        const execRes = await tx.execSimple(mig.sql);
        if (!execRes.ok) {
          await tx.rollback();
          await lockTx.rollback();
          return err(
            startupError([
              `migrations[${set.module}]: V${mig.version} (${mig.description}) failed: ${execRes.error.message}`,
            ]),
          );
        }
        const insRes = await tx.execute(
          "INSERT INTO fw_schema_history (module, version, description, checksum) VALUES ($1, $2, $3, $4)",
          [set.module, mig.version, mig.description, mig.checksum],
        );
        if (!insRes.ok) {
          await tx.rollback();
          await lockTx.rollback();
          return err(
            startupError([
              `migrations[${set.module}]: failed to record history for V${mig.version}: ${insRes.error.message}`,
            ]),
          );
        }
        const commitRes = await tx.commit();
        if (!commitRes.ok) {
          await tx.rollback();
          await lockTx.rollback();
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

    await lockTx.commit();
    return ok(newlyApplied);
  } catch (thrown: unknown) {
    await lockTx.rollback();
    return err(
      startupError([
        `migrations: unexpected failure: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
      ]),
    );
  }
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
