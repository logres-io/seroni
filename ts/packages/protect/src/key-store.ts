import { createHash, randomBytes } from "node:crypto";
import {
  Secret,
  err,
  ok,
  systemClock,
  type ClientId,
  type Clock,
  type LockKey,
  type Result,
} from "@seroni/core";
import { withTransaction, type Db } from "@seroni/db";
import {
  isValidSecretName,
  type SecretResult,
  type SecretStore,
  type SecretStoreError,
} from "@seroni/secrets";
import { unwrapEnvelope, wrapEnvelope } from "./crypto.ts";
import { DEFAULT_KEY_NAME, type ProtectError } from "./errors.ts";
import { KEY_LENGTH, KeyRing, decodeBase64UrlStrict, parseSecret } from "./ring.ts";

// ---------------------------------------------------------------------------
// Lock interface (structurally compatible with @seroni/locks LockStore)
// ---------------------------------------------------------------------------

export interface ProtectLockLease {
  readonly key: LockKey;
  readonly owner: string;
  readonly fencingToken: bigint;
}

export type ProtectWithLock<T> =
  | { readonly kind: "completed"; readonly value: T }
  | { readonly kind: "not-acquired" }
  | { readonly kind: "lost"; readonly value?: T };

export type ProtectLockError = {
  readonly kind: "unavailable";
  readonly message: string;
};

/**
 * Distributed lock contract used by `Protector` to serialize concurrent first-write key creation
 * and key destruction (`docs/contracts/data-protection.md` §§7, 8).
 *
 * Structurally compatible with `@seroni/locks`'s `LockStore`.
 */
export interface ProtectLock {
  withLock<T>(
    key: LockKey,
    leaseMs: number,
    maxWaitMs: number,
    action: (lease: ProtectLockLease, lost: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<Result<ProtectWithLock<T>, ProtectLockError>>;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * In-process memory lock implementing {@link ProtectLock} for tests and local development.
 */
export function memoryProtectLock(clock: Clock = systemClock()): ProtectLock {
  const held = new Map<string, { owner: string; fencingToken: bigint; expiresAtMs: number }>();
  let fence = 0n;

  return {
    async withLock<T>(
      key: LockKey,
      leaseMs: number,
      maxWaitMs: number,
      action: (lease: ProtectLockLease, lost: AbortSignal) => Promise<T>,
      signal?: AbortSignal,
    ): Promise<Result<ProtectWithLock<T>, ProtectLockError>> {
      const deadlineMs = clock.monotonicMs() + maxWaitMs;
      const owner = randomBytes(16).toString("hex");
      let backoffMs = 5;
      let acquiredToken: bigint | null = null;

      while (true) {
        if (signal?.aborted) {
          return ok({ kind: "not-acquired" });
        }
        const now = clock.monotonicMs();
        const existing = held.get(key.stored);
        if (!existing || existing.expiresAtMs <= now) {
          fence += 1n;
          acquiredToken = fence;
          held.set(key.stored, {
            owner,
            fencingToken: acquiredToken,
            expiresAtMs: now + leaseMs,
          });
          break;
        }
        const remaining = deadlineMs - now;
        if (remaining <= 0) {
          return ok({ kind: "not-acquired" });
        }
        const waitMs = Math.min(backoffMs, remaining);
        const slept = await sleepAbortable(waitMs, signal);
        if (!slept) {
          return ok({ kind: "not-acquired" });
        }
        backoffMs = Math.min(100, backoffMs * 2);
      }

      const lease: ProtectLockLease = Object.freeze({
        key,
        owner,
        fencingToken: acquiredToken,
      });
      const lostController = new AbortController();

      try {
        const value = await action(lease, lostController.signal);
        return ok({ kind: "completed", value });
      } finally {
        const current = held.get(key.stored);
        if (current && current.owner === owner && current.fencingToken === acquiredToken) {
          held.delete(key.stored);
        }
      }
    },
  };
}

function advisoryLockKey64(storedKey: string): string {
  const digest = createHash("sha256").update(storedKey, "utf8").digest();
  const unsigned = digest.readBigUInt64BE(0);
  return BigInt.asIntN(64, unsigned).toString();
}

/**
 * Fleet-wide PostgreSQL lock implementing {@link ProtectLock} using PostgreSQL transactional
 * advisory locks (`pg_try_advisory_xact_lock`) pinned to a dedicated transaction connection.
 */
export function postgresProtectLock(db: Db, clock: Clock = systemClock()): ProtectLock {
  let localFence = 0n;

  return {
    async withLock<T>(
      key: LockKey,
      _leaseMs: number,
      maxWaitMs: number,
      action: (lease: ProtectLockLease, lost: AbortSignal) => Promise<T>,
      signal?: AbortSignal,
    ): Promise<Result<ProtectWithLock<T>, ProtectLockError>> {
      const lockId = advisoryLockKey64(key.stored);
      const owner = randomBytes(16).toString("hex");
      const deadlineMs = clock.monotonicMs() + maxWaitMs;
      let backoffMs = 10;

      while (true) {
        if (signal?.aborted) {
          return ok({ kind: "not-acquired" });
        }

        const txRes = await db._client.begin("read committed");
        if (!txRes.ok) {
          return err({
            kind: "unavailable",
            message: `postgres protect lock begin failed: ${txRes.error.message}`,
          });
        }
        const tx = txRes.value;

        const tryRes = await tx.query(
          "SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired",
          [lockId],
        );
        if (!tryRes.ok) {
          await tx.rollback();
          return err({
            kind: "unavailable",
            message: `postgres protect lock query failed: ${tryRes.error.message}`,
          });
        }

        const acquired = tryRes.value.rows[0]?.["acquired"] === true;
        if (acquired) {
          localFence += 1n;
          const lease: ProtectLockLease = Object.freeze({
            key,
            owner,
            fencingToken: localFence,
          });
          const lostController = new AbortController();
          try {
            const value = await action(lease, lostController.signal);
            await tx.commit();
            return ok({ kind: "completed", value });
          } catch (thrown: unknown) {
            await tx.rollback();
            throw thrown;
          }
        }

        await tx.rollback();

        const remaining = deadlineMs - clock.monotonicMs();
        if (remaining <= 0) {
          return ok({ kind: "not-acquired" });
        }
        const jittered = Math.max(1, Math.round(backoffMs * (0.5 + Math.random() * 0.5)));
        const waitMs = Math.min(jittered, remaining);
        const slept = await sleepAbortable(waitMs, signal);
        if (!slept) {
          return ok({ kind: "not-acquired" });
        }
        backoffMs = Math.min(250, backoffMs * 2);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Master key parsing for envelope encryption at rest
// ---------------------------------------------------------------------------

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

/**
 * Normalises a 32-byte master wrapping key (KEK) from raw bytes or a `Secret` (canonical
 * base64url or 64-char hex). Never echoes key material in error messages.
 */
export function normalizeMasterKey(input: Uint8Array | Secret): Result<Uint8Array, string> {
  if (input instanceof Uint8Array) {
    if (input.byteLength !== KEY_LENGTH) {
      return err(`masterKey must be ${KEY_LENGTH} bytes, got ${input.byteLength}`);
    }
    return ok(new Uint8Array(input));
  }
  const raw = input.reveal().trim();
  if (HEX_64_RE.test(raw)) {
    return ok(new Uint8Array(Buffer.from(raw, "hex")));
  }
  const decoded = decodeBase64UrlStrict(raw.replace(/=+$/, ""));
  if (decoded !== null && decoded.byteLength === KEY_LENGTH) {
    return ok(new Uint8Array(decoded));
  }
  return err("masterKey Secret must decode to 32 bytes (base64url or 64 hex characters)");
}

// ---------------------------------------------------------------------------
// KeyStore interface (extends @seroni/secrets SecretStore)
// ---------------------------------------------------------------------------

export interface KeyStoreOptions {
  /** Store name in `SecretResolver` (default `"memory"` or `"postgres"`). */
  readonly name?: string;
  /**
   * Optional 32-byte master key (KEK) used for AES-256-GCM envelope encryption of stored key
   * rings and erasure markers at rest (`fwpw1.<data>`).
   */
  readonly masterKey?: Uint8Array | Secret;
}

/**
 * Writable key store extending `@seroni/secrets`'s {@link SecretStore} with atomic
 * create-only-if-absent, key rotation, key retirement, and operator deletion.
 */
export interface KeyStore extends SecretStore {
  readonly writable: true;
  put(client: ClientId, name: string, value: Secret): Promise<Result<void, SecretStoreError>>;
  /**
   * Stores `value` only if no secret currently exists for `(client, name)`.
   * Implements contract §15 item 1 ("create only if absent").
   */
  putIfAbsent(
    client: ClientId,
    name: string,
    value: Secret,
  ): Promise<Result<{ readonly created: boolean }, SecretStoreError>>;
  /**
   * Prepends a newly generated 32-byte key to the client's existing ring (keeping old keys so
   * existing ciphertexts remain readable). Fails if the client has no key, was erased, holds a
   * malformed ring, or already has 16 keys.
   */
  rotateKey(
    client: ClientId,
    name?: string,
  ): Promise<Result<{ readonly keyId: string; readonly ring: KeyRing }, ProtectError>>;
  /**
   * Removes a retired `kid` from the client's key ring. Fails if the client has no key, was
   * erased, does not have `kid`, or if `kid` is the sole remaining key.
   */
  retireKey(client: ClientId, kid: string, name?: string): Promise<Result<KeyRing, ProtectError>>;
  /**
   * Deletes the secret (or erasure marker) for `(client, name)`. Used by an operator to onboard
   * a previously erased client again under a brand-new key (`docs/contracts/data-protection.md` §8).
   */
  delete(client: ClientId, name?: string): Promise<Result<boolean, SecretStoreError>>;
}

export interface MemoryKeyStore extends KeyStore {
  set(client: ClientId, name: string, value: Secret | string): void;
  clear(): void;
  /** Test helper: returns the raw stored payload (wrapped or unwrapped) for `(client, name)`. */
  rawEntry(client: ClientId, name: string): { readonly data: string; readonly wrapped: boolean } | undefined;
}

function resolveMasterKeyOrThrow(input: Uint8Array | Secret | undefined): Uint8Array | null {
  if (input === undefined) return null;
  const parsed = normalizeMasterKey(input);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  return parsed.value;
}

function validateStoreSecretName(
  store: string,
  client: ClientId,
  name: string,
): SecretStoreError | null {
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

function encodeStoredPayload(
  masterKey: Uint8Array | null,
  client: ClientId,
  name: string,
  plaintext: string,
): { readonly data: string; readonly wrapped: boolean } {
  if (masterKey !== null) {
    return { data: wrapEnvelope(masterKey, client, name, plaintext), wrapped: true };
  }
  return { data: plaintext, wrapped: false };
}

function decodeStoredPayload(
  storeName: string,
  masterKey: Uint8Array | null,
  client: ClientId,
  name: string,
  data: string,
  wrapped: boolean,
): Result<Secret, SecretStoreError> {
  if (!wrapped) {
    return ok(Secret.of(data));
  }
  if (masterKey === null) {
    return err({
      kind: "io",
      store: storeName,
      client,
      name,
      message: `secret store '${storeName}' cannot unwrap encrypted key for (${client}, ${name}): no masterKey configured`,
    });
  }
  const plain = unwrapEnvelope(masterKey, client, name, data);
  if (plain === null) {
    return err({
      kind: "io",
      store: storeName,
      client,
      name,
      message: `secret store '${storeName}' failed to unwrap encrypted key for (${client}, ${name})`,
    });
  }
  return ok(Secret.of(plain));
}

function parseRingForMutation(
  client: ClientId,
  secretName: string,
  raw: string,
): Result<KeyRing, ProtectError> {
  const parsed = parseSecret(raw);
  if (!parsed.ok) {
    return err({
      kind: "unavailable",
      code: "UNAVAILABLE",
      client,
      reason: "the key ring cannot be read",
      message: `client '${client}' data key is unavailable: the key ring cannot be read`,
    });
  }
  if (parsed.value.kind === "erased") {
    return err({
      kind: "erased",
      code: "ERASED",
      client,
      message: `ERASED: client '${client}' data key was destroyed`,
    });
  }
  void secretName;
  return ok(parsed.value.ring);
}

// ---------------------------------------------------------------------------
// Driver: memoryKeyStore
// ---------------------------------------------------------------------------

/**
 * In-memory writable {@link KeyStore} for unit tests and local development.
 * Supports optional AES-256-GCM envelope encryption via `opts.masterKey`.
 */
export function memoryKeyStore(opts: KeyStoreOptions = {}): MemoryKeyStore {
  const storeName = opts.name ?? "memory";
  const masterKey = resolveMasterKeyOrThrow(opts.masterKey);
  const rows = new Map<string, { readonly data: string; readonly wrapped: boolean }>();
  const makeKey = (client: ClientId, name: string): string => `${client}\0${name}`;

  const store: MemoryKeyStore = {
    name: storeName,
    writable: true,
    inMemory: true,

    async find(client: ClientId, name: string): Promise<Result<SecretResult, SecretStoreError>> {
      const bad = validateStoreSecretName(storeName, client, name);
      if (bad) return ok({ kind: "refused", reason: bad.message });
      const entry = rows.get(makeKey(client, name));
      if (!entry) return ok({ kind: "not-found" });
      const decoded = decodeStoredPayload(
        storeName,
        masterKey,
        client,
        name,
        entry.data,
        entry.wrapped,
      );
      if (!decoded.ok) return decoded;
      return ok({ kind: "found", value: decoded.value });
    },

    async put(client: ClientId, name: string, value: Secret): Promise<Result<void, SecretStoreError>> {
      const bad = validateStoreSecretName(storeName, client, name);
      if (bad) return err(bad);
      if (value.isEmpty()) {
        return err({
          kind: "invalid-value",
          store: storeName,
          client,
          name,
          message: `secret store '${storeName}' refused empty value for (${client}, ${name})`,
        });
      }
      rows.set(makeKey(client, name), encodeStoredPayload(masterKey, client, name, value.reveal()));
      return ok(undefined);
    },

    async putIfAbsent(
      client: ClientId,
      name: string,
      value: Secret,
    ): Promise<Result<{ readonly created: boolean }, SecretStoreError>> {
      const bad = validateStoreSecretName(storeName, client, name);
      if (bad) return err(bad);
      if (value.isEmpty()) {
        return err({
          kind: "invalid-value",
          store: storeName,
          client,
          name,
          message: `secret store '${storeName}' refused empty value for (${client}, ${name})`,
        });
      }
      const k = makeKey(client, name);
      if (rows.has(k)) {
        return ok({ created: false });
      }
      rows.set(k, encodeStoredPayload(masterKey, client, name, value.reveal()));
      return ok({ created: true });
    },

    async rotateKey(
      client: ClientId,
      name: string = DEFAULT_KEY_NAME,
    ): Promise<Result<{ readonly keyId: string; readonly ring: KeyRing }, ProtectError>> {
      const found = await store.find(client, name);
      if (!found.ok) {
        return err({
          kind: "unavailable",
          code: "UNAVAILABLE",
          client,
          reason: found.error.message,
          message: `client '${client}' data key is unavailable: ${found.error.message}`,
        });
      }
      if (found.value.kind === "not-found") {
        return err({
          kind: "no-key",
          code: "NO_KEY",
          client,
          secret: name,
          message: `NO_KEY: client '${client}' has no data key '${name}'`,
        });
      }
      if (found.value.kind === "refused") {
        return err({
          kind: "unavailable",
          code: "UNAVAILABLE",
          client,
          reason: found.value.reason,
          message: `client '${client}' data key is unavailable: ${found.value.reason}`,
        });
      }
      const ringRes = parseRingForMutation(client, name, found.value.value.reveal());
      if (!ringRes.ok) return ringRes;
      const rotated = ringRes.value.rotate();
      if (!rotated.ok) {
        return err({
          kind: "invalid-argument",
          code: "INVALID_ARGUMENT",
          message: rotated.error,
        });
      }
      const saved = await store.put(client, name, Secret.of(rotated.value.encode()));
      if (!saved.ok) {
        return err({
          kind: "unavailable",
          code: "UNAVAILABLE",
          client,
          reason: saved.error.message,
          message: `client '${client}' data key is unavailable: ${saved.error.message}`,
        });
      }
      return ok({ keyId: rotated.value.currentKid, ring: rotated.value });
    },

    async retireKey(
      client: ClientId,
      kid: string,
      name: string = DEFAULT_KEY_NAME,
    ): Promise<Result<KeyRing, ProtectError>> {
      const found = await store.find(client, name);
      if (!found.ok) {
        return err({
          kind: "unavailable",
          code: "UNAVAILABLE",
          client,
          reason: found.error.message,
          message: `client '${client}' data key is unavailable: ${found.error.message}`,
        });
      }
      if (found.value.kind === "not-found") {
        return err({
          kind: "no-key",
          code: "NO_KEY",
          client,
          secret: name,
          message: `NO_KEY: client '${client}' has no data key '${name}'`,
        });
      }
      if (found.value.kind === "refused") {
        return err({
          kind: "unavailable",
          code: "UNAVAILABLE",
          client,
          reason: found.value.reason,
          message: `client '${client}' data key is unavailable: ${found.value.reason}`,
        });
      }
      const ringRes = parseRingForMutation(client, name, found.value.value.reveal());
      if (!ringRes.ok) return ringRes;
      const retired = ringRes.value.retire(kid);
      if (!retired.ok) {
        return err({
          kind: "invalid-argument",
          code: "INVALID_ARGUMENT",
          message: retired.error,
        });
      }
      const saved = await store.put(client, name, Secret.of(retired.value.encode()));
      if (!saved.ok) {
        return err({
          kind: "unavailable",
          code: "UNAVAILABLE",
          client,
          reason: saved.error.message,
          message: `client '${client}' data key is unavailable: ${saved.error.message}`,
        });
      }
      return ok(retired.value);
    },

    async delete(
      client: ClientId,
      name: string = DEFAULT_KEY_NAME,
    ): Promise<Result<boolean, SecretStoreError>> {
      const bad = validateStoreSecretName(storeName, client, name);
      if (bad) return err(bad);
      return ok(rows.delete(makeKey(client, name)));
    },

    set(client: ClientId, name: string, value: Secret | string): void {
      if (!isValidSecretName(name)) {
        throw new Error(`Invalid secret name '${name}'`);
      }
      const s = typeof value === "string" ? Secret.of(value) : value;
      if (s.isEmpty()) {
        throw new Error("Secret value must not be empty");
      }
      rows.set(makeKey(client, name), encodeStoredPayload(masterKey, client, name, s.reveal()));
    },

    clear(): void {
      rows.clear();
    },

    rawEntry(client: ClientId, name: string): { readonly data: string; readonly wrapped: boolean } | undefined {
      return rows.get(makeKey(client, name));
    },
  };

  return store;
}

// ---------------------------------------------------------------------------
// Driver: postgresKeyStore
// ---------------------------------------------------------------------------

export interface PostgresKeyStore extends KeyStore {}

/**
 * PostgreSQL-backed {@link KeyStore} storing per-client key rings and erasure markers in
 * `fw_protect_keys` (created by `PROTECT_MIGRATION_SET`).
 *
 * When `opts.masterKey` is supplied, every stored key ring and marker is envelope-encrypted at rest
 * with AES-256-GCM + HKDF-SHA-256 bound to `(client_id, secret_name)` (`fwpw1.<data>`).
 */
export function postgresKeyStore(db: Db, opts: KeyStoreOptions = {}): PostgresKeyStore {
  const storeName = opts.name ?? "postgres";
  const masterKey = resolveMasterKeyOrThrow(opts.masterKey);

  return {
    name: storeName,
    writable: true,

    async find(client: ClientId, name: string): Promise<Result<SecretResult, SecretStoreError>> {
      const bad = validateStoreSecretName(storeName, client, name);
      if (bad) return ok({ kind: "refused", reason: bad.message });

      const res = await db.query(
        "SELECT secret_data, wrapped FROM fw_protect_keys WHERE client_id = $1 AND secret_name = $2",
        [client, name],
      );
      if (!res.ok) {
        return err({
          kind: "io",
          store: storeName,
          client,
          name,
          message: `postgres key store '${storeName}' read failed: ${res.error.message}`,
        });
      }
      const row = res.value.rows[0];
      if (!row) {
        return ok({ kind: "not-found" });
      }
      const secretData = String(row["secret_data"]);
      const wrapped = row["wrapped"] === true;
      const decoded = decodeStoredPayload(storeName, masterKey, client, name, secretData, wrapped);
      if (!decoded.ok) return decoded;
      return ok({ kind: "found", value: decoded.value });
    },

    async put(client: ClientId, name: string, value: Secret): Promise<Result<void, SecretStoreError>> {
      const bad = validateStoreSecretName(storeName, client, name);
      if (bad) return err(bad);
      if (value.isEmpty()) {
        return err({
          kind: "invalid-value",
          store: storeName,
          client,
          name,
          message: `secret store '${storeName}' refused empty value for (${client}, ${name})`,
        });
      }
      const encoded = encodeStoredPayload(masterKey, client, name, value.reveal());
      const res = await db.execute(
        `INSERT INTO fw_protect_keys (client_id, secret_name, secret_data, wrapped, created_at, updated_at)
         VALUES ($1, $2, $3, $4, NOW(), NOW())
         ON CONFLICT (client_id, secret_name)
         DO UPDATE SET secret_data = EXCLUDED.secret_data, wrapped = EXCLUDED.wrapped, updated_at = NOW()`,
        [client, name, encoded.data, encoded.wrapped],
      );
      if (!res.ok) {
        return err({
          kind: "io",
          store: storeName,
          client,
          name,
          message: `postgres key store '${storeName}' write failed: ${res.error.message}`,
        });
      }
      return ok(undefined);
    },

    async putIfAbsent(
      client: ClientId,
      name: string,
      value: Secret,
    ): Promise<Result<{ readonly created: boolean }, SecretStoreError>> {
      const bad = validateStoreSecretName(storeName, client, name);
      if (bad) return err(bad);
      if (value.isEmpty()) {
        return err({
          kind: "invalid-value",
          store: storeName,
          client,
          name,
          message: `secret store '${storeName}' refused empty value for (${client}, ${name})`,
        });
      }
      const encoded = encodeStoredPayload(masterKey, client, name, value.reveal());
      const res = await db.execute(
        `INSERT INTO fw_protect_keys (client_id, secret_name, secret_data, wrapped, created_at, updated_at)
         VALUES ($1, $2, $3, $4, NOW(), NOW())
         ON CONFLICT (client_id, secret_name) DO NOTHING`,
        [client, name, encoded.data, encoded.wrapped],
      );
      if (!res.ok) {
        return err({
          kind: "io",
          store: storeName,
          client,
          name,
          message: `postgres key store '${storeName}' create-if-absent failed: ${res.error.message}`,
        });
      }
      return ok({ created: res.value === 1 });
    },

    async rotateKey(
      client: ClientId,
      name: string = DEFAULT_KEY_NAME,
    ): Promise<Result<{ readonly keyId: string; readonly ring: KeyRing }, ProtectError>> {
      const bad = validateStoreSecretName(storeName, client, name);
      if (bad) {
        return err({
          kind: "unavailable",
          code: "UNAVAILABLE",
          client,
          reason: bad.message,
          message: `client '${client}' data key is unavailable: ${bad.message}`,
        });
      }
      return withTransaction(
        db,
        async (tx): Promise<Result<{ readonly keyId: string; readonly ring: KeyRing }, ProtectError>> => {
          const sel = await tx.query(
            "SELECT secret_data, wrapped FROM fw_protect_keys WHERE client_id = $1 AND secret_name = $2 FOR UPDATE",
            [client, name],
          );
          if (!sel.ok) {
            return err({
              kind: "unavailable",
              code: "UNAVAILABLE",
              client,
              reason: sel.error.message,
              message: `client '${client}' data key is unavailable: ${sel.error.message}`,
            });
          }
          const row = sel.value.rows[0];
          if (!row) {
            return err({
              kind: "no-key",
              code: "NO_KEY",
              client,
              secret: name,
              message: `NO_KEY: client '${client}' has no data key '${name}'`,
            });
          }
          const decoded = decodeStoredPayload(
            storeName,
            masterKey,
            client,
            name,
            String(row["secret_data"]),
            row["wrapped"] === true,
          );
          if (!decoded.ok) {
            return err({
              kind: "unavailable",
              code: "UNAVAILABLE",
              client,
              reason: decoded.error.message,
              message: `client '${client}' data key is unavailable: ${decoded.error.message}`,
            });
          }
          const ringRes = parseRingForMutation(client, name, decoded.value.reveal());
          if (!ringRes.ok) return ringRes;
          const rotated = ringRes.value.rotate();
          if (!rotated.ok) {
            return err({
              kind: "invalid-argument",
              code: "INVALID_ARGUMENT",
              message: rotated.error,
            });
          }
          const encoded = encodeStoredPayload(masterKey, client, name, rotated.value.encode());
          const upd = await tx.execute(
            `UPDATE fw_protect_keys
             SET secret_data = $3, wrapped = $4, updated_at = NOW()
             WHERE client_id = $1 AND secret_name = $2`,
            [client, name, encoded.data, encoded.wrapped],
          );
          if (!upd.ok) {
            return err({
              kind: "unavailable",
              code: "UNAVAILABLE",
              client,
              reason: upd.error.message,
              message: `client '${client}' data key is unavailable: ${upd.error.message}`,
            });
          }
          return ok({ keyId: rotated.value.currentKid, ring: rotated.value });
        },
        (dbErr): ProtectError => ({
          kind: "unavailable",
          code: "UNAVAILABLE",
          client,
          reason: dbErr.message,
          message: `client '${client}' data key is unavailable: ${dbErr.message}`,
        }),
      );
    },

    async retireKey(
      client: ClientId,
      kid: string,
      name: string = DEFAULT_KEY_NAME,
    ): Promise<Result<KeyRing, ProtectError>> {
      const bad = validateStoreSecretName(storeName, client, name);
      if (bad) {
        return err({
          kind: "unavailable",
          code: "UNAVAILABLE",
          client,
          reason: bad.message,
          message: `client '${client}' data key is unavailable: ${bad.message}`,
        });
      }
      return withTransaction(
        db,
        async (tx): Promise<Result<KeyRing, ProtectError>> => {
          const sel = await tx.query(
            "SELECT secret_data, wrapped FROM fw_protect_keys WHERE client_id = $1 AND secret_name = $2 FOR UPDATE",
            [client, name],
          );
          if (!sel.ok) {
            return err({
              kind: "unavailable",
              code: "UNAVAILABLE",
              client,
              reason: sel.error.message,
              message: `client '${client}' data key is unavailable: ${sel.error.message}`,
            });
          }
          const row = sel.value.rows[0];
          if (!row) {
            return err({
              kind: "no-key",
              code: "NO_KEY",
              client,
              secret: name,
              message: `NO_KEY: client '${client}' has no data key '${name}'`,
            });
          }
          const decoded = decodeStoredPayload(
            storeName,
            masterKey,
            client,
            name,
            String(row["secret_data"]),
            row["wrapped"] === true,
          );
          if (!decoded.ok) {
            return err({
              kind: "unavailable",
              code: "UNAVAILABLE",
              client,
              reason: decoded.error.message,
              message: `client '${client}' data key is unavailable: ${decoded.error.message}`,
            });
          }
          const ringRes = parseRingForMutation(client, name, decoded.value.reveal());
          if (!ringRes.ok) return ringRes;
          const retired = ringRes.value.retire(kid);
          if (!retired.ok) {
            return err({
              kind: "invalid-argument",
              code: "INVALID_ARGUMENT",
              message: retired.error,
            });
          }
          const encoded = encodeStoredPayload(masterKey, client, name, retired.value.encode());
          const upd = await tx.execute(
            `UPDATE fw_protect_keys
             SET secret_data = $3, wrapped = $4, updated_at = NOW()
             WHERE client_id = $1 AND secret_name = $2`,
            [client, name, encoded.data, encoded.wrapped],
          );
          if (!upd.ok) {
            return err({
              kind: "unavailable",
              code: "UNAVAILABLE",
              client,
              reason: upd.error.message,
              message: `client '${client}' data key is unavailable: ${upd.error.message}`,
            });
          }
          return ok(retired.value);
        },
        (dbErr): ProtectError => ({
          kind: "unavailable",
          code: "UNAVAILABLE",
          client,
          reason: dbErr.message,
          message: `client '${client}' data key is unavailable: ${dbErr.message}`,
        }),
      );
    },

    async delete(
      client: ClientId,
      name: string = DEFAULT_KEY_NAME,
    ): Promise<Result<boolean, SecretStoreError>> {
      const bad = validateStoreSecretName(storeName, client, name);
      if (bad) return err(bad);
      const res = await db.execute(
        "DELETE FROM fw_protect_keys WHERE client_id = $1 AND secret_name = $2",
        [client, name],
      );
      if (!res.ok) {
        return err({
          kind: "io",
          store: storeName,
          client,
          name,
          message: `postgres key store '${storeName}' delete failed: ${res.error.message}`,
        });
      }
      return ok(res.value > 0);
    },
  };
}
