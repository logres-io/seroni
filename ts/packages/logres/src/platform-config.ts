import {
  ClientId,
  PLATFORM_CLIENT_ID,
  Secret,
  err,
  noopLogger,
  ok,
  serviceError,
  systemClock,
  type Clock,
  type Context,
  type Logger,
  type Result,
  type ServiceError,
} from "@seroni/core";
import type { ServiceClient } from "@seroni/httpclient";
import type { SecretStore } from "@seroni/secrets";
import {
  PlatformClient,
  type DeletePlatformConfigPropertyInput,
  type PlatformConfigItem,
  type PlatformConfigValueType,
  type RevealPlatformConfigSecretInput,
  type RevealedPlatformSecret,
  type SetPlatformConfigPropertyInput,
} from "./platform.ts";
import {
  hasPermission,
  isValidPlatformConfigProperty,
  isValidPlatformConfigSection,
  platformError,
  type PlatformError,
} from "./platform-http.ts";

export const MAX_PLATFORM_CONFIG_VALUE_LENGTH = 65_536;
export const MAX_PLATFORM_CONFIG_DESCRIPTION_LENGTH = 500;
export const SECRET_MASK = "***";

const DEFAULT_CONFIG_CACHE_TTL_MS = 60_000;
const DEFAULT_CONFIG_STALE_IF_ERROR_MS = 5 * 60_000;

export interface PlatformConfigSnapshot {
  readonly application: string;
  readonly items: readonly PlatformConfigItem[];
  readonly loadedAtMs: number;
}

export type PlatformConfigClientSource =
  | { readonly platform: PlatformClient }
  | {
      readonly application: string;
      readonly httpClient: ServiceClient;
      readonly enabled?: boolean;
    };

export type PlatformConfigClientOptions = PlatformConfigClientSource & {
  /** Cache TTL in milliseconds for `list` / `getSnapshot` / `getPlain` (default 60s; `0` disables caching). */
  readonly cacheTtlMs?: number;
  /** Serve stale snapshot on transient platform errors for up to this many ms past TTL (default 5m; `0` disables). */
  readonly staleIfErrorMs?: number;
  /** Optional secret stores whose cached entries are evicted on `set` and `delete`. */
  readonly secretStores?: readonly SecretStore[];
  /** Optional callback invoked on `set` or `delete` so external caches can evict `(clientId, property)`. */
  readonly onSecretMutated?: (clientId: string | undefined, property: string) => void;
  readonly clock?: Clock;
  readonly logger?: Logger;
};

export interface ListPlatformConfigOptions {
  readonly section?: string;
  readonly clientId?: string;
  readonly bypassCache?: boolean | undefined;
}

export interface GetPlainConfigOptions {
  readonly clientId?: string;
  /** When `true` and no client-scoped property exists, falls back to the global property. Default `true`. */
  readonly fallbackToGlobal?: boolean;
  readonly bypassCache?: boolean | undefined;
}

function resolvePlatform(opts: PlatformConfigClientOptions): PlatformClient {
  if ("platform" in opts) return opts.platform;
  return new PlatformClient({
    application: opts.application,
    httpClient: opts.httpClient,
    enabled: opts.enabled ?? true,
    clock: opts.clock,
    logger: opts.logger,
  });
}

function validateSectionAndProperty(section: string, property: string): PlatformError | null {
  if (!isValidPlatformConfigSection(section)) {
    return platformError(
      "rejected",
      400,
      "INVALID_NAME",
      `section must match [a-z][a-z0-9-]{0,63}`,
      `invalid platform config section '${section}'`,
    );
  }
  if (!isValidPlatformConfigProperty(property)) {
    return platformError(
      "rejected",
      400,
      "INVALID_NAME",
      `property must match [a-z0-9]+(-[a-z0-9]+)* (max 100 characters)`,
      `invalid platform config property '${property}'`,
    );
  }
  return null;
}

function validateSetPayload(
  value: string,
  valueType: PlatformConfigValueType,
  description: string | undefined,
): PlatformError | null {
  if (value.trim().length === 0) {
    const code = valueType === "SECRET" ? "SECRET_VALUE_REQUIRED" : "VALIDATION";
    return platformError("rejected", 400, code, "value must not be blank", `${code}: value must not be blank`);
  }
  if (valueType === "SECRET" && value === SECRET_MASK) {
    return platformError(
      "rejected",
      400,
      "SECRET_VALUE_MASKED",
      "secret value cannot be the mask '***'",
      "SECRET_VALUE_MASKED: secret value cannot be '***'",
    );
  }
  if (Array.from(value).length > MAX_PLATFORM_CONFIG_VALUE_LENGTH) {
    return platformError(
      "rejected",
      400,
      "VALIDATION",
      `value must be at most ${MAX_PLATFORM_CONFIG_VALUE_LENGTH} characters`,
      `value exceeds ${MAX_PLATFORM_CONFIG_VALUE_LENGTH} characters`,
    );
  }
  if (description !== undefined && Array.from(description).length > MAX_PLATFORM_CONFIG_DESCRIPTION_LENGTH) {
    return platformError(
      "rejected",
      400,
      "VALIDATION",
      `description must be at most ${MAX_PLATFORM_CONFIG_DESCRIPTION_LENGTH} characters`,
      `description exceeds ${MAX_PLATFORM_CONFIG_DESCRIPTION_LENGTH} characters`,
    );
  }
  return null;
}

/**
 * Client for fetching, caching, and managing platform-managed application and per-client
 * configuration (`docs/contracts/platform-config.md`).
 */
export class PlatformConfigClient {
  readonly platform: PlatformClient;
  readonly #cacheTtlMs: number;
  readonly #staleIfErrorMs: number;
  readonly #secretStores: readonly SecretStore[];
  readonly #onSecretMutated: ((clientId: string | undefined, property: string) => void) | undefined;
  readonly #clock: Clock;
  readonly #logger: Logger;

  #cached: { readonly snapshot: PlatformConfigSnapshot; readonly expiresAtMs: number } | undefined;

  constructor(opts: PlatformConfigClientOptions) {
    this.platform = resolvePlatform(opts);
    this.#cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CONFIG_CACHE_TTL_MS;
    this.#staleIfErrorMs =
      this.#cacheTtlMs === 0 ? 0 : (opts.staleIfErrorMs ?? DEFAULT_CONFIG_STALE_IF_ERROR_MS);
    this.#secretStores = opts.secretStores ?? [];
    this.#onSecretMutated = opts.onSecretMutated;
    this.#clock = opts.clock ?? this.platform.clock ?? systemClock();
    this.#logger = opts.logger ?? this.platform.logger ?? noopLogger();
  }

  get application(): string {
    return this.platform.application;
  }

  /** Drops any cached configuration snapshot. */
  invalidate(): void {
    this.#cached = undefined;
  }

  /** Evicts `(clientId, property)` from all wired secret stores (or all entries if clientId is omitted). */
  evictSecretEverywhere(clientId: string | null | undefined, property: string): void {
    const trimmed = clientId ? clientId.trim() : "";
    if (trimmed.length === 0) {
      for (const store of this.#secretStores) {
        store.evictAll?.();
      }
      this.#onSecretMutated?.(undefined, property);
      return;
    }
    const parsed = ClientId.parse(trimmed);
    const canon = this.platform.canonicalClient(trimmed);
    const parsedCanon = ClientId.parse(canon);
    for (const store of this.#secretStores) {
      if (parsed.ok) store.evict?.(parsed.value, property);
      if (parsedCanon.ok && canon !== trimmed) store.evict?.(parsedCanon.value, property);
    }
    this.#onSecretMutated?.(trimmed, property);
  }

  /**
   * Loads the full application configuration snapshot (`GET /api/platform-config/{app}`),
   * using the bounded TTL cache (and stale-on-error fallback if configured).
   */
  async getSnapshot(opts?: {
    readonly bypassCache?: boolean | undefined;
  }): Promise<Result<PlatformConfigSnapshot, PlatformError>> {
    const now = this.#clock.monotonicMs();
    if (!opts?.bypassCache && this.#cacheTtlMs > 0 && this.#cached) {
      if (now < this.#cached.expiresAtMs) {
        return ok(this.#cached.snapshot);
      }
    }

    const res = await this.platform.listPlatformConfig();
    if (!res.ok) {
      if (
        !opts?.bypassCache &&
        this.#staleIfErrorMs > 0 &&
        this.#cached &&
        now < this.#cached.expiresAtMs + this.#staleIfErrorMs
      ) {
        this.#logger.warn("serving stale platform config snapshot after platform error", {
          application: this.application,
        });
        return ok(this.#cached.snapshot);
      }
      return res;
    }

    const snapshot: PlatformConfigSnapshot = {
      application: this.application,
      items: res.value,
      loadedAtMs: now,
    };
    if (this.#cacheTtlMs > 0) {
      this.#cached = {
        snapshot,
        expiresAtMs: now + this.#cacheTtlMs,
      };
    }
    return ok(snapshot);
  }

  /**
   * Lists platform configuration properties, optionally filtered by `section` and/or `clientId`.
   * Per `platform-config.md` §8 item 4, `clientId` filter matches only that client's rows
   * (normalized via learned canonical ids) and excludes global rows.
   */
  async list(
    opts: ListPlatformConfigOptions = {},
  ): Promise<Result<readonly PlatformConfigItem[], PlatformError>> {
    if (opts.section !== undefined && !isValidPlatformConfigSection(opts.section)) {
      return err(
        platformError(
          "rejected",
          400,
          "INVALID_NAME",
          "section must match [a-z][a-z0-9-]{0,63}",
          `invalid section '${opts.section}'`,
        ),
      );
    }

    const snapRes = await this.getSnapshot({ bypassCache: opts.bypassCache });
    if (!snapRes.ok) return snapRes;

    let items = snapRes.value.items;
    if (opts.section !== undefined) {
      items = items.filter((item) => item.section === opts.section);
    }
    if (opts.clientId !== undefined && opts.clientId.trim().length > 0) {
      const targetCanon = this.platform.canonicalClient(opts.clientId.trim());
      items = items.filter((item) => {
        if (!item.clientId) return false;
        const itemCanon = this.platform.canonicalClient(item.clientId);
        return (
          item.clientId === targetCanon ||
          itemCanon === targetCanon ||
          item.clientIdentifier === opts.clientId!.trim()
        );
      });
    }
    return ok(items);
  }

  /**
   * Reads a single `PLAIN` property value from the cached snapshot (global or per-client,
   * optionally falling back to global when no client override exists). Never returns `SECRET` values.
   */
  async getPlain(
    section: string,
    property: string,
    opts: GetPlainConfigOptions = {},
  ): Promise<Result<string | undefined, PlatformError>> {
    const bad = validateSectionAndProperty(section, property);
    if (bad) return err(bad);

    const snapRes = await this.getSnapshot({ bypassCache: opts.bypassCache });
    if (!snapRes.ok) return snapRes;

    const clientRef = opts.clientId ? opts.clientId.trim() : "";
    const targetCanon = clientRef.length > 0 ? this.platform.canonicalClient(clientRef) : "";
    let globalMatch: string | undefined;

    for (const item of snapRes.value.items) {
      if (item.section !== section || item.property !== property || item.valueType !== "PLAIN") {
        continue;
      }
      if (clientRef.length > 0) {
        if (
          item.clientId &&
          (item.clientId === targetCanon ||
            this.platform.canonicalClient(item.clientId) === targetCanon ||
            item.clientIdentifier === clientRef)
        ) {
          return ok(item.value);
        }
        if (!item.clientId) {
          globalMatch = item.value;
        }
      } else if (!item.clientId) {
        return ok(item.value);
      }
    }

    if (clientRef.length > 0 && (opts.fallbackToGlobal ?? true)) {
      return ok(globalMatch);
    }
    return ok(undefined);
  }

  /** Sets a PLAIN or SECRET platform config property, invalidating caches and evicting secret stores. */
  async set(input: SetPlatformConfigPropertyInput): Promise<Result<PlatformConfigItem, PlatformError>> {
    const badName = validateSectionAndProperty(input.section, input.property);
    if (badName) return err(badName);
    const badVal = validateSetPayload(input.value, input.valueType, input.description);
    if (badVal) return err(badVal);

    const res = await this.platform.setConfigProperty(input);
    this.invalidate();
    this.evictSecretEverywhere(input.clientId, input.property);
    return res;
  }

  /** Deletes a platform config property (idempotent), invalidating caches and evicting secret stores. */
  async delete(input: DeletePlatformConfigPropertyInput): Promise<Result<void, PlatformError>> {
    const badName = validateSectionAndProperty(input.section, input.property);
    if (badName) return err(badName);

    const res = await this.platform.deleteConfigProperty(input);
    this.invalidate();
    this.evictSecretEverywhere(input.clientId, input.property);
    return res;
  }

  /** Reveals a secret property's plaintext via `GET /api/config/{app}/{section}/{property}/secret`. */
  async reveal(
    input: RevealPlatformConfigSecretInput,
  ): Promise<Result<RevealedPlatformSecret, PlatformError>> {
    const badName = validateSectionAndProperty(input.section, input.property);
    if (badName) return err(badName);
    return this.platform.revealConfigSecret(input.section, input.property, input.clientId, {
      onBehalfOf: input.onBehalfOf,
    });
  }
}

/** Alias for `PlatformConfigClient` for ergonomic naming. */
export { PlatformConfigClient as PlatformConfig };

// ---------------------------------------------------------------------------
// Admin Section Helpers (`platform-config.md` §4 & §8 F1)
// ---------------------------------------------------------------------------

export interface PlatformConfigPermissions {
  readonly view: string;
  readonly manage: string;
  readonly reveal: string;
  readonly allClients: string;
}

/** Returns the four standard admin permissions for `platform-config` (`{app}:admin:platform-config:*`). */
export function platformConfigPermissions(application: string): PlatformConfigPermissions {
  return {
    view: `${application}:admin:platform-config:view`,
    manage: `${application}:admin:platform-config:manage`,
    reveal: `${application}:admin:platform-config:reveal`,
    allClients: `${application}:admin:platform-config:all-clients`,
  };
}

export interface PlatformConfigAdminCaller {
  readonly principalId?: string | undefined;
  readonly client?: string;
  readonly permissions: readonly string[];
}

export interface RevealedAdminConfigResponse {
  readonly item: {
    readonly section: string;
    readonly property: string;
    readonly clientId?: string;
    readonly value: string;
    readonly updatedAt?: string;
  };
  readonly secret: Secret;
  readonly headers: { readonly "Cache-Control": "no-store" };
}

export interface PlatformConfigAdminOptions {
  readonly config: PlatformConfigClient;
  readonly logger?: Logger;
}

function extractCaller(ctx: Context | PlatformConfigAdminCaller): PlatformConfigAdminCaller {
  if ("principal" in ctx && "client" in ctx && "application" in ctx) {
    const coreCtx = ctx as Context;
    return {
      principalId: coreCtx.principal?.id,
      client: coreCtx.client,
      permissions: coreCtx.principal?.permissions ?? [],
    };
  }
  return ctx as PlatformConfigAdminCaller;
}

function mapAdminPlatformError(
  pe: PlatformError,
  opts: { readonly isReveal?: boolean } = {},
): ServiceError {
  if (pe.kind === "disabled") {
    return serviceError(503, "PLATFORM_NOT_CONFIGURED", "platform integration is not configured");
  }
  if (opts.isReveal && pe.kind === "not_found") {
    return serviceError(404, "CONFIG_NOT_FOUND", "configuration property not found");
  }
  if (pe.kind === "rejected") {
    if (pe.code === "NOT_A_SECRET") {
      return serviceError(400, "NOT_A_SECRET", "the platform property is not a secret");
    }
    if (pe.code === "SECRET_VALUE_MASKED") {
      return serviceError(400, "SECRET_VALUE_MASKED", "secret value cannot be '***'");
    }
    if (pe.code === "SECRET_VALUE_REQUIRED") {
      return serviceError(400, "SECRET_VALUE_REQUIRED", "secret value is required");
    }
    if (pe.code === "INVALID_NAME") {
      return serviceError(400, "INVALID_NAME", pe.serverMessage || "invalid section or property name");
    }
    const status = pe.status >= 400 && pe.status < 500 ? pe.status : 400;
    return serviceError(status, pe.code || "VALIDATION", pe.serverMessage || pe.message);
  }
  if (pe.kind === "forbidden") {
    return serviceError(
      502,
      "PLATFORM_ERROR",
      "the platform refused the application's service account",
    );
  }
  return serviceError(502, "PLATFORM_ERROR", "the platform could not complete the request");
}

/**
 * Headless admin facade for the `platform-config` admin section (`platform-config.md` §4):
 * enforces permission gates (`view`, `manage`, `reveal`, `all-clients`), name validation
 * (`INVALID_NAME`), per-client confinement (`CLIENT_FORBIDDEN`), `X-On-Behalf-Of` forwarding,
 * INFO audit logging without secret values, secret masking, `Cache-Control: no-store` on reveal,
 * and cross-store secret eviction on writes.
 */
export class PlatformConfigAdmin {
  readonly permissions: PlatformConfigPermissions;
  readonly #config: PlatformConfigClient;
  readonly #logger: Logger;

  constructor(opts: PlatformConfigAdminOptions) {
    this.#config = opts.config;
    this.permissions = platformConfigPermissions(opts.config.application);
    this.#logger = opts.logger ?? opts.config.platform.logger ?? noopLogger();
  }

  #isOwnClient(callerClient: string | undefined, requestedClient: string): boolean {
    if (!callerClient || callerClient === PLATFORM_CLIENT_ID) {
      return false;
    }
    if (requestedClient === callerClient) return true;
    const callerCanon = this.#config.platform.canonicalClient(callerClient);
    const reqCanon = this.#config.platform.canonicalClient(requestedClient);
    return reqCanon === callerCanon || requestedClient === callerCanon || callerClient === reqCanon;
  }

  #checkClientConfinement(
    caller: PlatformConfigAdminCaller,
    requestedClientId: string | null | undefined,
  ): ServiceError | null {
    const req = requestedClientId ? requestedClientId.trim() : "";
    if (req.length === 0) return null;
    if (hasPermission(caller.permissions, this.permissions.allClients)) {
      return null;
    }
    if (this.#isOwnClient(caller.client, req)) {
      return null;
    }
    return serviceError(
      403,
      "CLIENT_FORBIDDEN",
      "you may only act on global values and your own client's values",
    );
  }

  /** `listAdminPlatformConfig` (`GET /api/admin/platform-config`) */
  async list(
    ctx: Context | PlatformConfigAdminCaller,
    filter?: { readonly section?: string; readonly clientId?: string },
  ): Promise<Result<{ readonly items: readonly PlatformConfigItem[] }, ServiceError>> {
    const caller = extractCaller(ctx);
    if (!hasPermission(caller.permissions, this.permissions.view)) {
      return err(serviceError(403, "FORBIDDEN", "missing permission to view platform config"));
    }
    if (filter?.section !== undefined && !isValidPlatformConfigSection(filter.section)) {
      return err(
        serviceError(400, "INVALID_NAME", "section must match [a-z][a-z0-9-]{0,63}"),
      );
    }

    const hasAllClients = hasPermission(caller.permissions, this.permissions.allClients);
    const reqClient = filter?.clientId ? filter.clientId.trim() : "";

    // Load full list from platform first so we learn all clientIdentifier <-> clientId pairs
    // before checking confinement / filtering (platform-config.md §4).
    if (!hasAllClients && reqClient.length > 0 && (!caller.client || caller.client === PLATFORM_CLIENT_ID)) {
      return err(
        serviceError(
          403,
          "CLIENT_FORBIDDEN",
          "you may only act on global values and your own client's values",
        ),
      );
    }

    const snapRes = await this.#config.getSnapshot({ bypassCache: true });
    if (!snapRes.ok) {
      return err(mapAdminPlatformError(snapRes.error));
    }

    if (!hasAllClients && reqClient.length > 0 && !this.#isOwnClient(caller.client, reqClient)) {
      return err(
        serviceError(
          403,
          "CLIENT_FORBIDDEN",
          "you may only act on global values and your own client's values",
        ),
      );
    }

    let items = snapRes.value.items;
    if (filter?.section !== undefined) {
      items = items.filter((item) => item.section === filter.section);
    }

    if (reqClient.length > 0) {
      const targetCanon = this.#config.platform.canonicalClient(reqClient);
      items = items.filter((item) => {
        if (!item.clientId) return false;
        const itemCanon = this.#config.platform.canonicalClient(item.clientId);
        return (
          item.clientId === targetCanon ||
          itemCanon === targetCanon ||
          item.clientIdentifier === reqClient
        );
      });
    } else if (!hasAllClients) {
      items = items.filter((item) => {
        if (!item.clientId) return true; // global rows visible
        return this.#isOwnClient(caller.client, item.clientId) ||
          (item.clientIdentifier !== undefined && this.#isOwnClient(caller.client, item.clientIdentifier));
      });
    }

    // Defence-in-depth: never leak a secret value in list responses
    const safeItems = items.map((item) =>
      item.valueType === "SECRET" ? { ...item, value: SECRET_MASK } : item,
    );
    return ok({ items: safeItems });
  }

  /** `setAdminPlatformConfig` (`PUT /api/admin/platform-config/{section}/{property}`) */
  async set(
    ctx: Context | PlatformConfigAdminCaller,
    input: {
      readonly section: string;
      readonly property: string;
      readonly clientId?: string | null;
      readonly value: string;
      readonly valueType: PlatformConfigValueType;
      readonly description?: string;
    },
  ): Promise<Result<PlatformConfigItem, ServiceError>> {
    const caller = extractCaller(ctx);
    if (!hasPermission(caller.permissions, this.permissions.manage)) {
      return err(serviceError(403, "FORBIDDEN", "missing permission to manage platform config"));
    }
    const badName = validateSectionAndProperty(input.section, input.property);
    if (badName) {
      return err(serviceError(400, "INVALID_NAME", badName.serverMessage));
    }
    const confined = this.#checkClientConfinement(caller, input.clientId);
    if (confined) return err(confined);

    const badVal = validateSetPayload(input.value, input.valueType, input.description);
    if (badVal) {
      return err(mapAdminPlatformError(badVal));
    }

    const res = await this.#config.set({
      section: input.section,
      property: input.property,
      clientId: input.clientId,
      value: input.value,
      valueType: input.valueType,
      description: input.description,
      onBehalfOf: caller.principalId,
    });
    if (!res.ok) {
      return err(mapAdminPlatformError(res.error));
    }

    this.#logger.info("admin platform config updated", {
      operation: "set",
      principal: caller.principalId ?? "unknown",
      section: input.section,
      property: input.property,
      client: res.value.clientId ?? "global",
      valueType: input.valueType,
    });

    return ok(
      res.value.valueType === "SECRET" ? { ...res.value, value: SECRET_MASK } : res.value,
    );
  }

  /** `deleteAdminPlatformConfig` (`DELETE /api/admin/platform-config/{section}/{property}`) */
  async delete(
    ctx: Context | PlatformConfigAdminCaller,
    input: {
      readonly section: string;
      readonly property: string;
      readonly clientId?: string | null;
    },
  ): Promise<Result<void, ServiceError>> {
    const caller = extractCaller(ctx);
    if (!hasPermission(caller.permissions, this.permissions.manage)) {
      return err(serviceError(403, "FORBIDDEN", "missing permission to manage platform config"));
    }
    const badName = validateSectionAndProperty(input.section, input.property);
    if (badName) {
      return err(serviceError(400, "INVALID_NAME", badName.serverMessage));
    }
    const confined = this.#checkClientConfinement(caller, input.clientId);
    if (confined) return err(confined);

    const res = await this.#config.delete({
      section: input.section,
      property: input.property,
      clientId: input.clientId,
      onBehalfOf: caller.principalId,
    });
    if (!res.ok) {
      return err(mapAdminPlatformError(res.error));
    }

    this.#logger.info("admin platform config deleted", {
      operation: "delete",
      principal: caller.principalId ?? "unknown",
      section: input.section,
      property: input.property,
      client: input.clientId?.trim() || "global",
    });

    return ok(undefined);
  }

  /** `revealAdminPlatformConfig` (`POST /api/admin/platform-config/{section}/{property}/reveal`) */
  async reveal(
    ctx: Context | PlatformConfigAdminCaller,
    input: {
      readonly section: string;
      readonly property: string;
      readonly clientId?: string | null;
    },
  ): Promise<Result<RevealedAdminConfigResponse, ServiceError>> {
    const caller = extractCaller(ctx);
    // reveal is strictly separate from manage (platform-config.md §4)
    if (!hasPermission(caller.permissions, this.permissions.reveal)) {
      return err(serviceError(403, "FORBIDDEN", "missing permission to reveal platform secrets"));
    }
    const badName = validateSectionAndProperty(input.section, input.property);
    if (badName) {
      return err(serviceError(400, "INVALID_NAME", badName.serverMessage));
    }
    const confined = this.#checkClientConfinement(caller, input.clientId);
    if (confined) return err(confined);

    const res = await this.#config.reveal({
      section: input.section,
      property: input.property,
      clientId: input.clientId,
      onBehalfOf: caller.principalId,
    });
    if (!res.ok) {
      return err(mapAdminPlatformError(res.error, { isReveal: true }));
    }

    // Audit log NEVER includes the secret value
    this.#logger.info("admin platform config secret revealed", {
      operation: "reveal",
      principal: caller.principalId ?? "unknown",
      section: res.value.section,
      property: res.value.property,
      client: res.value.clientId ?? "global",
    });

    return ok({
      item: {
        section: res.value.section,
        property: res.value.property,
        ...(res.value.clientId !== undefined ? { clientId: res.value.clientId } : {}),
        value: res.value.value.reveal(),
        ...(res.value.updatedAt !== undefined ? { updatedAt: res.value.updatedAt } : {}),
      },
      secret: res.value.value,
      headers: { "Cache-Control": "no-store" },
    });
  }
}
