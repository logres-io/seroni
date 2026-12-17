import { createHash } from "node:crypto";
import {
  ErrorKind,
  err,
  ok,
  serviceError,
  type Context,
  type Result,
  type ServiceError,
} from "@seroni/core";
import {
  isValidFlagValue,
  offValue,
  type FlagDefinition,
  type FlagValue,
  type ValueType,
} from "./flag.ts";

/** Explains which step of the deterministic evaluation order produced an `EvalResult`. */
export const EvalReason = {
  CODE_DEFAULT: "CODE_DEFAULT",
  KILLED: "KILLED",
  CLIENT_RULE: "CLIENT_RULE",
  CLIENT_OVERRIDE: "CLIENT_OVERRIDE",
  GLOBAL_RULE: "GLOBAL_RULE",
  GLOBAL_DEFAULT: "GLOBAL_DEFAULT",
  FALLBACK_ERROR: "FALLBACK_ERROR",
} as const;

export type EvalReason = (typeof EvalReason)[keyof typeof EvalReason];

/** Fixed set of 7 supported clause operators (`docs/contracts/flags.md` §4.2). */
export const ClauseOp = {
  EQ: "eq",
  NEQ: "neq",
  IN: "in",
  NOT_IN: "not_in",
  PREFIX: "prefix",
  SEMVER_GTE: "semver_gte",
  SEMVER_LT: "semver_lt",
} as const;

export type ClauseOp = (typeof ClauseOp)[keyof typeof ClauseOp];

/** Strictly parses a `ClauseOp`. */
export function parseClauseOp(raw: string): ClauseOp | undefined {
  switch (raw) {
    case ClauseOp.EQ:
      return ClauseOp.EQ;
    case ClauseOp.NEQ:
      return ClauseOp.NEQ;
    case ClauseOp.IN:
      return ClauseOp.IN;
    case ClauseOp.NOT_IN:
      return ClauseOp.NOT_IN;
    case ClauseOp.PREFIX:
      return ClauseOp.PREFIX;
    case ClauseOp.SEMVER_GTE:
      return ClauseOp.SEMVER_GTE;
    case ClauseOp.SEMVER_LT:
      return ClauseOp.SEMVER_LT;
    default:
      return undefined;
  }
}

/** Explicit evaluation context derived from `@seroni/core` `Context` plus optional roles/attrs. */
export interface EvalContext {
  readonly client: string;
  readonly principal?: string;
  readonly principalKind?: string;
  readonly tier?: string;
  readonly roles?: readonly string[];
  readonly attrs?: Readonly<Record<string, string>>;
}

/** Builds an `EvalContext` from an explicit framework `Context`. */
export function evalContextFromContext(
  ctx: Context,
  extra?: {
    readonly tier?: string;
    readonly principalKind?: string;
    readonly roles?: readonly string[];
    readonly attrs?: Readonly<Record<string, string>>;
  },
): EvalContext {
  const principalKind =
    extra?.principalKind ??
    (ctx.principal !== undefined ? ctx.principal.kind.toUpperCase() : undefined);
  const tier = extra?.tier ?? ctx.tier;
  return Object.freeze({
    client: ctx.client,
    ...(ctx.principal !== undefined ? { principal: ctx.principal.id } : {}),
    ...(principalKind !== undefined ? { principalKind } : {}),
    ...(tier !== undefined ? { tier } : {}),
    ...(extra?.roles !== undefined ? { roles: [...extra.roles] } : {}),
    ...(extra?.attrs !== undefined ? { attrs: { ...extra.attrs } } : {}),
  });
}

/** Returns a copy of `evalCtx` with `roles` attached. */
export function withRoles(evalCtx: EvalContext, roles: readonly string[]): EvalContext {
  return Object.freeze({
    ...evalCtx,
    roles: [...roles],
  });
}

/** Returns a copy of `evalCtx` with `attr.<key> = value` attached. */
export function withAttr(evalCtx: EvalContext, key: string, value: string): EvalContext {
  return Object.freeze({
    ...evalCtx,
    attrs: {
      ...(evalCtx.attrs ?? {}),
      [key]: value,
    },
  });
}

/** Returns a copy of `evalCtx` merging all entries of `attrs`. */
export function withAttrs(
  evalCtx: EvalContext,
  attrs: Readonly<Record<string, string>>,
): EvalContext {
  return Object.freeze({
    ...evalCtx,
    attrs: {
      ...(evalCtx.attrs ?? {}),
      ...attrs,
    },
  });
}

/** Returns a copy of `evalCtx` with `tier` attached. */
export function withTier(evalCtx: EvalContext, tier: string): EvalContext {
  return Object.freeze({
    ...evalCtx,
    tier,
  });
}

/** One targeting clause matching an attribute with an operator and non-empty values. */
export interface Clause {
  readonly attribute: string;
  readonly op: ClauseOp;
  readonly values: readonly string[];
}

/** Deterministic percentage rollout configuration on a rule. */
export interface Rollout {
  readonly percent: number;
  readonly bucketBy?: string;
}

/** Ordered targeting rule (clauses are ANDed; optional percentage rollout). */
export interface Rule {
  readonly id: string;
  readonly clauses: readonly Clause[];
  readonly rollout?: Rollout | null;
  readonly value: unknown;
}

/** Per-client override state. */
export interface ClientOverride {
  readonly clientIdentifier?: string;
  readonly locked?: boolean;
  readonly value?: unknown;
  readonly subRules?: readonly Rule[];
}

/** Runtime state of one flag inside a `Snapshot`. */
export interface FlagState {
  readonly key: string;
  readonly valueType: ValueType;
  readonly killed?: boolean;
  readonly defaultValue?: unknown;
  readonly salt?: string;
  readonly rules?: readonly Rule[];
  readonly clientOverrides?: Readonly<Record<string, ClientOverride>>;
}

/** Immutable revisioned snapshot of runtime flag states for an application. */
export interface Snapshot {
  readonly application?: string;
  readonly revision: string;
  readonly flags: readonly FlagState[];
}

/** Typed evaluation outcome carrying value, reason, and optional matched rule id. */
export interface EvalResult<T extends FlagValue = FlagValue> {
  readonly value: T;
  readonly reason: EvalReason;
  readonly ruleId: string;
}

/** Flat, server-evaluated flag map safe to send to browsers and mobile devices. */
export interface ClientExposedSnapshot {
  readonly revision: string;
  readonly flags: Readonly<Record<string, FlagValue>>;
}

function validationErr(message: string): ServiceError {
  return serviceError(400, "VALIDATION", message, {}, { kind: ErrorKind.VALIDATION });
}

function isValidAttribute(attr: string): boolean {
  switch (attr) {
    case "client":
    case "principal":
    case "principalKind":
    case "tier":
    case "role":
      return true;
    default:
      if (attr.startsWith("attr.")) {
        const name = attr.slice("attr.".length);
        return name.length > 0 && Buffer.byteLength(name, "utf8") <= 64;
      }
      return false;
  }
}

/** Validates a targeting clause's attribute, operator, and values. */
export function validateClause(clause: Clause): Result<void, ServiceError> {
  if (!isValidAttribute(clause.attribute)) {
    return err(validationErr(`invalid clause attribute '${clause.attribute}'`));
  }
  if (parseClauseOp(clause.op) === undefined) {
    return err(validationErr(`invalid clause operator '${String(clause.op)}'`));
  }
  if (clause.values.length === 0) {
    return err(validationErr(`clause on '${clause.attribute}' requires at least one value`));
  }
  if (clause.op === ClauseOp.SEMVER_GTE || clause.op === ClauseOp.SEMVER_LT) {
    const first = clause.values[0];
    if (first === undefined || parseSemver(first) === undefined) {
      return err(
        validationErr(`clause on '${clause.attribute}' has invalid semver '${first ?? ""}'`),
      );
    }
  }
  return ok(undefined);
}

/** Validates rollout bounds (`0..100`) and `bucketBy` attribute. */
export function validateRollout(rollout: Rollout): Result<void, ServiceError> {
  if (!Number.isInteger(rollout.percent) || rollout.percent < 0 || rollout.percent > 100) {
    return err(validationErr(`rollout percent ${rollout.percent} must be an integer 0..100`));
  }
  const by = rollout.bucketBy ?? "";
  if (by === "" || by === "client" || by === "principal") {
    return ok(undefined);
  }
  if (by.startsWith("attr.")) {
    const name = by.slice("attr.".length);
    if (name.length > 0 && Buffer.byteLength(name, "utf8") <= 64) {
      return ok(undefined);
    }
  }
  return err(validationErr(`invalid rollout bucketBy '${by}'`));
}

/** Validates a targeting rule against `def`'s value constraints. */
export function validateRule(rule: Rule, def: FlagDefinition): Result<void, ServiceError> {
  if (rule.id.trim().length === 0) {
    return err(validationErr("rule id is required"));
  }
  for (const clause of rule.clauses) {
    const cRes = validateClause(clause);
    if (!cRes.ok) {
      return err(validationErr(`rule '${rule.id}': ${cRes.error.message}`));
    }
  }
  if (rule.rollout !== undefined && rule.rollout !== null) {
    const rRes = validateRollout(rule.rollout);
    if (!rRes.ok) {
      return err(validationErr(`rule '${rule.id}': ${rRes.error.message}`));
    }
  }
  if (!isValidFlagValue(def, rule.value)) {
    return err(
      validationErr(
        `rule '${rule.id}': value ${JSON.stringify(rule.value)} is invalid for flag '${def.key}' (${def.valueType})`,
      ),
    );
  }
  return ok(undefined);
}

/** Parsed SemVer 2.0.0 structure. */
export interface ParsedSemver {
  readonly major: bigint;
  readonly minor: bigint;
  readonly patch: bigint;
  readonly pre: readonly string[];
}

const MAX_UINT64 = (1n << 64n) - 1n;

function parseSemverNum(raw: string): bigint | undefined {
  if (raw.length === 0) return undefined;
  if (raw.length > 1 && raw.charCodeAt(0) === 48) return undefined; // leading zero
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c < 48 || c > 57) return undefined;
  }
  const n = BigInt(raw);
  return n <= MAX_UINT64 ? n : undefined;
}

/**
 * Parses a SemVer 2.0.0 string per `docs/contracts/flags.md` §4.2:
 * optional leading `v`, `MAJOR.MINOR.PATCH`, optional `-prerelease`, optional `+build` (ignored).
 */
export function parseSemver(raw: string): ParsedSemver | undefined {
  let s = raw.startsWith("v") ? raw.slice(1) : raw;
  const plusIdx = s.indexOf("+");
  if (plusIdx >= 0) {
    s = s.slice(0, plusIdx);
  }
  let pre: string[] = [];
  const dashIdx = s.indexOf("-");
  if (dashIdx >= 0) {
    const prePart = s.slice(dashIdx + 1);
    if (prePart.length === 0) return undefined;
    pre = prePart.split(".");
    for (const id of pre) {
      if (id.length === 0) return undefined;
    }
    s = s.slice(0, dashIdx);
  }
  const parts = s.split(".");
  if (parts.length !== 3) return undefined;
  const major = parseSemverNum(parts[0]!);
  const minor = parseSemverNum(parts[1]!);
  const patch = parseSemverNum(parts[2]!);
  if (major === undefined || minor === undefined || patch === undefined) {
    return undefined;
  }
  return { major, minor, patch, pre };
}

/** Compares two parsed SemVer values per SemVer 2.0.0 §11 (`-1`, `0`, or `1`). */
export function compareSemver(a: ParsedSemver, b: ParsedSemver): -1 | 0 | 1 {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const aHasPre = a.pre.length > 0;
  const bHasPre = b.pre.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre && bHasPre) return 1; // release > prerelease
  if (aHasPre && !bHasPre) return -1;

  const minLen = Math.min(a.pre.length, b.pre.length);
  for (let i = 0; i < minLen; i++) {
    const ap = a.pre[i]!;
    const bp = b.pre[i]!;
    if (ap === bp) continue;
    const an = parseSemverNum(ap);
    const bn = parseSemverNum(bp);
    if (an !== undefined && bn !== undefined) {
      return an < bn ? -1 : 1;
    }
    if (an !== undefined && bn === undefined) {
      return -1; // numeric sorts before alphanumeric
    }
    if (an === undefined && bn !== undefined) {
      return 1;
    }
    return ap < bp ? -1 : 1;
  }
  if (a.pre.length === b.pre.length) return 0;
  return a.pre.length < b.pre.length ? -1 : 1;
}

/**
 * Deterministic rollout bucket `0..99` using SHA-256 big-endian `uint64 % 100`
 * (`docs/contracts/flags.md` §4.3).
 */
export function rolloutBucket(salt: string, flagKey: string, bucketVal: string): number {
  const digest = createHash("sha256")
    .update(`${salt}:${flagKey}:${bucketVal}`, "utf8")
    .digest();
  const u = digest.readBigUInt64BE(0);
  return Number(u % 100n);
}

function lookupSingleAttr(attr: string, evalCtx: EvalContext): string | undefined {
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
        const key = attr.slice("attr.".length);
        return evalCtx.attrs?.[key];
      }
      return undefined;
  }
}

function matchRoleClause(
  op: ClauseOp,
  values: readonly string[],
  roles: readonly string[] | undefined,
): boolean {
  if (!roles || roles.length === 0) return false;
  switch (op) {
    case ClauseOp.EQ:
    case ClauseOp.IN:
      return roles.some((r) => values.includes(r));
    case ClauseOp.NEQ:
    case ClauseOp.NOT_IN:
      return !roles.some((r) => values.includes(r));
    case ClauseOp.PREFIX:
      return roles.some((r) => values.some((p) => p.length > 0 && r.startsWith(p)));
    case ClauseOp.SEMVER_GTE:
    case ClauseOp.SEMVER_LT:
      return false;
  }
}

function matchClause(clause: Clause, evalCtx: EvalContext): boolean {
  if (clause.values.length === 0) return false;
  if (clause.attribute === "role") {
    return matchRoleClause(clause.op, clause.values, evalCtx.roles);
  }
  const val = lookupSingleAttr(clause.attribute, evalCtx);
  if (val === undefined || val.length === 0) {
    return false;
  }
  switch (clause.op) {
    case ClauseOp.EQ:
    case ClauseOp.IN:
      return clause.values.includes(val);
    case ClauseOp.NEQ:
    case ClauseOp.NOT_IN:
      return !clause.values.includes(val);
    case ClauseOp.PREFIX:
      return clause.values.some((p) => p.length > 0 && val.startsWith(p));
    case ClauseOp.SEMVER_GTE: {
      const a = parseSemver(val);
      const b = parseSemver(clause.values[0]!);
      return a !== undefined && b !== undefined && compareSemver(a, b) >= 0;
    }
    case ClauseOp.SEMVER_LT: {
      const a = parseSemver(val);
      const b = parseSemver(clause.values[0]!);
      return a !== undefined && b !== undefined && compareSemver(a, b) < 0;
    }
  }
}

function matchRollout(
  rollout: Rollout,
  salt: string,
  flagKey: string,
  evalCtx: EvalContext,
): boolean {
  if (rollout.percent <= 0) return false;
  if (rollout.percent >= 100) return true;
  const by = rollout.bucketBy && rollout.bucketBy.length > 0 ? rollout.bucketBy : "client";
  let bucketVal: string | undefined;
  if (by === "client") {
    bucketVal = evalCtx.client;
  } else if (by === "principal") {
    bucketVal = evalCtx.principal;
  } else if (by.startsWith("attr.")) {
    bucketVal = evalCtx.attrs?.[by.slice("attr.".length)];
  }
  if (!bucketVal || bucketVal.length === 0) {
    return false;
  }
  return rolloutBucket(salt, flagKey, bucketVal) < rollout.percent;
}

function matchRule(
  rule: Rule,
  salt: string,
  flagKey: string,
  evalCtx: EvalContext,
): boolean {
  for (const clause of rule.clauses) {
    if (!matchClause(clause, evalCtx)) {
      return false;
    }
  }
  if (rule.rollout !== undefined && rule.rollout !== null) {
    return matchRollout(rule.rollout, salt, flagKey, evalCtx);
  }
  return true;
}

function checkedResult(
  def: FlagDefinition,
  raw: unknown,
  reason: EvalReason,
  ruleId: string,
): EvalResult {
  if (!isValidFlagValue(def, raw)) {
    return {
      value: def.defaultValue,
      reason: EvalReason.FALLBACK_ERROR,
      ruleId: "",
    };
  }
  return {
    value: raw,
    reason,
    ruleId,
  };
}

interface IndexedFlag {
  readonly state: FlagState;
  readonly clients: ReadonlyMap<string, ClientOverride>;
}

function buildClientIndex(
  overrides: Readonly<Record<string, ClientOverride>> | undefined,
): ReadonlyMap<string, ClientOverride> {
  const clients = new Map<string, ClientOverride>();
  if (!overrides) return clients;
  for (const [cid, ov] of Object.entries(overrides)) {
    clients.set(cid, ov);
  }
  for (const [cid, ov] of Object.entries(overrides)) {
    const alias = ov.clientIdentifier;
    if (alias && alias.length > 0 && alias !== cid && !clients.has(alias)) {
      clients.set(alias, ov);
    }
  }
  return clients;
}

function evalIndexedFlag(
  def: FlagDefinition,
  indexed: IndexedFlag | undefined,
  evalCtx: EvalContext,
): EvalResult {
  if (!indexed) {
    return {
      value: def.defaultValue,
      reason: EvalReason.CODE_DEFAULT,
      ruleId: "",
    };
  }
  const st = indexed.state;
  const salt = st.salt ?? "";

  // Step 2: master kill switch always wins.
  if (st.killed === true) {
    return {
      value: offValue(def),
      reason: EvalReason.KILLED,
      ruleId: "",
    };
  }

  // Step 3: per-client override (indexed by canonical id and clientIdentifier alias).
  if (evalCtx.client.length > 0 && indexed.clients.size > 0) {
    const ov = indexed.clients.get(evalCtx.client);
    if (ov) {
      if (ov.subRules) {
        for (const r of ov.subRules) {
          if (matchRule(r, salt, def.key, evalCtx)) {
            return checkedResult(def, r.value, EvalReason.CLIENT_RULE, r.id);
          }
        }
      }
      if (ov.value !== null && ov.value !== undefined) {
        return checkedResult(def, ov.value, EvalReason.CLIENT_OVERRIDE, "");
      }
    }
  }

  // Step 4: global targeting rules (ordered, first match wins).
  if (st.rules) {
    for (const r of st.rules) {
      if (matchRule(r, salt, def.key, evalCtx)) {
        return checkedResult(def, r.value, EvalReason.GLOBAL_RULE, r.id);
      }
    }
  }

  // Step 5: stored global default, else code default.
  if (st.defaultValue !== null && st.defaultValue !== undefined) {
    return checkedResult(def, st.defaultValue, EvalReason.GLOBAL_DEFAULT, "");
  }
  return {
    value: def.defaultValue,
    reason: EvalReason.CODE_DEFAULT,
    ruleId: "",
  };
}

/** Pre-indexed immutable snapshot for O(1) hot-path lookups by flag key and client id/alias. */
export class IndexedSnapshot {
  readonly revision: string;
  readonly application: string;
  readonly #byKey: ReadonlyMap<string, IndexedFlag>;

  private constructor(
    application: string,
    revision: string,
    byKey: ReadonlyMap<string, IndexedFlag>,
  ) {
    this.application = application;
    this.revision = revision;
    this.#byKey = byKey;
  }

  static empty(): IndexedSnapshot {
    return new IndexedSnapshot("", "", new Map());
  }

  static fromSnapshot(snapshot: Snapshot): IndexedSnapshot {
    const byKey = new Map<string, IndexedFlag>();
    for (const st of snapshot.flags) {
      byKey.set(st.key, {
        state: st,
        clients: buildClientIndex(st.clientOverrides),
      });
    }
    return new IndexedSnapshot(snapshot.application ?? "", snapshot.revision, byKey);
  }

  flagState(key: string): FlagState | undefined {
    return this.#byKey.get(key)?.state;
  }

  evaluate(def: FlagDefinition, evalCtx: EvalContext): EvalResult {
    return evalIndexedFlag(def, this.#byKey.get(def.key), evalCtx);
  }

  evaluateClientExposed(
    defs: readonly FlagDefinition[],
    evalCtx: EvalContext,
  ): ClientExposedSnapshot {
    const out: Record<string, FlagValue> = {};
    for (const def of defs) {
      if (!def.exposeToClient) continue;
      out[def.key] = this.evaluate(def, evalCtx).value;
    }
    return {
      revision: this.revision,
      flags: out,
    };
  }
}

/** Evaluates `def` against a single optional `FlagState` and `EvalContext`. */
export function evaluateState(
  def: FlagDefinition,
  state: FlagState | null | undefined,
  evalCtx: EvalContext,
): EvalResult {
  if (!state) {
    return {
      value: def.defaultValue,
      reason: EvalReason.CODE_DEFAULT,
      ruleId: "",
    };
  }
  const indexed: IndexedFlag = {
    state,
    clients: buildClientIndex(state.clientOverrides),
  };
  return evalIndexedFlag(def, indexed, evalCtx);
}
