import {
  Setting,
  between,
  err,
  formatNanos,
  ok,
  startupError,
  type Boot,
  type Declarations,
  type Module,
  type Presence,
  type SettingHandle,
  type SettingSpec,
  type Result,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import { Databases, type DatabaseInstanceConfig } from "./databases.ts";
import { runMigrations } from "./migrations.ts";
import type { SqlClientFactory, SqlClientOptions, StatementTracer } from "./sql-client.ts";

export const DATABASE_MODULE_ID = "database";

const MS = 1_000_000n;

/** The grammar of an instance name: a configuration key segment (lower-case letters, digits and hyphens, starting with a letter). */
const INSTANCE_NAME = /^[a-z][a-z0-9-]*$/;

/**
 * The settings of one database instance, `database.instances.<name>.<key>`, each read from the environment or `.env`
 * (`DATABASE_INSTANCES_MAIN_URL`), contract database-and-redis section 1 and env-files contract section 7.
 */
export function databaseInstanceSettings(name: string) {
  const p = `database.instances.${name}.`;
  return {
    url: Setting.string(
      `${p}url`,
      "jdbc:postgresql://host:port/db, postgres://... or postgresql://... (the jdbc: prefix is dropped)",
    ).required(),
    username: Setting.string(`${p}username`, "User name; wins over one in the URL.").optional(),
    password: Setting.secret(`${p}password`, "Password; wins over one in the URL.").optional(),
    poolMax: Setting.integer(`${p}pool.max`, "Most connections in the pool (1 to 1000).")
      .checked(between(1, 1000))
      .default(10),
    poolMinIdle: Setting.integer(`${p}pool.min-idle`, "Idle connections the pool keeps (0 to pool.max).").default(1),
    poolConnectTimeout: Setting.duration(
      `${p}pool.connect-timeout`,
      "How long a caller waits for a connection (250ms to 5m).",
    )
      .checked(between(250n * MS, 300_000n * MS, formatNanos))
      .default(5_000n * MS),
    migrate: Setting.boolean(
      `${p}migrate`,
      "Whether the migration sets are applied to this instance when it is the default one.",
    ).default(true),
  } as const;
}

/** Options of `databaseModule`. */
export interface DatabaseModuleOptions {
  /**
   * The names of the instances, given in code (env-files contract section 7): each one's settings are
   * `database.instances.<name>.url` and the others, and the first is the default instance. `["main"]` when absent.
   */
  readonly instances?: readonly string[];
}

export interface DatabaseConnectOptions {
  readonly tracer?: StatementTracer;
}

/** What `app.module(DatabaseModule)` gives back. */
export interface DatabaseDeclared {
  /** The names of the declared instances, the first being the default. */
  readonly names: readonly string[];
  /** Opens a pool per declared instance and pings it; a health check `database:<name>` each; closed at shutdown. */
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

type InstanceSettings = ReturnType<typeof databaseInstanceSettings>;
type InstanceHandles = {
  readonly [K in keyof InstanceSettings]: SettingHandle<
    InstanceSettings[K] extends SettingSpec<infer T, Presence> ? T : never,
    InstanceSettings[K] extends SettingSpec<unknown, infer P> ? P : never
  >;
};

function instanceProblems(name: string, max: number, minIdle: number, url: string): StartupProblem[] {
  const problems: StartupProblem[] = [];
  const full = `database.instances.${name}`;
  const urlProblem = checkPostgresUrl(url);
  if (urlProblem !== undefined) {
    problems.push({
      module: DATABASE_MODULE_ID,
      key: `${full}.url`,
      message: `module '${DATABASE_MODULE_ID}': key '${full}.url': ${urlProblem}`,
    });
  }
  if (minIdle < 0 || minIdle > max) {
    problems.push({
      module: DATABASE_MODULE_ID,
      key: `${full}.pool.min-idle`,
      message: `module '${DATABASE_MODULE_ID}': key '${full}.pool.min-idle': must be 0 to pool.max (${max}), was ${minIdle}`,
    });
  }
  return problems;
}

/**
 * The database module with its instances named in code (env-files contract section 7): `databaseModule()` declares
 * `main`; `databaseModule({ instances: ["main", "reporting"] })` declares two, the first being the default.
 */
export function databaseModule(opts: DatabaseModuleOptions = {}): Module<DatabaseDeclared> {
  const names = opts.instances ?? ["main"];
  return {
    id: DATABASE_MODULE_ID,
    declare(d: Declarations): DatabaseDeclared {
      const instances: { readonly name: string; readonly h: InstanceHandles }[] = [];
      const nameProblems: StartupProblem[] = [];
      const seen = new Set<string>();
      for (const name of names) {
        const bad = !INSTANCE_NAME.test(name)
          ? "an instance name is lower-case letters, digits and hyphens, starting with a letter"
          : seen.has(name)
            ? "named twice"
            : undefined;
        if (bad !== undefined) {
          const key = `database.instances.${name}`;
          nameProblems.push({ module: DATABASE_MODULE_ID, key, message: `module '${DATABASE_MODULE_ID}': key '${key}': ${bad}` });
          continue;
        }
        seen.add(name);
        const s = databaseInstanceSettings(name);
        instances.push({
          name,
          h: {
            url: d.setting(s.url),
            username: d.setting(s.username),
            password: d.setting(s.password),
            poolMax: d.setting(s.poolMax),
            poolMinIdle: d.setting(s.poolMinIdle),
            poolConnectTimeout: d.setting(s.poolConnectTimeout),
            migrate: d.setting(s.migrate),
          },
        });
      }
      const connect: DatabaseDeclared["connect"] = async (boot, factory, connectOpts) => {
        if (nameProblems.length > 0) return err(startupError(nameProblems));
        const problems: StartupProblem[] = [];
        const configs: DatabaseInstanceConfig[] = [];
        for (const { name, h } of instances) {
          const url = boot.read(h.url);
          const max = boot.read(h.poolMax);
          const minIdle = boot.read(h.poolMinIdle);
          const bad = instanceProblems(name, max, minIdle, url);
          if (bad.length > 0) {
            problems.push(...bad);
            continue;
          }
          const username = boot.read(h.username);
          const password = boot.read(h.password)?.reveal();
          const options: SqlClientOptions = {
            url,
            ...(username !== undefined && username !== "" ? { username } : {}),
            ...(password !== undefined && password !== "" ? { password } : {}),
            maxConnections: max,
            minIdle,
            connectTimeoutMs: Number(boot.read(h.poolConnectTimeout) / MS),
          };
          configs.push({ name, options, migrate: boot.read(h.migrate) });
        }
        if (problems.length > 0) return err(startupError(problems));
        if (configs.length === 0) {
          return err(
            startupError([
              {
                module: DATABASE_MODULE_ID,
                key: "database.instances",
                message: `module '${DATABASE_MODULE_ID}': key 'database.instances': no instance is declared; name one in databaseModule({ instances: [...] })`,
              },
            ]),
          );
        }
        return Databases.connect(configs, factory, {
          defaultName: configs[0]!.name,
          boot,
          ...(connectOpts?.tracer !== undefined ? { tracer: connectOpts.tracer } : {}),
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
        names: instances.map((i) => i.name),
        connect,
        migrate,
        async build(boot, factory, buildOpts) {
          const dbs = await connect(boot, factory, buildOpts);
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
}

/** The database module with one instance, `main`. */
export const DatabaseModule: Module<DatabaseDeclared> = databaseModule();
