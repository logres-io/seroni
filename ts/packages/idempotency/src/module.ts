import { instantFromMillis, instantToMillis, noopLogger, systemClock, type Boot, type Declarations, type Instant, type Module, type Result } from "@seroni/core";
import type { Db, DbError } from "@seroni/db";
import type { HttpMiddleware } from "@seroni/http";
import { idempotencyMiddleware, DEFAULT_RETENTION_MS, type IdempotencyOptions } from "./middleware.ts";
import { IDEMPOTENCY_MIGRATIONS, IDEMPOTENCY_MODULE_ID } from "./migrations.ts";
import { databaseKeyStore, type KeyStore } from "./store.ts";

/** Name of the hourly loop that deletes expired keys, on every replica. */
export const IDEMPOTENCY_PRUNE_LOOP = "http-idempotency-prune";
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export interface Keys {
  /** Route middleware for routes that resolve a context. */
  readonly middleware: HttpMiddleware;
  /** Deletes the keys created before `before` and returns how many. */
  prune(before: Instant): Promise<Result<number, DbError>>;
}

export interface IdempotencyDeclared {
  /** Builds the middleware over `db` and registers the prune loop on the app's background. */
  keys(boot: Boot, db: Db, opts?: IdempotencyOptions): Keys;
}

/** Declares the migration set of module `http-idempotency` (table `fw_idempotency_keys`), no setting. */
export const IdempotencyModule: Module<IdempotencyDeclared> = {
  id: IDEMPOTENCY_MODULE_ID,
  declare(d: Declarations): IdempotencyDeclared {
    d.migrations(IDEMPOTENCY_MIGRATIONS);
    return {
      keys(boot, db, opts = {}) {
        const store: KeyStore = databaseKeyStore(db);
        const retentionMs = opts.retentionMs ?? DEFAULT_RETENTION_MS;
        const clock = opts.clock ?? boot.clock ?? systemClock();
        boot.background.loop(IDEMPOTENCY_PRUNE_LOOP, { intervalMs: PRUNE_INTERVAL_MS }, async () => {
          const res = await store.prune(instantFromMillis(instantToMillis(clock.now()) - retentionMs));
          return res.ok ? { ok: true, value: undefined } : { ok: false, error: res.error };
        });
        return {
          middleware: idempotencyMiddleware(store, {
            clock,
            crypto: boot.crypto,
            logger: boot.logger ?? noopLogger(),
            ...opts,
          }),
          prune: (before) => store.prune(before),
        };
      },
    };
  },
};
