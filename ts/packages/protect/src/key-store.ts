import { randomBytes } from "node:crypto";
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
import {
  isValidSecretName,
  type SecretResult,
  type SecretStore,
  type SecretStoreError,
} from "@seroni/secrets";
import { DEFAULT_KEY_NAME, type ProtectError } from "./errors.ts";
import { type KeyRing, parseSecret } from "./ring.ts";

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

// ---------------------------------------------------------------------------
// KeyStore interface (extends @seroni/secrets SecretStore)
// ---------------------------------------------------------------------------

export interface KeyStoreOptions {
  /** Store name in `SecretResolver` (default `"memory"`). */
  readonly name?: string;
}

/**
 * Writable key store extending `@seroni/secrets`'s {@link SecretStore} with key
 * rotation, key retirement, and operator deletion.
 */
export interface KeyStore extends SecretStore {
  readonly writable: true;
  put(client: ClientId, name: string, value: Secret): Promise<Result<void, SecretStoreError>>;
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
  /** Test helper: returns the stored payload for `(client, name)`. */
  rawEntry(client: ClientId, name: string): { readonly data: string } | undefined;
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
 */
export function memoryKeyStore(opts: KeyStoreOptions = {}): MemoryKeyStore {
  const storeName = opts.name ?? "memory";
  const rows = new Map<string, { readonly data: string }>();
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
      return ok({ kind: "found", value: Secret.of(entry.data) });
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
      rows.set(makeKey(client, name), { data: value.reveal() });
      return ok(undefined);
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
      rows.set(makeKey(client, name), { data: s.reveal() });
    },

    clear(): void {
      rows.clear();
    },

    rawEntry(client: ClientId, name: string): { readonly data: string } | undefined {
      return rows.get(makeKey(client, name));
    },
  };

  return store;
}
