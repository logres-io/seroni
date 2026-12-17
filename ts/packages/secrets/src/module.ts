import {
  err,
  ok,
  startupError,
  type Boot,
  type Declarations,
  type Module,
  type Result,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import { SecretResolver, cachedSecretStore, type SecretStore } from "./secrets.ts";

export const SECRETS_MODULE_ID = "secrets";

const STORE_NAME = /^[a-z][a-z0-9-]*$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface SecretsCachePolicy {
  /** 0 (no cache) to 24 hours; default 5 minutes. */
  readonly ttlMs?: number;
  /** 1 to 1 000 000; default 10 000. */
  readonly maxEntries?: number;
  /** Default 5 minutes; 0 turns serving the last value of a failing store off. */
  readonly staleIfErrorMs?: number;
}

export interface SecretsBuildOptions {
  /** The named stores: `envSecretStore(...)`, `fileSecretStore(...)`. */
  readonly stores: Readonly<Record<string, SecretStore>>;
  /** Required with several stores; with one, that one. */
  readonly default?: string;
  readonly cache?: SecretsCachePolicy;
}

export interface SecretsDeclared {
  build(boot: Boot, opts: SecretsBuildOptions): Result<SecretResolver, StartupError>;
}

/**
 * Secret stores are code (config-and-code contract section 3.8): the module has no setting, and
 * claims `secrets` so that a leftover `secrets:` section fails start-up as a removed key.
 */
export const SecretsModule: Module<SecretsDeclared> = {
  id: SECRETS_MODULE_ID,
  declare(d: Declarations): SecretsDeclared {
    d.claimComponent("secrets");
    return {
      build(boot, opts) {
        const problems: StartupProblem[] = [];
        const bad = (message: string): void => {
          problems.push({ module: SECRETS_MODULE_ID, message: `module '${SECRETS_MODULE_ID}': ${message}` });
        };
        const names = Object.keys(opts.stores);
        for (const n of names) {
          if (!STORE_NAME.test(n)) bad(`secret store name '${n}' must match [a-z][a-z0-9-]*`);
        }
        if (opts.default !== undefined && !names.includes(opts.default)) {
          bad(`the default secret store '${opts.default}' is not one of: ${names.join(", ") || "(none)"}`);
        } else if (opts.default === undefined && names.length > 1) {
          bad(`several secret stores are given (${names.join(", ")}) so one must be named as the default`);
        }
        if (boot.appEnv !== "local" && boot.appEnv !== "test") {
          for (const n of names) {
            if (opts.stores[n]!.inMemory === true) {
              bad(
                `the memory secret store is for tests and local development: APP_ENV is '${boot.appEnv}', not local or test`,
              );
            }
          }
        }
        const ttlMs = opts.cache?.ttlMs ?? 300_000;
        const maxEntries = opts.cache?.maxEntries ?? 10_000;
        if (!Number.isFinite(ttlMs) || ttlMs < 0 || ttlMs > DAY_MS) bad("the cache ttl must be 0 to 24h");
        if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > 1_000_000) {
          bad("the cache size must be 1 to 1000000 entries");
        }
        const staleIfErrorMs = opts.cache?.staleIfErrorMs ?? 300_000;
        if (!Number.isFinite(staleIfErrorMs) || staleIfErrorMs < 0 || staleIfErrorMs > DAY_MS) {
          bad("the cache staleIfError must be 0 to 24h");
        }
        if (problems.length > 0) return err(startupError(problems));
        const stores: Record<string, SecretStore> = {};
        for (const n of names) {
          const store = opts.stores[n]!;
          stores[n] =
            store.caches === true
              ? store
              : cachedSecretStore(store, { ttlMs, maxEntries, staleIfErrorMs, clock: boot.clock, logger: boot.logger });
        }
        return ok(new SecretResolver({ stores, ...(opts.default !== undefined ? { defaultStore: opts.default } : {}) }));
      },
    };
  },
};
