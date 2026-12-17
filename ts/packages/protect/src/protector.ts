import {
  LockKey,
  NoopMetrics,
  Secret,
  err,
  formatRfc3339,
  noopLogger,
  ok,
  startupError,
  systemClock,
  type ClientId,
  type Clock,
  type Context,
  type CounterFamily,
  type Instant,
  type Logger,
  type Metrics,
  type Result,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import {
  SecretResolver,
  parseSecretRef,
  type ParsedSecretRef,
  type SecretStore,
  type SecretStoreError,
} from "@seroni/secrets";
import {
  NONCE_SIZE,
  decodeUtf8Strict,
  generateNonce,
  indexText,
  openBytes,
  parseSealed,
  sealBytes,
} from "./crypto.ts";
import {
  DEFAULT_KEY_NAME,
  MODULE_ID,
  addErasureWait,
  erasureFromOptionalAt,
  formatKeyRef,
  unknownErasure,
  type Erasure,
  type OpenOutcome,
  type ProtectError,
  type Provisioned,
} from "./errors.ts";
import type { ProtectedField } from "./field.ts";
import type { ProtectLock } from "./key-store.ts";
import { KeyRing, formatErasureMarker, parseSecret, truncateToSecond } from "./ring.ts";
import { ProtectedValue, isWellFormedText } from "./value.ts";

/** Default lock lease duration for key creation and destruction: 30 seconds (`docs/contracts/data-protection.md` §7). */
export const DEFAULT_LOCK_LEASE_MS = 30_000;

/** Default maximum lock wait duration for key creation and destruction: 10 seconds (`docs/contracts/data-protection.md` §7). */
export const DEFAULT_LOCK_WAIT_MS = 10_000;

const MIN_LOCK_LEASE_MS = 100;
const MAX_LOCK_LEASE_MS = 24 * 60 * 60 * 1000;
const MAX_LOCK_WAIT_MS = 24 * 60 * 60 * 1000;
const LOCK_NAME_RE = /^[A-Za-z0-9._:-]{1,200}$/;

const OP_SEAL = "seal";
const OP_OPEN = "open";
const OP_INDEX = "index";

export interface ProtectorOptions {
  /**
   * Secret resolver holding per-client data-key rings.
   * Either `resolver` or `keyStore` must be provided.
   */
  readonly resolver?: SecretResolver;
  /**
   * Convenience shorthand: wraps a single `SecretStore` (such as `memoryKeyStore` or
   * `postgresKeyStore`) into a `SecretResolver` automatically when `resolver` is not supplied.
   */
  readonly keyStore?: SecretStore;
  /** All protected fields declared by the application. Undeclared fields are refused. */
  readonly fields: readonly ProtectedField[];
  /**
   * Per-client secret reference holding the key ring (default `"data-key"` in the default
   * secret store).
   */
  readonly keyRef?: ParsedSecretRef | string;
  /**
   * Shared lock required whenever the target secret store is writable
   * (`docs/contracts/data-protection.md` §7). Structurally compatible with `@seroni/locks`'s
   * `LockStore`, `memoryProtectLock()`, and `postgresProtectLock(db)`.
   */
  readonly lock?: ProtectLock;
  /**
   * Set to `true` when supplying an in-memory lock; refused at startup when `appEnv` is provided
   * and is neither `"local"` nor `"test"`.
   */
  readonly isMemoryLock?: boolean;
  /** Application environment (`APP_ENV`), used to refuse memory locks outside `local`/`test`. */
  readonly appEnv?: string;
  /** Override lock lease duration in milliseconds (default 30_000). */
  readonly lockLeaseMs?: number;
  /** Override maximum lock wait duration in milliseconds (default 10_000). */
  readonly lockWaitMs?: number;
  /** Injected clock (default `systemClock()`). */
  readonly clock?: Clock;
  /** Metrics registry (default `new NoopMetrics()`). */
  readonly metrics?: Metrics;
  /** Structured logger (default `noopLogger()`). */
  readonly logger?: Logger;
}

type ClientKeys =
  | { readonly kind: "none" }
  | { readonly kind: "ring"; readonly ring: KeyRing }
  | { readonly kind: "erased"; readonly at: Instant | null }
  | { readonly kind: "broken" };

function unavailableError(client: string, reason: string): ProtectError {
  return {
    kind: "unavailable",
    code: "UNAVAILABLE",
    client,
    reason,
    message: `client '${client}' data key is unavailable: ${reason}`,
  };
}

function outcomeOf(error: ProtectError): string {
  switch (error.kind) {
    case "erased":
      return "erased";
    case "no-key":
      return "no_key";
    case "malformed":
      return "malformed";
    case "unavailable":
    case "invalid-argument":
    case "unknown-field":
    case "not-text":
    case "read-only":
      return "unavailable";
  }
}

function mapPutError(client: string, keyRefStr: string, storeErr: SecretStoreError): ProtectError {
  if (storeErr.kind === "read-only") {
    return {
      kind: "no-key",
      code: "NO_KEY",
      client,
      secret: keyRefStr,
      message: `NO_KEY: client '${client}' has no data key and secret store '${keyRefStr}' cannot create one`,
    };
  }
  return unavailableError(client, `the new key could not be stored: ${storeErr.message}`);
}

/**
 * Per-client field-level data protector sealing, opening, indexing, rotating, and cryptographically
 * erasing protected fields (`docs/contracts/data-protection.md`).
 *
 * Holds no private key cache: every operation resolves keys through `SecretResolver` (whose own
 * cache policy controls freshness and eviction).
 */
export class Protector {
  readonly #resolver: SecretResolver;
  readonly #keyRef: ParsedSecretRef;
  readonly #keyRefText: string;
  readonly #lock: ProtectLock | undefined;
  readonly #lockName: string;
  readonly #lockLeaseMs: number;
  readonly #lockWaitMs: number;
  readonly #writable: boolean;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #fields: ReadonlyMap<string, ProtectedField>;
  readonly #fieldOrder: readonly string[];
  readonly #ops: CounterFamily;

  /** @internal Use {@link createProtector} to validate configuration and construct a `Protector`. */
  constructor(internal: {
    readonly resolver: SecretResolver;
    readonly keyRef: ParsedSecretRef;
    readonly keyRefText: string;
    readonly lock: ProtectLock | undefined;
    readonly lockName: string;
    readonly lockLeaseMs: number;
    readonly lockWaitMs: number;
    readonly writable: boolean;
    readonly clock: Clock;
    readonly logger: Logger;
    readonly fields: ReadonlyMap<string, ProtectedField>;
    readonly fieldOrder: readonly string[];
    readonly ops: CounterFamily;
  }) {
    this.#resolver = internal.resolver;
    this.#keyRef = internal.keyRef;
    this.#keyRefText = internal.keyRefText;
    this.#lock = internal.lock;
    this.#lockName = internal.lockName;
    this.#lockLeaseMs = internal.lockLeaseMs;
    this.#lockWaitMs = internal.lockWaitMs;
    this.#writable = internal.writable;
    this.#clock = internal.clock;
    this.#logger = internal.logger;
    this.#fields = internal.fields;
    this.#fieldOrder = internal.fieldOrder;
    this.#ops = internal.ops;
  }

  /** Configured per-client secret reference in canonical `name` or `store:name` form. */
  get keyRef(): string {
    return this.#keyRefText;
  }

  /** Declared field labels in registration order. */
  get declaredFields(): readonly string[] {
    return this.#fieldOrder;
  }

  /** Whether the configured secret store supports writing new keys and erasure markers. */
  get writable(): boolean {
    return this.#writable;
  }

  /**
   * Encrypts `value` for `(ctx.client, field)` and returns the sealed wire text
   * `fwp1.<kid>.<data>`.
   *
   * On a client's first write with a writable secret store, creates a new client key under the
   * shared lock before sealing.
   */
  async seal(
    ctx: Context,
    field: ProtectedField,
    value: ProtectedValue,
  ): Promise<Result<string, ProtectError>> {
    const fieldErr = this.#checkField(field);
    if (fieldErr !== null) return err(fieldErr);
    const textErr = this.#checkText(field, value.reveal());
    if (textErr !== null) return err(textErr);

    const res = await this.#sealImpl(ctx.client, field, value, null);
    this.#countResult(OP_SEAL, res);
    return res;
  }

  /**
   * Conformance test hook: seals with an explicit 12-byte nonce instead of drawing random bytes.
   *
   * Not for production application code; applications must always call {@link seal}.
   * @internal
   */
  async sealWithNonceForConformance(
    ctx: Context,
    field: ProtectedField,
    value: ProtectedValue,
    nonce: Uint8Array,
  ): Promise<Result<string, ProtectError>> {
    const fieldErr = this.#checkField(field);
    if (fieldErr !== null) return err(fieldErr);
    const textErr = this.#checkText(field, value.reveal());
    if (textErr !== null) return err(textErr);
    if (nonce.byteLength !== NONCE_SIZE) {
      return err({
        kind: "invalid-argument",
        code: "INVALID_ARGUMENT",
        message: `nonce must be ${NONCE_SIZE} bytes, got ${nonce.byteLength}`,
      });
    }

    const res = await this.#sealImpl(ctx.client, field, value, nonce);
    this.#countResult(OP_SEAL, res);
    return res;
  }

  /**
   * Decrypts a sealed text for `(ctx.client, field)`.
   *
   * Returns `{ kind: "opened", value }` or `{ kind: "erased", erasure }` (an expected outcome,
   * not an error). Never creates a key. Validates wire format before contacting the secret store.
   */
  async open(
    ctx: Context,
    field: ProtectedField,
    sealed: string,
  ): Promise<Result<OpenOutcome, ProtectError>> {
    const fieldErr = this.#checkField(field);
    if (fieldErr !== null) return err(fieldErr);

    const res = await this.#openImpl(ctx.client, field, sealed);
    if (res.ok) {
      this.#count(OP_OPEN, res.value.kind === "opened" ? "ok" : "erased");
    } else {
      this.#count(OP_OPEN, outcomeOf(res.error));
    }
    return res;
  }

  /**
   * Computes the blind equality index value `<kid>.<hmac>` for storing alongside a sealed text,
   * using the field's normalisation function and the client's current key.
   *
   * Like {@link seal}, this is a write operation and auto-provisions the client's key on first
   * write when the secret store is writable.
   */
  async index(
    ctx: Context,
    field: ProtectedField,
    value: ProtectedValue,
  ): Promise<Result<string, ProtectError>> {
    const fieldErr = this.#checkField(field);
    if (fieldErr !== null) return err(fieldErr);
    const raw = value.reveal();
    const rawErr = this.#checkText(field, raw);
    if (rawErr !== null) return err(rawErr);
    const normalised = field.normalise(raw);
    const normErr = this.#checkText(field, normalised);
    if (normErr !== null) return err(normErr);

    const client = ctx.client;
    const keysRes = await this.#writeKeys(client);
    let res: Result<string, ProtectError>;
    if (!keysRes.ok) {
      res = keysRes;
    } else {
      const current = keysRes.value.ring._current();
      if (!current) {
        res = err(unavailableError(client, "the key ring is empty"));
      } else {
        res = ok(indexText(current, field.label, normalised));
      }
    }
    this.#countResult(OP_INDEX, res);
    return res;
  }

  /**
   * Computes blind equality index values across every key in the client's key ring (current key
   * first) so equality queries keep matching during key rotation.
   *
   * Returns an empty array when the client has no key or was erased; never creates a key.
   */
  async searchValues(
    ctx: Context,
    field: ProtectedField,
    value: ProtectedValue,
  ): Promise<Result<readonly string[], ProtectError>> {
    const fieldErr = this.#checkField(field);
    if (fieldErr !== null) return err(fieldErr);
    const raw = value.reveal();
    const rawErr = this.#checkText(field, raw);
    if (rawErr !== null) return err(rawErr);
    const normalised = field.normalise(raw);
    const normErr = this.#checkText(field, normalised);
    if (normErr !== null) return err(normErr);

    const client = ctx.client;
    const ringRes = await this.#readKeys(client);
    if (!ringRes.ok) {
      this.#count(OP_INDEX, outcomeOf(ringRes.error));
      return ringRes;
    }
    const ring = ringRes.value;
    if (ring === null) {
      this.#count(OP_INDEX, "erased");
      return ok([]);
    }
    const out = ring._entries().map((entry) => indexText(entry, field.label, normalised));
    this.#count(OP_INDEX, "ok");
    return ok(out);
  }

  /**
   * Ensures the client of `ctx` has a data key (optional: the first `seal` or `index` also
   * provisions automatically).
   */
  async provision(ctx: Context): Promise<Result<Provisioned, ProtectError>> {
    const res = await this.#writeKeys(ctx.client);
    if (!res.ok) return res;
    return ok({
      keyId: res.value.ring.currentKid,
      created: res.value.created,
    });
  }

  /**
   * Destroys the client's data key by replacing its secret with the erasure marker
   * `erased:<instant>` under the client lock and evicting the local cache entry.
   *
   * Idempotent: if the client was already destroyed with a recorded instant, leaves the store
   * untouched and returns that earlier instant with `already: true`.
   */
  async destroy(
    ctx: Context,
    opts?: { readonly completeAfter?: Instant },
  ): Promise<Result<Erasure, ProtectError>> {
    const client = ctx.client;
    if (!this.#writable || !this.#lock) {
      return err({
        kind: "read-only",
        code: "READ_ONLY",
        client,
        secret: this.#keyRefText,
        message: `secret store '${this.#keyRefText}' for client '${client}' is read-only`,
      });
    }

    const lockKey = LockKey.client(client, this.#lockName);
    const locked = await this.#lock.withLock(
      lockKey,
      this.#lockLeaseMs,
      this.#lockWaitMs,
      async (_lease, lost): Promise<Result<Erasure, ProtectError>> => {
        // Always decide on what the store holds, not what this process cached.
        this.#resolver.evict(client, this.#keyRef);
        const ksRes = await this.#keys(client);
        if (!ksRes.ok) return ksRes;
        const ks = ksRes.value;

        if (ks.kind === "erased" && ks.at !== null) {
          return ok(
            Object.freeze({
              at: ks.at,
              completeAfter: opts?.completeAfter ?? addErasureWait(ks.at),
              already: true,
            }),
          );
        }
        if (lost.aborted) {
          return err(unavailableError(client, "the key's lock was lost"));
        }

        const at = truncateToSecond(this.#clock.now());
        const doneAt = opts?.completeAfter ?? addErasureWait(at);
        const marker = Secret.of(formatErasureMarker(at));

        const putRes = await this.#resolver.put(client, this.#keyRef, marker);
        this.#resolver.evict(client, this.#keyRef);
        if (!putRes.ok) {
          return err(
            unavailableError(client, `the erasure marker could not be stored: ${putRes.error.message}`),
          );
        }

        const kids = ks.kind === "ring" ? ks.ring.kids : [];
        this.#logger.info("protect: destroyed the data key of a client", {
          client,
          kids,
          destroyed_at: formatRfc3339(at),
          complete_after: formatRfc3339(doneAt),
        });

        return ok(
          Object.freeze({
            at,
            completeAfter: doneAt,
            already: false,
          }),
        );
      },
    );

    if (!locked.ok) {
      return err(
        unavailableError(client, `the key's lock or secret store failed: ${locked.error.message}`),
      );
    }
    switch (locked.value.kind) {
      case "completed":
        return locked.value.value;
      case "not-acquired":
        return err(unavailableError(client, "another replica holds the key's lock"));
      case "lost":
        return err(unavailableError(client, "the key's lock was lost"));
    }
  }

  /**
   * Reports whether `sealed` was sealed under a non-current key that is still present in the
   * client's ring (meaning a rotation sweep can re-seal it).
   *
   * Returns `false` if already under the current key or if the key is retired, erased, or absent.
   */
  async needsReseal(ctx: Context, sealed: string): Promise<Result<boolean, ProtectError>> {
    const client = ctx.client;
    const parsed = parseSealed(sealed);
    if (parsed === null) {
      return err({
        kind: "malformed",
        code: "MALFORMED",
        client,
        field: "",
        reason: "the text is not fwp1.<kid>.<data>",
        message: `not a sealed text of client '${client}': the text is not fwp1.<kid>.<data>`,
      });
    }
    const ringRes = await this.#readKeys(client);
    if (!ringRes.ok) return ringRes;
    const ring = ringRes.value;
    if (ring === null) return ok(false);
    if (ring.currentKid === parsed.kid) return ok(false);
    return ok(ring.hasKid(parsed.kid));
  }

  /**
   * Re-seals `sealed` under the client's current key when it was encrypted under an older key
   * still present in the ring.
   *
   * Returns:
   * - `ok(newSealed)` when re-sealed under the current key.
   * - `ok(null)` when already sealed under the current key, or when the client/key is erased.
   */
  async reSeal(
    ctx: Context,
    field: ProtectedField,
    sealed: string,
  ): Promise<Result<string | null, ProtectError>> {
    const fieldErr = this.#checkField(field);
    if (fieldErr !== null) return err(fieldErr);

    const client = ctx.client;
    const parsed = parseSealed(sealed);
    if (parsed === null) {
      const e = this.#malformed(client, field, "the text is not fwp1.<kid>.<data>");
      this.#count(OP_OPEN, outcomeOf(e));
      return err(e);
    }

    const ringRes = await this.#readKeys(client);
    if (!ringRes.ok) return ringRes;
    const ring = ringRes.value;
    if (ring === null) return ok(null);

    const current = ring._current();
    if (!current || current.kid === parsed.kid) {
      return ok(null);
    }
    const oldKey = ring._byKid(parsed.kid);
    if (!oldKey) {
      return ok(null);
    }

    const plainBytes = openBytes(oldKey, client, field.label, parsed.data);
    if (plainBytes === null) {
      const e = this.#malformed(
        client,
        field,
        "the text does not open for this client and field under its key",
      );
      this.#count(OP_OPEN, outcomeOf(e));
      return err(e);
    }
    const plaintext = decodeUtf8Strict(plainBytes);
    if (plaintext === null) {
      const e = this.#malformed(client, field, "the opened value is not UTF-8");
      this.#count(OP_OPEN, outcomeOf(e));
      return err(e);
    }
    this.#count(OP_OPEN, "ok");

    const nonce = generateNonce();
    const reSealed = sealBytes(current, client, field.label, nonce, plainBytes);
    this.#count(OP_SEAL, "ok");
    return ok(reSealed);
  }

  #checkField(field: ProtectedField): ProtectError | null {
    const registered = this.#fields.get(field.label);
    if (registered !== field) {
      return {
        kind: "unknown-field",
        code: "UNKNOWN_FIELD",
        field: field.label,
        message: `unknown protected field '${field.label}': declare it on the protector before use`,
      };
    }
    return null;
  }

  #checkText(field: ProtectedField, text: string): ProtectError | null {
    if (!isWellFormedText(text)) {
      return {
        kind: "not-text",
        code: "NOT_TEXT",
        field: field.label,
        message: `protected value for field '${field.label}' is not valid UTF-8 text`,
      };
    }
    return null;
  }

  #count(op: string, outcome: string): void {
    this.#ops.labels(op, outcome).inc();
  }

  #countResult<T>(op: string, res: Result<T, ProtectError>): void {
    if (res.ok) {
      this.#count(op, "ok");
    } else {
      this.#count(op, outcomeOf(res.error));
    }
  }

  #malformed(client: string, field: ProtectedField, reason: string): ProtectError {
    this.#logger.error("protect: a stored text is not a sealed text of this field and client", {
      client,
      field: field.label,
      reason,
    });
    return {
      kind: "malformed",
      code: "MALFORMED",
      client,
      field: field.label,
      reason,
      message: `not a sealed text of client '${client}' and field '${field.label}': ${reason}`,
    };
  }

  async #keys(client: ClientId): Promise<Result<ClientKeys, ProtectError>> {
    const resolved = await this.#resolver.resolve(client, this.#keyRef);
    if (!resolved.ok) {
      return err(
        unavailableError(client, `the secret store could not be read: ${resolved.error.message}`),
      );
    }

    const secretResult = resolved.value;
    if (secretResult.kind === "not-found") {
      return ok({ kind: "none" });
    }
    if (secretResult.kind === "refused") {
      return err(
        unavailableError(
          client,
          `the secret store refused the key's secret (${secretResult.reason})`,
        ),
      );
    }

    const parsed = parseSecret(secretResult.value.reveal());
    if (!parsed.ok) {
      this.#logger.error(
        "protect: the secret of a client's data key is neither a key ring nor an erasure marker",
        {
          client,
          secret: this.#keyRefText,
          reason: parsed.error,
        },
      );
      return ok({ kind: "broken" });
    }

    if (parsed.value.kind === "erased") {
      return ok({ kind: "erased", at: parsed.value.at });
    }
    return ok({ kind: "ring", ring: parsed.value.ring });
  }

  async #readKeys(client: ClientId): Promise<Result<KeyRing | null, ProtectError>> {
    const ksRes = await this.#keys(client);
    if (!ksRes.ok) return ksRes;
    switch (ksRes.value.kind) {
      case "ring":
        return ok(ksRes.value.ring);
      case "none":
      case "erased":
        return ok(null);
      case "broken":
        return err(unavailableError(client, "the key ring cannot be read"));
    }
  }

  async #writeKeys(
    client: ClientId,
  ): Promise<Result<{ readonly ring: KeyRing; readonly created: boolean }, ProtectError>> {
    const ksRes = await this.#keys(client);
    if (!ksRes.ok) return ksRes;
    const ks = ksRes.value;
    if (ks.kind === "ring") {
      return ok({ ring: ks.ring, created: false });
    }
    if (ks.kind === "erased") {
      return err({
        kind: "erased",
        code: "ERASED",
        client,
        message: `ERASED: client '${client}' data key was destroyed`,
      });
    }
    if (ks.kind === "broken") {
      return err(unavailableError(client, "the key ring cannot be read"));
    }

    if (!this.#writable || !this.#lock) {
      return err({
        kind: "no-key",
        code: "NO_KEY",
        client,
        secret: this.#keyRefText,
        message: `NO_KEY: client '${client}' has no data key and secret store '${this.#keyRefText}' cannot create one`,
      });
    }
    return this.#provisionUnderLock(client);
  }

  async #provisionUnderLock(
    client: ClientId,
  ): Promise<Result<{ readonly ring: KeyRing; readonly created: boolean }, ProtectError>> {
    const lock = this.#lock;
    if (!lock) {
      return err({
        kind: "no-key",
        code: "NO_KEY",
        client,
        secret: this.#keyRefText,
        message: `NO_KEY: client '${client}' has no data key and secret store '${this.#keyRefText}' cannot create one`,
      });
    }

    const lockKey = LockKey.client(client, this.#lockName);
    const locked = await lock.withLock(
      lockKey,
      this.#lockLeaseMs,
      this.#lockWaitMs,
      async (
        _lease,
        lost,
      ): Promise<Result<{ readonly ring: KeyRing; readonly created: boolean }, ProtectError>> => {
        // Evict any cached entry and re-check live store inside the lock.
        this.#resolver.evict(client, this.#keyRef);
        const ksRes = await this.#keys(client);
        if (!ksRes.ok) return ksRes;
        const ks = ksRes.value;
        if (ks.kind === "ring") {
          return ok({ ring: ks.ring, created: false });
        }
        if (ks.kind === "erased") {
          return err({
            kind: "erased",
            code: "ERASED",
            client,
            message: `ERASED: client '${client}' data key was destroyed`,
          });
        }
        if (ks.kind === "broken") {
          return err(unavailableError(client, "the key ring cannot be read"));
        }

        const freshRing = KeyRing.generate();
        const freshKid = freshRing.currentKid;

        if (lost.aborted) {
          return err(unavailableError(client, "the key's lock was lost"));
        }

        const putRes = await this.#resolver.put(
          client,
          this.#keyRef,
          Secret.of(freshRing.encode()),
        );
        this.#resolver.evict(client, this.#keyRef);
        if (!putRes.ok) {
          return err(mapPutError(client, this.#keyRefText, putRes.error));
        }

        // The store has the last word: read back what the store now holds.
        const storedRes = await this.#keys(client);
        if (!storedRes.ok) return storedRes;
        if (storedRes.value.kind !== "ring") {
          return err(
            unavailableError(client, "the secret store does not hold the key it was given"),
          );
        }

        const storedRing = storedRes.value.ring;
        const created = storedRing.currentKid === freshKid;
        if (created) {
          this.#logger.info("protect: created the data key of a client", {
            client,
            kid: freshKid,
          });
        }
        return ok({ ring: storedRing, created });
      },
    );

    if (!locked.ok) {
      return err(
        unavailableError(client, `the key's lock or secret store failed: ${locked.error.message}`),
      );
    }
    switch (locked.value.kind) {
      case "completed":
        return locked.value.value;
      case "not-acquired":
        return err(unavailableError(client, "another replica holds the key's lock"));
      case "lost":
        return err(unavailableError(client, "the key's lock was lost"));
    }
  }

  async #sealImpl(
    client: ClientId,
    field: ProtectedField,
    value: ProtectedValue,
    explicitNonce: Uint8Array | null,
  ): Promise<Result<string, ProtectError>> {
    const keysRes = await this.#writeKeys(client);
    if (!keysRes.ok) return keysRes;
    const current = keysRes.value.ring._current();
    if (!current) {
      return err(unavailableError(client, "the key ring is empty"));
    }
    const nonce = explicitNonce ?? generateNonce();
    const plaintext = Buffer.from(value.reveal(), "utf8");
    return ok(sealBytes(current, client, field.label, nonce, plaintext));
  }

  async #openImpl(
    client: ClientId,
    field: ProtectedField,
    sealed: string,
  ): Promise<Result<OpenOutcome, ProtectError>> {
    // Wire format is validated BEFORE contacting the secret store (contract §4).
    const parsed = parseSealed(sealed);
    if (parsed === null) {
      return err(this.#malformed(client, field, "the text is not fwp1.<kid>.<data>"));
    }

    const ksRes = await this.#keys(client);
    if (!ksRes.ok) return ksRes;
    const ks = ksRes.value;

    if (ks.kind === "none") {
      return ok({ kind: "erased", erasure: unknownErasure() });
    }
    if (ks.kind === "erased") {
      return ok({ kind: "erased", erasure: erasureFromOptionalAt(ks.at) });
    }
    if (ks.kind === "broken") {
      return err(unavailableError(client, "the key ring cannot be read"));
    }

    const key = ks.ring._byKid(parsed.kid);
    if (!key) {
      return ok({ kind: "erased", erasure: unknownErasure() });
    }

    const plainBytes = openBytes(key, client, field.label, parsed.data);
    if (plainBytes === null) {
      return err(
        this.#malformed(
          client,
          field,
          "the text does not open for this client and field under its key",
        ),
      );
    }

    const plaintext = decodeUtf8Strict(plainBytes);
    if (plaintext === null) {
      return err(this.#malformed(client, field, "the opened value is not UTF-8"));
    }

    return ok({ kind: "opened", value: ProtectedValue.of(plaintext) });
  }
}

/**
 * Validates all fields, key reference, secret store, lock, and metrics configuration together,
 * returning a ready-to-use {@link Protector} or a {@link StartupError} listing every problem
 * (`docs/contracts/data-protection.md` §10).
 */
export function createProtector(opts: ProtectorOptions): Result<Protector, StartupError> {
  const problems: StartupProblem[] = [];

  // 1. Validate fields
  const fieldsMap = new Map<string, ProtectedField>();
  const fieldOrder: string[] = [];
  for (const field of opts.fields) {
    const labelProblem = field.labelProblem();
    if (labelProblem !== null) {
      problems.push({
        module: MODULE_ID,
        key: `field ${field.label}`,
        message: labelProblem,
      });
      continue;
    }
    if (fieldsMap.has(field.label)) {
      problems.push({
        module: MODULE_ID,
        key: `field ${field.label}`,
        message: `two protected fields have the label '${field.label}'`,
      });
      continue;
    }
    fieldsMap.set(field.label, field);
    fieldOrder.push(field.label);
  }

  // 2. Parse & validate keyRef
  let parsedRef: ParsedSecretRef | null = null;
  const rawKeyRef = opts.keyRef ?? DEFAULT_KEY_NAME;
  if (typeof rawKeyRef === "string") {
    const res = parseSecretRef(rawKeyRef);
    if (!res.ok) {
      problems.push({
        module: MODULE_ID,
        key: "secret",
        message: res.error,
      });
    } else {
      parsedRef = res.value;
    }
  } else {
    const recheck = parseSecretRef(formatKeyRef(rawKeyRef));
    if (!recheck.ok) {
      problems.push({
        module: MODULE_ID,
        key: "secret",
        message: recheck.error,
      });
    } else {
      parsedRef = recheck.value;
    }
  }

  const keyRefText = parsedRef !== null ? formatKeyRef(parsedRef) : String(rawKeyRef);
  const lockName = `fw-protect:${keyRefText}`;
  if (parsedRef !== null && !LOCK_NAME_RE.test(lockName)) {
    problems.push({
      module: MODULE_ID,
      key: `secret ${keyRefText}`,
      message:
        "the store and the name of the key's secret are too long together to name the key's lock",
    });
  }

  // 3. Resolve SecretResolver & check lock requirements
  let resolver = opts.resolver;
  if (!resolver && opts.keyStore) {
    resolver = new SecretResolver({
      stores: { [opts.keyStore.name]: opts.keyStore },
      defaultStore: opts.keyStore.name,
    });
  }

  let writable = false;
  if (!resolver) {
    problems.push({
      module: MODULE_ID,
      key: `secret ${keyRefText}`,
      message:
        "no secrets module: createProtector needs a SecretResolver or KeyStore that holds the clients' keys",
    });
  } else if (parsedRef !== null) {
    writable = resolver.writable(parsedRef);
    if (writable && !opts.lock) {
      problems.push({
        module: MODULE_ID,
        key: `secret ${keyRefText}`,
        message:
          "the secret store of the clients' keys can be written to, so a client's key is created on its first protected write, and that needs a lock every replica shares",
      });
    }
  }

  // 4. Refuse memory lock outside local/test when appEnv is given
  if (
    opts.appEnv !== undefined &&
    opts.isMemoryLock === true &&
    opts.appEnv !== "local" &&
    opts.appEnv !== "test"
  ) {
    problems.push({
      module: MODULE_ID,
      key: "protect.locks",
      message: `a memory lock store is for tests and local development: APP_ENV is '${opts.appEnv}', not local or test; provide a shared database or Redis lock`,
    });
  }

  if (
    opts.appEnv !== undefined &&
    opts.keyStore?.inMemory === true &&
    opts.appEnv !== "local" &&
    opts.appEnv !== "test"
  ) {
    problems.push({
      module: MODULE_ID,
      key: `secret ${keyRefText}`,
      message: `the memory secret store is for tests and local development: APP_ENV is '${opts.appEnv}', not local or test`,
    });
  }

  // 5. Validate lock lease & wait timings
  const lockLeaseMs = opts.lockLeaseMs ?? DEFAULT_LOCK_LEASE_MS;
  if (
    !Number.isFinite(lockLeaseMs) ||
    lockLeaseMs < MIN_LOCK_LEASE_MS ||
    lockLeaseMs > MAX_LOCK_LEASE_MS
  ) {
    problems.push({
      module: MODULE_ID,
      key: "protect.lockLeaseMs",
      message: `lockLeaseMs must be between ${MIN_LOCK_LEASE_MS} and ${MAX_LOCK_LEASE_MS}, got ${lockLeaseMs}`,
    });
  }

  const lockWaitMs = opts.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
  if (!Number.isFinite(lockWaitMs) || lockWaitMs < 0 || lockWaitMs > MAX_LOCK_WAIT_MS) {
    problems.push({
      module: MODULE_ID,
      key: "protect.lockWaitMs",
      message: `lockWaitMs must be between 0 and ${MAX_LOCK_WAIT_MS}, got ${lockWaitMs}`,
    });
  }

  // 6. Register metrics counter
  const metrics = opts.metrics ?? new NoopMetrics();
  let ops: CounterFamily | null = null;
  try {
    ops = metrics.counter(
      "fw_protect_operations_total",
      "Seals, opens and index values of protected fields, by operation and outcome.",
      "op",
      "outcome",
    );
  } catch (e: unknown) {
    problems.push({
      module: MODULE_ID,
      key: MODULE_ID,
      message: e instanceof Error ? e.message : String(e),
    });
  }

  if (problems.length > 0 || !resolver || !parsedRef || !ops) {
    return err(startupError(problems));
  }

  return ok(
    new Protector({
      resolver,
      keyRef: parsedRef,
      keyRefText,
      lock: opts.lock,
      lockName,
      lockLeaseMs,
      lockWaitMs,
      writable,
      clock: opts.clock ?? systemClock(),
      logger: opts.logger ?? noopLogger(),
      fields: fieldsMap,
      fieldOrder,
      ops,
    }),
  );
}
