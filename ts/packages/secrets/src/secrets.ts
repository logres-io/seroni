import { readFile, realpath, stat } from "node:fs/promises";
import { statSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  Secret,
  err,
  noopLogger,
  ok,
  startupError,
  systemClock,
  type ClientId,
  type Clock,
  type EnvironmentPort,
  type Logger,
  type Result,
  type StartupError,
} from "@seroni/core";

const SECRET_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const STORE_NAME_RE = /^[a-z][a-z0-9-]*$/;
const ENV_PREFIX_RE = /^[A-Z][A-Z0-9_]*_$/;
const ENV_CLIENT_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const FILE_CLIENT_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

const FORBIDDEN_ENV_PREFIXES: readonly string[] = [
  "APP_",
  "HTTP_",
  "DATABASE_",
  "REDIS_",
  "LOCKS_",
  "FLOWCATALYST_",
  "SECRETS_",
];

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface ParsedSecretRef {
  readonly store: string | null;
  readonly name: string;
}

export function isValidSecretName(name: string): boolean {
  return name.length > 0 && name.length <= 100 && SECRET_NAME_RE.test(name);
}

/**
 * Parses a Seroni per-client secret reference (`name` or `store:name`).
 * Never echoes raw input longer than 200 characters in error messages.
 */
export function parseSecretRef(text: string): Result<ParsedSecretRef, string> {
  if (typeof text !== "string" || text.length === 0) {
    return err("secret reference must not be empty");
  }
  const safeEcho = text.length <= 200 ? `'${text}'` : "(value > 200 chars)";
  const colonIdx = text.indexOf(":");
  if (colonIdx < 0) {
    if (!isValidSecretName(text)) {
      return err(`invalid secret name ${safeEcho}`);
    }
    return ok({ store: null, name: text });
  }
  if (text.indexOf(":", colonIdx + 1) >= 0) {
    return err(`invalid secret reference ${safeEcho}: multiple ':' separators`);
  }
  const store = text.slice(0, colonIdx);
  const name = text.slice(colonIdx + 1);
  if (!STORE_NAME_RE.test(store)) {
    return err(`invalid secret store name in ${safeEcho}`);
  }
  if (!isValidSecretName(name)) {
    return err(`invalid secret name in ${safeEcho}`);
  }
  return ok({ store, name });
}

export function parseSecretRefOrThrow(text: string): ParsedSecretRef {
  const res = parseSecretRef(text);
  if (!res.ok) throw new Error(res.error);
  return res.value;
}

export type SecretResult =
  | { readonly kind: "found"; readonly value: Secret }
  | { readonly kind: "not-found" }
  | { readonly kind: "refused"; readonly reason: string };

export type SecretStoreErrorKind =
  | "io"
  | "permission"
  | "invalid-utf8"
  | "too-large"
  | "read-only"
  | "unknown-store"
  | "no-stores"
  | "invalid-value"
  | "not-found"
  | "refused";

export interface SecretStoreError {
  readonly kind: SecretStoreErrorKind;
  readonly store?: string;
  readonly client?: ClientId;
  readonly name?: string;
  readonly message: string;
}

export interface SecretStore {
  readonly name: string;
  readonly writable?: boolean;
  /** True for a store that keeps secrets in the process; `SecretsModule.build` refuses it outside local and test. */
  readonly inMemory?: boolean;
  find(client: ClientId, name: string): Promise<Result<SecretResult, SecretStoreError>>;
  put?(client: ClientId, name: string, value: Secret): Promise<Result<void, SecretStoreError>>;
  /** The stored id of a client known under an alias, so that both names share one cache entry. */
  canonical?(client: ClientId): ClientId;
  /** True for a store that keeps its own cache: the module puts no second one over it. */
  readonly caches?: boolean;
  evict?(client: ClientId, name: string): void;
  evictAll?(): void;
}

function validateNameForLookup(store: string, client: ClientId, name: string): SecretStoreError | null {
  if (!isValidSecretName(name)) {
    return {
      kind: "refused",
      store,
      client,
      message: `secret store '${store}' refused invalid secret name for client '${client}'`,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Driver: env
// ---------------------------------------------------------------------------

export interface EnvSecretStoreOptions {
  readonly prefix: string;
  readonly env?: EnvironmentPort | Readonly<Record<string, string | undefined>>;
  readonly name?: string;
  readonly logger?: Logger;
}

function encodeEnvSegment(segment: string): string {
  return segment.toUpperCase().replace(/-/g, "_");
}

function readFromEnv(
  env: EnvironmentPort | Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  if (typeof (env as EnvironmentPort).get === "function") {
    return (env as EnvironmentPort).get(key);
  }
  return (env as Readonly<Record<string, string | undefined>>)[key];
}

export function envSecretStore(opts: EnvSecretStoreOptions): SecretStore {
  const storeName = opts.name ?? "env";
  const prefix = opts.prefix;
  if (prefix.length < 4 || !ENV_PREFIX_RE.test(prefix)) {
    throw new Error(
      `env secret store prefix must match [A-Z][A-Z0-9_]*_ and be at least 4 characters (got '${prefix}')`,
    );
  }
  for (const forbidden of FORBIDDEN_ENV_PREFIXES) {
    if (prefix.startsWith(forbidden)) {
      throw new Error(`env secret store prefix '${prefix}' must not start with reserved prefix '${forbidden}'`);
    }
  }
  const envSource = opts.env ?? process.env;
  const logger = opts.logger ?? noopLogger();

  return {
    name: storeName,
    writable: false,
    async find(client: ClientId, name: string): Promise<Result<SecretResult, SecretStoreError>> {
      const bad = validateNameForLookup(storeName, client, name);
      if (bad) return ok({ kind: "refused", reason: bad.message });
      if (!ENV_CLIENT_RE.test(client)) {
        return ok({
          kind: "refused",
          reason: `env store '${storeName}' cannot encode client id '${client}' injectively`,
        });
      }
      const key = `${prefix}${encodeEnvSegment(client)}__${encodeEnvSegment(name)}`;
      const raw = readFromEnv(envSource, key);
      if (raw === undefined || raw.length === 0) {
        return ok({ kind: "not-found" });
      }
      logger.debug("resolved secret", { store: storeName, client, name });
      return ok({ kind: "found", value: Secret.of(raw) });
    },
  };
}

// ---------------------------------------------------------------------------
// Driver: file
// ---------------------------------------------------------------------------

export interface FileSecretStoreOptions {
  readonly directory: string;
  readonly maxBytes?: number;
  readonly name?: string;
  readonly logger?: Logger;
}

/**
 * Opens a file-backed secret store, returning a `StartupError` instead of throwing
 * if the directory does not exist, is not a directory, cannot be resolved, or options are invalid.
 */
export function openFileSecretStore(
  opts: FileSecretStoreOptions,
): Result<SecretStore, StartupError> {
  const storeName = opts.name ?? "file";
  if (!path.isAbsolute(opts.directory)) {
    return err(
      startupError([`file secret store directory must be an absolute path: '${opts.directory}'`]),
    );
  }
  let dirStat;
  let realRoot: string;
  try {
    dirStat = statSync(opts.directory);
    if (!dirStat.isDirectory()) {
      return err(
        startupError([`file secret store path is not a directory: '${opts.directory}'`]),
      );
    }
    realRoot = realpathSync(opts.directory);
  } catch (e: unknown) {
    const code = (e as NodeJS.ErrnoException | null)?.code;
    const detail =
      code === "ENOENT"
        ? `file secret store directory does not exist: '${opts.directory}'`
        : `file secret store directory '${opts.directory}' could not be opened: ${e instanceof Error ? e.message : String(e)}`;
    return err(startupError([detail]));
  }
  const maxBytes = opts.maxBytes ?? 65_536;
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 1_048_576) {
    return err(startupError(["file secret store maxBytes must be between 1 and 1048576"]));
  }

  return ok(buildFileSecretStore(storeName, realRoot, maxBytes, opts.logger ?? noopLogger()));
}

export function fileSecretStore(opts: FileSecretStoreOptions): SecretStore {
  const res = openFileSecretStore(opts);
  if (!res.ok) {
    throw new Error(res.error.problems[0]?.message ?? "invalid file secret store configuration");
  }
  return res.value;
}

function buildFileSecretStore(
  storeName: string,
  realRoot: string,
  maxBytes: number,
  logger: Logger,
): SecretStore {
  const warnedWorldReadable = new Set<string>();

  return {
    name: storeName,
    writable: false,
    async find(client: ClientId, name: string): Promise<Result<SecretResult, SecretStoreError>> {
      const bad = validateNameForLookup(storeName, client, name);
      if (bad) return ok({ kind: "refused", reason: bad.message });
      if (!FILE_CLIENT_RE.test(client)) {
        return ok({
          kind: "refused",
          reason: `file store '${storeName}' refused client id '${client}'`,
        });
      }

      const candidate = path.join(realRoot, client, name);
      let resolved: string;
      try {
        resolved = await realpath(candidate);
      } catch (e: unknown) {
        const code = (e as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          return ok({ kind: "not-found" });
        }
        if (code === "EACCES" || code === "EPERM") {
          return err({
            kind: "permission",
            store: storeName,
            client,
            name,
            message: `secret store '${storeName}' permission denied for (${client}, ${name})`,
          });
        }
        return err({
          kind: "io",
          store: storeName,
          client,
          name,
          message: `secret store '${storeName}' failed to resolve (${client}, ${name})`,
        });
      }

      // Must stay strictly inside realRoot
      const rel = path.relative(realRoot, resolved);
      if (rel.startsWith("..") || path.isAbsolute(rel) || rel.length === 0) {
        logger.warn("secret file symlink escapes store directory", {
          store: storeName,
          client,
          name,
        });
        return ok({ kind: "not-found" });
      }

      // Case-sensitive exact check of last two path elements (defeats case-insensitive FS aliasing)
      const parentDirName = path.basename(path.dirname(resolved));
      const baseFileName = path.basename(resolved);
      if (parentDirName !== client || baseFileName !== name) {
        logger.warn("secret file realpath did not match exact client/name", {
          store: storeName,
          client,
          name,
        });
        return ok({ kind: "not-found" });
      }

      let st;
      try {
        st = await stat(resolved);
      } catch (e: unknown) {
        const code = (e as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT") return ok({ kind: "not-found" });
        return err({
          kind: code === "EACCES" || code === "EPERM" ? "permission" : "io",
          store: storeName,
          client,
          name,
          message: `secret store '${storeName}' failed to stat (${client}, ${name})`,
        });
      }

      if (!st.isFile()) {
        return ok({ kind: "not-found" });
      }

      if (st.size > maxBytes) {
        return err({
          kind: "too-large",
          store: storeName,
          client,
          name,
          message: `secret store '${storeName}' secret (${client}, ${name}) exceeds ${maxBytes} bytes`,
        });
      }

      // Warn once if world-readable on POSIX
      if (process.platform !== "win32" && (st.mode & 0o004) !== 0 && !warnedWorldReadable.has(resolved)) {
        warnedWorldReadable.add(resolved);
        logger.warn("secret file is world-readable", {
          store: storeName,
          client,
          name,
        });
      }

      let rawBytes: Uint8Array;
      try {
        rawBytes = await readFile(resolved);
      } catch (e: unknown) {
        const code = (e as NodeJS.ErrnoException | null)?.code;
        return err({
          kind: code === "EACCES" || code === "EPERM" ? "permission" : "io",
          store: storeName,
          client,
          name,
          message: `secret store '${storeName}' failed to read (${client}, ${name})`,
        });
      }

      if (rawBytes.byteLength > maxBytes) {
        return err({
          kind: "too-large",
          store: storeName,
          client,
          name,
          message: `secret store '${storeName}' secret (${client}, ${name}) exceeds ${maxBytes} bytes`,
        });
      }

      let decoded: string;
      try {
        decoded = STRICT_UTF8_DECODER.decode(rawBytes);
      } catch {
        return err({
          kind: "invalid-utf8",
          store: storeName,
          client,
          name,
          message: `secret store '${storeName}' secret (${client}, ${name}) is not valid UTF-8`,
        });
      }

      // Strip at most one trailing \r\n or \n
      if (decoded.endsWith("\r\n")) {
        decoded = decoded.slice(0, -2);
      } else if (decoded.endsWith("\n")) {
        decoded = decoded.slice(0, -1);
      }

      if (decoded.length === 0) {
        return ok({ kind: "not-found" });
      }

      logger.debug("resolved secret", { store: storeName, client, name });
      return ok({ kind: "found", value: Secret.of(decoded) });
    },
  };
}

// ---------------------------------------------------------------------------
// Driver: memory (writable, tests & local)
// ---------------------------------------------------------------------------

export interface MemorySecretStore extends SecretStore {
  readonly writable: true;
  set(client: ClientId, name: string, value: Secret | string): void;
  delete(client: ClientId, name: string): void;
  clear(): void;
}

export function memorySecretStore(opts?: { readonly name?: string }): MemorySecretStore {
  const storeName = opts?.name ?? "memory";
  const data = new Map<string, Secret>();
  const key = (client: ClientId, name: string): string => `${client}\0${name}`;

  return {
    name: storeName,
    writable: true,
    inMemory: true,
    async find(client: ClientId, name: string): Promise<Result<SecretResult, SecretStoreError>> {
      const bad = validateNameForLookup(storeName, client, name);
      if (bad) return ok({ kind: "refused", reason: bad.message });
      const found = data.get(key(client, name));
      if (!found) return ok({ kind: "not-found" });
      return ok({ kind: "found", value: found });
    },
    async put(client: ClientId, name: string, value: Secret): Promise<Result<void, SecretStoreError>> {
      const bad = validateNameForLookup(storeName, client, name);
      if (bad) return err(bad);
      if (value.reveal().length === 0) {
        return err({
          kind: "invalid-value",
          store: storeName,
          client,
          name,
          message: `secret store '${storeName}' refused empty value for (${client}, ${name})`,
        });
      }
      data.set(key(client, name), value);
      return ok(undefined);
    },
    set(client: ClientId, name: string, value: Secret | string): void {
      if (!isValidSecretName(name)) {
        throw new Error(`Invalid secret name '${name}'`);
      }
      const s = typeof value === "string" ? Secret.of(value) : value;
      if (s.reveal().length === 0) {
        throw new Error("Secret value must not be empty");
      }
      data.set(key(client, name), s);
    },
    delete(client: ClientId, name: string): void {
      data.delete(key(client, name));
    },
    clear(): void {
      data.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// Cache decorator (TTL + LRU, never caches not-found or refused)
// ---------------------------------------------------------------------------

export interface CachePolicyOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  /** How long after the ttl the last value is still served while the store fails. 0 turns it off. */
  readonly staleIfErrorMs?: number;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_STALE_IF_ERROR_MS = 5 * 60 * 1000;
const MAX_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CACHE_MAX = 10_000;
const MAX_CACHE_MAX = 1_000_000;

interface CacheEntry {
  readonly client: ClientId;
  readonly name: string;
  readonly value: Secret;
  readonly expiresAtMs: number;
  readonly staleUntilMs: number;
}

interface Flight {
  readonly client: ClientId;
  readonly name: string;
  readonly answer: Promise<Result<SecretResult, SecretStoreError>>;
}

/**
 * Wraps a store with a bounded LRU cache. "Not found" is never cached, concurrent misses make one
 * call, and while the store fails the last value is served for `staleIfErrorMs`.
 */
export function cachedSecretStore(inner: SecretStore, opts: CachePolicyOptions = {}): SecretStore {
  const ttlMs = opts.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const maxEntries = opts.maxEntries ?? DEFAULT_CACHE_MAX;
  const staleMs = opts.staleIfErrorMs ?? DEFAULT_STALE_IF_ERROR_MS;
  if (!Number.isFinite(ttlMs) || ttlMs < 0 || ttlMs > MAX_CACHE_TTL_MS) {
    throw new RangeError("secret cache ttlMs must be between 0 and 24h");
  }
  if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_CACHE_MAX) {
    throw new RangeError("secret cache maxEntries must be between 1 and 1000000");
  }
  if (!Number.isFinite(staleMs) || staleMs < 0 || staleMs > MAX_CACHE_TTL_MS) {
    throw new RangeError("secret cache staleIfErrorMs must be between 0 and 24h");
  }
  if (ttlMs === 0) return inner;

  const clock = opts.clock ?? systemClock();
  const logger = opts.logger ?? noopLogger();
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Flight>();
  // Moved by every evict, so a lookup that began before it keeps its answer out of the cache.
  let epoch = 0;

  const canonical = (client: ClientId): ClientId => inner.canonical?.(client) ?? client;
  const makeKey = (client: ClientId, name: string): string => `${client}\0${name}`;

  const drop = (client: ClientId, name: string): void => {
    const stored = canonical(client);
    const same = (e: { readonly client: ClientId; readonly name: string }): boolean =>
      e.name === name && (e.client === client || e.client === stored);
    epoch++;
    for (const [k, e] of cache) if (same(e)) cache.delete(k);
    for (const [k, f] of inFlight) if (same(f)) inFlight.delete(k);
  };

  const ask = async (
    key: string,
    client: ClientId,
    name: string,
    old: CacheEntry | undefined,
  ): Promise<Result<SecretResult, SecretStoreError>> => {
    const started = epoch;
    const res = await inner.find(client, name);
    if (!res.ok) {
      const leftMs = old === undefined ? 0 : old.staleUntilMs - clock.monotonicMs();
      if (old === undefined || epoch !== started || leftMs <= 0) return res;
      logger.warn("secret store could not be read; serving the last value", {
        store: inner.name,
        client,
        name,
        reason: res.error.message,
        stale_for_ms: leftMs,
      });
      return ok({ kind: "found", value: old.value });
    }
    if (res.value.kind !== "found") {
      cache.delete(key);
      return res;
    }
    if (epoch !== started) return res;
    const now = clock.monotonicMs();
    const stored = canonical(client); // the store may have learned the alias from this answer
    cache.delete(key);
    cache.delete(makeKey(stored, name));
    cache.set(makeKey(stored, name), {
      client: stored,
      name,
      value: res.value.value,
      expiresAtMs: now + ttlMs,
      staleUntilMs: now + ttlMs + staleMs,
    });
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return res;
  };

  const store: SecretStore = {
    name: inner.name,
    ...(inner.writable !== undefined ? { writable: inner.writable } : {}),
    canonical,
    async find(client: ClientId, name: string): Promise<Result<SecretResult, SecretStoreError>> {
      const stored = canonical(client);
      const key = makeKey(stored, name);
      const now = clock.monotonicMs();
      const existing = cache.get(key);
      let old: CacheEntry | undefined;
      if (existing) {
        if (now < existing.expiresAtMs) {
          cache.delete(key);
          cache.set(key, existing);
          return ok({ kind: "found", value: existing.value });
        }
        if (now < existing.staleUntilMs) old = existing;
        else cache.delete(key);
      }
      const running = inFlight.get(key);
      if (running) return running.answer;
      const flight: Flight = { client: stored, name, answer: ask(key, client, name, old) };
      inFlight.set(key, flight);
      try {
        return await flight.answer;
      } finally {
        if (inFlight.get(key) === flight) inFlight.delete(key);
      }
    },
    evict(client: ClientId, name: string): void {
      drop(client, name);
      inner.evict?.(client, name);
    },
    evictAll(): void {
      epoch++;
      cache.clear();
      inFlight.clear();
      inner.evictAll?.();
    },
  };
  if (inner.put) {
    const innerPut = inner.put.bind(inner);
    return {
      ...store,
      async put(client: ClientId, name: string, value: Secret): Promise<Result<void, SecretStoreError>> {
        try {
          return await innerPut(client, name, value);
        } finally {
          drop(client, name);
          inner.evict?.(client, name);
        }
      },
    };
  }
  return store;
}

// ---------------------------------------------------------------------------
// SecretResolver
// ---------------------------------------------------------------------------

export interface SecretResolverOptions {
  readonly defaultStore?: string;
  readonly stores?: Readonly<Record<string, SecretStore>>;
}

export class SecretResolver {
  readonly #stores = new Map<string, SecretStore>();
  #defaultStore: string | undefined;

  constructor(opts: SecretResolverOptions = {}) {
    if (opts.stores) {
      for (const [name, store] of Object.entries(opts.stores)) {
        this.register(name, store);
      }
    }
    if (opts.defaultStore !== undefined) {
      if (!this.#stores.has(opts.defaultStore)) {
        throw new Error(`default secret store '${opts.defaultStore}' is not registered`);
      }
      this.#defaultStore = opts.defaultStore;
    } else if (this.#stores.size === 1) {
      this.#defaultStore = this.#stores.keys().next().value;
    }
  }

  register(name: string, store: SecretStore, opts?: { readonly asDefault?: boolean }): this {
    if (!STORE_NAME_RE.test(name)) {
      throw new Error(`invalid secret store name '${name}'`);
    }
    if (this.#stores.has(name)) {
      throw new Error(`secret store '${name}' is already registered`);
    }
    this.#stores.set(name, store);
    if (opts?.asDefault || (this.#defaultStore === undefined && this.#stores.size === 1)) {
      this.#defaultStore = name;
    }
    return this;
  }

  #selectStore(ref: ParsedSecretRef): Result<{ readonly name: string; readonly store: SecretStore }, SecretStoreError> {
    if (this.#stores.size === 0) {
      return err({
        kind: "no-stores",
        name: ref.name,
        message: "no secret stores are configured",
      });
    }
    const storeName = ref.store ?? this.#defaultStore;
    if (!storeName) {
      return err({
        kind: "unknown-store",
        name: ref.name,
        message: "multiple secret stores configured and no default store is set",
      });
    }
    const store = this.#stores.get(storeName);
    if (!store) {
      return err({
        kind: "unknown-store",
        store: storeName,
        name: ref.name,
        message: `unknown secret store '${storeName}'`,
      });
    }
    return ok({ name: storeName, store });
  }

  #normalizeRef(ref: ParsedSecretRef | string): Result<ParsedSecretRef, SecretStoreError> {
    if (typeof ref === "string") {
      const parsed = parseSecretRef(ref);
      if (!parsed.ok) {
        return err({ kind: "refused", message: parsed.error });
      }
      return ok(parsed.value);
    }
    return ok(ref);
  }

  async resolve(
    client: ClientId,
    ref: ParsedSecretRef | string,
  ): Promise<Result<SecretResult, SecretStoreError>> {
    const parsed = this.#normalizeRef(ref);
    if (!parsed.ok) return parsed;
    const selected = this.#selectStore(parsed.value);
    if (!selected.ok) return selected;
    return selected.value.store.find(client, parsed.value.name);
  }

  async require(
    client: ClientId,
    ref: ParsedSecretRef | string,
  ): Promise<Result<Secret, SecretStoreError>> {
    const parsed = this.#normalizeRef(ref);
    if (!parsed.ok) return parsed;
    const selected = this.#selectStore(parsed.value);
    if (!selected.ok) return selected;
    const res = await selected.value.store.find(client, parsed.value.name);
    if (!res.ok) return res;
    if (res.value.kind === "found") return ok(res.value.value);
    if (res.value.kind === "refused") {
      return err({
        kind: "refused",
        store: selected.value.name,
        client,
        name: parsed.value.name,
        message: `secret (${selected.value.name}, ${client}, ${parsed.value.name}) refused: ${res.value.reason}`,
      });
    }
    return err({
      kind: "not-found",
      store: selected.value.name,
      client,
      name: parsed.value.name,
      message: `secret (${selected.value.name}, ${client}, ${parsed.value.name}) not found`,
    });
  }

  writable(ref: ParsedSecretRef | string): boolean {
    const parsed = this.#normalizeRef(ref);
    if (!parsed.ok) return false;
    const selected = this.#selectStore(parsed.value);
    if (!selected.ok) return false;
    return selected.value.store.writable === true && typeof selected.value.store.put === "function";
  }

  async put(
    client: ClientId,
    ref: ParsedSecretRef | string,
    value: Secret,
  ): Promise<Result<void, SecretStoreError>> {
    const parsed = this.#normalizeRef(ref);
    if (!parsed.ok) return parsed;
    const selected = this.#selectStore(parsed.value);
    if (!selected.ok) return selected;
    if (!selected.value.store.writable || !selected.value.store.put) {
      return err({
        kind: "read-only",
        store: selected.value.name,
        client,
        name: parsed.value.name,
        message: `secret store '${selected.value.name}' is read-only`,
      });
    }
    if (value.reveal().length === 0) {
      return err({
        kind: "invalid-value",
        store: selected.value.name,
        client,
        name: parsed.value.name,
        message: `secret value for (${selected.value.name}, ${client}, ${parsed.value.name}) must not be empty`,
      });
    }
    return selected.value.store.put(client, parsed.value.name, value);
  }

  evict(client: ClientId, ref: ParsedSecretRef | string): void {
    const parsed = this.#normalizeRef(ref);
    if (!parsed.ok) return;
    const selected = this.#selectStore(parsed.value);
    if (!selected.ok) return;
    selected.value.store.evict?.(client, parsed.value.name);
  }

  evictAll(): void {
    for (const store of this.#stores.values()) {
      store.evictAll?.();
    }
  }
}
