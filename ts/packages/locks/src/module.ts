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
import { Locks, type LockStore } from "./lock-store.ts";

export const LOCKS_MODULE_ID = "locks";

const STORE_NAME = /^[a-z][a-z0-9-]*$/;

export interface LocksBuildOptions {
  /** The named stores: `memoryLockStore().store`, `databaseLockStore(db)`, `redisLockStore(...)`. */
  readonly stores: Readonly<Record<string, LockStore>>;
  /** Required with several stores; with one, that one. */
  readonly default?: string;
}

export interface LocksDeclared {
  build(boot: Boot, opts: LocksBuildOptions): Result<Locks, StartupError>;
}

/**
 * Lock stores are code (config-and-code contract section 3.7): the module has no setting, and
 * claims `locks` so that a leftover `locks:` section fails start-up as a removed key.
 */
export const LocksModule: Module<LocksDeclared> = {
  id: LOCKS_MODULE_ID,
  declare(d: Declarations): LocksDeclared {
    d.claimComponent("locks");
    return {
      build(boot, opts) {
        const problems: StartupProblem[] = [];
        const bad = (message: string): void => {
          problems.push({ module: LOCKS_MODULE_ID, message: `module '${LOCKS_MODULE_ID}': ${message}` });
        };
        const names = Object.keys(opts.stores);
        if (names.length === 0) bad("no lock store is given; name at least one in `stores`");
        for (const n of names) {
          if (!STORE_NAME.test(n)) bad(`lock store name '${n}' must match [a-z][a-z0-9-]*`);
        }
        if (opts.default !== undefined && !names.includes(opts.default)) {
          bad(`the default lock store '${opts.default}' is not one of: ${names.join(", ")}`);
        } else if (opts.default === undefined && names.length > 1) {
          bad(`several lock stores are given (${names.join(", ")}) so one must be named as the default`);
        }
        if (problems.length > 0) return err(startupError(problems));
        for (const store of Object.values(opts.stores)) store.bindLogger(boot.logger);
        boot.logger.info("locks: stores", { stores: names.join(",") });
        return ok(
          new Locks(
            names.map((name) => ({ name, store: opts.stores[name]! })),
            opts.default ?? names[0],
          ),
        );
      },
    };
  },
};
