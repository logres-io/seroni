import {
  Setting,
  between,
  err,
  formatNanos,
  ok,
  startupError,
  type Boot,
  type ConfigInstance,
  type Declarations,
  type InstancesHandle,
  type Module,
  type Result,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import { Databases, type DatabaseInstanceConfig } from "./databases.ts";
import { runMigrations } from "./migrations.ts";
import type { SqlClientFactory, SqlClientOptions, StatementTracer } from "./sql-client.ts";

export const DATABASE_MODULE_ID = "database";

const MS = 1_000_000n;

/** The keys of one database instance (`database.instances.<name>.<key>`), contract database-and-redis section 1. */
export const databaseKeys = {
  url: Setting.string(
    "url",
    "jdbc:postgresql://host:port/db, postgres://... or postgresql://... (the jdbc: prefix is dropped)",
  ).required(),
  username: Setting.string("username", "User name; wins over one in the URL.").optional(),
  password: Setting.secret("password", "Password; wins over one in the URL.").optional(),
  poolMax: Setting.integer("pool.max", "Most connections in the pool (1 to 1000).")
    .checked(between(1, 1000))
    .default(10),
  poolMinIdle: Setting.integer("pool.min-idle", "Idle connections the pool keeps (0 to pool.max).").default(1),
  poolConnectTimeout: Setting.duration(
    "pool.connect-timeout",
    "How long a caller waits for a connection (250ms to 5m).",
  )
    .checked(between(250n * MS, 300_000n * MS, formatNanos))
    .default(5_000n * MS),
  migrate: Setting.boolean(
    "migrate",
    "Whether the migration sets are applied to this instance when it is the default one.",
  ).default(true),
} as const;

export interface DatabaseConnectOptions {
  readonly tracer?: StatementTracer;
}

/** What `app.module(DatabaseModule)` gives back. */
export interface DatabaseDeclared {
  readonly instances: InstancesHandle;
  /** Opens a pool per configured instance and pings it; a health check `database:<name>` each; closed at shutdown. */
  connect(
    boot: Boot,
    factory: SqlClientFactory,
    opts?: DatabaseConnectOptions,
  ): Promise<Result<Databases, StartupError>>;
  /** Applies every registered migration set to the default instance when its `migrate` is true. */
  migrate(boot: Boot, dbs: Databases): Promise<Result<void, StartupError>>;
  /** `connect`, then `migrate`; a failed migration closes the pools. */
  build(
    boot: Boot,
    factory: SqlClientFactory,
    opts?: DatabaseConnectOptions,
  ): Promise<Result<Databases, StartupError>>;
}

/** `jdbc:` is dropped; the rest must be postgres:// or postgresql:// with a host. Never echoes the URL (it may hold a password). */
export function checkPostgresUrl(raw: string): string | undefined {
  const text = raw.trim().replace(/^jdbc:/, "");
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return "url must be jdbc:postgresql://host[:port]/db, postgres://host/db or postgresql://host/db";
  }
  if ((u.protocol !== "postgres:" && u.protocol !== "postgresql:") || u.hostname === "") {
    return "url must be jdbc:postgresql://host[:port]/db, postgres://host/db or postgresql://host/db";
  }
  return undefined;
}

function instanceProblems(path: string, name: string, inst: ConfigInstance): StartupProblem[] {
  const problems: StartupProblem[] = [];
  const full = `${path}.instances.${name}`;
  const urlProblem = checkPostgresUrl(inst.get(databaseKeys.url));
  if (urlProblem !== undefined) {
    problems.push({
      module: DATABASE_MODULE_ID,
      key: `${full}.url`,
      message: `module '${DATABASE_MODULE_ID}': key '${full}.url': ${urlProblem}`,
    });
  }
  const max = inst.get(databaseKeys.poolMax);
  const minIdle = inst.get(databaseKeys.poolMinIdle);
  if (minIdle < 0 || minIdle > max) {
    problems.push({
      module: DATABASE_MODULE_ID,
      key: `${full}.pool.min-idle`,
      message: `module '${DATABASE_MODULE_ID}': key '${full}.pool.min-idle': must be 0 to pool.max (${max}), was ${minIdle}`,
    });
  }
  return problems;
}

export const DatabaseModule: Module<DatabaseDeclared> = {
  id: DATABASE_MODULE_ID,
  declare(d: Declarations): DatabaseDeclared {
    const instances = d.instances({
      path: "database",
      capability: "database",
      keys: Object.values(databaseKeys),
    });
    const connect: DatabaseDeclared["connect"] = async (boot, factory, opts) => {
      const section = boot.config.instances(instances.path);
      const problems: StartupProblem[] = [];
      const configs: DatabaseInstanceConfig[] = [];
      for (const name of section.names) {
        const inst = section.byName.get(name);
        if (inst === undefined) continue;
        const bad = instanceProblems(instances.path, name, inst);
        if (bad.length > 0) {
          problems.push(...bad);
          continue;
        }
        const username = inst.get(databaseKeys.username);
        const password = inst.get(databaseKeys.password)?.reveal();
        const options: SqlClientOptions = {
          url: inst.get(databaseKeys.url),
          ...(username !== undefined && username !== "" ? { username } : {}),
          ...(password !== undefined && password !== "" ? { password } : {}),
          maxConnections: inst.get(databaseKeys.poolMax),
          minIdle: inst.get(databaseKeys.poolMinIdle),
          connectTimeoutMs: Number(inst.get(databaseKeys.poolConnectTimeout) / MS),
        };
        configs.push({ name, options, migrate: inst.get(databaseKeys.migrate) });
      }
      if (problems.length > 0) return err(startupError(problems));
      if (configs.length === 0) {
        return err(
          startupError([
            {
              module: DATABASE_MODULE_ID,
              key: "database.instances",
              message: `module '${DATABASE_MODULE_ID}': key 'database.instances': no instance is configured; give database.instances.<name>.url in a config file`,
            },
          ]),
        );
      }
      return Databases.connect(configs, factory, {
        ...(section.default !== undefined ? { defaultName: section.default } : {}),
        boot,
        ...(opts?.tracer !== undefined ? { tracer: opts.tracer } : {}),
      });
    };
    const migrate: DatabaseDeclared["migrate"] = async (boot, dbs) => {
      if (!dbs.shouldMigrateDefault()) {
        boot.logger.info("database: migrate is false on the default instance, so no migration is applied");
        return ok(undefined);
      }
      const res = await runMigrations(dbs.defaultDb(), boot.migrationSets, boot.crypto, boot.logger);
      return res.ok ? ok(undefined) : err(res.error);
    };
    return {
      instances,
      connect,
      migrate,
      async build(boot, factory, opts) {
        const dbs = await connect(boot, factory, opts);
        if (!dbs.ok) return dbs;
        const mig = await migrate(boot, dbs.value);
        if (!mig.ok) {
          await dbs.value.close();
          return err(mig.error);
        }
        return dbs;
      },
    };
  },
};
