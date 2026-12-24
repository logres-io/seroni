import {
  err,
  instantFromMillis,
  ok,
  systemClock,
  type ApplicationCode,
  type Clock,
  type Context,
  type Instant,
  type Result,
  type ServiceError,
} from "@seroni/core";
import type { ClientResponse, HttpClientError, ServiceClient } from "@seroni/httpclient";
import type { ClientOverride, FlagState, Rule, Snapshot } from "./eval.ts";
import {
  Governance,
  Lifecycle,
  ValueType,
  toFlagDefinition,
  type FlagDeclaration,
  type FlagDefinition,
} from "./flag.ts";
import {
  decodeRules,
  cloneFlagDefinition,
  flagConflictError,
  flagLockedError,
  flagNotFoundError,
  flagOperatorsOnlyError,
  flagUnavailableError,
  flagValidationError,
  type ClientOverrideInput,
  type DeleteOverrideInput,
  type FlagManager,
  type FlagsDriver,
  type LoadSnapshotResult,
  type ManagedFlag,
  type SnapshotSource,
  type UpdateFlagInput,
  type WatchError,
} from "./source.ts";

/** The longest event of the watch stream that is kept in memory. */
const MAX_WATCH_EVENT_CHARS = 256 * 1024;

/** Platform response to `POST /api/applications/{app}/flags/sync`. */
export interface FlagSyncResult {
  readonly applicationCode: string;
  readonly created: number;
  readonly updated: number;
  readonly orphaned: number;
  readonly syncedKeys: readonly string[];
  readonly revision: string;
}

interface PlatformSnapshotWire {
  readonly application?: string;
  readonly revision?: string;
  readonly flags?: readonly PlatformFlagWire[];
}

interface PlatformFlagWire {
  readonly key: string;
  readonly valueType: ValueType;
  readonly killed?: boolean;
  readonly defaultValue?: unknown;
  readonly salt?: string;
  readonly rules?: readonly Rule[];
  readonly clientOverrides?: Readonly<Record<string, PlatformClientOverrideWire>>;
}

interface PlatformClientOverrideWire {
  readonly clientIdentifier?: string;
  readonly locked?: boolean;
  readonly value?: unknown;
  readonly subRules?: readonly Rule[];
}

/** Optional custom streaming fetch for SSE `watch` (defaults to global WHATWG `fetch`). */
export type SseFetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface PlatformFlagsOptions {
  /** Configured `@seroni/httpclient` `ServiceClient` targeting the FlowCatalyst platform. */
  readonly client: ServiceClient;
  /** Application code (e.g. `"haullink"`). */
  readonly application: ApplicationCode | string;
  /** Declared flag definitions used to project `listFlags` / `getFlag` responses. */
  readonly definitions?: readonly FlagDeclaration[];
  readonly clock?: Clock;
  /**
   * Headers for the SSE `watch` request (an `Authorization` bearer). The `ServiceClient`'s own auth
   * does not reach the stream, so without this (or `unauthenticatedStream`) `watch` answers
   * `unsupported` and the flags poll.
   */
  readonly streamHeaders?: () => Promise<Readonly<Record<string, string>>> | Readonly<Record<string, string>>;
  /** Opens the stream with no credentials: only for a platform that does not ask for them (local development). */
  readonly unauthenticatedStream?: boolean;
  /** Optional custom `fetch` implementation for SSE `watch` (defaults to global `fetch`). */
  readonly streamFetch?: SseFetchFn;
  /** Callback notified when `clientIdentifier -> clientId` aliases are observed in a snapshot. */
  readonly onClientAlias?: (clientIdentifier: string, clientId: string) => void;
}

function stripEtagQuotes(etag: string): string {
  let s = etag.trim();
  if (s.startsWith("W/")) {
    s = s.slice(2);
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1);
  }
  return s;
}

function mapHttpClientError(e: HttpClientError): ServiceError {
  return flagUnavailableError(`platform flags request failed (${e.kind}): ${e.message}`);
}

function mapPlatformResponseError(res: ClientResponse, key?: string): ServiceError {
  let code = "";
  let message = `platform returned HTTP ${res.status}`;
  const parsed = res.json<{ code?: unknown; message?: unknown }>();
  if (parsed.ok && parsed.value && typeof parsed.value === "object") {
    if (typeof parsed.value.code === "string") {
      code = parsed.value.code.toUpperCase();
    }
    if (typeof parsed.value.message === "string" && parsed.value.message.length > 0) {
      message = parsed.value.message;
    }
  }

  switch (code) {
    case "FLAG_LOCKED":
    case "LOCKED":
      return flagLockedError(message);
    case "FLAG_OPERATORS_ONLY":
    case "FLAG_LOCK_OPERATORS_ONLY":
    case "OPERATORS_ONLY":
      return flagOperatorsOnlyError(message);
  }

  if (res.status === 404) {
    return flagNotFoundError(key ?? "", message);
  }
  if (res.status === 403) {
    return flagOperatorsOnlyError(message);
  }
  if (res.status === 409) {
    return flagConflictError(message);
  }
  if (res.status === 400 || res.status === 422) {
    return flagValidationError(message);
  }
  return flagUnavailableError(message);
}

function onBehalfHeaders(ctx: Context): Readonly<Record<string, string>> | undefined {
  if (!ctx.principal || ctx.principal.id.length === 0) {
    return undefined;
  }
  return { "X-On-Behalf-Of": ctx.principal.id };
}

function wireToSnapshot(wire: PlatformSnapshotWire, rev: string): Snapshot {
  const states: FlagState[] = [];
  for (const f of wire.flags ?? []) {
    const overrides: Record<string, ClientOverride> = {};
    if (f.clientOverrides) {
      for (const [cid, ov] of Object.entries(f.clientOverrides)) {
        overrides[cid] = {
          ...(ov.clientIdentifier !== undefined ? { clientIdentifier: ov.clientIdentifier } : {}),
          ...(ov.locked !== undefined ? { locked: ov.locked } : {}),
          ...(ov.value !== undefined && ov.value !== null ? { value: ov.value } : {}),
          subRules: decodeRules(ov.subRules),
        };
      }
    }
    states.push({
      key: f.key,
      valueType: f.valueType,
      killed: Boolean(f.killed),
      ...(f.defaultValue !== undefined && f.defaultValue !== null
        ? { defaultValue: f.defaultValue }
        : {}),
      salt: f.salt ?? "",
      rules: decodeRules(f.rules),
      clientOverrides: overrides,
    });
  }
  return {
    ...(wire.application !== undefined ? { application: wire.application } : {}),
    revision: rev,
    flags: states,
  };
}

/**
 * FlowCatalyst platform HTTP feature-flag driver (`docs/contracts/flags.md` §5,
 * `go/logres/platformflags.go`):
 * - Syncs code declarations via `POST /api/applications/{app}/flags/sync`.
 * - Pulls ETag conditional snapshots via `GET /api/applications/{app}/flags/snapshot` (`If-None-Match` / `304`).
 * - Streams live revision invalidations over SSE `GET /api/applications/{app}/flags/watch`.
 * - Proxies management writes (`PATCH`, `PUT`, `DELETE`) with `X-On-Behalf-Of` header forwarding.
 */
export class PlatformFlagStore implements SnapshotSource, FlagManager {
  readonly driverName = "platform";
  readonly #client: ServiceClient;
  readonly #application: string;
  readonly #clock: Clock;
  readonly #streamHeaders: PlatformFlagsOptions["streamHeaders"];
  readonly #streamFetch: SseFetchFn;
  readonly #unauthenticatedStream: boolean;
  readonly #onClientAlias: PlatformFlagsOptions["onClientAlias"];

  #defs: readonly FlagDefinition[];
  #lastRev = "";
  #lastSnap: Snapshot = { revision: "", flags: [] };
  #lastLoaded: Instant = instantFromMillis(0);

  constructor(opts: PlatformFlagsOptions) {
    this.#client = opts.client;
    this.#application = opts.application;
    this.#defs = (opts.definitions ?? []).map((d) => cloneFlagDefinition(toFlagDefinition(d)));
    this.#clock = opts.clock ?? systemClock();
    this.#streamHeaders = opts.streamHeaders;
    this.#unauthenticatedStream = opts.unauthenticatedStream === true;
    this.#streamFetch = opts.streamFetch ?? ((url, init) => fetch(url, init));
    this.#onClientAlias = opts.onClientAlias;
  }

  /** Syncs code-declared feature flags and returns the platform's detailed `FlagSyncResult`. */
  async syncFeatureFlags(
    defs: readonly FlagDefinition[],
    signal?: AbortSignal,
  ): Promise<Result<FlagSyncResult, ServiceError>> {
    this.#defs = defs.map(cloneFlagDefinition);
    const body = {
      flags: defs.map((d) => ({
        key: d.key,
        valueType: d.valueType,
        ...(d.allowedValues.length > 0 ? { allowedValues: [...d.allowedValues] } : {}),
        defaultValue: d.defaultValue,
        ...(d.description.length > 0 ? { description: d.description } : {}),
        lifecycle: d.lifecycle,
        governance: d.governance,
        ...(d.exposeToClient ? { exposeToClient: true } : {}),
        ...(d.reviewAfter !== undefined ? { reviewAfter: d.reviewAfter } : {}),
      })),
    };

    const res = await this.#client.post("/api/applications/{app}/flags/sync", {
      pathParams: { app: this.#application },
      json: body,
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!res.ok) return err(mapHttpClientError(res.error));
    if (!res.value.isSuccess) return err(mapPlatformResponseError(res.value));

    const parsed = res.value.json<FlagSyncResult>();
    if (!parsed.ok) {
      return err(
        flagUnavailableError("the platform's answer to the feature-flag sync could not be read"),
      );
    }
    return ok(parsed.value);
  }

  async syncDefinitions(
    defs: readonly FlagDefinition[],
    signal?: AbortSignal,
  ): Promise<Result<void, ServiceError>> {
    const res = await this.syncFeatureFlags(defs, signal);
    if (!res.ok) return res;
    return ok(undefined);
  }

  async load(
    sinceRevision: string,
    signal?: AbortSignal,
  ): Promise<Result<LoadSnapshotResult, ServiceError>> {
    const headers: Record<string, string> = {};
    if (sinceRevision.length > 0) {
      headers["If-None-Match"] = `"${stripEtagQuotes(sinceRevision)}"`;
    }

    const res = await this.#client.get("/api/applications/{app}/flags/snapshot", {
      pathParams: { app: this.#application },
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!res.ok) return err(mapHttpClientError(res.error));
    if (res.value.status === 304) {
      return ok({ changed: false });
    }
    if (!res.value.isSuccess) {
      return err(mapPlatformResponseError(res.value));
    }

    const parsed = res.value.json<PlatformSnapshotWire>();
    if (!parsed.ok) {
      return err(flagUnavailableError("the platform's feature-flag snapshot could not be read"));
    }

    const etag = res.value.header("etag") ?? "";
    const rev =
      parsed.value.revision && parsed.value.revision.length > 0
        ? parsed.value.revision
        : etag.length > 0
          ? stripEtagQuotes(etag)
          : "";

    const snap = wireToSnapshot(parsed.value, rev);

    if (this.#onClientAlias) {
      for (const st of snap.flags) {
        if (!st.clientOverrides) continue;
        for (const [cid, ov] of Object.entries(st.clientOverrides)) {
          if (ov.clientIdentifier && ov.clientIdentifier.length > 0) {
            this.#onClientAlias(ov.clientIdentifier, cid);
          }
        }
      }
    }

    this.#lastRev = snap.revision;
    this.#lastSnap = snap;
    this.#lastLoaded = this.#clock.now();
    return ok({ changed: true, snapshot: snap });
  }

  async watch(onChange: () => void, signal: AbortSignal): Promise<Result<void, WatchError>> {
    if (signal.aborted) {
      return ok(undefined);
    }
    if (this.#streamHeaders === undefined && !this.#unauthenticatedStream) {
      return err({ kind: "unsupported" });
    }
    const url = `${this.#client.baseUrl}/api/applications/${encodeURIComponent(this.#application)}/flags/watch`;
    const headers: Record<string, string> = {
      Accept: "text/event-stream",
    };
    if (this.#streamHeaders) {
      try {
        const extra = await this.#streamHeaders();
        for (const [k, v] of Object.entries(extra)) {
          headers[k] = v;
        }
      } catch (e: unknown) {
        return err({
          kind: "error",
          error: flagUnavailableError(
            `platform flags watch headers failed: ${e instanceof Error ? e.message : String(e)}`,
          ),
        });
      }
    }

    let response: Response;
    try {
      response = await this.#streamFetch(url, {
        method: "GET",
        headers,
        signal,
      });
    } catch (e: unknown) {
      if (signal.aborted) return ok(undefined);
      return err({
        kind: "error",
        error: flagUnavailableError(
          `platform flags watch connect failed: ${e instanceof Error ? e.message : String(e)}`,
        ),
      });
    }

    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel();
      return err({
        kind: "error",
        error: flagUnavailableError(`platform flags watch returned HTTP ${response.status}`),
      });
    }
    if (!response.body) {
      return err({
        kind: "error",
        error: flagUnavailableError("platform flags watch returned no stream body"),
      });
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    let buffer = "";
    let eventName = "";
    let dataLines: string[] = [];

    const dispatch = (): void => {
      if (dataLines.length === 0) {
        eventName = "";
        return;
      }
      const payload = dataLines.join("\n");
      const ev = eventName;
      eventName = "";
      dataLines = [];
      if (ev.length > 0 && ev !== "rev") {
        return;
      }
      try {
        const msg = JSON.parse(payload) as { revision?: unknown };
        const rev = typeof msg.revision === "string" ? msg.revision : "";
        if (rev.length === 0 || rev !== this.#lastRev) {
          onChange();
        }
      } catch {
        onChange();
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          buffer += decoder.decode(value, { stream: true });
          let nl = buffer.indexOf("\n");
          while (nl >= 0) {
            const rawLine = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
            if (line.length === 0) {
              dispatch();
            } else if (line.startsWith(":")) {
              // SSE comment / heartbeat
            } else if (line.startsWith("event:")) {
              eventName = line.slice("event:".length).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice("data:".length).trim());
            }
            nl = buffer.indexOf("\n");
          }
          if (buffer.length + dataLines.reduce((sum, l) => sum + l.length, 0) > MAX_WATCH_EVENT_CHARS) {
            throw new Error("an event of the stream is too long");
          }
        }
      }
      if (buffer.length > 0) {
        const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
        if (line.startsWith("data:")) {
          dataLines.push(line.slice("data:".length).trim());
        }
      }
      dispatch();
      if (signal.aborted) return ok(undefined);
      return err({
        kind: "error",
        error: flagUnavailableError("platform flags SSE stream closed"),
      });
    } catch (e: unknown) {
      if (signal.aborted) return ok(undefined);
      return err({
        kind: "error",
        error: flagUnavailableError(
          `platform flags watch stream error: ${e instanceof Error ? e.message : String(e)}`,
        ),
      });
    } finally {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors on already-closed streams
      }
    }
  }

  async listFlags(signal?: AbortSignal): Promise<Result<readonly ManagedFlag[], ServiceError>> {
    const loadRes = await this.load(this.#lastRev, signal);
    if (!loadRes.ok) return loadRes;

    const snap = this.#lastSnap;
    const updatedAt = this.#lastLoaded;
    const byKey = new Map<string, FlagState>();
    for (const st of snap.flags) {
      byKey.set(st.key, st);
    }

    const out: ManagedFlag[] = [];
    const seen = new Set<string>();
    for (const def of this.#defs) {
      seen.add(def.key);
      const st = byKey.get(def.key) ?? {
        key: def.key,
        valueType: def.valueType,
        killed: false,
        salt: "",
        rules: [],
        clientOverrides: {},
      };
      out.push({
        definition: cloneFlagDefinition(def),
        inCode: true,
        state: st,
        version: 1,
        updatedAt,
      });
    }

    for (const st of snap.flags) {
      if (seen.has(st.key)) continue;
      out.push({
        definition: {
          key: st.key,
          valueType: st.valueType,
          allowedValues: [],
          defaultValue: st.valueType === ValueType.BOOL ? false : "",
          description: "",
          lifecycle: Lifecycle.RELEASE,
          governance: Governance.OPERATORS_ONLY,
          exposeToClient: false,
        },
        inCode: false,
        state: st,
        version: 1,
        updatedAt,
      });
    }

    return ok(out);
  }

  async getFlag(key: string, signal?: AbortSignal): Promise<Result<ManagedFlag, ServiceError>> {
    const listRes = await this.listFlags(signal);
    if (!listRes.ok) return listRes;
    const found = listRes.value.find((m) => m.definition.key === key);
    if (!found) return err(flagNotFoundError(key));
    return ok(found);
  }

  async updateFlag(
    ctx: Context,
    key: string,
    input: UpdateFlagInput,
    signal?: AbortSignal,
  ): Promise<Result<ManagedFlag, ServiceError>> {
    const body: Record<string, unknown> = {};
    if (input.killed !== undefined) {
      body["killed"] = input.killed;
    }
    if (input.clearDefault) {
      body["clearDefaultOverride"] = true;
    } else if (input.setDefault) {
      body["defaultOverride"] = input.defaultValue;
    }
    if (input.setRules) {
      body["rules"] = input.rules ? [...input.rules] : [];
    }

    const hdrs = onBehalfHeaders(ctx);
    const res = await this.#client.patch("/api/applications/{app}/flags/{key}", {
      pathParams: { app: this.#application, key },
      json: body,
      context: ctx,
      ...(hdrs !== undefined ? { headers: hdrs } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!res.ok) return err(mapHttpClientError(res.error));
    if (!res.value.isSuccess) return err(mapPlatformResponseError(res.value, key));
    return this.#reloadOne(key, signal);
  }

  async setClientOverride(
    ctx: Context,
    key: string,
    clientId: string,
    input: ClientOverrideInput,
    signal?: AbortSignal,
  ): Promise<Result<ManagedFlag, ServiceError>> {
    const body: Record<string, unknown> = {};
    if (input.clearValue) {
      body["clearValue"] = true;
    } else if (input.setValue) {
      body["value"] = input.value;
    }
    if (input.setSubRules) {
      body["subRules"] = input.subRules ? [...input.subRules] : [];
    }
    if (input.locked !== undefined) {
      body["locked"] = input.locked;
    }

    const hdrs = onBehalfHeaders(ctx);
    const res = await this.#client.put(
      "/api/applications/{app}/flags/{key}/clients/{clientId}",
      {
        pathParams: { app: this.#application, key, clientId },
        json: body,
        context: ctx,
        ...(hdrs !== undefined ? { headers: hdrs } : {}),
        ...(signal !== undefined ? { signal } : {}),
      },
    );
    if (!res.ok) return err(mapHttpClientError(res.error));
    if (!res.value.isSuccess) return err(mapPlatformResponseError(res.value, key));
    return this.#reloadOne(key, signal);
  }

  async deleteClientOverride(
    ctx: Context,
    key: string,
    clientId: string,
    // the platform makes the check of asClient itself, for every change made on behalf of somebody
    _input?: DeleteOverrideInput,
    signal?: AbortSignal,
  ): Promise<Result<ManagedFlag, ServiceError>> {
    const hdrs = onBehalfHeaders(ctx);
    const res = await this.#client.delete(
      "/api/applications/{app}/flags/{key}/clients/{clientId}",
      {
        pathParams: { app: this.#application, key, clientId },
        context: ctx,
        ...(hdrs !== undefined ? { headers: hdrs } : {}),
        ...(signal !== undefined ? { signal } : {}),
      },
    );
    if (!res.ok) return err(mapHttpClientError(res.error));
    if (!res.value.isSuccess) return err(mapPlatformResponseError(res.value, key));
    return this.#reloadOne(key, signal);
  }

  async deleteOrphan(
    ctx: Context,
    key: string,
    signal?: AbortSignal,
  ): Promise<Result<void, ServiceError>> {
    const hdrs = onBehalfHeaders(ctx);
    const res = await this.#client.delete("/api/applications/{app}/flags/{key}", {
      pathParams: { app: this.#application, key },
      context: ctx,
      ...(hdrs !== undefined ? { headers: hdrs } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!res.ok) return err(mapHttpClientError(res.error));
    if (!res.value.isSuccess) return err(mapPlatformResponseError(res.value, key));
    // the flag is deleted; a reload that fails leaves the old snapshot until the next one, as Go's DeleteOrphan
    void (await this.load("", signal));
    return ok(undefined);
  }

  async #reloadOne(key: string, signal?: AbortSignal): Promise<Result<ManagedFlag, ServiceError>> {
    const loadRes = await this.load("", signal);
    if (!loadRes.ok) return loadRes;
    return this.getFlag(key, signal);
  }
}

/** Wraps a `PlatformFlagStore` as a `FlagsDriver` for `buildFlags`. */
export function platformFlagsDriver(opts: PlatformFlagsOptions): FlagsDriver {
  const store = new PlatformFlagStore(opts);
  return {
    name: "platform",
    source: store,
    manager: store,
  };
}
