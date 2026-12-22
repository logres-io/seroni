import {
  Secret,
  err,
  noopLogger,
  ok,
  parseRfc3339,
  systemClock,
  type CheckResult,
  type Clock,
  type HealthCheckFn,
  type Logger,
  type Result,
} from "@seroni/core";
import type { Db } from "@seroni/db";
import type { ClientResponse, RequestOptions, ServiceClient } from "@seroni/httpclient";
import type { ScheduledJobCompletionReporter } from "./receivers.ts";
import {
  ClientAliasCache,
  disabledPlatformError,
  interpretPlatformResponse,
  platformError,
  sanitizeOnBehalfOf,
  transportPlatformError,
  type PlatformError,
} from "./platform-http.ts";
import {
  SYNC_CATEGORIES,
  SYNC_CATEGORY_RESOURCES,
  buildSyncBody,
  checkClientManagedRoleConflicts,
  declaredCategoryCodes,
  explainResourceRefusal,
  findUnusedPermissions,
  validateDefinitionsCatalog,
  type ClientManagedGuardOptions,
  type DefinitionsCatalog,
  type SyncCategory,
  type SyncCategoryOutcome,
  type SyncMode,
  type SyncReport,
} from "./definitions.ts";

// Re-export definition types and helpers for backwards compatibility
export * from "./definitions.ts";

// ---------------------------------------------------------------------------
// Platform Config Wire Types (shared between PlatformClient, PlatformConfigClient, PlatformSecretStore)
// ---------------------------------------------------------------------------

export type PlatformConfigValueType = "PLAIN" | "SECRET";

export interface PlatformConfigItem {
  readonly section: string;
  readonly property: string;
  readonly clientId?: string;
  readonly clientIdentifier?: string;
  readonly valueType: PlatformConfigValueType;
  /** Always literal `"***"` for `SECRET` properties, regardless of what the platform sent. */
  readonly value: string;
  readonly description?: string;
  readonly updatedAt?: string;
}

export interface RevealedPlatformSecret {
  readonly section: string;
  readonly property: string;
  /** Stored client id (`clt_...`) even when requested by identifier; `undefined` for global scope. */
  readonly clientId?: string;
  readonly value: Secret;
  readonly updatedAt?: string;
}

export interface SetPlatformConfigPropertyInput {
  readonly section: string;
  readonly property: string;
  readonly clientId?: string | null | undefined;
  readonly value: string;
  readonly valueType: PlatformConfigValueType;
  readonly description?: string | undefined;
  readonly onBehalfOf?: string | null | undefined;
}

export interface DeletePlatformConfigPropertyInput {
  readonly section: string;
  readonly property: string;
  readonly clientId?: string | null | undefined;
  readonly onBehalfOf?: string | null | undefined;
}

export interface RevealPlatformConfigSecretInput {
  readonly section: string;
  readonly property: string;
  readonly clientId?: string | null | undefined;
  readonly onBehalfOf?: string | null | undefined;
}

// ---------------------------------------------------------------------------
// PlatformClient
// ---------------------------------------------------------------------------

export interface PlatformClientOptions {
  readonly application: string;
  readonly httpClient: ServiceClient;
  /** Whether platform integration is enabled (`logres.enabled`; default `true`). */
  readonly enabled?: boolean;
  readonly subscriptionTargetBaseUrl?: string | null;
  readonly receiversPath?: string;
  readonly receiversEnabled?: boolean;
  readonly clock?: Clock | undefined;
  readonly logger?: Logger | undefined;
}

export interface PlatformExchangeOptions {
  readonly pathParams?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string | readonly string[]>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly json?: unknown;
  readonly onBehalfOf?: string | null | undefined;
  readonly classifyRejected?: boolean;
  readonly expectJson?: boolean;
  readonly signal?: AbortSignal;
}

export interface PlatformSyncOptions extends ClientManagedGuardOptions {
  readonly mode?: SyncMode;
  readonly hasAnyScheduledJobHandler?: boolean;
  readonly forbidRoleWildcards?: boolean;
}

function asObject(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function readCount(obj: Record<string, unknown> | null, key: string): number {
  const v = obj?.[key];
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;
}

function readStringList(obj: Record<string, unknown> | null, key: string): string[] {
  const v = obj?.[key];
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    if (typeof item === "string") out.push(item);
  }
  return out;
}

function parsePlatformConfigRow(raw: unknown): PlatformConfigItem | null {
  const obj = asObject(raw);
  if (!obj) return null;
  const section = typeof obj["section"] === "string" ? obj["section"] : "";
  const property = typeof obj["property"] === "string" ? obj["property"] : "";
  if (section.length === 0 || property.length === 0) return null;

  // Per platform-config.md §8 item 3: any valueType other than "PLAIN" is treated as SECRET and masked to "***".
  const rawType = typeof obj["valueType"] === "string" ? obj["valueType"].toUpperCase() : "SECRET";
  const valueType: PlatformConfigValueType = rawType === "PLAIN" ? "PLAIN" : "SECRET";
  const value =
    valueType === "PLAIN"
      ? typeof obj["value"] === "string"
        ? obj["value"]
        : ""
      : "***";

  const clientId =
    typeof obj["clientId"] === "string" && obj["clientId"].length > 0
      ? obj["clientId"]
      : undefined;
  const clientIdentifier =
    typeof obj["clientIdentifier"] === "string" && obj["clientIdentifier"].length > 0
      ? obj["clientIdentifier"]
      : undefined;
  const description =
    typeof obj["description"] === "string" && obj["description"].length > 0
      ? obj["description"]
      : undefined;
  const updatedAt =
    typeof obj["updatedAt"] === "string" && obj["updatedAt"].length > 0
      ? obj["updatedAt"]
      : undefined;

  return {
    section,
    property,
    ...(clientId !== undefined ? { clientId } : {}),
    ...(clientIdentifier !== undefined ? { clientIdentifier } : {}),
    valueType,
    value,
    ...(description !== undefined ? { description } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export class PlatformClient implements ScheduledJobCompletionReporter {
  readonly application: string;
  readonly enabled: boolean;
  readonly #http: ServiceClient;
  readonly #subscriptionTargetBaseUrl: string | null;
  readonly #receiversPath: string;
  readonly #receiversEnabled: boolean;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #aliases = new ClientAliasCache();

  constructor(opts: PlatformClientOptions) {
    this.application = opts.application;
    this.enabled = opts.enabled ?? true;
    this.#http = opts.httpClient;
    this.#subscriptionTargetBaseUrl = opts.subscriptionTargetBaseUrl ?? null;
    this.#receiversPath = opts.receiversPath ?? "/fc";
    this.#receiversEnabled = opts.receiversEnabled ?? true;
    this.#clock = opts.clock ?? systemClock();
    this.#logger = opts.logger ?? noopLogger();
  }

  get baseUrl(): string {
    return this.#http.baseUrl;
  }

  get httpClient(): ServiceClient {
    return this.#http;
  }

  get clock(): Clock {
    return this.#clock;
  }

  get logger(): Logger {
    return this.#logger;
  }

  /**
   * Returns the stored platform client id (`clt_...`) previously observed for a client identifier
   * (e.g. `acme -> clt_0ACME`), or `client` itself if unknown.
   */
  canonicalClient(client: string): string {
    return this.#aliases.canonical(client);
  }

  /** Records a `requested/identifier -> stored clientId` alias for cache coalescing & confinement. */
  rememberClientAlias(requested: string | null | undefined, stored: string | null | undefined): void {
    this.#aliases.learn(requested, stored);
  }

  /**
   * Executes a raw request via the underlying `ServiceClient`, returning the raw `ClientResponse`
   * (useful for conditional GETs with `304 Not Modified` / `ETag` headers).
   */
  async sendRaw(
    method: string,
    pathTemplate: string,
    opts: PlatformExchangeOptions = {},
  ): Promise<Result<ClientResponse, PlatformError>> {
    if (!this.enabled) {
      return err(disabledPlatformError());
    }
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(opts.headers ?? {}),
    };
    const obo = sanitizeOnBehalfOf(opts.onBehalfOf);
    if (obo !== undefined) {
      headers["X-On-Behalf-Of"] = obo;
    }

    const reqOpts: RequestOptions = {
      headers,
      ...(opts.pathParams ? { pathParams: opts.pathParams } : {}),
      ...(opts.query ? { query: opts.query } : {}),
      ...(opts.json !== undefined ? { json: opts.json } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    };

    const res = await this.#http.request(method, pathTemplate, reqOpts);
    if (!res.ok) {
      return err(transportPlatformError(res.error.message));
    }
    return ok(res.value);
  }

  /**
   * Executes a JSON request against the platform API and classifies any non-2xx failure
   * into a structured `PlatformError` without leaking raw secrets or bodies.
   */
  async exchange(
    method: string,
    pathTemplate: string,
    opts: PlatformExchangeOptions = {},
  ): Promise<Result<unknown, PlatformError>> {
    const rawRes = await this.sendRaw(method, pathTemplate, opts);
    if (!rawRes.ok) return rawRes;
    return interpretPlatformResponse(rawRes.value, {
      classifyRejected: opts.classifyRejected ?? true,
      expectJson: opts.expectJson ?? true,
    });
  }

  // -------------------------------------------------------------------------
  // Scheduled job completion & log hooks
  // -------------------------------------------------------------------------

  async complete(
    instanceId: string,
    payload: { readonly status: "SUCCESS" | "FAILURE"; readonly result?: unknown },
  ): Promise<Result<void, string>> {
    if (!this.enabled) {
      return err(disabledPlatformError().message);
    }
    const res = await this.#http.post("/api/scheduled-jobs/instances/{id}/complete", {
      pathParams: { id: instanceId },
      json: payload,
    });
    if (!res.ok) return err(res.error.message);
    if (res.value.status >= 200 && res.value.status < 300) {
      return ok(undefined);
    }
    return err(`platform completion returned HTTP ${res.value.status}`);
  }

  async logJobInstance(
    instanceId: string,
    level: string,
    message: string,
  ): Promise<Result<void, PlatformError>> {
    const cut = message.length > 10_000 ? message.slice(0, 10_000) : message;
    const res = await this.exchange("POST", "/api/scheduled-jobs/instances/{id}/log", {
      pathParams: { id: instanceId },
      json: { level, message: cut },
      classifyRejected: false,
    });
    if (!res.ok) return res;
    return ok(undefined);
  }

  // -------------------------------------------------------------------------
  // Platform Config Endpoints (platform-config.md §2)
  // -------------------------------------------------------------------------

  /**
   * `GET /api/platform-config/{app}`: lists all configuration properties for this application.
   * Always masks SECRET values to `"***"` and learns `clientIdentifier -> clientId` aliases.
   */
  async listPlatformConfig(): Promise<Result<readonly PlatformConfigItem[], PlatformError>> {
    const res = await this.exchange("GET", "/api/platform-config/{app}", {
      pathParams: { app: this.application },
    });
    if (!res.ok) return res;

    let rawList: unknown[];
    if (Array.isArray(res.value)) {
      rawList = res.value;
    } else {
      const obj = asObject(res.value);
      const items = obj?.["items"] ?? obj?.["configs"] ?? obj?.["properties"];
      if (!Array.isArray(items)) {
        return err(
          platformError(
            "other",
            200,
            "",
            "",
            "the platform's answer to list platform config could not be read",
          ),
        );
      }
      rawList = items;
    }

    const out: PlatformConfigItem[] = [];
    for (const entry of rawList) {
      const parsed = parsePlatformConfigRow(entry);
      if (parsed) {
        if (parsed.clientIdentifier && parsed.clientId) {
          this.rememberClientAlias(parsed.clientIdentifier, parsed.clientId);
        }
        out.push(parsed);
      }
    }
    return ok(out);
  }

  /**
   * `PUT /api/config/{app}/{section}/{property}?clientId=`: sets a PLAIN or SECRET property.
   * Never echoes a secret's plaintext in the returned `PlatformConfigItem` (always `"***"`).
   */
  async setConfigProperty(
    input: SetPlatformConfigPropertyInput,
  ): Promise<Result<PlatformConfigItem, PlatformError>> {
    const clientRef = input.clientId ? input.clientId.trim() : "";
    const query: Record<string, string> = {};
    if (clientRef.length > 0) {
      query["clientId"] = clientRef;
    }
    const body: Record<string, unknown> = {
      value: input.value,
      valueType: input.valueType,
    };
    if (input.description !== undefined && input.description.length > 0) {
      body["description"] = input.description;
    }

    const res = await this.exchange("PUT", "/api/config/{app}/{section}/{property}", {
      pathParams: {
        app: this.application,
        section: input.section,
        property: input.property,
      },
      query,
      json: body,
      onBehalfOf: input.onBehalfOf,
    });
    if (!res.ok) return res;

    const obj = asObject(res.value);
    const storedClientId =
      typeof obj?.["clientId"] === "string" && obj["clientId"].length > 0
        ? obj["clientId"]
        : clientRef.length > 0
          ? clientRef
          : undefined;
    if (clientRef.length > 0 && storedClientId !== undefined) {
      this.rememberClientAlias(clientRef, storedClientId);
    }

    const updatedAt =
      typeof obj?.["updatedAt"] === "string" && obj["updatedAt"].length > 0
        ? obj["updatedAt"]
        : undefined;
    const description =
      input.description !== undefined && input.description.length > 0
        ? input.description
        : typeof obj?.["description"] === "string" && obj["description"].length > 0
          ? obj["description"]
          : undefined;

    // Per platform-config.md §8 item 3: answer is built from requested valueType and SECRET is always "***".
    return ok({
      section: input.section,
      property: input.property,
      ...(storedClientId !== undefined ? { clientId: storedClientId } : {}),
      valueType: input.valueType,
      value: input.valueType === "SECRET" ? "***" : input.value,
      ...(description !== undefined ? { description } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    });
  }

  /**
   * `DELETE /api/config/{app}/{section}/{property}?clientId=`: idempotent property deletion.
   */
  async deleteConfigProperty(
    input: DeletePlatformConfigPropertyInput,
  ): Promise<Result<void, PlatformError>> {
    const clientRef = input.clientId ? input.clientId.trim() : "";
    const query: Record<string, string> = {};
    if (clientRef.length > 0) {
      query["clientId"] = clientRef;
    }

    const res = await this.exchange("DELETE", "/api/config/{app}/{section}/{property}", {
      pathParams: {
        app: this.application,
        section: input.section,
        property: input.property,
      },
      query,
      onBehalfOf: input.onBehalfOf,
    });
    if (!res.ok) {
      // Idempotent delete: 404 Config_NOT_FOUND is treated as success
      if (res.error.kind === "not_found" && res.error.code === "Config_NOT_FOUND") {
        return ok(undefined);
      }
      return res;
    }
    return ok(undefined);
  }

  /**
   * `GET /api/config/{app}/{section}/{property}/secret?clientId=`: reveals a secret property's plaintext.
   * Wraps the value in `Secret` and learns `clientId` aliases; never quotes the body in any error.
   */
  async revealConfigSecret(
    section: string,
    property: string,
    clientId?: string | null,
    opts?: { readonly onBehalfOf?: string | null | undefined },
  ): Promise<Result<RevealedPlatformSecret, PlatformError>> {
    const clientRef = clientId ? clientId.trim() : "";
    const query: Record<string, string> = {};
    if (clientRef.length > 0) {
      query["clientId"] = clientRef;
    }

    const res = await this.exchange("GET", "/api/config/{app}/{section}/{property}/secret", {
      pathParams: {
        app: this.application,
        section,
        property,
      },
      query,
      onBehalfOf: opts?.onBehalfOf,
    });
    if (!res.ok) return res;

    const obj = asObject(res.value);
    const rawVal = obj?.["value"];
    if (typeof rawVal !== "string") {
      // Never quote what we read in the error message
      return err(
        platformError(
          "other",
          200,
          "",
          "",
          "the platform's answer to the reveal could not be read",
        ),
      );
    }

    const storedClientId =
      typeof obj?.["clientId"] === "string" && obj["clientId"].length > 0
        ? obj["clientId"]
        : undefined;
    if (clientRef.length > 0 && storedClientId !== undefined) {
      this.rememberClientAlias(clientRef, storedClientId);
    }

    const resSection = typeof obj?.["section"] === "string" && obj["section"].length > 0 ? obj["section"] : section;
    const resProp = typeof obj?.["property"] === "string" && obj["property"].length > 0 ? obj["property"] : property;
    const updatedAt =
      typeof obj?.["updatedAt"] === "string" && obj["updatedAt"].length > 0
        ? obj["updatedAt"]
        : undefined;

    return ok({
      section: resSection,
      property: resProp,
      ...(storedClientId !== undefined ? { clientId: storedClientId } : {}),
      value: Secret.of(rawVal),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    });
  }

  /**
   * Stores a secret property at `clientId` scope with `valueType: "SECRET"` and no `X-On-Behalf-Of`
   * (platform-config.md §3 Writing, Go `SetConfigSecret`).
   */
  async setConfigSecret(
    section: string,
    property: string,
    clientId: string,
    value: Secret,
  ): Promise<Result<void, PlatformError>> {
    const res = await this.setConfigProperty({
      section,
      property,
      clientId,
      value: value.reveal(),
      valueType: "SECRET",
    });
    if (!res.ok) return res;
    return ok(undefined);
  }

  // -------------------------------------------------------------------------
  // Full 13-Category Definition Sync (flowcatalyst.md §2)
  // -------------------------------------------------------------------------

  async sync(
    catalog: DefinitionsCatalog,
    opts?: PlatformSyncOptions,
  ): Promise<Result<SyncReport, readonly string[]>> {
    const mode: SyncMode = opts?.mode ?? "APPLY";

    // Operators-only guard runs even when logres.enabled is false (flowcatalyst.md §2).
    const earlyGuardProblems = checkClientManagedRoleConflicts(
      catalog.application,
      catalog.roles ?? [],
      opts,
    );
    if (earlyGuardProblems.length > 0) {
      return err(earlyGuardProblems);
    }

    const validatedRes = validateDefinitionsCatalog(catalog, {
      subscriptionTargetBaseUrl: this.#subscriptionTargetBaseUrl,
      receiversPath: this.#receiversPath,
      receiversEnabled: this.#receiversEnabled,
      hasAnyScheduledJobHandler: opts?.hasAnyScheduledJobHandler ?? false,
      operatorsOnlyPermissions: opts?.operatorsOnlyPermissions,
      permissionMapper: opts?.permissionMapper,
      forbidRoleWildcards: opts?.forbidRoleWildcards,
    });
    if (!validatedRes.ok) {
      return validatedRes;
    }

    if (!this.enabled) {
      return err(["logres is disabled (logres.enabled=false); nothing to sync"]);
    }

    const validated = validatedRes.value;

    // Warn about declared permissions that no role grants (permissions travel only inside roles)
    for (const unused of findUnusedPermissions(catalog)) {
      this.#logger.warn(
        "sync: permission is declared but no role grants it; permissions reach the platform only through roles, so it is not sent",
        { permission: unused },
      );
    }

    const categories: SyncCategoryOutcome[] = [];

    for (const category of SYNC_CATEGORIES) {
      const codes = declaredCategoryCodes(validated, category);
      const hasItems = category === "push" ? validated.push !== undefined : codes.length > 0;

      if (!hasItems) {
        categories.push({
          category,
          status: "SKIPPED",
          codes: [],
          sent: 0,
          created: 0,
          updated: 0,
          deleted: 0,
        });
        continue;
      }

      if (mode === "DRY_RUN") {
        categories.push({
          category,
          status: "WOULD_SYNC",
          codes,
          sent: codes.length,
          created: 0,
          updated: 0,
          deleted: 0,
        });
        continue;
      }

      const outcome = await this.#syncCategory(category, codes, buildSyncBody(validated, category));
      categories.push(outcome);
    }

    const allOk = categories.every((c) => c.status !== "FAILED");
    return ok({ mode, ok: allOk, categories });
  }

  async #syncCategory(
    category: SyncCategory,
    declared: readonly string[],
    payload: unknown,
  ): Promise<SyncCategoryOutcome> {
    const resource = SYNC_CATEGORY_RESOURCES[category];
    const res = await this.exchange("POST", "/api/applications/{app}/{resource}/sync", {
      pathParams: { app: this.application, resource },
      json: payload,
      classifyRejected: true,
    });

    if (!res.ok) {
      const errMsg =
        category === "resources"
          ? explainResourceRefusal(declared, res.error)
          : res.error.message;
      return {
        category,
        status: "FAILED",
        codes: declared,
        sent: declared.length,
        created: 0,
        updated: 0,
        deleted: 0,
        error: errMsg,
      };
    }

    const obj = asObject(res.value);
    if (category === "scheduledJobs") {
      const createdList = readStringList(obj, "created");
      const updatedList = readStringList(obj, "updated");
      const archivedList = readStringList(obj, "archived");
      const synced = [...createdList, ...updatedList];
      return {
        category,
        status: "SYNCED",
        codes: synced.length > 0 ? synced : declared,
        sent: declared.length,
        created: createdList.length,
        updated: updatedList.length,
        deleted: archivedList.length,
      };
    }

    if (category === "push") {
      const rulesObj = asObject(obj?.["rules"]);
      const synced = readStringList(obj, "syncedPatterns");
      return {
        category,
        status: "SYNCED",
        codes: synced.length > 0 ? synced : declared,
        sent: declared.length,
        created: rulesObj ? readCount(rulesObj, "created") : readCount(obj, "created"),
        updated: rulesObj ? readCount(rulesObj, "updated") : readCount(obj, "updated"),
        deleted: rulesObj ? readCount(rulesObj, "deleted") : readCount(obj, "deleted"),
      };
    }

    if (category === "flags") {
      const orphaned = readCount(obj, "orphaned");
      const synced = readStringList(obj, "syncedKeys");
      return {
        category,
        status: "SYNCED",
        codes: synced.length > 0 ? synced : declared,
        sent: declared.length,
        created: readCount(obj, "created"),
        updated: readCount(obj, "updated"),
        deleted: 0,
        ...(orphaned > 0 ? { message: `${orphaned} orphaned` } : {}),
      };
    }

    const synced = readStringList(obj, "syncedCodes");
    return {
      category,
      status: "SYNCED",
      codes: synced.length > 0 ? synced : declared,
      sent: declared.length,
      created: readCount(obj, "created"),
      updated: readCount(obj, "updated"),
      deleted: readCount(obj, "deleted"),
    };
  }
}

// ---------------------------------------------------------------------------
// Outbox Backlog Health Check (informational, flowcatalyst.md §4a slice 3)
// ---------------------------------------------------------------------------

export interface OutboxHealthOptions {
  /** Age threshold in milliseconds above which backlog is reported down (must be > 0; default 5m). */
  readonly staleAfterMs?: number;
  readonly clock?: Clock;
}

/**
 * Informational health check inspecting the oldest undelivered row (`status IN (0, 9)`)
 * in `outbox_messages`. Reports `down` strictly when age > `staleAfterMs`.
 */
export function createOutboxHealthCheck(db: Db, opts: OutboxHealthOptions = {}): HealthCheckFn {
  const staleAfterMs = opts.staleAfterMs ?? 5 * 60_000;
  if (!Number.isFinite(staleAfterMs) || staleAfterMs <= 0) {
    throw new RangeError("logres.outbox.stale-after must be positive");
  }
  const clock = opts.clock ?? systemClock();

  return async (): Promise<CheckResult> => {
    const res = await db.query(
      `SELECT LEAST(
         (SELECT min(created_at) FROM outbox_messages WHERE status = 0),
         (SELECT min(created_at) FROM outbox_messages WHERE status = 9)
       ) AS oldest`,
    );
    if (!res.ok) {
      return { status: "down", reason: res.error.message };
    }
    const oldest = res.value.rows[0]?.["oldest"];
    if (oldest === null || oldest === undefined) {
      return { status: "up" };
    }

    let oldestMs: number;
    if (oldest instanceof Date) {
      oldestMs = oldest.getTime();
    } else if (typeof oldest === "string") {
      // Postgres timestamptz text may have space between date & time (e.g. "2026-10-09 12:00:00+00")
      const normalized = oldest.includes("T") ? oldest : oldest.replace(" ", "T").replace(/\+00$/, "Z");
      const parsed = parseRfc3339(normalized);
      oldestMs = parsed.ok ? Number(parsed.value) : Date.parse(oldest);
    } else {
      return { status: "up" };
    }

    const ageMs = Number(clock.now()) - oldestMs;
    if (ageMs > staleAfterMs) {
      return {
        status: "down",
        reason: `outbox oldest undelivered message age ${Math.round(ageMs / 1000)}s exceeds ${Math.round(staleAfterMs / 1000)}s`,
      };
    }
    return { status: "up" };
  };
}
