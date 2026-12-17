import {
  ErrorKind,
  err,
  ok,
  serviceError,
  utcMillis,
  type Result,
  type ServiceError,
} from "@seroni/core";

/** Module id of the feature-flags module (`docs/contracts/flags.md`). */
export const MODULE_ID = "flags";

/** Key of the framework's built-in per-client trace capture switch (`docs/contracts/tracing.md` §7). */
export const TRACING_CAPTURE_KEY = "tracing-capture";

/** Maximum description length in Unicode code points (`docs/contracts/flags.md` §2). */
export const MAX_DESCRIPTION_LENGTH = 500;

const FLAG_KEY_RE = /^[a-z][a-z0-9._-]{0,99}$/;
const ENUM_VALUE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Validates a feature flag key (`^[a-z][a-z0-9._-]{0,99}$`). */
export function isValidKey(key: string): boolean {
  return FLAG_KEY_RE.test(key);
}

/** Validates a closed enum variant (`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`). */
export function isValidEnumValue(value: string): boolean {
  return ENUM_VALUE_RE.test(value);
}

/** Validates an ISO-8601 calendar date (`YYYY-MM-DD`). */
export function isValidIsoDate(value: string): boolean {
  const m = ISO_DATE_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(utcMillis(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/** Constrained feature-flag value type (`BOOL` and closed `ENUM` only; owner ruling 2026-12-01). */
export const ValueType = {
  BOOL: "BOOL",
  ENUM: "ENUM",
} as const;

export type ValueType = (typeof ValueType)[keyof typeof ValueType];

/** Strictly parses a `ValueType`. */
export function parseValueType(raw: string): ValueType | undefined {
  if (raw === ValueType.BOOL) return ValueType.BOOL;
  if (raw === ValueType.ENUM) return ValueType.ENUM;
  return undefined;
}

/** Expected lifetime of a feature flag. */
export const Lifecycle = {
  RELEASE: "RELEASE",
  EXPERIMENT: "EXPERIMENT",
  KILL_SWITCH: "KILL_SWITCH",
  PERMANENT: "PERMANENT",
} as const;

export type Lifecycle = (typeof Lifecycle)[keyof typeof Lifecycle];

/** Strictly parses a `Lifecycle`. */
export function parseLifecycle(raw: string): Lifecycle | undefined {
  switch (raw) {
    case Lifecycle.RELEASE:
      return Lifecycle.RELEASE;
    case Lifecycle.EXPERIMENT:
      return Lifecycle.EXPERIMENT;
    case Lifecycle.KILL_SWITCH:
      return Lifecycle.KILL_SWITCH;
    case Lifecycle.PERMANENT:
      return Lifecycle.PERMANENT;
    default:
      return undefined;
  }
}

/** Who may mutate per-client overrides of a flag (`OPERATORS_ONLY` by default). */
export const Governance = {
  OPERATORS_ONLY: "OPERATORS_ONLY",
  CLIENT_MANAGED: "CLIENT_MANAGED",
} as const;

export type Governance = (typeof Governance)[keyof typeof Governance];

/** Strictly parses a `Governance` level. */
export function parseGovernance(raw: string): Governance | undefined {
  if (raw === Governance.OPERATORS_ONLY) return Governance.OPERATORS_ONLY;
  if (raw === Governance.CLIENT_MANAGED) return Governance.CLIENT_MANAGED;
  return undefined;
}

/** Constrained runtime value of a feature flag: strictly boolean or closed-enum string. */
export type FlagValue = boolean | string;

/** Immutable code-declared metadata for one feature flag. */
export interface FlagDefinition {
  readonly key: string;
  readonly valueType: ValueType;
  readonly allowedValues: readonly string[];
  readonly defaultValue: FlagValue;
  readonly description: string;
  readonly lifecycle: Lifecycle;
  readonly governance: Governance;
  readonly exposeToClient: boolean;
  readonly reviewAfter?: string;
}

/** Typed wrapper around a code-declared `BOOL` feature flag. */
export interface BoolFlag {
  readonly kind: "BOOL";
  readonly key: string;
  readonly defaultValue: boolean;
  readonly definition: FlagDefinition;
}

/** Typed wrapper around a code-declared closed-`ENUM` feature flag. */
export interface EnumFlag<T extends string = string> {
  readonly kind: "ENUM";
  readonly key: string;
  readonly defaultValue: T;
  readonly allowedValues: readonly T[];
  readonly definition: FlagDefinition;
}

export type FlagDeclaration = FlagDefinition | BoolFlag | EnumFlag<string>;

/** Extracts the underlying `FlagDefinition` from a declaration or raw definition. */
export function toFlagDefinition(decl: FlagDeclaration): FlagDefinition {
  if ("definition" in decl) {
    return decl.definition;
  }
  return decl;
}

function validationErr(message: string, details: Readonly<Record<string, string>> = {}): ServiceError {
  return serviceError(400, "VALIDATION", message, details, { kind: ErrorKind.VALIDATION });
}

function unicodeCodePointLength(text: string): number {
  let count = 0;
  for (const _ of text) {
    count++;
  }
  return count;
}

/** Returns the kill-switch value: `false` for `BOOL`, code default for `ENUM`. */
export function offValue(def: FlagDefinition): FlagValue {
  return def.valueType === ValueType.BOOL ? false : def.defaultValue;
}

/** Checks whether a runtime value is valid for `def`'s declared type and enum set. */
export function isValidFlagValue(def: FlagDefinition, raw: unknown): raw is FlagValue {
  if (def.valueType === ValueType.BOOL) {
    return typeof raw === "boolean";
  }
  if (def.valueType === ValueType.ENUM) {
    return typeof raw === "string" && def.allowedValues.includes(raw);
  }
  return false;
}

/** Validates every static invariant of a `FlagDefinition` (`docs/contracts/flags.md` §2). */
export function validateFlagDefinition(def: FlagDefinition): Result<FlagDefinition, ServiceError> {
  if (!isValidKey(def.key)) {
    return err(
      validationErr(`flags: key '${def.key}' must match ^[a-z][a-z0-9._-]{0,99}$`, { key: def.key }),
    );
  }
  if (unicodeCodePointLength(def.description) > MAX_DESCRIPTION_LENGTH) {
    return err(
      validationErr(
        `flags: '${def.key}' description exceeds ${MAX_DESCRIPTION_LENGTH} characters`,
        { key: def.key },
      ),
    );
  }
  if (parseLifecycle(def.lifecycle) === undefined) {
    return err(
      validationErr(`flags: '${def.key}' has invalid lifecycle '${def.lifecycle}'`, {
        key: def.key,
      }),
    );
  }
  if (parseGovernance(def.governance) === undefined) {
    return err(
      validationErr(`flags: '${def.key}' has invalid governance '${def.governance}'`, {
        key: def.key,
      }),
    );
  }
  if (def.reviewAfter !== undefined && def.reviewAfter !== "") {
    if (!isValidIsoDate(def.reviewAfter)) {
      return err(
        validationErr(`flags: '${def.key}' reviewAfter '${def.reviewAfter}' must be YYYY-MM-DD`, {
          key: def.key,
        }),
      );
    }
  }

  if (def.valueType === ValueType.BOOL) {
    if (def.allowedValues.length > 0) {
      return err(
        validationErr(`flags: bool flag '${def.key}' must not declare allowedValues`, {
          key: def.key,
        }),
      );
    }
    if (typeof def.defaultValue !== "boolean") {
      return err(
        validationErr(`flags: bool flag '${def.key}' defaultValue must be a boolean`, {
          key: def.key,
        }),
      );
    }
  } else if (def.valueType === ValueType.ENUM) {
    if (def.allowedValues.length === 0) {
      return err(
        validationErr(`flags: enum flag '${def.key}' must declare at least one allowed value`, {
          key: def.key,
        }),
      );
    }
    const seen = new Set<string>();
    for (const v of def.allowedValues) {
      if (!isValidEnumValue(v)) {
        return err(
          validationErr(`flags: enum flag '${def.key}' has invalid allowed value '${v}'`, {
            key: def.key,
          }),
        );
      }
      if (seen.has(v)) {
        return err(
          validationErr(`flags: enum flag '${def.key}' duplicates allowed value '${v}'`, {
            key: def.key,
          }),
        );
      }
      seen.add(v);
    }
    if (typeof def.defaultValue !== "string" || !seen.has(def.defaultValue)) {
      return err(
        validationErr(
          `flags: enum flag '${def.key}' default '${String(def.defaultValue)}' is not in allowedValues`,
          { key: def.key },
        ),
      );
    }
  } else {
    return err(
      validationErr(`flags: '${def.key}' has invalid valueType '${String(def.valueType)}'`, {
        key: def.key,
      }),
    );
  }

  const normalized: FlagDefinition = Object.freeze({
    key: def.key,
    valueType: def.valueType,
    allowedValues: Object.freeze([...def.allowedValues]),
    defaultValue: def.defaultValue,
    description: def.description,
    lifecycle: def.lifecycle,
    governance: def.governance,
    exposeToClient: def.exposeToClient,
    ...(def.reviewAfter !== undefined && def.reviewAfter !== ""
      ? { reviewAfter: def.reviewAfter }
      : {}),
  });
  return ok(normalized);
}

export interface FlagDefinitionOptions {
  readonly description?: string;
  readonly lifecycle?: Lifecycle;
  readonly governance?: Governance;
  readonly exposeToClient?: boolean;
  readonly reviewAfter?: string;
}

/** Declares a validated `BOOL` feature flag (`Governance.OPERATORS_ONLY`, `Lifecycle.RELEASE` by default). */
export function defineBoolFlag(
  key: string,
  defaultValue: boolean,
  opts?: FlagDefinitionOptions,
): Result<BoolFlag, ServiceError> {
  const defRes = validateFlagDefinition({
    key,
    valueType: ValueType.BOOL,
    allowedValues: [],
    defaultValue,
    description: opts?.description?.trim() ?? "",
    lifecycle: opts?.lifecycle ?? Lifecycle.RELEASE,
    governance: opts?.governance ?? Governance.OPERATORS_ONLY,
    exposeToClient: opts?.exposeToClient ?? false,
    ...(opts?.reviewAfter !== undefined ? { reviewAfter: opts.reviewAfter } : {}),
  });
  if (!defRes.ok) return defRes;
  return ok(
    Object.freeze({
      kind: "BOOL" as const,
      key: defRes.value.key,
      defaultValue,
      definition: defRes.value,
    }),
  );
}

/** Declares a validated closed-`ENUM` feature flag (`Governance.OPERATORS_ONLY`, `Lifecycle.RELEASE` by default). */
export function defineEnumFlag<const T extends string>(
  key: string,
  allowedValues: readonly T[],
  defaultValue: T,
  opts?: FlagDefinitionOptions,
): Result<EnumFlag<T>, ServiceError> {
  const defRes = validateFlagDefinition({
    key,
    valueType: ValueType.ENUM,
    allowedValues,
    defaultValue,
    description: opts?.description?.trim() ?? "",
    lifecycle: opts?.lifecycle ?? Lifecycle.RELEASE,
    governance: opts?.governance ?? Governance.OPERATORS_ONLY,
    exposeToClient: opts?.exposeToClient ?? false,
    ...(opts?.reviewAfter !== undefined ? { reviewAfter: opts.reviewAfter } : {}),
  });
  if (!defRes.ok) return defRes;
  return ok(
    Object.freeze({
      kind: "ENUM" as const,
      key: defRes.value.key,
      defaultValue,
      allowedValues: Object.freeze([...allowedValues]),
      definition: defRes.value,
    }),
  );
}

/**
 * Returns the framework's built-in `tracing-capture` flag definition
 * (`docs/contracts/flags.md` §2 & `docs/contracts/tracing.md` §7):
 * `BOOL`, default `false`, `PERMANENT`, `OPERATORS_ONLY`, not exposed to clients.
 */
export function tracingCaptureDefinition(): FlagDefinition {
  return Object.freeze({
    key: TRACING_CAPTURE_KEY,
    valueType: ValueType.BOOL,
    allowedValues: Object.freeze([]),
    defaultValue: false,
    description: "Keep every trace of the client it is on for. Switch it off again when done.",
    lifecycle: Lifecycle.PERMANENT,
    governance: Governance.OPERATORS_ONLY,
    exposeToClient: false,
  });
}

/** Built-in `tracing-capture` boolean flag handle. */
export const TRACING_CAPTURE_FLAG: BoolFlag = Object.freeze({
  kind: "BOOL" as const,
  key: TRACING_CAPTURE_KEY,
  defaultValue: false,
  definition: tracingCaptureDefinition(),
});
