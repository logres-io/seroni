import {
  Setting,
  between,
  err,
  formatNanos,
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
import { RedisConnections, type RedisInstanceConfig } from "./index.ts";

export const REDIS_MODULE_ID = "redis";

const MS = 1_000_000n;

/** The keys of one Redis instance (`redis.instances.<name>.<key>`), contract database-and-redis section 3. */
export const redisKeys = {
  url: Setting.string("url", "redis://[user[:password]@]host[:port][/db] or rediss://...").required(),
  password: Setting.secret("password", "Password; wins over one in the URL.").optional(),
  timeout: Setting.duration("timeout", "Connect, read and write timeout (more than 0, at most 5m).")
    .checked(between(1n, 300_000n * MS, formatNanos))
    .default(2_000n * MS),
  poolMax: Setting.integer("pool.max", "Most connections in the pool (1 to 1000).")
    .checked(between(1, 1000))
    .default(16),
} as const;

export interface RedisDeclared {
  readonly instances: InstancesHandle;
  /** Opens a client per configured instance and pings it; a health check `redis:<name>` each; closed at shutdown. */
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

function instanceProblems(name: string, inst: ConfigInstance): StartupProblem[] {
  const key = `redis.instances.${name}.url`;
  const bad = checkRedisUrl(inst.get(redisKeys.url));
  return bad === undefined
    ? []
    : [{ module: REDIS_MODULE_ID, key, message: `module '${REDIS_MODULE_ID}': key '${key}': ${bad}` }];
}

export const RedisModule: Module<RedisDeclared> = {
  id: REDIS_MODULE_ID,
  declare(d: Declarations): RedisDeclared {
    const instances = d.instances({
      path: "redis",
      capability: "Redis",
      keys: Object.values(redisKeys),
    });
    return {
      instances,
      async connect(boot) {
        const section = boot.config.instances(instances.path);
        const problems: StartupProblem[] = [];
        const configs: RedisInstanceConfig[] = [];
        for (const name of section.names) {
          const inst = section.byName.get(name);
          if (inst === undefined) continue;
          const bad = instanceProblems(name, inst);
          if (bad.length > 0) {
            problems.push(...bad);
            continue;
          }
          const password = inst.get(redisKeys.password)?.reveal();
          configs.push({
            name,
            options: {
              url: inst.get(redisKeys.url),
              ...(password !== undefined && password !== "" ? { password } : {}),
              timeoutMs: Number(inst.get(redisKeys.timeout) / MS),
              poolMax: inst.get(redisKeys.poolMax),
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
                message: `module '${REDIS_MODULE_ID}': key 'redis.instances': no instance is configured; give redis.instances.<name>.url in a config file`,
              },
            ]),
          );
        }
        return RedisConnections.connect(configs, {
          ...(section.default !== undefined ? { defaultName: section.default } : {}),
          boot,
        });
      },
    };
  },
};
