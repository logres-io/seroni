import {
  Setting,
  err,
  instantFromMillis,
  instantToMillis,
  ok,
  startupError,
  type Boot,
  type Criticality,
  type Declarations,
  type Module,
  type Result,
  type Secret,
  type SettingHandle,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import type { SignedUrlError } from "./errors.ts";
import { createStoreObserver, instrumentStore, unwrapStore } from "./metrics.ts";
import {
  UrlSigner,
  checkPublicBaseUrl,
  generateProcessSigningKey,
  isRouteSignedStore,
  isValidSignedPath,
  parseSigningKeys,
  type SignedRequest,
  type SigningKey,
} from "./signed-url.ts";
import type { ObjectStore, StoreFactory } from "./types.ts";
import {
  DEFAULT_SIGNED_PATH,
  DEFAULT_UPLOAD_CLEANUP_INTERVAL_NS,
  DEFAULT_UPLOAD_MAX_AGE_NS,
  MAX_UPLOAD_CLEANUP_INTERVAL_NS,
  MAX_UPLOAD_MAX_AGE_NS,
  MIN_UPLOAD_CLEANUP_INTERVAL_NS,
  MIN_UPLOAD_MAX_AGE_NS,
  MODULE_ID,
  UPLOAD_CLEANUP_LOOP,
  isValidStoreName,
} from "./validation.ts";

/** Setting specifications for the `object-stores` module (contract section 13.5). */
export const ObjectStoreSettings = {
  SIGNED_URLS_KEY: Setting.secret(
    "object-stores.signed-urls.key",
    "The keys that sign the URLs of the memory and folder stores: <kid>:<base64url of 32 to 64 random bytes>, comma-separated, the current key first, then the previous one.",
  ).optional(),
  SIGNED_URLS_PUBLIC_BASE_URL: Setting.string(
    "object-stores.signed-urls.public-base-url",
    "Where clients reach the application (an absolute URL), for the signed URLs of the memory and folder stores; defaults to auth.public-base-url.",
  ).optional(),
  SIGNED_URLS_PATH: Setting.string(
    "object-stores.signed-urls.path",
    "The base path of the signed routes of the memory and folder stores.",
  ).default(DEFAULT_SIGNED_PATH),
  UPLOADS_MAX_AGE: Setting.duration(
    "object-stores.uploads.max-age",
    "An unfinished multipart upload older than this is aborted (1h to 168h).",
  ).default(DEFAULT_UPLOAD_MAX_AGE_NS),
  UPLOADS_CLEANUP_INTERVAL: Setting.duration(
    "object-stores.uploads.cleanup-interval",
    "How often abandoned multipart uploads are looked for (1m to 24h).",
  ).default(DEFAULT_UPLOAD_CLEANUP_INTERVAL_NS),
} as const;

export interface ObjectStoresDeclared {
  readonly signingKey: SettingHandle<Secret, "optional">;
  readonly publicBaseUrl: SettingHandle<string, "optional">;
  readonly signedPath: SettingHandle<string, "present">;
  readonly uploadMaxAge: SettingHandle<bigint, "present">;
  readonly cleanupInterval: SettingHandle<bigint, "present">;
}

/**
 * Configuration module declaring the `object-stores.*` settings (contract section 13.5).
 */
export const ObjectStoresModule: Module<ObjectStoresDeclared> = {
  id: MODULE_ID,
  declare(d: Declarations): ObjectStoresDeclared {
    return {
      signingKey: d.setting(ObjectStoreSettings.SIGNED_URLS_KEY),
      publicBaseUrl: d.setting(ObjectStoreSettings.SIGNED_URLS_PUBLIC_BASE_URL),
      signedPath: d.setting(ObjectStoreSettings.SIGNED_URLS_PATH),
      uploadMaxAge: d.setting(ObjectStoreSettings.UPLOADS_MAX_AGE),
      cleanupInterval: d.setting(ObjectStoreSettings.UPLOADS_CLEANUP_INTERVAL),
    };
  },
};

function listOrNone(names: readonly string[]): string {
  return names.length === 0 ? "(none)" : names.join(", ");
}

/**
 * Registry of an application's named object stores (contract section 5).
 */
export class ObjectStores {
  readonly #names: readonly string[];
  readonly #defaultName: string | undefined;
  readonly #byName: ReadonlyMap<string, ObjectStore>;
  readonly #signer: UrlSigner | undefined;
  readonly #signedPath: string;
  readonly #routed: ReadonlySet<string>;

  private constructor(opts: {
    readonly names: readonly string[];
    readonly defaultName?: string;
    readonly byName: ReadonlyMap<string, ObjectStore>;
    readonly signer?: UrlSigner;
    readonly signedPath: string;
    readonly routed: ReadonlySet<string>;
  }) {
    this.#names = opts.names;
    this.#defaultName = opts.defaultName;
    this.#byName = opts.byName;
    this.#signer = opts.signer;
    this.#signedPath = opts.signedPath;
    this.#routed = opts.routed;
  }

  static builder(): ObjectStoresBuilder {
    return new ObjectStoresBuilder();
  }

  /** Convenience constructor wrapping a single store (useful in tests and tools). */
  static single(name: string, store: ObjectStore): ObjectStores {
    return new ObjectStores({
      names: [name],
      defaultName: name,
      byName: new Map([[name, store]]),
      signedPath: DEFAULT_SIGNED_PATH,
      routed: new Set(),
    });
  }

  /** @internal */
  static _create(opts: {
    readonly names: readonly string[];
    readonly defaultName?: string;
    readonly byName: ReadonlyMap<string, ObjectStore>;
    readonly signer?: UrlSigner;
    readonly signedPath: string;
    readonly routed: ReadonlySet<string>;
  }): ObjectStores {
    return new ObjectStores(opts);
  }

  get(name: string): ObjectStore | undefined {
    return this.#byName.get(name);
  }

  require(name: string): Result<ObjectStore, string> {
    const found = this.#byName.get(name);
    if (!found) {
      return err(`no object store named '${name}'; known stores: ${listOrNone(this.#names)}`);
    }
    return ok(found);
  }

  defaultStore(): ObjectStore | undefined {
    return this.#defaultName !== undefined ? this.#byName.get(this.#defaultName) : undefined;
  }

  requireDefault(): Result<ObjectStore, string> {
    const def = this.defaultStore();
    if (!def) {
      return err("no default object store is configured");
    }
    return ok(def);
  }

  names(): readonly string[] {
    return [...this.#names];
  }

  get signedPath(): string {
    return this.#signedPath;
  }

  /**
   * Largest body a signed write may carry across all route-signed stores (`memory` and `folder`),
   * or `0` when none are served.
   */
  maxSignedBody(): number {
    let maxLimit = 0;
    for (const name of this.#routed) {
      const store = this.#byName.get(name);
      if (!store) continue;
      const { inner } = unwrapStore(store);
      if (isRouteSignedStore(inner)) {
        maxLimit = Math.max(maxLimit, inner.streamLimit());
      }
    }
    return maxLimit;
  }

  /**
   * Verifies an incoming HTTP request to the signed application routes (contract section 13.3).
   */
  verifySignedRequest(
    method: string,
    storeName: string,
    rawQuery: string,
  ): Result<SignedRequest, SignedUrlError> {
    if (!this.#signer) {
      return err({ kind: "invalid", reason: "this application signs no URLs" });
    }
    return this.#signer.verify(method, storeName, rawQuery, (name) =>
      this.#routed.has(name) ? this.#byName.get(name) : undefined,
    );
  }

  /** Closes every store that implements `close()`. Registered automatically on shutdown by `build`. */
  async close(): Promise<void> {
    for (const name of this.#names) {
      const store = this.#byName.get(name);
      if (store?.close) {
        await store.close();
      }
    }
  }
}

export class ObjectStoresBuilder {
  readonly #factories: Array<{ readonly name: string; readonly factory: StoreFactory }> = [];
  readonly #problems: StartupProblem[] = [];
  #defaultName: string | undefined;
  #declared: ObjectStoresDeclared | undefined;
  #healthCheckMode: false | Criticality = "informational";

  store(name: string, factory: StoreFactory): this {
    if (!isValidStoreName(name)) {
      this.#problems.push({
        module: MODULE_ID,
        message: `object store name must match [a-z][a-z0-9-]*, was '${name}'`,
      });
    } else if (this.#factories.some((e) => e.name === name)) {
      this.#problems.push({
        module: MODULE_ID,
        message: `object store '${name}' is given twice`,
      });
    } else {
      this.#factories.push({ name, factory });
    }
    return this;
  }

  defaultStore(name: string): this {
    this.#defaultName = name;
    return this;
  }

  declared(handles: ObjectStoresDeclared): this {
    this.#declared = handles;
    return this;
  }

  /**
   * Configures health check registration on `boot.health` (default `"informational"`).
   * Pass `false` to disable per-store health checks, or `"critical"` to fail readiness when a store is down.
   */
  healthChecks(mode: false | Criticality): this {
    this.#healthCheckMode = mode;
    return this;
  }

  async build(boot: Boot): Promise<Result<ObjectStores, StartupError>> {
    const problems: StartupProblem[] = [...this.#problems];
    const names = this.#factories.map((e) => e.name);

    // Resolve default store
    let resolvedDefault: string | undefined;
    if (this.#defaultName !== undefined) {
      if (!names.includes(this.#defaultName)) {
        problems.push({
          module: MODULE_ID,
          message: `default object store '${this.#defaultName}' is not one of the stores; known: ${listOrNone(names)}`,
        });
      } else {
        resolvedDefault = this.#defaultName;
      }
    } else if (names.length === 1) {
      resolvedDefault = names[0];
    } else if (names.length > 1) {
      problems.push({
        module: MODULE_ID,
        message: `several object stores are given (${names.join(", ")}) so defaultStore must name one`,
      });
    }

    // Validate upload cleanup settings if declared
    let uploadMaxAgeNs = DEFAULT_UPLOAD_MAX_AGE_NS;
    let cleanupIntervalNs = DEFAULT_UPLOAD_CLEANUP_INTERVAL_NS;
    if (this.#declared) {
      const maxAge = boot.read(this.#declared.uploadMaxAge);
      if (maxAge < MIN_UPLOAD_MAX_AGE_NS || maxAge > MAX_UPLOAD_MAX_AGE_NS) {
        problems.push({
          module: MODULE_ID,
          key: "object-stores.uploads.max-age",
          message: "object-stores.uploads.max-age: must be between 1h and 168h",
        });
      } else {
        uploadMaxAgeNs = maxAge;
      }

      const interval = boot.read(this.#declared.cleanupInterval);
      if (interval < MIN_UPLOAD_CLEANUP_INTERVAL_NS || interval > MAX_UPLOAD_CLEANUP_INTERVAL_NS) {
        problems.push({
          module: MODULE_ID,
          key: "object-stores.uploads.cleanup-interval",
          message: "object-stores.uploads.cleanup-interval: must be between 1m and 24h",
        });
      } else {
        cleanupIntervalNs = interval;
      }
    }

    // Build each store sequentially
    const rawByName = new Map<string, ObjectStore>();
    const builtNames: string[] = [];
    for (const entry of this.#factories) {
      const res = await entry.factory(boot, entry.name);
      if (!res.ok) {
        problems.push({
          module: MODULE_ID,
          message: `object store '${entry.name}' failed: ${res.error}`,
        });
        continue;
      }
      rawByName.set(entry.name, res.value);
      builtNames.push(entry.name);
    }

    // Identify route-signed stores (memory & folder)
    const routed = new Set<string>();
    for (const name of builtNames) {
      const s = rawByName.get(name)!;
      if (isRouteSignedStore(s)) {
        routed.add(name);
      }
    }

    // Configure URL signer if any built store uses application routes
    let signedPath = DEFAULT_SIGNED_PATH;
    let signer: UrlSigner | undefined;

    if (routed.size > 0 && problems.length === 0) {
      let rawKeySecret: Secret | undefined;
      let rawBase = "";

      if (this.#declared) {
        signedPath = boot.read(this.#declared.signedPath);
        rawKeySecret = boot.read(this.#declared.signingKey);
        const cfgBase = boot.read(this.#declared.publicBaseUrl);
        if (cfgBase !== undefined) {
          rawBase = cfgBase.trim();
        }
      }

      if (rawBase.length === 0) {
        const authBase = boot.config.getRaw("auth.public-base-url");
        if (typeof authBase === "string" && authBase.trim().length > 0) {
          rawBase = authBase.trim();
        }
      }

      if (!isValidSignedPath(signedPath)) {
        problems.push({
          module: MODULE_ID,
          key: "object-stores.signed-urls.path",
          message: `object-stores.signed-urls.path: starts with / and does not end with one, of literal segments: '${signedPath}'`,
        });
      }

      let keys: readonly SigningKey[] = [];
      if (rawKeySecret && !rawKeySecret.isEmpty()) {
        const parsed = parseSigningKeys(rawKeySecret.reveal());
        if (!parsed.ok) {
          problems.push({
            module: MODULE_ID,
            key: "object-stores.signed-urls.key",
            message: `object-stores.signed-urls.key: ${parsed.error}`,
          });
        } else {
          keys = parsed.value;
        }
      }

      const isLocal = boot.appEnv === "local" || boot.appEnv === "test";
      let signerBase = "";
      if (rawBase.length > 0) {
        const baseErr = checkPublicBaseUrl(rawBase, isLocal);
        if (baseErr !== undefined) {
          problems.push({
            module: MODULE_ID,
            key: "object-stores.signed-urls.public-base-url",
            message: `object-stores.signed-urls.public-base-url: ${baseErr}`,
          });
        } else {
          signerBase = `${rawBase.replace(/\/+$/, "")}${signedPath}`;
        }
      }

      if (problems.length === 0) {
        if (keys.length === 0) {
          if (signerBase.length > 0 && !isLocal) {
            problems.push({
              module: MODULE_ID,
              key: "object-stores.signed-urls.key",
              message: `object-stores.signed-urls.key: required when APP_ENV is not local or test (it is '${boot.appEnv}') and a store signs URLs of the application's routes: a process without it would sign with a key no other process has`,
            });
          } else {
            keys = [generateProcessSigningKey()];
            if (signerBase.length > 0) {
              boot.logger.info(
                "object-stores.signed-urls.key is not set: this process signs the URLs of its memory and folder stores with a random key of its own, which no other process can verify",
              );
            }
          }
        }

        if (problems.length === 0) {
          signer = new UrlSigner(keys, signerBase, boot.clock);
          for (const name of routed) {
            const s = rawByName.get(name)!;
            if (isRouteSignedStore(s)) {
              s.bindSigner(signer);
            }
          }
        }
      }
    }

    if (problems.length > 0) {
      // Close all already-built stores before failing startup (contract section 5)
      for (const name of builtNames) {
        await rawByName.get(name)?.close?.().catch(() => {});
      }
      return err(startupError(problems));
    }

    // Registering twice on one boot (metrics, health checks, the clean-up loop) throws: report it.
    try {
      // Instrument every store with metrics
      const observer = createStoreObserver(boot.metrics, boot.clock);
      const wrappedByName = new Map<string, ObjectStore>();
      for (const name of builtNames) {
        wrappedByName.set(name, instrumentStore(rawByName.get(name)!, observer));
      }

      const stores = ObjectStores._create({
        names: builtNames,
        ...(resolvedDefault !== undefined ? { defaultName: resolvedDefault } : {}),
        byName: wrappedByName,
        ...(signer !== undefined ? { signer } : {}),
        signedPath,
        routed,
      });

      // Register per-store health checks
      if (this.#healthCheckMode !== false) {
        const criticality = this.#healthCheckMode;
        for (const name of builtNames) {
          const rawStore = rawByName.get(name)!;
          if (rawStore.ping) {
            const pingFn = rawStore.ping.bind(rawStore);
            boot.health.add(`object-stores:${name}`, criticality, async () => {
              const res = await pingFn();
              return res.ok ? { status: "up" } : { status: "down", reason: res.error.message };
            });
          }
        }
      }

      // Register abandoned multipart upload clean-up background loop (contract section 16.3)
      const cleanedStores: Array<{ readonly name: string; readonly store: ObjectStore }> = [];
      for (const name of builtNames) {
        const rawStore = rawByName.get(name)!;
        if (rawStore.asMultiparter?.()?.cleansUploads()) {
          cleanedStores.push({ name, store: rawStore });
        }
      }

      if (cleanedStores.length > 0) {
        const intervalMs = Number(cleanupIntervalNs / 1_000_000n);
        const maxAgeMs = Number(uploadMaxAgeNs / 1_000_000n);
        const jitterMs = Math.floor(intervalMs / 10);

        boot.background.loop(
          UPLOAD_CLEANUP_LOOP,
          {
            intervalMs,
            jitterMs,
            critical: false,
          },
          async () => {
            const before = instantFromMillis(instantToMillis(boot.clock.now()) - maxAgeMs);
            const failures: string[] = [];
            for (const entry of cleanedStores) {
              const mp = entry.store.asMultiparter?.();
              if (!mp) continue;
              const res = await mp.abortUploadsBefore(before);
              if (!res.ok) {
                boot.logger.warn("abandoned multipart uploads could not be cleaned", {
                  store: entry.name,
                  error: res.error.message,
                });
                failures.push(`object store '${entry.name}': ${res.error.message}`);
              } else if (res.value > 0) {
                boot.logger.info("aborted abandoned multipart uploads", {
                  store: entry.name,
                  uploads: res.value,
                });
              }
            }
            if (failures.length > 0) {
              return err(failures.join("; "));
            }
            return ok(undefined);
          },
        );
      }

      boot.onShutdown(MODULE_ID, () => stores.close());
      return ok(stores);
    } catch (e: unknown) {
      for (const name of builtNames) {
        await rawByName.get(name)?.close?.().catch(() => {});
      }
      return err(
        startupError([
          {
            module: MODULE_ID,
            message: `object stores could not be registered: ${e instanceof Error ? e.message : String(e)}`,
          },
        ]),
      );
    }
  }
}
