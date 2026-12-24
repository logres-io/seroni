import {
  Setting,
  between,
  err,
  formatNanos,
  startupError,
  type Boot,
  type Declarations,
  type Module,
  type Result,
  type Secret,
  type SettingHandle,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import { RedisConnections, type RedisInstanceConfig } from "./index.ts";

export const REDIS_MODULE_ID = "redis";

const MS = 1_000_000n;

/** The grammar of an instance name: a configuration key segment (lower-case letters, digits and hyphens, starting with a letter). */
const INSTANCE_NAME = /^[a-z][a-z0-9-]*$/;

/**
 * The settings of one Redis instance, `redis.instances.<name>.<key>`, each read from the environment or `.env`
 * (`REDIS_INSTANCES_MAIN_URL`), contract database-and-redis section 3 and env-files contract section 7.
 */
export function redisInstanceSettings(name: string) {
  const p = `redis.instances.${name}.`;
  return {
    url: Setting.string(`${p}url`, "redis://[user[:password]@]host[:port][/db] or rediss://...").required(),
    password: Setting.secret(`${p}password`, "Password; wins over one in the URL.").optional(),
    timeout: Setting.duration(`${p}timeout`, "Connect, read and write timeout (more than 0, at most 5m).")
      .checked(between(1n, 300_000n * MS, formatNanos))
      .default(2_000n * MS),
    poolMax: Setting.integer(`${p}pool.max`, "Most connections in the pool (1 to 1000).")
      .checked(between(1, 1000))
      .default(16),
  } as const;
}

/** Options of `redisModule`. */
export interface RedisModuleOptions {
  /**
   * The names of the instances, given in code (env-files contract section 7): each one's settings are
   * `redis.instances.<name>.url` and the others, and the first is the default instance. `["main"]` when absent.
   */
  readonly instances?: readonly string[];
}

export interface RedisDeclared {
  /** The names of the declared instances, the first being the default. */
  readonly names: readonly string[];
  /** Opens a client per declared instance and pings it; a health check `redis:<name>` each; closed at shutdown. */
  connect(boot: Boot): Promise<Result<RedisConnections, StartupError>>;
}

/** Never echoes the URL (it may hold a password). */
export function checkRedisUrl(raw: string): string | undefined {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return "url must start with redis:// or rediss:// and be a valid URI";
  }
  if (u.protocol !== "redis:" && u.protocol !== "rediss:") {
    return "url must start with redis:// or rediss://";
  }
  if (u.hostname === "") return "url has no host";
  const db = u.pathname.replace(/^\//, "");
  if (db !== "" && !/^\d+$/.test(db)) return "the url path must be a database number";
  return undefined;
}

function urlProblems(name: string, url: string): StartupProblem[] {
  const key = `redis.instances.${name}.url`;
  const bad = checkRedisUrl(url);
  return bad === undefined
    ? []
    : [{ module: REDIS_MODULE_ID, key, message: `module '${REDIS_MODULE_ID}': key '${key}': ${bad}` }];
}

/**
 * The Redis module with its instances named in code (env-files contract section 7): `redisModule()` declares `main`;
 * `redisModule({ instances: ["cache", "queue"] })` declares two, the first being the default.
 */
export function redisModule(opts: RedisModuleOptions = {}): Module<RedisDeclared> {
  const names = opts.instances ?? ["main"];
  return {
    id: REDIS_MODULE_ID,
    declare(d: Declarations): RedisDeclared {
      const instances: {
        readonly name: string;
        readonly url: SettingHandle<string, "present">;
        readonly password: SettingHandle<Secret, "optional">;
        readonly timeout: SettingHandle<bigint, "present">;
        readonly poolMax: SettingHandle<number, "present">;
      }[] = [];
      const nameProblems: StartupProblem[] = [];
      const seen = new Set<string>();
      for (const name of names) {
        const bad = !INSTANCE_NAME.test(name)
          ? "an instance name is lower-case letters, digits and hyphens, starting with a letter"
          : seen.has(name)
            ? "named twice"
            : undefined;
        if (bad !== undefined) {
          const key = `redis.instances.${name}`;
          nameProblems.push({ module: REDIS_MODULE_ID, key, message: `module '${REDIS_MODULE_ID}': key '${key}': ${bad}` });
          continue;
        }
        seen.add(name);
        const s = redisInstanceSettings(name);
        instances.push({
          name,
          url: d.setting(s.url),
          password: d.setting(s.password),
          timeout: d.setting(s.timeout),
          poolMax: d.setting(s.poolMax),
        });
      }
      return {
        names: instances.map((i) => i.name),
        async connect(boot) {
          if (nameProblems.length > 0) return err(startupError(nameProblems));
          const problems: StartupProblem[] = [];
          const configs: RedisInstanceConfig[] = [];
          for (const inst of instances) {
            const url = boot.read(inst.url);
            const bad = urlProblems(inst.name, url);
            if (bad.length > 0) {
              problems.push(...bad);
              continue;
            }
            const password = boot.read(inst.password)?.reveal();
            configs.push({
              name: inst.name,
              options: {
                url,
                ...(password !== undefined && password !== "" ? { password } : {}),
                timeoutMs: Number(boot.read(inst.timeout) / MS),
                poolMax: boot.read(inst.poolMax),
              },
            });
          }
          if (problems.length > 0) return err(startupError(problems));
          if (configs.length === 0) {
            return err(
              startupError([
                {
                  module: REDIS_MODULE_ID,
                  key: "redis.instances",
                  message: `module '${REDIS_MODULE_ID}': key 'redis.instances': no instance is declared; name one in redisModule({ instances: [...] })`,
                },
              ]),
            );
          }
          return RedisConnections.connect(configs, { defaultName: configs[0]!.name, boot });
        },
      };
    },
  };
}

/** The Redis module with one instance, `main`. */
export const RedisModule: Module<RedisDeclared> = redisModule();
