import {
  ClientId,
  Secret,
  err,
  noopLogger,
  ok,
  startupError,
  systemClock,
  type Clock,
  type Logger,
  type Result,
  type StartupError,
} from "@seroni/core";
import type { ServiceClient } from "@seroni/httpclient";
import {
  isValidSecretName,
  type SecretResult,
  type SecretStore,
  type SecretStoreError,
} from "@seroni/secrets";
import { PlatformClient } from "./platform.ts";
import {
  isValidPlatformClientRef,
  isValidPlatformConfigSection,
  type PlatformError,
} from "./platform-http.ts";

export const DEFAULT_SECRETS_SECTION = "secrets";

const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_STALE_IF_ERROR_MS = 5 * 60_000;
const MAX_CACHE_DURATION_MS = 24 * 60 * 60_000;
const DEFAULT_CACHE_MAX_ENTRIES = 10_000;
const MAX_CACHE_MAX_ENTRIES = 1_000_000;

const PLATFORM_NOT_FOUND_CODES = new Set<string>(["Config_NOT_FOUND", "Client_NOT_FOUND"]);

export interface PlatformSecretCacheOptions {
  /** Cache TTL in milliseconds (default 5m; `0` disables caching; max 24h). */
  readonly ttlMs?: number;
  /** Maximum cached entries (default 10 000; 1..1 000 000). */
  readonly maxEntries?: number;
  /**
   * Serve last known value on platform store error for up to this many ms past TTL
   * (default 5m; `0` disables stale-on-error; max 24h). Ignored when `ttlMs === 0`.
   */
  readonly staleIfErrorMs?: number;
}

export type PlatformSecretStoreSource =
  | { readonly platform: PlatformClient }
  | {
      readonly application: string;
      readonly httpClient: ServiceClient;
      readonly enabled?: boolean;
    };

export type PlatformSecretStoreOptions = PlatformSecretStoreSource & {
  readonly name?: string;
  /** Platform configuration section (default `"secrets"`, must match `[a-z][a-z0-9-]{0,63}`). */
  readonly section?: string;
  readonly cache?: PlatformSecretCacheOptions;
  readonly clock?: Clock;
  readonly logger?: Logger;
};

interface CachedSecretEntry {
  readonly client: string;
  readonly name: string;
  readonly value: Secret;
  readonly expiresAtMs: number;
}

function validateCacheOptions(cache: PlatformSecretCacheOptions | undefined): string[] {
  const problems: string[] = [];
  if (!cache) return problems;
  if (
    cache.ttlMs !== undefined &&
    (!Number.isFinite(cache.ttlMs) || cache.ttlMs < 0 || cache.ttlMs > MAX_CACHE_DURATION_MS)
  ) {
    problems.push("platform secret cache ttlMs must be between 0 and 24h");
  }
  if (
    cache.maxEntries !== undefined &&
    (!Number.isInteger(cache.maxEntries) ||
      cache.maxEntries < 1 ||
      cache.maxEntries > MAX_CACHE_MAX_ENTRIES)
  ) {
    problems.push("platform secret cache maxEntries must be between 1 and 1000000");
  }
  if (
    cache.staleIfErrorMs !== undefined &&
    (!Number.isFinite(cache.staleIfErrorMs) ||
      cache.staleIfErrorMs < 0 ||
      cache.staleIfErrorMs > MAX_CACHE_DURATION_MS)
  ) {
    problems.push("platform secret cache staleIfErrorMs must be between 0 and 24h");
  }
  return problems;
}

function resolvePlatformClient(opts: PlatformSecretStoreOptions): PlatformClient {
  if ("platform" in opts) {
    return opts.platform;
  }
  return new PlatformClient({
    application: opts.application,
    httpClient: opts.httpClient,
    enabled: opts.enabled ?? true,
    clock: opts.clock,
    logger: opts.logger,
  });
}

/**
 * Platform-backed `SecretStore` implementing `docs/contracts/platform-config.md` §3 and
 * `docs/contracts/secrets.md` §4:
 *
 * - Reveals per-client secrets via `GET /api/config/{app}/{section}/{name}/secret?clientId=`.
 * - Writes per-client secrets via `PUT /api/config/{app}/{section}/{name}?clientId=` (`valueType: "SECRET"`).
 * - Never falls back to global values; never echoes a secret value or response body in logs/errors.
 * - Supports canonical client cache coalescing (`acme` <-> `clt_0ACME`), single-flight deduplication,
 *   in-flight eviction safety, and stale-on-error fallback.
 */
export class PlatformSecretStore implements SecretStore {
  readonly name: string;
  readonly writable = true as const;
  /** It keeps its own cache, so the secrets module puts no second one over it. */
  readonly caches = true as const;
  readonly section: string;

  readonly #platform: PlatformClient;
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #staleIfErrorMs: number;
  readonly #clock: Clock;
  readonly #logger: Logger;

  readonly #cache = new Map<string, CachedSecretEntry>();
  readonly #inFlight = new Map<string, Promise<Result<SecretResult, SecretStoreError>>>();
  readonly #keyEvictGen = new Map<string, number>();
  #globalEvictGen = 0;

  constructor(opts: PlatformSecretStoreOptions) {
    const section = opts.section ?? DEFAULT_SECRETS_SECTION;
    if (!isValidPlatformConfigSection(section)) {
      throw new RangeError(`section must match [a-z][a-z0-9-]{0,63}, was '${section}'`);
    }
    const cacheProblems = validateCacheOptions(opts.cache);
    if (cacheProblems.length > 0) {
      throw new RangeError(cacheProblems.join("; "));
    }
    const platform = resolvePlatformClient(opts);
    if (!platform.enabled) {
      throw new Error("flowcatalyst platform client is disabled");
    }

    this.name = opts.name ?? "platform";
    this.section = section;
    this.#platform = platform;
    this.#ttlMs = opts.cache?.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    this.#maxEntries = opts.cache?.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
    this.#staleIfErrorMs =
      this.#ttlMs === 0 ? 0 : (opts.cache?.staleIfErrorMs ?? DEFAULT_STALE_IF_ERROR_MS);
    this.#clock = opts.clock ?? platform.clock ?? systemClock();
    this.#logger = opts.logger ?? platform.logger ?? noopLogger();
  }

  /**
   * Maps a client identifier to its learned stored platform id (`clt_...`) when known,
   * else returns `client` unchanged.
   */
  canonical(client: ClientId): ClientId {
    const stored = this.#platform.canonicalClient(client);
    const parsed = ClientId.parse(stored);
    return parsed.ok ? parsed.value : client;
  }

  #cacheKey(canonicalClient: string, name: string): string {
    return `${canonicalClient}\0${name}`;
  }

  #findCached(canonicalClient: string, name: string): { key: string; entry: CachedSecretEntry } | undefined {
    const directKey = this.#cacheKey(canonicalClient, name);
    const direct = this.#cache.get(directKey);
    if (direct) return { key: directKey, entry: direct };

    // Handle entries cached before the identifier -> stored id alias was learned (platform-config.md §3)
    for (const [k, entry] of this.#cache.entries()) {
      if (entry.name === name && this.#platform.canonicalClient(entry.client) === canonicalClient) {
        return { key: k, entry };
      }
    }
    return undefined;
  }

  #deleteCached(client: string, name: string): void {
    const canon = this.#platform.canonicalClient(client);
    this.#cache.delete(this.#cacheKey(client, name));
    this.#cache.delete(this.#cacheKey(canon, name));
    for (const [k, entry] of this.#cache.entries()) {
      if (
        entry.name === name &&
        (entry.client === client ||
          entry.client === canon ||
          this.#platform.canonicalClient(entry.client) === canon)
      ) {
        this.#cache.delete(k);
      }
    }
  }

  #bumpEvictGen(client: string, name: string): void {
    const canon = this.#platform.canonicalClient(client);
    const keys = new Set<string>([this.#cacheKey(client, name), this.#cacheKey(canon, name)]);
    for (const k of keys) {
      this.#keyEvictGen.set(k, (this.#keyEvictGen.get(k) ?? 0) + 1);
    }
  }

  #putCache(canonicalClient: string, name: string, value: Secret): void {
    if (this.#ttlMs === 0) return;
    const key = this.#cacheKey(canonicalClient, name);
    // Re-insert for LRU order
    this.#cache.delete(key);
    if (this.#cache.size >= this.#maxEntries) {
      const oldestKey = this.#cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.#cache.delete(oldestKey);
      }
    }
    this.#cache.set(key, {
      client: canonicalClient,
      name,
      value,
      expiresAtMs: this.#clock.monotonicMs() + this.#ttlMs,
    });
  }

  #storeError(
    kind: SecretStoreError["kind"],
    what: string,
    client: ClientId,
    name: string,
  ): SecretStoreError {
    return {
      kind,
      store: this.name,
      client,
      name,
      message: `secret store '${this.name}' (platform): secret '${name}' of client '${client}' ${what}`,
    };
  }

  #interpretRevealError(
    pe: PlatformError,
    client: ClientId,
    name: string,
  ): Result<SecretResult, SecretStoreError> {
    switch (pe.kind) {
      case "not_found":
        // Only Config_NOT_FOUND and Client_NOT_FOUND mean NotFound (platform-config.md §3 F2)
        if (PLATFORM_NOT_FOUND_CODES.has(pe.code)) {
          return ok({ kind: "not-found" });
        }
        return err(
          this.#storeError(
            "io",
            `could not be read: ${pe.message} (not a platform not-found answer)`,
            client,
            name,
          ),
        );
      case "rejected":
        if (pe.code === "NOT_A_SECRET") {
          return ok({ kind: "refused", reason: "the platform property is not a secret" });
        }
        return err(
          this.#storeError("io", `was refused by the platform (${pe.message})`, client, name),
        );
      case "forbidden":
        return err(
          this.#storeError(
            "permission",
            `was not read: application '${this.#platform.application}' is not authorised to reveal it`,
            client,
            name,
          ),
        );
      case "disabled":
      case "other":
        return err(this.#storeError("io", `could not be read: ${pe.message}`, client, name));
    }
  }

  async find(client: ClientId, name: string): Promise<Result<SecretResult, SecretStoreError>> {
    if (!isValidSecretName(name)) {
      return ok({
        kind: "refused",
        reason: `secret store '${this.name}' refused invalid secret name for client '${client}'`,
      });
    }
    if (!isValidPlatformClientRef(client)) {
      return ok({
        kind: "refused",
        reason: "the client must be the platform's client id (clt_...) or its identifier",
      });
    }

    const canonBefore = this.#platform.canonicalClient(client);
    const now = this.#clock.monotonicMs();
    let staleCandidate: CachedSecretEntry | undefined;

    if (this.#ttlMs > 0) {
      const hit = this.#findCached(canonBefore, name);
      if (hit) {
        if (now < hit.entry.expiresAtMs) {
          // Fresh hit: refresh LRU order (and migrate key to canonical if alias was learned)
          this.#cache.delete(hit.key);
          const canonKey = this.#cacheKey(canonBefore, name);
          this.#cache.set(canonKey, { ...hit.entry, client: canonBefore });
          return ok({ kind: "found", value: hit.entry.value });
        }
        if (this.#staleIfErrorMs > 0 && now < hit.entry.expiresAtMs + this.#staleIfErrorMs) {
          staleCandidate = hit.entry;
        } else {
          this.#cache.delete(hit.key);
        }
      }
    }

    const flightKey = this.#cacheKey(canonBefore, name);
    const existingFlight = this.#inFlight.get(flightKey);
    if (existingFlight) {
      return existingFlight;
    }

    const startGlobalGen = this.#globalEvictGen;
    const startKeyGen = this.#keyEvictGen.get(flightKey) ?? 0;
    const startRawKeyGen = this.#keyEvictGen.get(this.#cacheKey(client, name)) ?? 0;

    const flightPromise = (async (): Promise<Result<SecretResult, SecretStoreError>> => {
      try {
        const res = await this.#platform.revealConfigSecret(this.section, name, client);
        if (!res.ok) {
          const mapped = this.#interpretRevealError(res.error, client, name);
          if (!mapped.ok) {
            if (staleCandidate) {
              this.#logger.warn("serving stale cached secret after platform store error", {
                store: this.name,
                client,
                name,
              });
              return ok({ kind: "found", value: staleCandidate.value });
            }
            return mapped;
          }
          // NotFound or Refused: drop any stale entry and never cache
          this.#deleteCached(client, name);
          return mapped;
        }

        if (res.value.value.isEmpty()) {
          const emptyErr = this.#storeError("io", "answered without a value", client, name);
          if (staleCandidate) {
            this.#logger.warn("serving stale cached secret after empty platform answer", {
              store: this.name,
              client,
              name,
            });
            return ok({ kind: "found", value: staleCandidate.value });
          }
          return err(emptyErr);
        }

        this.#logger.debug("resolved secret", { store: this.name, client, name });

        const canonAfter = this.#platform.canonicalClient(client);
        const afterKeyGen = this.#keyEvictGen.get(this.#cacheKey(canonAfter, name)) ?? 0;
        const wasEvictedDuringFlight =
          this.#globalEvictGen !== startGlobalGen ||
          (this.#keyEvictGen.get(flightKey) ?? 0) !== startKeyGen ||
          (this.#keyEvictGen.get(this.#cacheKey(client, name)) ?? 0) !== startRawKeyGen ||
          (canonAfter !== canonBefore && afterKeyGen > 0);

        if (!wasEvictedDuringFlight) {
          if (canonAfter !== canonBefore) {
            this.#cache.delete(this.#cacheKey(canonBefore, name));
          }
          this.#putCache(canonAfter, name, res.value.value);
        }

        return ok({ kind: "found", value: res.value.value });
      } finally {
        this.#inFlight.delete(flightKey);
      }
    })();

    this.#inFlight.set(flightKey, flightPromise);
    return flightPromise;
  }

  async put(client: ClientId, name: string, value: Secret): Promise<Result<void, SecretStoreError>> {
    if (!isValidSecretName(name)) {
      return err(
        this.#storeError("refused", "was not stored: invalid secret name", client, name),
      );
    }
    if (!isValidPlatformClientRef(client)) {
      return err(
        this.#storeError(
          "refused",
          "was not stored: the client must be the platform's client id (clt_...) or its identifier",
          client,
          name,
        ),
      );
    }
    if (value.isEmpty()) {
      return err(
        this.#storeError("invalid-value", "was not stored: secret value must not be empty", client, name),
      );
    }

    try {
      const res = await this.#platform.setConfigSecret(this.section, name, client, value);
      if (!res.ok) {
        if (res.error.kind === "forbidden") {
          return err(
            this.#storeError(
              "permission",
              `was not stored: application '${this.#platform.application}' is not authorised to set it`,
              client,
              name,
            ),
          );
        }
        return err(
          this.#storeError("io", `could not be stored: ${res.error.message}`, client, name),
        );
      }
      this.#logger.debug("stored secret", { store: this.name, client, name });
      return ok(undefined);
    } finally {
      // Always drop cached value whether or not the write succeeded (secrets.md §4 Writing)
      this.evict(client, name);
    }
  }

  evict(client: ClientId, name: string): void {
    this.#bumpEvictGen(client, name);
    this.#deleteCached(client, name);
  }

  evictAll(): void {
    this.#globalEvictGen++;
    this.#cache.clear();
  }

  toString(): string {
    return `PlatformSecretStore[${this.name}, section=${this.section}]`;
  }
}

/**
 * Startup-safe factory for `PlatformSecretStore`, returning `StartupError` instead of throwing
 * when the section is invalid, the cache policy is out of range, or the platform is disabled.
 */
export function createPlatformSecretStore(
  opts: PlatformSecretStoreOptions,
): Result<PlatformSecretStore, StartupError> {
  const problems: string[] = [];
  const section = opts.section ?? DEFAULT_SECRETS_SECTION;
  if (!isValidPlatformConfigSection(section)) {
    problems.push(`section must match [a-z][a-z0-9-]{0,63}, was '${section}'`);
  }
  problems.push(...validateCacheOptions(opts.cache));
  const platform = resolvePlatformClient(opts);
  if (!platform.enabled) {
    problems.push("flowcatalyst platform client is disabled");
  }
  if (problems.length > 0) {
    return err(startupError(problems));
  }
  return ok(new PlatformSecretStore({ ...opts, platform, section }));
}

export function platformSecretStore(opts: PlatformSecretStoreOptions): PlatformSecretStore {
  return new PlatformSecretStore(opts);
}
