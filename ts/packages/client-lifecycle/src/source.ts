import {
  ClientId,
  err,
  formatRfc3339,
  ok,
  parseRfc3339,
  type Instant,
  type Result,
} from "@seroni/core";
import type { ServiceClient } from "@seroni/httpclient";

/** Platform client status: active. */
export const PLATFORM_ACTIVE = "ACTIVE";
/** Platform client status: suspended. */
export const PLATFORM_SUSPENDED = "SUSPENDED";
/** Platform client status: inactive (deactivated). */
export const PLATFORM_INACTIVE = "INACTIVE";
/** Local status recorded when the platform no longer knows the client or its entitlement. */
export const PLATFORM_GONE = "GONE";

export type PlatformStatus =
  | typeof PLATFORM_ACTIVE
  | typeof PLATFORM_SUSPENDED
  | typeof PLATFORM_INACTIVE
  | typeof PLATFORM_GONE;

/**
 * An offboarding announced by the platform: the instant by which this application must have
 * destroyed the client's data and its key (contract §§9.1, 18a).
 */
export interface PlatformOffboarding {
  /** Platform offboarding id (`cof_...`). */
  readonly id: string;
  /** When the operator announced the offboarding. */
  readonly announcedAt: Instant;
  /** Instant by which the application must have destroyed the client's data and key. */
  readonly offboardDate: Instant;
  /** When this application claimed the offboarding, if claimed. */
  readonly claimedAt?: Instant;
}

/**
 * What the platform says about one client for this application.
 * Never carries a client name, a status reason, or a note.
 */
export interface PlatformState {
  /** Platform client id (`clt_...`). */
  readonly platformId: string;
  /** Client identifier code (absent when `found === false`). */
  readonly client?: ClientId;
  /** Platform status (`ACTIVE`, `SUSPENDED`, or `INACTIVE`). */
  readonly status: string;
  /** Whether this application is enabled for the client (the entitlement). */
  readonly enabled: boolean;
  /** When the entitlement row was created. */
  readonly entitledAt?: Instant;
  /** Open offboarding for this application, if any. */
  readonly offboarding?: PlatformOffboarding;
  /** Monotonically increasing revision raised on every change for this application. */
  readonly revision: number;
}

/** Builds a `PlatformState` placeholder representing a client the platform no longer knows. */
export function platformStateGone(platformId: string, client?: ClientId): PlatformState {
  return {
    platformId,
    ...(client !== undefined ? { client } : {}),
    status: "",
    enabled: false,
    revision: 0,
  };
}

/** Platform answer to a purge claim (contract §18a). */
export const ClaimAnswers = {
  ACCEPTED: "ACCEPTED",
  CANCELLED: "CANCELLED",
  UNKNOWN: "UNKNOWN",
} as const;

export type ClaimAnswer = (typeof ClaimAnswers)[keyof typeof ClaimAnswers];

/** Purge instants reported to the platform after a completed purge (contract §18a). */
export interface PurgeProof {
  /** When the purge started (`PURGING` written). */
  readonly purgeStartedAt: Instant;
  /** When the data key was destroyed, if the application held one. */
  readonly keyDestroyedAt?: Instant;
  /** When the purge completed (`PURGED` written). */
  readonly purgedAt: Instant;
  /** Date after which no backup holds the client's rows or key. */
  readonly noCopyAfter: Instant;
}

/** Error returned by a {@link PlatformSource} call. */
export interface SourceError {
  readonly kind: "unavailable" | "protocol";
  /** Diagnostic message (never contains tokens or customer data). */
  readonly message: string;
}

export function sourceUnavailableError(message: string): SourceError {
  return { kind: "unavailable", message };
}

export function sourceProtocolError(message: string): SourceError {
  return { kind: "protocol", message };
}

/** What the lifecycle module asks of the platform (contract §§12, 18a). */
export interface PlatformSource {
  /** Lists every client that has an entitlement row for this application. */
  list(): Promise<Result<readonly PlatformState[], SourceError>>;
  /** Reads one client by its platform id (`clt_...`). Returns `ok(undefined)` on `404 CLIENT_STATE_NOT_FOUND`. */
  one(platformId: string): Promise<Result<PlatformState | undefined, SourceError>>;
  /** Claims an offboarding before starting a purge. */
  claim(offboardingId: string): Promise<Result<ClaimAnswer, SourceError>>;
  /** Reports a completed purge to the platform, returning when the platform recorded it. */
  report(offboardingId: string, proof: PurgeProof): Promise<Result<Instant, SourceError>>;
}

function cleanText(raw: string, maxChars: number): string {
  let out = "";
  for (let i = 0; i < raw.length && out.length < maxChars; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += raw[i]!;
    }
  }
  return out;
}

interface WireOffboarding {
  readonly id?: unknown;
  readonly announcedAt?: unknown;
  readonly offboardDate?: unknown;
  readonly claimedAt?: unknown;
}

interface WireClientState {
  readonly clientId?: unknown;
  readonly identifier?: unknown;
  readonly status?: unknown;
  readonly enabled?: unknown;
  readonly entitledAt?: unknown;
  readonly offboarding?: unknown;
  readonly revision?: unknown;
}

function parseWireClientState(raw: unknown): Result<PlatformState, SourceError> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return err(sourceProtocolError("invalid client-state payload: expected object"));
  }
  const w = raw as WireClientState;
  const identifier = typeof w.identifier === "string" ? w.identifier : "";
  const clientRes = ClientId.parse(identifier);
  if (!clientRes.ok) {
    return err(
      sourceProtocolError(
        `the platform answered a client whose identifier is not a client code: ${clientRes.error.message}`,
      ),
    );
  }
  const clientId = typeof w.clientId === "string" ? w.clientId : "";
  if (clientId.length === 0) {
    return err(sourceProtocolError("the platform answered a client without its id"));
  }
  const status = typeof w.status === "string" ? w.status : "";
  if (status !== PLATFORM_ACTIVE && status !== PLATFORM_SUSPENDED && status !== PLATFORM_INACTIVE) {
    return err(
      sourceProtocolError(
        `the platform answered a client status '${cleanText(status, 40)}' this version does not know`,
      ),
    );
  }
  const enabled = typeof w.enabled === "boolean" ? w.enabled : false;
  const revision = typeof w.revision === "number" && Number.isInteger(w.revision) ? w.revision : 0;

  let entitledAt: Instant | undefined;
  if (typeof w.entitledAt === "string" && w.entitledAt.length > 0) {
    const parsed = parseRfc3339(w.entitledAt);
    if (!parsed.ok) {
      return err(sourceProtocolError(`invalid entitledAt timestamp: ${parsed.error}`));
    }
    entitledAt = parsed.value;
  }

  let offboarding: PlatformOffboarding | undefined;
  if (w.offboarding !== undefined && w.offboarding !== null) {
    if (typeof w.offboarding !== "object" || Array.isArray(w.offboarding)) {
      return err(sourceProtocolError("invalid offboarding payload"));
    }
    const o = w.offboarding as WireOffboarding;
    const offId = typeof o.id === "string" ? o.id : "";
    const annRaw = typeof o.announcedAt === "string" ? o.announcedAt : "";
    const dateRaw = typeof o.offboardDate === "string" ? o.offboardDate : "";
    if (offId.length === 0 || annRaw.length === 0 || dateRaw.length === 0) {
      return err(
        sourceProtocolError(
          "the platform answered an offboarding without its id, announcement or date",
        ),
      );
    }
    const annRes = parseRfc3339(annRaw);
    if (!annRes.ok) {
      return err(sourceProtocolError(`invalid offboarding announcedAt: ${annRes.error}`));
    }
    const dateRes = parseRfc3339(dateRaw);
    if (!dateRes.ok) {
      return err(sourceProtocolError(`invalid offboarding offboardDate: ${dateRes.error}`));
    }
    let claimedAt: Instant | undefined;
    if (typeof o.claimedAt === "string" && o.claimedAt.length > 0) {
      const claimRes = parseRfc3339(o.claimedAt);
      if (!claimRes.ok) {
        return err(sourceProtocolError(`invalid offboarding claimedAt: ${claimRes.error}`));
      }
      claimedAt = claimRes.value;
    }
    offboarding = {
      id: offId,
      announcedAt: annRes.value,
      offboardDate: dateRes.value,
      ...(claimedAt !== undefined ? { claimedAt } : {}),
    };
  }

  return ok({
    platformId: clientId,
    client: clientRes.value,
    status,
    enabled,
    ...(entitledAt !== undefined ? { entitledAt } : {}),
    ...(offboarding !== undefined ? { offboarding } : {}),
    revision,
  });
}

function decodeJsonBody(body: Uint8Array): Result<unknown, SourceError> {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
    return ok(JSON.parse(text));
  } catch (e: unknown) {
    return err(
      sourceProtocolError(
        `invalid JSON response from platform: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
  }
}

function extractErrorCode(body: Uint8Array): string {
  const parsed = decodeJsonBody(body);
  if (!parsed.ok || parsed.value === null || typeof parsed.value !== "object") {
    return "";
  }
  const rec = parsed.value as Record<string, unknown>;
  if (typeof rec["code"] === "string") return rec["code"];
  if (typeof rec["error"] === "string") return rec["error"];
  return "";
}

export interface PlatformLifecycleSourceOptions {
  readonly application: string;
  readonly httpClient: ServiceClient;
}

/**
 * Production {@link PlatformSource} backed by `@seroni/httpclient`'s `ServiceClient`
 * implementing the FlowCatalyst section 18a HTTP wire contract.
 */
export class PlatformLifecycleSource implements PlatformSource {
  readonly application: string;
  readonly #http: ServiceClient;

  constructor(opts: PlatformLifecycleSourceOptions) {
    this.application = opts.application;
    this.#http = opts.httpClient;
  }

  #appPath(): string {
    return `/api/applications/${encodeURIComponent(this.application)}`;
  }

  async list(): Promise<Result<readonly PlatformState[], SourceError>> {
    const res = await this.#http.get(`${this.#appPath()}/client-states`);
    if (!res.ok) {
      return err(sourceUnavailableError(res.error.message));
    }
    if (res.value.status >= 500 || res.value.status === 429) {
      return err(sourceUnavailableError(`platform client-states returned HTTP ${res.value.status}`));
    }
    if (res.value.status < 200 || res.value.status >= 300) {
      return err(sourceProtocolError(`platform client-states returned HTTP ${res.value.status}`));
    }
    const parsed = decodeJsonBody(res.value.bodyBytes);
    if (!parsed.ok) return parsed;
    if (parsed.value === null || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
      return err(sourceProtocolError("invalid client-states list: expected object"));
    }
    const items = (parsed.value as { readonly items?: unknown }).items;
    if (items === undefined || items === null) {
      return ok([]);
    }
    if (!Array.isArray(items)) {
      return err(sourceProtocolError("invalid client-states list: items must be an array"));
    }
    const out: PlatformState[] = [];
    for (const item of items) {
      const stateRes = parseWireClientState(item);
      if (!stateRes.ok) return stateRes;
      out.push(stateRes.value);
    }
    return ok(out);
  }

  async one(platformId: string): Promise<Result<PlatformState | undefined, SourceError>> {
    const res = await this.#http.get(`${this.#appPath()}/client-states/{clientId}`, {
      pathParams: { clientId: platformId },
    });
    if (!res.ok) {
      return err(sourceUnavailableError(res.error.message));
    }
    if (res.value.status === 404 && extractErrorCode(res.value.bodyBytes) === "CLIENT_STATE_NOT_FOUND") {
      return ok(undefined);
    }
    if (res.value.status >= 500 || res.value.status === 429) {
      return err(sourceUnavailableError(`platform client-state returned HTTP ${res.value.status}`));
    }
    if (res.value.status < 200 || res.value.status >= 300) {
      return err(sourceProtocolError(`platform client-state returned HTTP ${res.value.status}`));
    }
    const parsed = decodeJsonBody(res.value.bodyBytes);
    if (!parsed.ok) return parsed;
    const stateRes = parseWireClientState(parsed.value);
    if (!stateRes.ok) return stateRes;
    return ok(stateRes.value);
  }

  async claim(offboardingId: string): Promise<Result<ClaimAnswer, SourceError>> {
    const res = await this.#http.post(`${this.#appPath()}/client-offboardings/{id}/claim`, {
      pathParams: { id: offboardingId },
      json: {},
    });
    if (!res.ok) {
      return err(sourceUnavailableError(res.error.message));
    }
    if (res.value.status >= 500 || res.value.status === 429) {
      return err(sourceUnavailableError(`platform claim returned HTTP ${res.value.status}`));
    }
    if (res.value.status < 200 || res.value.status >= 300) {
      return err(sourceProtocolError(`platform claim returned HTTP ${res.value.status}`));
    }
    const parsed = decodeJsonBody(res.value.bodyBytes);
    if (!parsed.ok) return parsed;
    const result =
      parsed.value !== null && typeof parsed.value === "object"
        ? (parsed.value as { readonly result?: unknown }).result
        : undefined;
    if (result === ClaimAnswers.ACCEPTED) return ok(ClaimAnswers.ACCEPTED);
    if (result === ClaimAnswers.CANCELLED) return ok(ClaimAnswers.CANCELLED);
    if (result === ClaimAnswers.UNKNOWN) return ok(ClaimAnswers.UNKNOWN);
    return err(
      sourceProtocolError(
        `the platform answered a claim with '${cleanText(String(result ?? ""), 40)}', which this version does not know`,
      ),
    );
  }

  async report(offboardingId: string, proof: PurgeProof): Promise<Result<Instant, SourceError>> {
    const body: Record<string, string> = {
      purgeStartedAt: formatRfc3339(proof.purgeStartedAt),
      ...(proof.keyDestroyedAt !== undefined
        ? { keyDestroyedAt: formatRfc3339(proof.keyDestroyedAt) }
        : {}),
      purgedAt: formatRfc3339(proof.purgedAt),
      noCopyAfter: formatRfc3339(proof.noCopyAfter),
    };
    const res = await this.#http.post(`${this.#appPath()}/client-offboardings/{id}/report`, {
      pathParams: { id: offboardingId },
      json: body,
    });
    if (!res.ok) {
      return err(sourceUnavailableError(res.error.message));
    }
    if (res.value.status >= 500 || res.value.status === 429) {
      return err(sourceUnavailableError(`platform report returned HTTP ${res.value.status}`));
    }
    if (res.value.status < 200 || res.value.status >= 300) {
      return err(sourceProtocolError(`platform report returned HTTP ${res.value.status}`));
    }
    const parsed = decodeJsonBody(res.value.bodyBytes);
    if (!parsed.ok) return parsed;
    const reportedAtRaw =
      parsed.value !== null && typeof parsed.value === "object"
        ? (parsed.value as { readonly reportedAt?: unknown }).reportedAt
        : undefined;
    if (typeof reportedAtRaw !== "string" || reportedAtRaw.length === 0) {
      return err(sourceProtocolError("invalid report response: missing reportedAt"));
    }
    const tsRes = parseRfc3339(reportedAtRaw);
    if (!tsRes.ok) {
      return err(sourceProtocolError(`invalid reportedAt timestamp: ${tsRes.error}`));
    }
    return ok(tsRes.value);
  }
}
