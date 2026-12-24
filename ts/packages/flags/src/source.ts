import {
  ErrorKind,
  err,
  ok,
  serviceError,
  type Context,
  type Instant,
  type Result,
  type ServiceError,
} from "@seroni/core";
import type {
  Clause,
  ClientOverride,
  FlagState,
  Rollout,
  Rule,
  Snapshot,
} from "./eval.ts";
import { Governance, type FlagDefinition, type FlagValue } from "./flag.ts";

/** Standard error codes returned by feature-flag drivers and admin services. */
export const FlagErrorCode = {
  NOT_FOUND: "FLAG_NOT_FOUND",
  LOCKED: "FLAG_LOCKED",
  OPERATORS_ONLY: "FLAG_OPERATORS_ONLY",
  CLIENT_FORBIDDEN: "CLIENT_FORBIDDEN",
  VALIDATION: "VALIDATION",
  CONFLICT: "CONFLICT",
  READ_ONLY: "FLAGS_READ_ONLY",
  UNAVAILABLE: "FLAGS_UNAVAILABLE",
} as const;

export type FlagErrorCode = (typeof FlagErrorCode)[keyof typeof FlagErrorCode];

export function flagNotFoundError(key: string, message?: string): ServiceError {
  return serviceError(
    404,
    FlagErrorCode.NOT_FOUND,
    message ?? `no feature flag is named '${key}'`,
    { key },
    { kind: ErrorKind.NOT_FOUND },
  );
}

export function flagLockedError(message: string): ServiceError {
  return serviceError(403, FlagErrorCode.LOCKED, message, {}, { kind: ErrorKind.AUTHORIZATION });
}

export function flagOperatorsOnlyError(message: string): ServiceError {
  return serviceError(
    403,
    FlagErrorCode.OPERATORS_ONLY,
    message,
    {},
    { kind: ErrorKind.AUTHORIZATION },
  );
}

export function clientForbiddenError(message: string): ServiceError {
  return serviceError(
    403,
    FlagErrorCode.CLIENT_FORBIDDEN,
    message,
    {},
    { kind: ErrorKind.AUTHORIZATION },
  );
}

export function flagValidationError(message: string): ServiceError {
  return serviceError(400, FlagErrorCode.VALIDATION, message, {}, { kind: ErrorKind.VALIDATION });
}

export function flagConflictError(message: string): ServiceError {
  return serviceError(409, FlagErrorCode.CONFLICT, message, {}, { kind: ErrorKind.CONFLICT });
}

export function flagReadOnlyError(
  message = "configured flags driver does not support writes",
): ServiceError {
  return serviceError(501, FlagErrorCode.READ_ONLY, message, {}, { kind: ErrorKind.INTERNAL });
}

export function flagUnavailableError(message: string): ServiceError {
  return serviceError(503, FlagErrorCode.UNAVAILABLE, message, {}, { kind: ErrorKind.INTERNAL });
}

/** Result of a `SnapshotSource.load` call. */
export type LoadSnapshotResult =
  | { readonly changed: true; readonly snapshot: Snapshot }
  | { readonly changed: false };

/** Error returned by `SnapshotSource.watch`. */
export type WatchError =
  | { readonly kind: "unsupported" }
  | { readonly kind: "error"; readonly error: ServiceError };

/** Read contract supplying immutable, versioned flag snapshots to the in-memory evaluator. */
export interface SnapshotSource {
  readonly driverName: string;
  /**
   * Fetches the latest snapshot. When `sinceRevision` matches the backing store's current
   * revision, returns `ok({ changed: false })` without resending unchanged state.
   */
  load(
    sinceRevision: string,
    signal?: AbortSignal,
  ): Promise<Result<LoadSnapshotResult, ServiceError>>;
  /**
   * Optional live wake-up stream; invokes `onChange` whenever the backing revision advances and
   * resolves `ok(undefined)` when `signal` aborts. Drivers without push notifications return
   * `err({ kind: "unsupported" })` (or omit `watch`) and `Flags` falls back to polling.
   */
  watch?(onChange: () => void, signal: AbortSignal): Promise<Result<void, WatchError>>;
}

/** Full administrative view of one flag returned by a `FlagManager`. */
export interface ManagedFlag {
  readonly definition: FlagDefinition;
  readonly inCode: boolean;
  readonly state: FlagState;
  readonly version: number;
  readonly updatedAt: Instant;
}

/** Operator mutation input for `FlagManager.updateFlag`. */
export interface UpdateFlagInput {
  readonly killed?: boolean;
  readonly defaultValue?: FlagValue;
  readonly setDefault?: boolean;
  readonly clearDefault?: boolean;
  readonly rules?: readonly Rule[];
  readonly setRules?: boolean;
}

/** Per-client override mutation input for `FlagManager.setClientOverride`. */
export interface ClientOverrideInput {
  readonly clientIdentifier?: string;
  readonly value?: FlagValue;
  readonly setValue?: boolean;
  readonly clearValue?: boolean;
  readonly subRules?: readonly Rule[];
  readonly setSubRules?: boolean;
  readonly locked?: boolean;
  /**
   * Makes the change as an administrator of the client and not as an operator: the store refuses it
   * unless the flag is `CLIENT_MANAGED`, and while an operator has locked the override. It checks both
   * where it writes, so that a lock set at the same moment is never passed.
   */
  readonly asClient?: boolean;
}

/** How `FlagManager.deleteClientOverride` removes one client's override. */
export interface DeleteOverrideInput {
  /** `ClientOverrideInput`'s. */
  readonly asClient?: boolean;
}

/** The check of a change with `asClient`, on the flag as it is at the moment of the write. */
export function clientMayChange(
  definition: FlagDefinition,
  override: ClientOverride | undefined,
): Result<void, ServiceError> {
  if (definition.governance !== Governance.CLIENT_MANAGED) {
    return err(flagOperatorsOnlyError(`flag '${definition.key}' is operators-only`));
  }
  if (override?.locked) {
    return err(flagLockedError(`client override for '${definition.key}' is locked by an operator`));
  }
  return ok(undefined);
}

/** Optional read/write management contract implemented by memory, database, redis, and platform drivers. */
export interface FlagManager {
  syncDefinitions(
    defs: readonly FlagDefinition[],
    signal?: AbortSignal,
  ): Promise<Result<void, ServiceError>>;
  listFlags(signal?: AbortSignal): Promise<Result<readonly ManagedFlag[], ServiceError>>;
  getFlag(key: string, signal?: AbortSignal): Promise<Result<ManagedFlag, ServiceError>>;
  updateFlag(
    ctx: Context,
    key: string,
    input: UpdateFlagInput,
    signal?: AbortSignal,
  ): Promise<Result<ManagedFlag, ServiceError>>;
  setClientOverride(
    ctx: Context,
    key: string,
    clientId: string,
    input: ClientOverrideInput,
    signal?: AbortSignal,
  ): Promise<Result<ManagedFlag, ServiceError>>;
  deleteClientOverride(
    ctx: Context,
    key: string,
    clientId: string,
    input?: DeleteOverrideInput,
    signal?: AbortSignal,
  ): Promise<Result<ManagedFlag, ServiceError>>;
  deleteOrphan(
    ctx: Context,
    key: string,
    signal?: AbortSignal,
  ): Promise<Result<void, ServiceError>>;
}

/** Combined driver bundle passed to `buildFlags`. */
export interface FlagsDriver {
  readonly name: string;
  readonly source: SnapshotSource;
  readonly manager?: FlagManager;
}

/**
 * Rules read from a store. Go writes `null` for an empty `clauses` (a rollout-only rule) or
 * `values`; both are read as the empty list.
 */
export function decodeRules(raw: unknown): Rule[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Rule[]).map((r) => ({
    ...r,
    clauses: (r.clauses ?? []).map((c) => ({ ...c, values: c.values ?? [] })),
  }));
}

/** Deep-clones a list of rules so callers cannot mutate internal store state. */
export function cloneRules(rules: readonly Rule[] | undefined): Rule[] {
  if (!rules || rules.length === 0) return [];
  return rules.map((r) => {
    const clauses: Clause[] = r.clauses.map((c) => ({
      attribute: c.attribute,
      op: c.op,
      values: [...c.values],
    }));
    const rollout: Rollout | undefined =
      r.rollout !== undefined && r.rollout !== null
        ? {
            percent: r.rollout.percent,
            ...(r.rollout.bucketBy !== undefined ? { bucketBy: r.rollout.bucketBy } : {}),
          }
        : undefined;
    return {
      id: r.id,
      clauses,
      ...(rollout !== undefined ? { rollout } : {}),
      value: r.value,
    };
  });
}

/** Deep-clones a `FlagState`. */
export function cloneFlagState(state: FlagState): FlagState {
  const overrides: Record<string, ClientOverride> = {};
  if (state.clientOverrides) {
    for (const [cid, ov] of Object.entries(state.clientOverrides)) {
      overrides[cid] = {
        ...(ov.clientIdentifier !== undefined ? { clientIdentifier: ov.clientIdentifier } : {}),
        ...(ov.locked !== undefined ? { locked: ov.locked } : {}),
        ...(ov.value !== undefined ? { value: ov.value } : {}),
        subRules: cloneRules(ov.subRules),
      };
    }
  }
  return {
    key: state.key,
    valueType: state.valueType,
    killed: state.killed ?? false,
    ...(state.defaultValue !== undefined ? { defaultValue: state.defaultValue } : {}),
    salt: state.salt ?? "",
    rules: cloneRules(state.rules),
    clientOverrides: overrides,
  };
}

/** Deep-clones a `FlagDefinition`. */
export function cloneFlagDefinition(def: FlagDefinition): FlagDefinition {
  return {
    key: def.key,
    valueType: def.valueType,
    allowedValues: [...def.allowedValues],
    defaultValue: def.defaultValue,
    description: def.description,
    lifecycle: def.lifecycle,
    governance: def.governance,
    exposeToClient: def.exposeToClient,
    ...(def.reviewAfter !== undefined ? { reviewAfter: def.reviewAfter } : {}),
  };
}

/** Deep-clones a `ManagedFlag`. */
export function cloneManagedFlag(mf: ManagedFlag): ManagedFlag {
  return {
    definition: cloneFlagDefinition(mf.definition),
    inCode: mf.inCode,
    state: cloneFlagState(mf.state),
    version: mf.version,
    updatedAt: mf.updatedAt,
  };
}
