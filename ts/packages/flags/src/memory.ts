import {
  err,
  ok,
  systemClock,
  type ClientId,
  type Clock,
  type Context,
  type Result,
  type ServiceError,
} from "@seroni/core";
import { validateRule, type ClientOverride, type FlagState, type Snapshot } from "./eval.ts";
import {
  isValidFlagValue,
  toFlagDefinition,
  validateFlagDefinition,
  type BoolFlag,
  type EnumFlag,
  type FlagDeclaration,
  type FlagDefinition,
  type FlagValue,
} from "./flag.ts";
import { Flags, type FlagsOptions } from "./flags.ts";
import {
  cloneFlagDefinition,
  cloneFlagState,
  cloneManagedFlag,
  cloneRules,
  flagNotFoundError,
  flagValidationError,
  clientMayChange,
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

interface MutableManagedFlag {
  definition: FlagDefinition;
  inCode: boolean;
  state: {
    key: string;
    valueType: FlagState["valueType"];
    killed: boolean;
    defaultValue: unknown;
    salt: string;
    rules: ReturnType<typeof cloneRules>;
    clientOverrides: Record<string, ClientOverride>;
  };
  version: number;
  updatedAt: ReturnType<Clock["now"]>;
}

function toReadonlyManaged(mf: MutableManagedFlag): ManagedFlag {
  return cloneManagedFlag({
    definition: mf.definition,
    inCode: mf.inCode,
    state: {
      key: mf.state.key,
      valueType: mf.state.valueType,
      killed: mf.state.killed,
      ...(mf.state.defaultValue !== undefined ? { defaultValue: mf.state.defaultValue } : {}),
      salt: mf.state.salt,
      rules: mf.state.rules,
      clientOverrides: mf.state.clientOverrides,
    },
    version: mf.version,
    updatedAt: mf.updatedAt,
  });
}

/**
 * In-memory feature flag driver implementing both `SnapshotSource` and `FlagManager`
 * for unit tests and local single-process stubs (`docs/contracts/flags.md` §5).
 */
export class MemoryFlagStore implements SnapshotSource, FlagManager {
  readonly driverName = "memory";
  readonly #clock: Clock;
  readonly #flags = new Map<string, MutableManagedFlag>();
  readonly #watchers = new Set<() => void>();
  #rev = 1;

  constructor(clock: Clock = systemClock()) {
    this.#clock = clock;
  }

  /** Current numeric revision. */
  revisionNumber(): number {
    return this.#rev;
  }

  async load(sinceRevision: string): Promise<Result<LoadSnapshotResult, ServiceError>> {
    const revStr = String(this.#rev);
    if (sinceRevision.length > 0 && sinceRevision === revStr) {
      return ok({ changed: false });
    }
    const keys = [...this.#flags.keys()].sort();
    const states: FlagState[] = [];
    for (const k of keys) {
      const mf = this.#flags.get(k);
      if (mf) {
        states.push(cloneFlagState(toReadonlyManaged(mf).state));
      }
    }
    const snapshot: Snapshot = {
      revision: revStr,
      flags: states,
    };
    return ok({ changed: true, snapshot });
  }

  watch(onChange: () => void, signal: AbortSignal): Promise<Result<void, WatchError>> {
    if (signal.aborted) {
      return Promise.resolve(ok(undefined));
    }
    this.#watchers.add(onChange);
    return new Promise((resolve) => {
      const onAbort = (): void => {
        this.#watchers.delete(onChange);
        resolve(ok(undefined));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async syncDefinitions(defs: readonly FlagDefinition[]): Promise<Result<void, ServiceError>> {
    const validated: FlagDefinition[] = [];
    for (const d of defs) {
      const res = validateFlagDefinition(d);
      if (!res.ok) return res;
      validated.push(res.value);
    }

    const now = this.#clock.now();
    const seen = new Set<string>();
    for (const d of validated) {
      seen.add(d.key);
      const existing = this.#flags.get(d.key);
      if (!existing) {
        this.#flags.set(d.key, {
          definition: cloneFlagDefinition(d),
          inCode: true,
          state: {
            key: d.key,
            valueType: d.valueType,
            killed: false,
            defaultValue: undefined,
            salt: d.key,
            rules: [],
            clientOverrides: {},
          },
          version: 1,
          updatedAt: now,
        });
      } else {
        existing.definition = cloneFlagDefinition(d);
        existing.inCode = true;
        existing.state.valueType = d.valueType;
        existing.updatedAt = now;
      }
    }

    for (const [k, mf] of this.#flags.entries()) {
      if (!seen.has(k)) {
        mf.inCode = false;
      }
    }

    this.#notify();
    return ok(undefined);
  }

  async listFlags(): Promise<Result<readonly ManagedFlag[], ServiceError>> {
    const keys = [...this.#flags.keys()].sort();
    const out: ManagedFlag[] = [];
    for (const k of keys) {
      const mf = this.#flags.get(k);
      if (mf) out.push(toReadonlyManaged(mf));
    }
    return ok(out);
  }

  async getFlag(key: string): Promise<Result<ManagedFlag, ServiceError>> {
    const mf = this.#flags.get(key);
    if (!mf) return err(flagNotFoundError(key));
    return ok(toReadonlyManaged(mf));
  }

  async updateFlag(
    _ctx: Context,
    key: string,
    input: UpdateFlagInput,
  ): Promise<Result<ManagedFlag, ServiceError>> {
    const mf = this.#flags.get(key);
    if (!mf) return err(flagNotFoundError(key));

    if (input.setDefault && !isValidFlagValue(mf.definition, input.defaultValue)) {
      return err(flagValidationError(`invalid default value for '${key}'`));
    }
    if (input.setRules && input.rules) {
      for (const r of input.rules) {
        const v = validateRule(r, mf.definition);
        if (!v.ok) return v;
      }
    }

    if (input.killed !== undefined) {
      mf.state.killed = input.killed;
    }
    if (input.clearDefault) {
      mf.state.defaultValue = undefined;
    } else if (input.setDefault) {
      mf.state.defaultValue = input.defaultValue;
    }
    if (input.setRules) {
      mf.state.rules = cloneRules(input.rules);
    }

    mf.version += 1;
    mf.updatedAt = this.#clock.now();
    this.#notify();
    return ok(toReadonlyManaged(mf));
  }

  async setClientOverride(
    _ctx: Context,
    key: string,
    clientId: string,
    input: ClientOverrideInput,
  ): Promise<Result<ManagedFlag, ServiceError>> {
    const mf = this.#flags.get(key);
    if (!mf) return err(flagNotFoundError(key));
    if (clientId.trim().length === 0) {
      return err(flagValidationError("client id is required"));
    }
    if (input.setValue && !isValidFlagValue(mf.definition, input.value)) {
      return err(flagValidationError(`invalid override value for '${key}'`));
    }
    if (input.setSubRules && input.subRules) {
      for (const r of input.subRules) {
        const v = validateRule(r, mf.definition);
        if (!v.ok) return v;
      }
    }

    const prev = mf.state.clientOverrides[clientId] ?? {};
    if (input.asClient) {
      const may = clientMayChange(mf.definition, prev);
      if (!may.ok) return may;
    }
    const nextValue = input.clearValue
      ? undefined
      : input.setValue
        ? input.value
        : prev.value;
    const nextSubRules = input.setSubRules
      ? cloneRules(input.subRules)
      : cloneRules(prev.subRules);
    const nextLocked = input.locked !== undefined ? input.locked : (prev.locked ?? false);
    const nextAlias =
      input.clientIdentifier !== undefined && input.clientIdentifier.length > 0
        ? input.clientIdentifier
        : prev.clientIdentifier;

    mf.state.clientOverrides[clientId] = {
      ...(nextAlias !== undefined ? { clientIdentifier: nextAlias } : {}),
      locked: nextLocked,
      ...(nextValue !== undefined ? { value: nextValue } : {}),
      subRules: nextSubRules,
    };

    mf.version += 1;
    mf.updatedAt = this.#clock.now();
    this.#notify();
    return ok(toReadonlyManaged(mf));
  }

  async deleteClientOverride(
    _ctx: Context,
    key: string,
    clientId: string,
    input?: DeleteOverrideInput,
  ): Promise<Result<ManagedFlag, ServiceError>> {
    const mf = this.#flags.get(key);
    if (!mf) return err(flagNotFoundError(key));
    if (input?.asClient) {
      const may = clientMayChange(mf.definition, mf.state.clientOverrides[clientId]);
      if (!may.ok) return may;
    }
    delete mf.state.clientOverrides[clientId];
    mf.version += 1;
    mf.updatedAt = this.#clock.now();
    this.#notify();
    return ok(toReadonlyManaged(mf));
  }

  async deleteOrphan(_ctx: Context, key: string): Promise<Result<void, ServiceError>> {
    const mf = this.#flags.get(key);
    if (!mf) return err(flagNotFoundError(key));
    if (mf.inCode) {
      return err(flagValidationError(`cannot delete flag '${key}' still declared in code`));
    }
    this.#flags.delete(key);
    this.#notify();
    return ok(undefined);
  }

  // ---- Convenience test helpers (matching go/flags/fake.go) ----

  /** Sets the global default of a boolean flag in tests (creating an entry if absent). */
  setBool(flag: BoolFlag | FlagDefinition, value: boolean): void {
    const def = toFlagDefinition(flag);
    const mf = this.#ensure(def);
    mf.state.defaultValue = value;
    mf.state.killed = false;
    mf.version += 1;
    mf.updatedAt = this.#clock.now();
    this.#notify();
  }

  /** Sets a client override for a boolean flag in tests. */
  setBoolForClient(
    flag: BoolFlag | FlagDefinition,
    clientId: ClientId | string,
    value: boolean,
    clientIdentifier?: string,
  ): void {
    const def = toFlagDefinition(flag);
    const mf = this.#ensure(def);
    const prev = mf.state.clientOverrides[clientId] ?? {};
    mf.state.clientOverrides[clientId] = {
      ...prev,
      ...(clientIdentifier !== undefined ? { clientIdentifier } : {}),
      value,
    };
    mf.version += 1;
    mf.updatedAt = this.#clock.now();
    this.#notify();
  }

  /** Sets the global default of a closed-enum flag in tests. */
  setEnum<T extends string>(flag: EnumFlag<T> | FlagDefinition, value: T): void {
    const def = toFlagDefinition(flag);
    const mf = this.#ensure(def);
    mf.state.defaultValue = value;
    mf.state.killed = false;
    mf.version += 1;
    mf.updatedAt = this.#clock.now();
    this.#notify();
  }

  /** Sets a client override for a closed-enum flag in tests. */
  setEnumForClient<T extends string>(
    flag: EnumFlag<T> | FlagDefinition,
    clientId: ClientId | string,
    value: T,
    clientIdentifier?: string,
  ): void {
    const def = toFlagDefinition(flag);
    const mf = this.#ensure(def);
    const prev = mf.state.clientOverrides[clientId] ?? {};
    mf.state.clientOverrides[clientId] = {
      ...prev,
      ...(clientIdentifier !== undefined ? { clientIdentifier } : {}),
      value,
    };
    mf.version += 1;
    mf.updatedAt = this.#clock.now();
    this.#notify();
  }

  /** Sets a raw (potentially invalid) default value directly in tests to exercise `FALLBACK_ERROR`. */
  setRawDefault(flag: FlagDeclaration, value: FlagValue | unknown): void {
    const def = toFlagDefinition(flag);
    const mf = this.#ensure(def);
    mf.state.defaultValue = value;
    mf.state.killed = false;
    mf.version += 1;
    mf.updatedAt = this.#clock.now();
    this.#notify();
  }

  /** Toggles the global master kill switch on `key` in tests. */
  kill(key: string, killed: boolean): void {
    const mf = this.#flags.get(key);
    if (!mf) return;
    mf.state.killed = killed;
    mf.version += 1;
    mf.updatedAt = this.#clock.now();
    this.#notify();
  }

  #ensure(def: FlagDefinition): MutableManagedFlag {
    const existing = this.#flags.get(def.key);
    if (existing) return existing;
    const created: MutableManagedFlag = {
      definition: cloneFlagDefinition(def),
      inCode: true,
      state: {
        key: def.key,
        valueType: def.valueType,
        killed: false,
        defaultValue: undefined,
        salt: def.key,
        rules: [],
        clientOverrides: {},
      },
      version: 1,
      updatedAt: this.#clock.now(),
    };
    this.#flags.set(def.key, created);
    return created;
  }

  #notify(): void {
    this.#rev += 1;
    const listeners = [...this.#watchers];
    if (listeners.length > 0) {
      queueMicrotask(() => {
        for (const fn of listeners) {
          fn();
        }
      });
    }
  }
}

/** Wraps a `MemoryFlagStore` as a `FlagsDriver` for `buildFlags`. */
export function memoryFlagsDriver(store?: MemoryFlagStore, clock?: Clock): FlagsDriver {
  const s = store ?? new MemoryFlagStore(clock);
  return {
    name: "memory",
    source: s,
    manager: s,
  };
}

/**
 * Convenience helper constructing a synced, refreshed `Flags` evaluator backed by a fresh
 * `MemoryFlagStore` for unit tests.
 */
export async function createFakeFlags(
  declarations: readonly FlagDeclaration[],
  opts?: Omit<FlagsOptions, "manager" | "driverName">,
): Promise<Result<{ readonly flags: Flags; readonly store: MemoryFlagStore }, ServiceError>> {
  const store = new MemoryFlagStore(opts?.clock);
  const defs = declarations.map(toFlagDefinition);
  if (defs.length > 0) {
    const syncRes = await store.syncDefinitions(defs);
    if (!syncRes.ok) return syncRes;
  }
  const flagsRes = Flags.create(defs, store, {
    ...opts,
    manager: store,
    driverName: "memory",
  });
  if (!flagsRes.ok) {
    return err(
      flagValidationError(flagsRes.error.problems.map((p) => p.message).join("; ")),
    );
  }
  const refreshRes = await flagsRes.value.refresh();
  if (!refreshRes.ok) return refreshRes;
  return ok({ flags: flagsRes.value, store });
}
