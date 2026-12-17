import type { Boot, Declarations, Module, Result, StartupError } from "@seroni/core";
import type { LockStore, Locks } from "@seroni/locks";
import type { ParsedSecretRef, SecretResolver, SecretStore } from "@seroni/secrets";
import type { ProtectedField } from "./field.ts";
import type { Protector } from "./protector.ts";
import { createProtector } from "./protector.ts";

export const PROTECT_MODULE_ID = "protect";

export interface ProtectBuildOptions {
  /** Every protected field of the application: one that is not given here cannot be sealed or opened. */
  readonly fields: readonly ProtectedField[];
  /** The secrets module's resolver; or `keyStore` for one store. */
  readonly resolver?: SecretResolver;
  readonly keyStore?: SecretStore;
  readonly keyRef?: ParsedSecretRef | string;
  /**
   * The lock a client's key is created and destroyed under; required when the key's store is writable.
   * Give a lock every replica shares: the memory store is refused outside local and test.
   */
  readonly locks?: LockStore | Locks;
  readonly lockLeaseMs?: number;
  readonly lockWaitMs?: number;
}

export interface ProtectDeclared {
  build(boot: Boot, opts: ProtectBuildOptions): Result<Protector, StartupError>;
}

/** The module has no setting and no table (data-protection contract section 10). */
export const ProtectModule: Module<ProtectDeclared> = {
  id: PROTECT_MODULE_ID,
  declare(_d: Declarations): ProtectDeclared {
    return {
      build(boot, opts) {
        const store = opts.locks === undefined ? undefined : "defaultStore" in opts.locks ? opts.locks.defaultStore() : opts.locks;
        return createProtector({
          fields: opts.fields,
          ...(opts.resolver !== undefined ? { resolver: opts.resolver } : {}),
          ...(opts.keyStore !== undefined ? { keyStore: opts.keyStore } : {}),
          ...(opts.keyRef !== undefined ? { keyRef: opts.keyRef } : {}),
          ...(store !== undefined ? { lock: store, isMemoryLock: store.inMemory } : {}),
          ...(opts.lockLeaseMs !== undefined ? { lockLeaseMs: opts.lockLeaseMs } : {}),
          ...(opts.lockWaitMs !== undefined ? { lockWaitMs: opts.lockWaitMs } : {}),
          appEnv: boot.appEnv,
          clock: boot.clock,
          metrics: boot.metrics,
          logger: boot.logger,
        });
      },
    };
  },
};
