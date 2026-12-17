import { createHash } from "node:crypto";
import {
  err,
  noopLogger,
  ok,
  systemClock,
  type CheckResult,
  type Clock,
  type HealthCheckFn,
  type Logger,
  type Result,
} from "@seroni/core";
import type { ServiceClient } from "@seroni/httpclient";
import type { FlagDef, FlagValueType } from "./definitions.ts";
import { PlatformClient } from "./platform.ts";
import {
  interpretPlatformResponse,
  platformError,
  type PlatformError,
} from "./platform-http.ts";

// ---------------------------------------------------------------------------
// Feature Flag Evaluation Types (docs/contracts/flags.md §§2-4)
// ---------------------------------------------------------------------------

export type FlagClauseOp =
  | "eq"
  | "neq"
  | "in"
  | "not_in"
  | "prefix"
  | "semver_gte"
  | "semver_lt";

export interface FlagClause {
  readonly attribute: string;
  readonly op: FlagClauseOp;
  readonly values: readonly string[];
}

export interface FlagRollout {
  readonly percent: number;
  readonly bucketBy?: string;
}

export interface FlagRule {
  readonly id: string;
  readonly clauses?: readonly FlagClause[];
  readonly rollout?: FlagRollout;
  readonly value: boolean | string;
}

export interface FlagClientOverride {
  readonly clientIdentifier?: string;
  readonly locked?: boolean;
  readonly value?: boolean | string | null;
  readonly subRules?: readonly FlagRule[];
}

export interface FlagState {
  readonly key: string;
  readonly valueType: FlagValueType;
  readonly killed: boolean;
  readonly defaultValue?: boolean | string | null;
  readonly salt?: string;
  readonly rules?: readonly FlagRule[];
  readonly clientOverrides?: Readonly<Record<string, FlagClientOverride>>;
}

export interface FlagSnapshot {
  readonly application?: string;
  readonly revision: string;
  readonly flags: readonly FlagState[];
}

export interface FlagEvalContext {
  readonly client: string;
  readonly principal?: string;
  readonly principalKind?: string;
  readonly tier?: string;
  readonly roles?: readonly string[];
  readonly attrs?: Readonly<Record<string, string>>;
}

export type FlagEvalReason =
  | "CODE_DEFAULT"
  | "KILLED"
  | "CLIENT_RULE"
  | "CLIENT_OVERRIDE"
  | "GLOBAL_RULE"
  | "GLOBAL_DEFAULT"
  | "FALLBACK_ERROR";

export interface FlagEvalResult<T extends boolean | string = boolean | string> {
  readonly value: T;
  readonly reason: FlagEvalReason;
  readonly ruleId: string;
}

export interface FlagSyncResult {
  readonly applicationCode: string;
  readonly created: number;
  readonly updated: number;
  readonly orphaned: number;
  readonly syncedKeys: readonly string[];
  readonly revision: string;
}

export interface UpdateFlagInput {
  readonly killed?: boolean;
  readonly clearDefault?: boolean;
  readonly setDefault?: boolean;
  readonly defaultValue?: boolean | string;
  readonly setRules?: boolean;
  readonly rules?: readonly FlagRule[];
}

export interface ClientOverrideInput {
  readonly clearValue?: boolean;
  readonly setValue?: boolean;
  readonly value?: boolean | string;
  readonly setSubRules?: boolean;
  readonly subRules?: readonly FlagRule[];
  readonly locked?: boolean;
}

// ---------------------------------------------------------------------------
// Validators (conformance/flags/evaluation.json keyCases & enumValueCases)
// ---------------------------------------------------------------------------

const FLAG_KEY_RE = /^[a-z][a-z0-9._-]{0,99}$/;
const FLAG_ENUM_VALUE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function isValidFlagKey(key: string): boolean {
  return FLAG_KEY_RE.test(key);
}

export function isValidFlagEnumValue(value: string): boolean {
  return FLAG_ENUM_VALUE_RE.test(value);
}

// ---------------------------------------------------------------------------
// SemVer 2.0.0 §11 Parsing & Comparison (flags.md §4.2)
// ---------------------------------------------------------------------------

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

const SEMVER_CORE_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SEMVER_NUMERIC_ID_RE = /^(0|[1-9]\d*)$/;
const SEMVER_IDENT_RE = /^[0-9A-Za-z-]+$/;

function parseSemver(raw: string): ParsedSemver | null {
  let s = raw;
  if (s.startsWith("v")) {
    s = s.slice(1);
  }
  const plusIdx = s.indexOf("+");
  if (plusIdx >= 0) {
    const build = s.slice(plusIdx + 1);
    if (build.length === 0) return null;
    s = s.slice(0, plusIdx);
  }
  let prerelease: string[] = [];
  const dashIdx = s.indexOf("-");
  if (dashIdx >= 0) {
    const preStr = s.slice(dashIdx + 1);
    s = s.slice(0, dashIdx);
    if (preStr.length === 0) return null;
    const parts = preStr.split(".");
    for (const part of parts) {
      if (part.length === 0 || !SEMVER_IDENT_RE.test(part)) return null;
      if (/^\d+$/.test(part) && part.length > 1 && part.startsWith("0")) return null;
    }
    prerelease = parts;
  }
  const m = SEMVER_CORE_RE.exec(s);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
  };
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1; // release > prerelease
  if (bPre.length === 0) return -1;

  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ai = aPre[i]!;
    const bi = bPre[i]!;
    if (ai === bi) continue;
    const aNum = SEMVER_NUMERIC_ID_RE.test(ai);
    const bNum = SEMVER_NUMERIC_ID_RE.test(bi);
    if (aNum && bNum) {
      const av = BigInt(ai);
      const bv = BigInt(bi);
      if (av !== bv) return av < bv ? -1 : 1;
    } else if (aNum) {
      return -1; // numeric sorts before alphanumeric
    } else if (bNum) {
      return 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }
  if (aPre.length === bPre.length) return 0;
  return aPre.length < bPre.length ? -1 : 1;
}

// ---------------------------------------------------------------------------
// Deterministic Flag Evaluation Engine (flags.md §4, conformance/flags/evaluation.json)
// ---------------------------------------------------------------------------

function resolveSingleAttribute(evalCtx: FlagEvalContext, attr: string): string | undefined {
  switch (attr) {
    case "client":
      return evalCtx.client;
    case "principal":
      return evalCtx.principal;
    case "principalKind":
      return evalCtx.principalKind;
    case "tier":
      return evalCtx.tier;
    default:
      if (attr.startsWith("attr.")) {
        const key = attr.slice(5);
        return key.length > 0 ? evalCtx.attrs?.[key] : undefined;
      }
      return undefined;
  }
}

function matchClause(clause: FlagClause, evalCtx: FlagEvalContext): boolean {
  if (clause.values.length === 0) return false;

  if (clause.attribute === "role") {
    const roles = evalCtx.roles;
    if (!roles || roles.length === 0) return false; // fail-closed
    switch (clause.op) {
      case "eq":
      case "in":
        return roles.some((r) => clause.values.includes(r));
      case "neq":
      case "not_in":
        return roles.every((r) => !clause.values.includes(r));
      case "prefix":
        return roles.some((r) => clause.values.some((p) => p.length > 0 && r.startsWith(p)));
      case "semver_gte":
      case "semver_lt":
        return false;
    }
  }

  const val = resolveSingleAttribute(evalCtx, clause.attribute);
  if (val === undefined || val.length === 0) return false; // fail-closed

  switch (clause.op) {
    case "eq":
    case "in":
      return clause.values.includes(val);
    case "neq":
    case "not_in":
      return !clause.values.includes(val);
    case "prefix":
      return clause.values.some((p) => p.length > 0 && val.startsWith(p));
    case "semver_gte":
    case "semver_lt": {
      const targetRaw = clause.values[0];
      if (targetRaw === undefined) return false;
      const lhs = parseSemver(val);
      const rhs = parseSemver(targetRaw);
      if (!lhs || !rhs) return false;
      const cmp = compareSemver(lhs, rhs);
      return clause.op === "semver_gte" ? cmp >= 0 : cmp < 0;
    }
  }
}

function matchRollout(
  rollout: FlagRollout,
  salt: string,
  flagKey: string,
  evalCtx: FlagEvalContext,
): boolean {
  if (rollout.percent <= 0) return false;
  if (rollout.percent >= 100) return true;

  const bucketBy = rollout.bucketBy && rollout.bucketBy.length > 0 ? rollout.bucketBy : "client";
  let bucketVal: string | undefined;
  if (bucketBy === "client") {
    bucketVal = evalCtx.client;
  } else if (bucketBy === "principal") {
    bucketVal = evalCtx.principal;
  } else if (bucketBy.startsWith("attr.")) {
    const key = bucketBy.slice(5);
    bucketVal = key.length > 0 ? evalCtx.attrs?.[key] : undefined;
  }
  if (!bucketVal || bucketVal.length === 0) return false;

  const digest = createHash("sha256")
    .update(`${salt}:${flagKey}:${bucketVal}`, "utf8")
    .digest();
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const u = view.getBigUint64(0, false);
  return Number(u % 100n) < rollout.percent;
}

function matchRule(
  rule: FlagRule,
  salt: string,
  flagKey: string,
  evalCtx: FlagEvalContext,
): boolean {
  for (const clause of rule.clauses ?? []) {
    if (!matchClause(clause, evalCtx)) return false;
  }
  if (rule.rollout !== undefined) {
    if (!matchRollout(rule.rollout, salt, flagKey, evalCtx)) return false;
  }
  return true;
}

function isValidResolvedValue(def: FlagDef, candidate: unknown): candidate is boolean | string {
  if (def.valueType === "BOOL") {
    return typeof candidate === "boolean";
  }
  return (
    typeof candidate === "string" &&
    Array.isArray(def.allowedValues) &&
    def.allowedValues.includes(candidate)
  );
}

function finishEval(
  def: FlagDef,
  candidate: unknown,
  reason: FlagEvalReason,
  ruleId: string,
): FlagEvalResult {
  if (!isValidResolvedValue(def, candidate)) {
    return { value: def.defaultValue, reason: "FALLBACK_ERROR", ruleId: "" };
  }
  return { value: candidate, reason, ruleId };
}

function findClientOverride(
  state: FlagState,
  client: string,
): FlagClientOverride | undefined {
  const overrides = state.clientOverrides;
  if (!overrides || client.length === 0) return undefined;
  const direct = overrides[client];
  if (direct !== undefined) return direct;
  for (const ov of Object.values(overrides)) {
    if (ov.clientIdentifier === client) {
      return ov;
    }
  }
  return undefined;
}

/**
 * Evaluates a single code-declared flag against an immutable `FlagState` and `FlagEvalContext`,
 * following the exact 4-step precedence in `docs/contracts/flags.md` §4.
 */
export function evaluateFlag(
  def: FlagDef,
  state: FlagState | null | undefined,
  evalCtx: FlagEvalContext,
): FlagEvalResult {
  // 1. Absent from snapshot
  if (!state) {
    return { value: def.defaultValue, reason: "CODE_DEFAULT", ruleId: "" };
  }

  // 2. Master kill switch
  if (state.killed) {
    const offValue = def.valueType === "BOOL" ? false : def.defaultValue;
    return { value: offValue, reason: "KILLED", ruleId: "" };
  }

  const salt = state.salt ?? "";

  // 3. Per-client override (exact key or clientIdentifier alias)
  const override = findClientOverride(state, evalCtx.client);
  if (override) {
    for (const subRule of override.subRules ?? []) {
      if (matchRule(subRule, salt, def.key, evalCtx)) {
        return finishEval(def, subRule.value, "CLIENT_RULE", subRule.id);
      }
    }
    if (override.value !== undefined && override.value !== null) {
      return finishEval(def, override.value, "CLIENT_OVERRIDE", "");
    }
  }

  // 4. Global targeting rules
  for (const rule of state.rules ?? []) {
    if (matchRule(rule, salt, def.key, evalCtx)) {
      return finishEval(def, rule.value, "GLOBAL_RULE", rule.id);
    }
  }

  // 5. Global default override else code default
  if (state.defaultValue !== undefined && state.defaultValue !== null) {
    return finishEval(def, state.defaultValue, "GLOBAL_DEFAULT", "");
  }
  return { value: def.defaultValue, reason: "CODE_DEFAULT", ruleId: "" };
}

/**
 * Evaluates all declared flags marked `exposeToClient: true` into a flat `key -> value` map
 * for browser/mobile bootstrap (`docs/contracts/flags.md` §4.4).
 */
export function evaluateClientExposedFlags(
  defs: readonly FlagDef[],
  snapshot: FlagSnapshot | null | undefined,
  evalCtx: FlagEvalContext,
): { readonly revision: string; readonly flags: Readonly<Record<string, boolean | string>> } {
  const byKey = new Map<string, FlagState>();
  for (const st of snapshot?.flags ?? []) {
    byKey.set(st.key, st);
  }
  const out: Record<string, boolean | string> = {};
  for (const def of defs) {
    if (!def.exposeToClient) continue;
    out[def.key] = evaluateFlag(def, byKey.get(def.key), evalCtx).value;
  }
  return {
    revision: snapshot?.revision ?? "",
    flags: out,
  };
}

// ---------------------------------------------------------------------------
// SSE Stream Parser (`GET /api/applications/{app}/flags/watch`)
// ---------------------------------------------------------------------------

export interface FlagsSseEvent {
  readonly event: string;
  readonly revision: string | null;
}

/**
 * Parses SSE text frames from `GET /api/applications/{app}/flags/watch`, returning revision events
 * (matching `go/logres/platformflags.go` `Watch`).
 */
export function parseFlagsSseEvents(raw: string): readonly FlagsSseEvent[] {
  const events: FlagsSseEvent[] = [];
  let eventName = "";
  let dataLines: string[] = [];

  const flush = (): void => {
    if (dataLines.length === 0) {
      eventName = "";
      return;
    }
    const ev = eventName;
    const payload = dataLines.join("\n");
    eventName = "";
    dataLines = [];
    if (ev !== "" && ev !== "rev") {
      return;
    }
    let revision: string | null = null;
    try {
      const parsed = JSON.parse(payload) as unknown;
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        typeof (parsed as Record<string, unknown>)["revision"] === "string"
      ) {
        revision = (parsed as Record<string, unknown>)["revision"] as string;
      }
    } catch {
      revision = null;
    }
    events.push({ event: ev || "rev", revision });
  };

  for (const rawLine of raw.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      flush();
      continue;
    }
    if (line.startsWith(":")) {
      continue;
    }
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trim());
    }
  }
  flush();
  return events;
}

// ---------------------------------------------------------------------------
// PlatformFlagsClient (SnapshotSource + Management + Direct Evaluation)
// ---------------------------------------------------------------------------

export type PlatformFlagsClientSource =
  | { readonly platform: PlatformClient }
  | {
      readonly application: string;
      readonly httpClient: ServiceClient;
      readonly enabled?: boolean;
    };

export type PlatformFlagsClientOptions = PlatformFlagsClientSource & {
  /** Optional code-declared flag definitions for local evaluation and syncing. */
  readonly definitions?: readonly FlagDef[];
  /** Threshold after which the informational `flags` health check reports down (default 5m). */
  readonly staleThresholdMs?: number;
  readonly clock?: Clock;
  readonly logger?: Logger;
};

export interface LoadSnapshotResult {
  readonly changed: boolean;
  readonly snapshot: FlagSnapshot;
}

const DEFAULT_STALE_THRESHOLD_MS = 5 * 60_000;

function resolveFlagsPlatform(opts: PlatformFlagsClientOptions): PlatformClient {
  if ("platform" in opts) return opts.platform;
  return new PlatformClient({
    application: opts.application,
    httpClient: opts.httpClient,
    enabled: opts.enabled ?? true,
    clock: opts.clock,
    logger: opts.logger,
  });
}

function stripEtagQuotes(etag: string): string {
  let s = etag.trim();
  if (s.startsWith("W/")) s = s.slice(2);
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1);
  }
  return s;
}

function parseSnapshotBody(raw: unknown, etagHeader: string | undefined): FlagSnapshot | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  let revision = typeof obj["revision"] === "string" ? obj["revision"] : "";
  if (revision.length === 0 && etagHeader && etagHeader.length > 0) {
    revision = stripEtagQuotes(etagHeader);
  }
  const application =
    typeof obj["application"] === "string" ? obj["application"] : undefined;
  const rawFlags = Array.isArray(obj["flags"]) ? obj["flags"] : [];
  const flags: FlagState[] = [];
  for (const item of rawFlags) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const f = item as Record<string, unknown>;
    if (typeof f["key"] !== "string") continue;
    const valueType: FlagValueType = f["valueType"] === "ENUM" ? "ENUM" : "BOOL";
    flags.push({
      key: f["key"],
      valueType,
      killed: f["killed"] === true,
      ...(f["defaultValue"] !== undefined ? { defaultValue: f["defaultValue"] as boolean | string | null } : {}),
      ...(typeof f["salt"] === "string" ? { salt: f["salt"] } : {}),
      ...(Array.isArray(f["rules"]) ? { rules: f["rules"] as FlagRule[] } : {}),
      ...(f["clientOverrides"] !== null &&
      typeof f["clientOverrides"] === "object" &&
      !Array.isArray(f["clientOverrides"])
        ? { clientOverrides: f["clientOverrides"] as Record<string, FlagClientOverride> }
        : {}),
    });
  }
  return {
    ...(application !== undefined ? { application } : {}),
    revision,
    flags,
  };
}

/**
 * Adapter for querying, syncing, and managing FlowCatalyst platform feature flags
 * (`docs/contracts/flags.md` §5, `go/logres/platformflags.go`).
 *
 * - Loads immutable snapshots with conditional GET (`If-None-Match` / `304 Not Modified`).
 * - Learns `clientIdentifier -> clientId` aliases on `PlatformClient`.
 * - Evaluates declared flags purely in-memory with `staleIfError` resilience.
 * - Exposes management mutations forwarding `X-On-Behalf-Of`.
 */
export class PlatformFlagsClient {
  readonly platform: PlatformClient;
  readonly #defs: readonly FlagDef[];
  readonly #byKey: ReadonlyMap<string, FlagDef>;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #staleThresholdMs: number;

  #lastSnapshot: FlagSnapshot = { revision: "", flags: [] };
  #byStateKey = new Map<string, FlagState>();
  #lastLoadedMs: number | undefined;

  constructor(opts: PlatformFlagsClientOptions) {
    this.platform = resolveFlagsPlatform(opts);
    const defs = [...(opts.definitions ?? [])];
    const byKey = new Map<string, FlagDef>();
    for (const d of defs) {
      byKey.set(d.key, d);
    }
    this.#defs = defs;
    this.#byKey = byKey;
    this.#clock = opts.clock ?? this.platform.clock ?? systemClock();
    this.#logger = opts.logger ?? this.platform.logger ?? noopLogger();
    this.#staleThresholdMs = opts.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;
  }

  get application(): string {
    return this.platform.application;
  }

  get definitions(): readonly FlagDef[] {
    return this.#defs;
  }

  snapshot(): FlagSnapshot {
    return this.#lastSnapshot;
  }

  revision(): string {
    return this.#lastSnapshot.revision;
  }

  lastLoadedMs(): number | undefined {
    return this.#lastLoadedMs;
  }

  /**
   * Conditional GET `GET /api/applications/{app}/flags/snapshot` with optional `If-None-Match`.
   * Returns `{ changed: false, snapshot }` on `304 Not Modified`.
   */
  async loadSnapshot(sinceRevision?: string): Promise<Result<LoadSnapshotResult, PlatformError>> {
    const headers: Record<string, string> = {};
    const rev = sinceRevision !== undefined ? sinceRevision.replace(/^"|"$/g, "") : "";
    if (rev.length > 0) {
      headers["If-None-Match"] = `"${rev}"`;
    }

    const rawRes = await this.platform.sendRaw("GET", "/api/applications/{app}/flags/snapshot", {
      pathParams: { app: this.application },
      headers,
    });
    if (!rawRes.ok) return rawRes;

    const resp = rawRes.value;
    if (resp.status === 304) {
      this.#lastLoadedMs = this.#clock.monotonicMs();
      return ok({ changed: false, snapshot: this.#lastSnapshot });
    }

    const parsedRes = interpretPlatformResponse(resp, { classifyRejected: true, expectJson: true });
    if (!parsedRes.ok) return parsedRes;

    const snap = parseSnapshotBody(parsedRes.value, resp.header("etag"));
    if (!snap) {
      return err(
        platformError(
          "other",
          resp.status,
          "",
          "",
          "the platform's feature-flag snapshot could not be read",
        ),
      );
    }

    // Learn clientIdentifier -> clientId aliases on PlatformClient for canonical cache consistency
    const stateMap = new Map<string, FlagState>();
    for (const st of snap.flags) {
      stateMap.set(st.key, st);
      if (st.clientOverrides) {
        for (const [clientId, ov] of Object.entries(st.clientOverrides)) {
          if (ov.clientIdentifier) {
            this.platform.rememberClientAlias(ov.clientIdentifier, clientId);
          }
        }
      }
    }

    this.#lastSnapshot = snap;
    this.#byStateKey = stateMap;
    this.#lastLoadedMs = this.#clock.monotonicMs();
    return ok({ changed: true, snapshot: snap });
  }

  /**
   * Reloads the snapshot using the last known revision (`If-None-Match`).
   * On failure, logs a `WARN` and keeps serving the previous snapshot (`staleIfError`).
   */
  async refresh(): Promise<Result<LoadSnapshotResult, PlatformError>> {
    const res = await this.loadSnapshot(this.#lastSnapshot.revision);
    if (!res.ok) {
      this.#logger.warn("platform feature-flag snapshot refresh failed; keeping previous snapshot", {
        application: this.application,
        error: res.error.message,
      });
    }
    return res;
  }

  /** Evaluates a declared flag (or an ad-hoc `FlagDef`) purely in-memory against the active snapshot. */
  evaluate(keyOrDef: string | FlagDef, evalCtx: FlagEvalContext): FlagEvalResult {
    const def = typeof keyOrDef === "string" ? this.#byKey.get(keyOrDef) : keyOrDef;
    if (!def) {
      throw new Error(`unknown feature flag '${String(keyOrDef)}'`);
    }
    return evaluateFlag(def, this.#byStateKey.get(def.key), evalCtx);
  }

  evaluateBool(key: string, evalCtx: FlagEvalContext): boolean {
    const res = this.evaluate(key, evalCtx);
    return Boolean(res.value);
  }

  evaluateEnum<T extends string = string>(key: string, evalCtx: FlagEvalContext): T {
    const res = this.evaluate(key, evalCtx);
    return String(res.value) as T;
  }

  evaluateClientExposed(evalCtx: FlagEvalContext): {
    readonly revision: string;
    readonly flags: Readonly<Record<string, boolean | string>>;
  } {
    return evaluateClientExposedFlags(this.#defs, this.#lastSnapshot, evalCtx);
  }

  /** `POST /api/applications/{app}/flags/sync`: syncs code-declared flag metadata. */
  async syncDefinitions(
    defs: readonly FlagDef[] = this.#defs,
  ): Promise<Result<FlagSyncResult, PlatformError>> {
    const body = {
      flags: defs.map((d) => {
        const item: Record<string, unknown> = {
          key: d.key,
          valueType: d.valueType,
          defaultValue: d.defaultValue,
        };
        if (d.allowedValues && d.allowedValues.length > 0) {
          item["allowedValues"] = [...d.allowedValues];
        }
        if (d.description && d.description.length > 0) item["description"] = d.description;
        if (d.lifecycle) item["lifecycle"] = d.lifecycle;
        if (d.governance) item["governance"] = d.governance;
        if (d.exposeToClient === true) item["exposeToClient"] = true;
        if (d.reviewAfter && d.reviewAfter.length > 0) item["reviewAfter"] = d.reviewAfter;
        return item;
      }),
    };

    const res = await this.platform.exchange("POST", "/api/applications/{app}/flags/sync", {
      pathParams: { app: this.application },
      json: body,
    });
    if (!res.ok) return res;

    if (res.value === null || typeof res.value !== "object" || Array.isArray(res.value)) {
      return err(
        platformError(
          "other",
          200,
          "",
          "",
          "the platform's answer to the feature-flag sync could not be read",
        ),
      );
    }
    const obj = res.value as Record<string, unknown>;
    return ok({
      applicationCode:
        typeof obj["applicationCode"] === "string" ? obj["applicationCode"] : this.application,
      created: typeof obj["created"] === "number" ? obj["created"] : 0,
      updated: typeof obj["updated"] === "number" ? obj["updated"] : 0,
      orphaned: typeof obj["orphaned"] === "number" ? obj["orphaned"] : 0,
      syncedKeys: Array.isArray(obj["syncedKeys"])
        ? obj["syncedKeys"].filter((v): v is string => typeof v === "string")
        : [],
      revision: typeof obj["revision"] === "string" ? obj["revision"] : "",
    });
  }

  /** `PATCH /api/applications/{app}/flags/{key}` with optional `X-On-Behalf-Of`. */
  async updateFlag(
    key: string,
    input: UpdateFlagInput,
    opts?: { readonly onBehalfOf?: string | null },
  ): Promise<Result<void, PlatformError>> {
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

    const res = await this.platform.exchange("PATCH", "/api/applications/{app}/flags/{key}", {
      pathParams: { app: this.application, key },
      json: body,
      onBehalfOf: opts?.onBehalfOf,
    });
    if (!res.ok) return res;
    return ok(undefined);
  }

  /** `PUT /api/applications/{app}/flags/{key}/clients/{clientId}` with optional `X-On-Behalf-Of`. */
  async setClientOverride(
    key: string,
    clientId: string,
    input: ClientOverrideInput,
    opts?: { readonly onBehalfOf?: string | null },
  ): Promise<Result<void, PlatformError>> {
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

    const res = await this.platform.exchange(
      "PUT",
      "/api/applications/{app}/flags/{key}/clients/{clientId}",
      {
        pathParams: { app: this.application, key, clientId },
        json: body,
        onBehalfOf: opts?.onBehalfOf,
      },
    );
    if (!res.ok) return res;
    return ok(undefined);
  }

  /** `DELETE /api/applications/{app}/flags/{key}/clients/{clientId}` with optional `X-On-Behalf-Of`. */
  async deleteClientOverride(
    key: string,
    clientId: string,
    opts?: { readonly onBehalfOf?: string | null },
  ): Promise<Result<void, PlatformError>> {
    const res = await this.platform.exchange(
      "DELETE",
      "/api/applications/{app}/flags/{key}/clients/{clientId}",
      {
        pathParams: { app: this.application, key, clientId },
        onBehalfOf: opts?.onBehalfOf,
      },
    );
    if (!res.ok) return res;
    return ok(undefined);
  }

  /** `DELETE /api/applications/{app}/flags/{key}` with optional `X-On-Behalf-Of`. */
  async deleteOrphan(
    key: string,
    opts?: { readonly onBehalfOf?: string | null },
  ): Promise<Result<void, PlatformError>> {
    const res = await this.platform.exchange("DELETE", "/api/applications/{app}/flags/{key}", {
      pathParams: { app: this.application, key },
      onBehalfOf: opts?.onBehalfOf,
    });
    if (!res.ok) return res;
    return ok(undefined);
  }

  /**
   * Informational health check (`docs/contracts/flags.md` §8):
   * `up` when loaded and fresher than `staleThresholdMs`, `down` when never loaded or stale.
   */
  healthCheck(opts?: { readonly staleThresholdMs?: number }): HealthCheckFn {
    const thresholdMs = opts?.staleThresholdMs ?? this.#staleThresholdMs;
    return async (): Promise<CheckResult> => {
      if (this.#lastLoadedMs === undefined) {
        return { status: "down", reason: "feature flag snapshot has not been loaded yet" };
      }
      const ageMs = this.#clock.monotonicMs() - this.#lastLoadedMs;
      if (ageMs > thresholdMs) {
        return {
          status: "down",
          reason: `feature flag snapshot age ${Math.round(ageMs / 1000)}s exceeds ${Math.round(thresholdMs / 1000)}s`,
        };
      }
      return { status: "up" };
    };
  }
}
