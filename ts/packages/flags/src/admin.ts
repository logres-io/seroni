import {
  ClientId,
  err,
  formatRfc3339,
  hasPermission,
  ok,
  permission,
  type ApplicationCode,
  type Context,
  type Permission,
  type Result,
  type ServiceError,
} from "@seroni/core";
import {
  parseClauseOp,
  type Clause,
  type ClientOverride,
  type EvalContext,
  type EvalReason,
  type Rollout,
  type Rule,
} from "./eval.ts";
import {
  Governance,
  Lifecycle,
  type FlagValue,
  type ValueType,
} from "./flag.ts";
import type { Flags } from "./flags.ts";
import {
  clientForbiddenError,
  flagLockedError,
  flagNotFoundError,
  flagOperatorsOnlyError,
  flagReadOnlyError,
  flagValidationError,
  type ManagedFlag,
} from "./source.ts";

/** Admin section id for feature flags (`docs/contracts/flags.md` §7). */
export const ADMIN_SECTION_ID = "flags";

/** Admin UI path for feature flags (`docs/contracts/flags.md` §7). */
export const ADMIN_SECTION_PATH = "/admin/flags";

/** Returns `{app}:admin:flags:view`. */
export function adminViewPermission(app: ApplicationCode | string): Permission {
  return permission(`${app}:admin:flags:view`);
}

/** Returns `{app}:admin:flags:manage-client` (delegable to clientManaged roles). */
export function adminManageClientPermission(app: ApplicationCode | string): Permission {
  return permission(`${app}:admin:flags:manage-client`);
}

/** Returns `{app}:admin:flags:manage` (operators-only ANCHOR permission). */
export function adminManagePermission(app: ApplicationCode | string): Permission {
  return permission(`${app}:admin:flags:manage`);
}

/** Wire representation of one targeting clause. */
export interface AdminClauseWire {
  readonly attribute: string;
  readonly op: string;
  readonly values: readonly string[];
}

/** Wire representation of a rule's deterministic percentage rollout. */
export interface AdminRolloutWire {
  readonly percent: number;
  readonly bucketBy?: string;
}

/** Wire representation of one ordered targeting rule. */
export interface AdminRuleWire {
  readonly id: string;
  readonly clauses: readonly AdminClauseWire[];
  readonly rollout?: AdminRolloutWire;
  /** null when a request left it out: Go's zero FlagValue, which the flag's own check refuses. */
  readonly value: FlagValue | null;
}

/** Wire representation of one client override. */
export interface AdminClientOverrideWire {
  readonly clientId: string;
  readonly clientIdentifier?: string;
  readonly locked: boolean;
  readonly value?: FlagValue;
  readonly subRules?: readonly AdminRuleWire[];
}

/** Projected feature flag returned by admin list/get/update endpoints. */
export interface AdminFlagItem {
  readonly key: string;
  readonly valueType: ValueType;
  readonly allowedValues?: readonly string[];
  readonly codeDefault: FlagValue;
  readonly description?: string;
  readonly lifecycle: Lifecycle;
  readonly governance: Governance;
  readonly exposeToClient: boolean;
  readonly reviewAfter?: string;
  readonly inCode: boolean;
  readonly killed: boolean;
  readonly defaultOverride?: FlagValue;
  readonly rules?: readonly AdminRuleWire[];
  readonly clientOverrides: readonly AdminClientOverrideWire[];
  readonly version: number;
  readonly updatedAt: string;
}

/** Operator update request body (`PATCH /api/admin/flags/{key}`). */
export interface AdminUpdateFlagBody {
  readonly killed?: boolean;
  readonly defaultOverride?: FlagValue;
  readonly setDefault?: boolean;
  readonly clearDefault?: boolean;
  readonly rules?: readonly AdminRuleWire[];
  readonly setRules?: boolean;
}

/** Client override request body (`PUT /api/admin/flags/{key}/clients/{clientId}`). */
export interface AdminClientOverrideBody {
  readonly value?: FlagValue;
  readonly setValue?: boolean;
  readonly clearValue?: boolean;
  readonly subRules?: readonly AdminRuleWire[];
  readonly setSubRules?: boolean;
  readonly locked?: boolean;
}

/** Simulator request body (`POST /api/admin/flags/{key}/simulate`). */
export interface AdminSimulateBody {
  readonly client: string;
  readonly principal?: string;
  readonly principalKind?: string;
  readonly tier?: string;
  readonly roles?: readonly string[];
  readonly attrs?: Readonly<Record<string, string>>;
}

/** Simulator response body (`POST /api/admin/flags/{key}/simulate`). */
export interface AdminSimulateResult {
  readonly key: string;
  readonly value: FlagValue;
  readonly reason: EvalReason;
  readonly ruleId?: string;
}

/** Descriptor for wiring the headless `flags` section into an admin area. */
export interface AdminFlagsSectionMetadata {
  readonly id: string;
  readonly title: string;
  readonly path: string;
  readonly icon: string;
  readonly description: string;
  readonly viewPermission: Permission;
  readonly manageClientPermission: Permission;
  readonly managePermission: Permission;
  readonly operatorsOnly: boolean;
  readonly operatorsOnlyPermissions: readonly Permission[];
}

/** Returns standard headless admin section metadata (`docs/contracts/flags.md` §7). */
export function adminSectionMetadata(
  app: ApplicationCode | string,
  opts?: { readonly operatorsOnly?: boolean },
): AdminFlagsSectionMetadata {
  const viewPerm = adminViewPermission(app);
  const manageClientPerm = adminManageClientPermission(app);
  const managePerm = adminManagePermission(app);
  const operatorsOnly = opts?.operatorsOnly ?? false;
  return {
    id: ADMIN_SECTION_ID,
    title: "Feature flags",
    path: ADMIN_SECTION_PATH,
    icon: "i-lucide-flag",
    description: "Runtime feature flags, kill switches and per-client overrides.",
    viewPermission: viewPerm,
    manageClientPermission: manageClientPerm,
    managePermission: managePerm,
    operatorsOnly,
    operatorsOnlyPermissions: operatorsOnly
      ? [viewPerm, manageClientPerm, managePerm]
      : [managePerm],
  };
}

/** Aggregate health/governance summary of flags for admin dashboards and CLI inspection. */
export interface FlagsAdminSummary {
  readonly total: number;
  readonly inCode: number;
  readonly orphaned: number;
  readonly killed: number;
  readonly exposedToClient: number;
  readonly clientManaged: number;
  readonly operatorsOnly: number;
  readonly totalClientOverrides: number;
  readonly lockedClientOverrides: number;
  readonly byLifecycle: Readonly<Record<Lifecycle, number>>;
  readonly pastReviewDateKeys: readonly string[];
  readonly orphanedKeys: readonly string[];
  readonly killedKeys: readonly string[];
}

/** Computes a deterministic administrative summary from a list of `ManagedFlag`s. */
export function summarizeFlags(
  flags: readonly ManagedFlag[],
  todayIso?: string,
): FlagsAdminSummary {
  const byLifecycle: Record<Lifecycle, number> = {
    RELEASE: 0,
    EXPERIMENT: 0,
    KILL_SWITCH: 0,
    PERMANENT: 0,
  };
  let inCode = 0;
  let orphaned = 0;
  let killed = 0;
  let exposedToClient = 0;
  let clientManaged = 0;
  let operatorsOnly = 0;
  let totalClientOverrides = 0;
  let lockedClientOverrides = 0;
  const pastReviewDateKeys: string[] = [];
  const orphanedKeys: string[] = [];
  const killedKeys: string[] = [];

  for (const mf of flags) {
    byLifecycle[mf.definition.lifecycle] += 1;
    if (mf.inCode) {
      inCode += 1;
    } else {
      orphaned += 1;
      orphanedKeys.push(mf.definition.key);
    }
    if (mf.state.killed) {
      killed += 1;
      killedKeys.push(mf.definition.key);
    }
    if (mf.definition.exposeToClient) {
      exposedToClient += 1;
    }
    if (mf.definition.governance === Governance.CLIENT_MANAGED) {
      clientManaged += 1;
    } else {
      operatorsOnly += 1;
    }
    if (mf.state.clientOverrides) {
      for (const ov of Object.values(mf.state.clientOverrides)) {
        totalClientOverrides += 1;
        if (ov.locked) lockedClientOverrides += 1;
      }
    }
    if (
      todayIso !== undefined &&
      mf.definition.reviewAfter !== undefined &&
      mf.definition.reviewAfter.length > 0 &&
      mf.definition.reviewAfter < todayIso
    ) {
      pastReviewDateKeys.push(mf.definition.key);
    }
  }

  pastReviewDateKeys.sort();
  orphanedKeys.sort();
  killedKeys.sort();

  return {
    total: flags.length,
    inCode,
    orphaned,
    killed,
    exposedToClient,
    clientManaged,
    operatorsOnly,
    totalClientOverrides,
    lockedClientOverrides,
    byLifecycle,
    pastReviewDateKeys,
    orphanedKeys,
    killedKeys,
  };
}

export interface FlagsAdminServiceOptions {
  readonly application: ApplicationCode | string;
  /**
   * Predicate deciding whether `ctx` belongs to a platform operator (ANCHOR).
   * Defaults to the tier `ANCHOR`.
   */
  readonly isPlatformOperator?: (ctx: Context) => boolean;
}

function isFlagValue(raw: unknown): raw is FlagValue {
  return typeof raw === "boolean" || typeof raw === "string";
}

function rulesToWire(rules: readonly Rule[] | undefined): AdminRuleWire[] | undefined {
  if (!rules || rules.length === 0) return undefined;
  return rules.map((r) => ({
    id: r.id,
    clauses: r.clauses.map((c) => ({
      attribute: c.attribute,
      op: c.op,
      values: [...c.values],
    })),
    ...(r.rollout !== undefined && r.rollout !== null
      ? {
          rollout: {
            percent: r.rollout.percent,
            ...(r.rollout.bucketBy !== undefined && r.rollout.bucketBy.length > 0
              ? { bucketBy: r.rollout.bucketBy }
              : {}),
          },
        }
      : {}),
    value: isFlagValue(r.value) ? r.value : false,
  }));
}

function rulesFromWire(
  rules: readonly AdminRuleWire[] | undefined,
): Result<Rule[], ServiceError> {
  if (!rules || rules.length === 0) return ok([]);
  const out: Rule[] = [];
  for (const r of rules) {
    const clauses: Clause[] = [];
    for (const c of r.clauses) {
      const op = parseClauseOp(c.op);
      if (!op) {
        return err(flagValidationError(`unknown clause operator: ${c.op}`));
      }
      clauses.push({
        attribute: c.attribute,
        op,
        values: [...c.values],
      });
    }
    const rollout: Rollout | undefined =
      r.rollout !== undefined && r.rollout !== null
        ? {
            percent: r.rollout.percent,
            ...(r.rollout.bucketBy !== undefined ? { bucketBy: r.rollout.bucketBy } : {}),
          }
        : undefined;
    out.push({
      id: r.id.trim(),
      clauses,
      ...(rollout !== undefined ? { rollout } : {}),
      value: r.value,
    });
  }
  return ok(out);
}

function findClientOverride(
  overrides: Readonly<Record<string, ClientOverride>> | undefined,
  target: string,
): ClientOverride | undefined {
  if (!overrides) return undefined;
  if (overrides[target]) return overrides[target];
  for (const ov of Object.values(overrides)) {
    if (ov.clientIdentifier && ov.clientIdentifier === target) {
      return ov;
    }
  }
  return undefined;
}

function projectFlag(mf: ManagedFlag, ctx: Context, isOp: boolean): AdminFlagItem {
  const clientOverrides: AdminClientOverrideWire[] = [];
  if (mf.state.clientOverrides) {
    const keys = Object.keys(mf.state.clientOverrides).sort();
    for (const cid of keys) {
      const ov = mf.state.clientOverrides[cid];
      if (!ov) continue;
      if (!isOp && cid !== ctx.client && ov.clientIdentifier !== ctx.client) {
        continue;
      }
      const subRules = rulesToWire(ov.subRules);
      clientOverrides.push({
        clientId: cid,
        ...(ov.clientIdentifier !== undefined && ov.clientIdentifier.length > 0
          ? { clientIdentifier: ov.clientIdentifier }
          : {}),
        locked: Boolean(ov.locked),
        ...(isFlagValue(ov.value) ? { value: ov.value } : {}),
        ...(subRules !== undefined ? { subRules } : {}),
      });
    }
  }

  const rules = isOp ? rulesToWire(mf.state.rules) : undefined;
  return {
    key: mf.definition.key,
    valueType: mf.definition.valueType,
    ...(mf.definition.allowedValues.length > 0
      ? { allowedValues: [...mf.definition.allowedValues] }
      : {}),
    codeDefault: mf.definition.defaultValue,
    ...(mf.definition.description.length > 0 ? { description: mf.definition.description } : {}),
    lifecycle: mf.definition.lifecycle,
    governance: mf.definition.governance,
    exposeToClient: mf.definition.exposeToClient,
    ...(mf.definition.reviewAfter !== undefined ? { reviewAfter: mf.definition.reviewAfter } : {}),
    inCode: mf.inCode,
    killed: Boolean(mf.state.killed),
    ...(isFlagValue(mf.state.defaultValue) ? { defaultOverride: mf.state.defaultValue } : {}),
    ...(rules !== undefined ? { rules } : {}),
    clientOverrides,
    version: mf.version,
    updatedAt: formatRfc3339(mf.updatedAt),
  };
}

/**
 * Headless feature-flag admin service (`docs/contracts/flags.md` §7, `go/flags/flagsadmin`):
 * enforces two-tier governance (`OPERATORS_ONLY` vs `CLIENT_MANAGED`), client confinement,
 * and operator locks identically for HTTP endpoints and server-rendered admin pages.
 */
export class FlagsAdminService {
  readonly #flags: Flags;
  readonly #managePerm: Permission;
  readonly #isPlatformOperator: (ctx: Context) => boolean;

  constructor(flags: Flags, opts: FlagsAdminServiceOptions) {
    this.#flags = flags;
    this.#managePerm = adminManagePermission(opts.application);
    this.#isPlatformOperator =
      opts.isPlatformOperator ?? ((ctx) => ctx.tier === "ANCHOR");
  }

  #isOperatorManager(ctx: Context): boolean {
    return this.#isPlatformOperator(ctx) && hasPermission(ctx, this.#managePerm);
  }

  /** Lists all flags visible to `ctx`. */
  async list(
    ctx: Context,
    signal?: AbortSignal,
  ): Promise<Result<readonly AdminFlagItem[], ServiceError>> {
    const isOp = this.#isPlatformOperator(ctx);
    const manager = this.#flags.manager();
    if (!manager) {
      const defs = this.#flags.definitions();
      const items: AdminFlagItem[] = [];
      for (const d of defs) {
        if (!isOp && d.governance !== Governance.CLIENT_MANAGED) continue;
        items.push(
          projectFlag(
            {
              definition: d,
              inCode: true,
              state: { key: d.key, valueType: d.valueType, killed: false, rules: [], clientOverrides: {} },
              version: 0,
              updatedAt: 0 as ManagedFlag["updatedAt"],
            },
            ctx,
            isOp,
          ),
        );
      }
      return ok(items);
    }

    const res = await manager.listFlags(signal);
    if (!res.ok) return res;
    const out: AdminFlagItem[] = [];
    for (const mf of res.value) {
      if (!isOp && mf.definition.governance !== Governance.CLIENT_MANAGED) continue;
      out.push(projectFlag(mf, ctx, isOp));
    }
    return ok(out);
  }

  /** Returns one visible flag by key. */
  async get(
    ctx: Context,
    key: string,
    signal?: AbortSignal,
  ): Promise<Result<AdminFlagItem, ServiceError>> {
    const manager = this.#flags.manager();
    if (!manager) return err(flagReadOnlyError());
    const res = await manager.getFlag(key, signal);
    if (!res.ok) return res;
    const isOp = this.#isPlatformOperator(ctx);
    if (!isOp && res.value.definition.governance !== Governance.CLIENT_MANAGED) {
      return err(flagNotFoundError(key));
    }
    return ok(projectFlag(res.value, ctx, isOp));
  }

  /** Applies operator-level updates (kill switch, global default, global rules). */
  async update(
    ctx: Context,
    key: string,
    body: AdminUpdateFlagBody,
    signal?: AbortSignal,
  ): Promise<Result<AdminFlagItem, ServiceError>> {
    if (!this.#isOperatorManager(ctx)) {
      return err(flagOperatorsOnlyError("only platform operators may modify global flag settings"));
    }
    const manager = this.#flags.manager();
    if (!manager) return err(flagReadOnlyError());

    const rulesRes = rulesFromWire(body.rules);
    if (!rulesRes.ok) return rulesRes;

    const updatedRes = await manager.updateFlag(
      ctx,
      key,
      {
        ...(body.killed !== undefined ? { killed: body.killed } : {}),
        ...(body.defaultOverride !== undefined ? { defaultValue: body.defaultOverride } : {}),
        ...(body.setDefault !== undefined ? { setDefault: body.setDefault } : {}),
        ...(body.clearDefault !== undefined ? { clearDefault: body.clearDefault } : {}),
        rules: rulesRes.value,
        ...(body.setRules !== undefined ? { setRules: body.setRules } : {}),
      },
      signal,
    );
    if (!updatedRes.ok) return updatedRes;
    this.#flags.logChange(ctx, "UpdateFeatureFlag", key);
    // the write is made; a failed refresh is logged and counted by refresh itself, as Go's Refresh is
    void (await this.#flags.refresh(signal));
    return ok(projectFlag(updatedRes.value, ctx, true));
  }

  /** Sets or updates one client override, enforcing governance, client confinement, and locks. */
  async setClientOverride(
    ctx: Context,
    key: string,
    clientId: string,
    body: AdminClientOverrideBody,
    signal?: AbortSignal,
  ): Promise<Result<AdminFlagItem, ServiceError>> {
    const manager = this.#flags.manager();
    if (!manager) return err(flagReadOnlyError());

    const curRes = await manager.getFlag(key, signal);
    if (!curRes.ok) return curRes;
    const mf = curRes.value;

    const isOp = this.#isOperatorManager(ctx);
    if (!isOp) {
      if (mf.definition.governance !== Governance.CLIENT_MANAGED) {
        return err(flagOperatorsOnlyError(`flag '${key}' is operators-only`));
      }
      if (body.locked !== undefined) {
        return err(
          flagOperatorsOnlyError("only platform operators may lock or unlock a client override"),
        );
      }
      if (ClientId.isPlatform(ctx.client) || ctx.client !== clientId) {
        return err(clientForbiddenError("caller may only manage overrides for their own client"));
      }
      const existing = findClientOverride(mf.state.clientOverrides, clientId);
      if (existing?.locked) {
        return err(flagLockedError(`client override for '${key}' is locked by an operator`));
      }
    }

    const subRulesRes = rulesFromWire(body.subRules);
    if (!subRulesRes.ok) return subRulesRes;

    const updatedRes = await manager.setClientOverride(
      ctx,
      key,
      clientId,
      {
        ...(body.value !== undefined ? { value: body.value } : {}),
        ...(body.setValue !== undefined ? { setValue: body.setValue } : {}),
        ...(body.clearValue !== undefined ? { clearValue: body.clearValue } : {}),
        subRules: subRulesRes.value,
        ...(body.setSubRules !== undefined ? { setSubRules: body.setSubRules } : {}),
        ...(body.locked !== undefined ? { locked: body.locked } : {}),
        asClient: !isOp,
      },
      signal,
    );
    if (!updatedRes.ok) return updatedRes;
    this.#flags.logChange(ctx, "SetFeatureFlagClientOverride", key, clientId);
    // the write is made; a failed refresh is logged and counted by refresh itself, as Go's Refresh is
    void (await this.#flags.refresh(signal));
    return ok(projectFlag(updatedRes.value, ctx, isOp));
  }

  /** Deletes one client override, enforcing governance, client confinement, and locks. */
  async deleteClientOverride(
    ctx: Context,
    key: string,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<Result<AdminFlagItem, ServiceError>> {
    const manager = this.#flags.manager();
    if (!manager) return err(flagReadOnlyError());

    const curRes = await manager.getFlag(key, signal);
    if (!curRes.ok) return curRes;
    const mf = curRes.value;

    const isOp = this.#isOperatorManager(ctx);
    if (!isOp) {
      if (mf.definition.governance !== Governance.CLIENT_MANAGED) {
        return err(flagOperatorsOnlyError(`flag '${key}' is operators-only`));
      }
      if (ClientId.isPlatform(ctx.client) || ctx.client !== clientId) {
        return err(clientForbiddenError("caller may only manage overrides for their own client"));
      }
      const existing = findClientOverride(mf.state.clientOverrides, clientId);
      if (existing?.locked) {
        return err(flagLockedError(`client override for '${key}' is locked by an operator`));
      }
    }

    const updatedRes = await manager.deleteClientOverride(ctx, key, clientId, { asClient: !isOp }, signal);
    if (!updatedRes.ok) return updatedRes;
    this.#flags.logChange(ctx, "DeleteFeatureFlagClientOverride", key, clientId);
    // the write is made; a failed refresh is logged and counted by refresh itself, as Go's Refresh is
    void (await this.#flags.refresh(signal));
    return ok(projectFlag(updatedRes.value, ctx, isOp));
  }

  /** Simulates evaluating a flag against a sample context (operators-only). */
  simulate(
    ctx: Context,
    key: string,
    body: AdminSimulateBody,
  ): Result<AdminSimulateResult, ServiceError> {
    if (!this.#isOperatorManager(ctx)) {
      return err(flagOperatorsOnlyError("only platform operators may simulate evaluations"));
    }
    if (body.client.trim().length === 0) {
      return err(flagValidationError("client is required for simulation"));
    }
    const evalCtx: EvalContext = {
      client: body.client,
      ...(body.principal !== undefined ? { principal: body.principal } : {}),
      ...(body.principalKind !== undefined ? { principalKind: body.principalKind } : {}),
      ...(body.tier !== undefined ? { tier: body.tier } : {}),
      ...(body.roles !== undefined ? { roles: body.roles } : {}),
      ...(body.attrs !== undefined ? { attrs: body.attrs } : {}),
    };
    const res = this.#flags.simulate(key, evalCtx);
    if (!res) {
      return err(flagNotFoundError(key, `no declared feature flag is named '${key}'`));
    }
    return ok({
      key,
      value: res.value,
      reason: res.reason,
      ...(res.ruleId.length > 0 ? { ruleId: res.ruleId } : {}),
    });
  }

  /** Deletes an orphaned flag no longer declared in code (operators-only). */
  async deleteOrphan(
    ctx: Context,
    key: string,
    signal?: AbortSignal,
  ): Promise<Result<void, ServiceError>> {
    if (!this.#isOperatorManager(ctx)) {
      return err(flagOperatorsOnlyError("only platform operators may delete orphaned flags"));
    }
    const manager = this.#flags.manager();
    if (!manager) return err(flagReadOnlyError());
    const delRes = await manager.deleteOrphan(ctx, key, signal);
    if (!delRes.ok) return delRes;
    this.#flags.logChange(ctx, "DeleteFeatureFlag", key);
    // the write is made; a failed refresh is logged and counted by refresh itself, as Go's Refresh is
    void (await this.#flags.refresh(signal));
    return ok(undefined);
  }

  /** Returns an aggregate summary of all flags (operators-only). */
  async summary(
    ctx: Context,
    todayIso?: string,
    signal?: AbortSignal,
  ): Promise<Result<FlagsAdminSummary, ServiceError>> {
    if (!this.#isPlatformOperator(ctx)) {
      return err(flagOperatorsOnlyError("only platform operators may inspect full flag summaries"));
    }
    const manager = this.#flags.manager();
    if (!manager) return err(flagReadOnlyError());
    const listRes = await manager.listFlags(signal);
    if (!listRes.ok) return listRes;
    return ok(summarizeFlags(listRes.value, todayIso));
  }
}
