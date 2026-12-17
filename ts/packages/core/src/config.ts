import { parseDurationNanos } from "./clock.ts";
import type { EnvironmentPort, FileSystemPort } from "./ports.ts";
import { err, ok, startupError, type Result, type StartupError, type StartupProblem } from "./result.ts";
import { Secret } from "./secret.ts";
import { parseYaml, type YamlValue } from "./yaml.ts";

export type SettingType =
  | "string"
  | "integer"
  | "long"
  | "boolean"
  | "duration"
  | "stringList"
  | "secret"
  | "enum";

export type Presence = "present" | "optional";

export interface SettingSpec<T = unknown, P extends Presence = Presence> {
  readonly key: string;
  readonly type: SettingType;
  readonly description: string;
  readonly required: boolean;
  readonly hasDefault: boolean;
  readonly defaultValue?: T;
  readonly enumValues?: readonly string[];
  /** A string that must be a URI (`Setting.url`). */
  readonly format?: "uri";
  /** Range check of a resolved value (default included): a problem message, or undefined when it passes. */
  check?(value: T): string | undefined;
  readonly _presence?: P;
}

export interface SettingHandle<T, P extends Presence = "optional"> {
  readonly key: string;
  readonly spec: SettingSpec<T, P>;
}

const KEY_RE = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*$/;

export function isValidConfigKey(key: string): boolean {
  return KEY_RE.test(key);
}

/**
 * Converts a dotted/hyphenated config key to its environment variable name.
 * Both '.' and '-' become '_', uppercased.
 */
export function keyToEnvName(key: string): string {
  return key.replace(/[.-]/g, "_").toUpperCase();
}

class SettingBuilder<T> {
  readonly #spec: SettingSpec<T, "optional">;

  constructor(spec: SettingSpec<T, "optional">) {
    this.#spec = spec;
  }

  /** Adds a range check, run on the value from any source and on the default. */
  checked(check: (value: T) => string | undefined): SettingBuilder<T> {
    return new SettingBuilder<T>({ ...this.#spec, check });
  }

  default(value: T): SettingSpec<T, "present"> {
    return {
      key: this.#spec.key,
      type: this.#spec.type,
      description: this.#spec.description,
      ...(this.#spec.enumValues !== undefined ? { enumValues: this.#spec.enumValues } : {}),
      ...(this.#spec.format !== undefined ? { format: this.#spec.format } : {}),
      ...(this.#spec.check !== undefined ? { check: this.#spec.check } : {}),
      hasDefault: true,
      defaultValue: value,
      required: false,
    };
  }

  required(): SettingSpec<T, "present"> {
    return {
      key: this.#spec.key,
      type: this.#spec.type,
      description: this.#spec.description,
      ...(this.#spec.enumValues !== undefined ? { enumValues: this.#spec.enumValues } : {}),
      ...(this.#spec.format !== undefined ? { format: this.#spec.format } : {}),
      ...(this.#spec.check !== undefined ? { check: this.#spec.check } : {}),
      required: true,
      hasDefault: false,
    };
  }

  optional(): SettingSpec<T, "optional"> {
    return this.#spec;
  }
}

export const Setting = {
  string(key: string, description = ""): SettingBuilder<string> {
    return new SettingBuilder<string>({
      key,
      type: "string",
      description,
      required: false,
      hasDefault: false,
    });
  },
  integer(key: string, description = ""): SettingBuilder<number> {
    return new SettingBuilder<number>({
      key,
      type: "integer",
      description,
      required: false,
      hasDefault: false,
    });
  },
  long(key: string, description = ""): SettingBuilder<number> {
    return new SettingBuilder<number>({
      key,
      type: "long",
      description,
      required: false,
      hasDefault: false,
    });
  },
  boolean(key: string, description = ""): SettingBuilder<boolean> {
    return new SettingBuilder<boolean>({
      key,
      type: "boolean",
      description,
      required: false,
      hasDefault: false,
    });
  },
  duration(key: string, description = ""): SettingBuilder<bigint> {
    return new SettingBuilder<bigint>({
      key,
      type: "duration",
      description,
      required: false,
      hasDefault: false,
    });
  },
  stringList(key: string, description = ""): SettingBuilder<readonly string[]> {
    return new SettingBuilder<readonly string[]>({
      key,
      type: "stringList",
      description,
      required: false,
      hasDefault: false,
    });
  },
  secret(key: string, description = ""): SettingBuilder<Secret> {
    return new SettingBuilder<Secret>({
      key,
      type: "secret",
      description,
      required: false,
      hasDefault: false,
    });
  },
  /** A URI, absolute or not, kept as text. */
  url(key: string, description = ""): SettingBuilder<string> {
    return new SettingBuilder<string>({
      key,
      type: "string",
      format: "uri",
      description,
      required: false,
      hasDefault: false,
    });
  },
  enum<const E extends readonly string[]>(
    key: string,
    values: E,
    description = "",
  ): SettingBuilder<E[number]> {
    return new SettingBuilder<E[number]>({
      key,
      type: "enum",
      description,
      required: false,
      hasDefault: false,
      enumValues: values,
    });
  },
} as const;

const INT32_MIN = -2147483648n;
const INT32_MAX = 2147483647n;
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;

export type RawConfigEntry = {
  readonly kind: "scalar" | "list";
  readonly text?: string;
  readonly list?: readonly string[];
  readonly source: string;
};

/** Go's and Java's check: no space, control or never-allowed character, and every `%` with two hex digits. */
function isUri(text: string): boolean {
  if (/[\u0000-\u0020\u007f-\u009f"<>\\^`{|}\p{Z}]|%(?![0-9a-fA-F]{2})/u.test(text)) return false;
  try {
    new URL(text, "http://base.invalid");
    return true;
  } catch {
    return false;
  }
}

/**
 * Parses a setting text value (or YAML list) according to Seroni config rules (conformance/config/config.json).
 */
export function parseConfigValue(
  type: SettingType,
  raw: string | readonly string[],
  enumValues?: readonly string[],
): Result<unknown, string> {
  if (type === "stringList") {
    if (Array.isArray(raw)) {
      return ok(raw);
    }
    const text = raw as string;
    if (text.trim().length === 0) {
      return ok([]);
    }
    return ok(text.split(",").map((part) => part.trim()));
  }

  const text = Array.isArray(raw) ? raw.join(",") : (raw as string);

  switch (type) {
    case "string":
      return ok(text);
    case "secret":
      return ok(Secret.of(text));
    case "boolean": {
      const trimmed = text.trim();
      if (trimmed === "true") return ok(true);
      if (trimmed === "false") return ok(false);
      return err("true or false");
    }
    case "integer": {
      const trimmed = text.trim();
      if (!/^[+-]?\d+$/.test(trimmed)) {
        return err("an integer");
      }
      const bi = BigInt(trimmed);
      if (bi < INT32_MIN || bi > INT32_MAX) {
        return err("an integer");
      }
      return ok(Number(bi));
    }
    case "long": {
      const trimmed = text.trim();
      if (!/^[+-]?\d+$/.test(trimmed)) {
        return err("a long integer");
      }
      const bi = BigInt(trimmed);
      if (bi < INT64_MIN || bi > INT64_MAX) {
        return err("a long integer");
      }
      return ok(Number(bi));
    }
    case "duration":
      return parseDurationNanos(text);
    case "enum": {
      const allowed = enumValues ?? [];
      const normalized = text.trim().replace(/-/g, "_").toUpperCase();
      for (const member of allowed) {
        if (member.toUpperCase() === normalized) {
          return ok(member);
        }
      }
      return err(`one of ${allowed.join(", ")}`);
    }
  }
}

function parseSetting(spec: SettingSpec<unknown, Presence>, raw: string | readonly string[]): Result<unknown, string> {
  const parsed = parseConfigValue(spec.type, raw, spec.enumValues);
  if (spec.format !== "uri" || !parsed.ok) return parsed;
  const text = (parsed.value as string).trim();
  return isUri(text) ? ok(text) : err("a URI");
}

export interface DeclaredSetting {
  readonly module: string;
  readonly spec: SettingSpec<unknown, Presence>;
}

export interface ConfigSnapshot {
  readonly appEnv: string;
  readonly values: ReadonlyMap<string, unknown>;
  readonly rawEntries: ReadonlyMap<string, RawConfigEntry>;
  readonly instanceSections: ReadonlyMap<string, ReadonlyMap<string, ReadonlyMap<string, RawConfigEntry>>>;
  /** Where each declared setting's value comes from, in declaration order; never a secret's value. */
  statuses(): readonly SettingStatus[];
  /** The checked instances of a declared instance section (empty when none is configured). */
  instances(path: string): ConfigInstances;
  get<T>(handle: SettingHandle<T, "present">): T;
  get<T>(handle: SettingHandle<T, "optional">): T | undefined;
  getRaw(key: string): unknown;
}

function flattenYaml(
  value: YamlValue,
  prefix: string,
  source: string,
  out: Map<string, RawConfigEntry>,
): void {
  if (value === null) {
    return;
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value) {
      if (item === null) {
        items.push("");
      } else if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
        items.push(String(item));
      } else {
        items.push(JSON.stringify(item));
      }
    }
    if (prefix.length > 0) {
      out.set(prefix, { kind: "list", list: items, source });
    }
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      const nextKey = prefix.length > 0 ? `${prefix}.${k}` : k;
      flattenYaml(v, nextKey, source, out);
    }
    return;
  }
  if (prefix.length > 0) {
    out.set(prefix, { kind: "scalar", text: String(value), source });
  }
}

export interface LoadConfigOptions {
  readonly declarations: readonly DeclaredSetting[];
  readonly fs: FileSystemPort;
  readonly env: EnvironmentPort;
  readonly configDir?: string;
  /** Instance sections (`database`, `redis`): checked against the files and the environment. */
  readonly sections?: readonly InstanceSectionSpec[];
  /** Components a module owns: any undeclared key under one fails start-up. */
  readonly claims?: readonly ComponentClaim[];
  /** Keys that moved to code: giving one fails start-up. */
  readonly removed?: readonly RemovedKey[];
}

/**
 * Loads configuration from application.yaml, application-{env}.yaml, secrets.local.yaml
 * (when APP_ENV is local or test), and environment variables.
 * Collects EVERY start-up problem into one report.
 */
export async function loadConfig(opts: LoadConfigOptions): Promise<Result<ConfigSnapshot, StartupError>> {
  const problems: StartupProblem[] = [];
  const configDir = (opts.configDir ?? "config").replace(/\/$/, "");

  const rawAppEnv = opts.env.get("APP_ENV");
  const appEnv = rawAppEnv === undefined || rawAppEnv.trim().length === 0 ? "local" : rawAppEnv.trim();

  // 1. Load YAML sources in order
  const fileSources: string[] = [
    `${configDir}/application.yaml`,
    `${configDir}/application-${appEnv}.yaml`,
  ];
  if (appEnv === "local" || appEnv === "test") {
    fileSources.push(`${configDir}/secrets.local.yaml`);
  }

  const rawEntries = new Map<string, RawConfigEntry>();
  for (const filePath of fileSources) {
    const textRes = await opts.fs.readText(filePath);
    if (!textRes.ok) {
      if (textRes.error === "not-found") continue;
      problems.push({ message: `${filePath}: failed to read: ${textRes.error}` });
      continue;
    }
    const parsed = parseYaml(textRes.value);
    if (!parsed.ok) {
      problems.push({ message: `${filePath}: ${parsed.error}` });
      continue;
    }
    flattenYaml(parsed.value, "", filePath, rawEntries);
  }

  // 2. Validate declarations: pass 1 duplicates, pass 2 env-name collisions
  const uniqueDeclarations: DeclaredSetting[] = [];
  const declaredByKey = new Map<string, DeclaredSetting>();
  const envOwner = new Map<string, { readonly key: string; readonly desc: string }>();

  for (const decl of opts.declarations) {
    const key = decl.spec.key;
    const existing = declaredByKey.get(key);
    if (existing !== undefined) {
      problems.push({
        module: decl.module,
        key,
        message: `module '${decl.module}': key '${key}': declared twice (first by module '${existing.module}')`,
      });
      continue;
    }
    declaredByKey.set(key, decl);
    uniqueDeclarations.push(decl);
  }

  for (const decl of uniqueDeclarations) {
    const key = decl.spec.key;
    const envName = keyToEnvName(key);
    const prev = envOwner.get(envName);
    if (prev !== undefined && prev.key !== key) {
      problems.push({
        module: decl.module,
        key,
        message: `module '${decl.module}': key '${key}': reads environment variable ${envName}, which key '${prev.key}' (${prev.desc}) reads too; keys may contain '_' and both '.' and '-' become '_', so rename one of them`,
      });
    } else if (prev === undefined) {
      envOwner.set(envName, { key, desc: `declared by module '${decl.module}'` });
    }
  }

  // Check instance keys from YAML files for env-name collisions
  const instanceSections = new Map<string, Map<string, Map<string, RawConfigEntry>>>();
  for (const [key, entry] of rawEntries.entries()) {
    const parts = key.split(".");
    if (parts.length >= 4 && parts[1] === "instances") {
      const cap = parts[0]!;
      const inst = parts[2]!;
      const subKey = parts.slice(3).join(".");
      let capMap = instanceSections.get(cap);
      if (!capMap) {
        capMap = new Map();
        instanceSections.set(cap, capMap);
      }
      let instMap = capMap.get(inst);
      if (!instMap) {
        instMap = new Map();
        capMap.set(inst, instMap);
      }
      instMap.set(subKey, entry);

      const envName = keyToEnvName(key);
      const prev = envOwner.get(envName);
      if (prev !== undefined && prev.key !== key) {
        problems.push({
          key,
          message: `key '${key}': reads environment variable ${envName}, which key '${prev.key}' (${prev.desc}) reads too; keys may contain '_' and both '.' and '-' become '_', so rename one of them`,
        });
      } else if (prev === undefined) {
        envOwner.set(envName, {
          key,
          desc: `an instance setting in ${entry.source}`,
        });
      }
    }
  }

  // 3. Resolve every declared setting
  const values = new Map<string, unknown>();
  const statuses: SettingStatus[] = [];
  const applyCheck = (
    decl: DeclaredSetting,
    key: string,
    value: unknown,
    source: string | undefined,
  ): boolean => {
    const msg = decl.spec.check?.(value as never);
    if (msg === undefined) return true;
    problems.push({
      module: decl.module,
      key,
      message: `module '${decl.module}': key '${key}'${source !== undefined ? ` (from ${source})` : ""}: ${msg}`,
    });
    return false;
  };
  for (const decl of uniqueDeclarations) {
    const spec = decl.spec;
    const key = spec.key;
    const envName = keyToEnvName(key);
    const envVal = opts.env.get(envName);

    let chosenRaw: string | readonly string[] | undefined;
    let sourceLabel: string | undefined;

    if (envVal !== undefined) {
      chosenRaw = envVal;
      sourceLabel = `environment variable ${envName}`;
    } else {
      const fileEntry = rawEntries.get(key);
      if (fileEntry !== undefined) {
        chosenRaw = fileEntry.kind === "list" ? fileEntry.list : fileEntry.text;
        sourceLabel = fileEntry.source;
      }
    }

    if (chosenRaw === undefined) {
      if (spec.hasDefault) {
        if (applyCheck(decl, key, spec.defaultValue, undefined)) {
          values.set(key, spec.defaultValue);
          statuses.push(settingStatus(decl, spec.defaultValue, true, "default"));
        }
      } else if (spec.required) {
        const where =
          spec.type === "secret"
            ? `${configDir}/application.yaml, ${configDir}/secrets.local.yaml (local and test only) or as environment variable ${envName}`
            : `${configDir}/application.yaml or as environment variable ${envName}`;
        problems.push({
          module: decl.module,
          key,
          message: `module '${decl.module}': key '${key}': missing required setting; set it in ${where}`,
        });
      } else {
        values.set(key, undefined);
        statuses.push(settingStatus(decl, undefined, false, ""));
      }
      continue;
    }

    const parsed = parseSetting(spec, chosenRaw);
    if (!parsed.ok) {
      const foundText =
        spec.type === "secret"
          ? "invalid value (redacted)"
          : `found '${Array.isArray(chosenRaw) ? chosenRaw.join(",") : chosenRaw}'`;
      problems.push({
        module: decl.module,
        key,
        message: `module '${decl.module}': key '${key}' (from ${sourceLabel}): expected ${parsed.error}, ${foundText}`,
      });
      continue;
    }

    if (!applyCheck(decl, key, parsed.value, sourceLabel)) continue;
    values.set(key, parsed.value);
    statuses.push(settingStatus(decl, parsed.value, true, sourceLabel ?? ""));
  }

  // 4. Removed keys, claimed components, instance sections
  const declaredKeys = new Set(uniqueDeclarations.map((d) => d.spec.key));
  const removed = opts.removed ?? [];
  const claims = opts.claims ?? [];
  checkKeyRules({
    rawEntries,
    env: opts.env,
    declared: uniqueDeclarations,
    declaredKeys,
    removed,
    claims,
    problems,
  });
  const sections = opts.sections ?? [];
  const instances = new Map<string, ConfigInstances>();
  for (const sec of sections) {
    instances.set(sec.path, checkSection({ sec, rawEntries, env: opts.env, removed, problems, statuses }));
  }

  if (problems.length > 0) {
    return err(startupError(problems));
  }

  const snapshot: ConfigSnapshot = {
    appEnv,
    values,
    rawEntries,
    instanceSections,
    statuses: () => statuses,
    instances: (path) => instances.get(path) ?? EMPTY_INSTANCES(path),
    get<T>(handle: SettingHandle<T, Presence>): T {
      return values.get(handle.key) as T;
    },
    getRaw(key: string): unknown {
      return values.get(key);
    },
  };

  return ok(snapshot);
}

// ---------------------------------------------------------------------------
// Instance sections, removed keys, claimed components, status (core contract section 2;
// config-and-code contract sections 2.1, 5 and 8)
// ---------------------------------------------------------------------------

/** A key that moved to code: giving it in a file, or its environment variable, fails start-up. */
export interface RemovedKey {
  /** Dotted segments; `*` matches one segment. In a file a key matches when its leading segments match. */
  readonly pattern: string;
  readonly module: string;
  readonly movedTo: string;
}

/** A module's claim on a component: every key under it in a file must be declared by some module. */
export interface ComponentClaim {
  readonly module: string;
  readonly component: string;
}

/** A section whose instances are named in the files: `<path>.default` and `<path>.instances.<name>.<key>`. */
export interface InstanceSectionSpec {
  readonly module: string;
  readonly path: string;
  /** Names the capability in problems (`database`). */
  readonly capability: string;
  /** The keys of one instance, relative to it (`url`, `pool.max`). */
  readonly keys: readonly SettingSpec<unknown, Presence>[];
  /** No `<path>.default`: several instances need no default. */
  readonly noDefault?: boolean;
}

export interface InstancesHandle {
  readonly path: string;
}

export interface ConfigInstance {
  readonly name: string;
  get<T>(spec: SettingSpec<T, "present">): T;
  get<T>(spec: SettingSpec<T, Presence>): T | undefined;
}

export interface ConfigInstances {
  readonly path: string;
  /** The default instance's name; undefined when none is configured. */
  readonly default: string | undefined;
  /** Names in the order of the configuration files. */
  readonly names: readonly string[];
  readonly byName: ReadonlyMap<string, ConfigInstance>;
}

function EMPTY_INSTANCES(path: string): ConfigInstances {
  return { path, default: undefined, names: [], byName: new Map() };
}

export type SettingState = "SET" | "DEFAULT" | "UNSET";

/** What a loaded configuration says about one declared setting; a secret's value is never here. */
export interface SettingStatus {
  readonly module: string;
  readonly key: string;
  readonly type: SettingType;
  readonly secret: boolean;
  readonly required: boolean;
  readonly state: SettingState;
  /** `default`, `not set`, an environment variable or a file; never a value. */
  readonly source: string;
  readonly value?: string;
  readonly withheld: boolean;
  readonly description: string;
}

const CREDENTIAL_KEY =
  /(secret|password|passwd|passphrase|token|credential|api[-_.]?key|private[-_.]?key|access[-_.]?key|signing[-_.]?key|salt)/i;

/** Java's Duration.toString for whole nanoseconds: PT30S, PT1H30M, PT0.5S. */
export function durationText(ns: bigint): string {
  if (ns === 0n) return "PT0S";
  const neg = ns < 0n;
  const abs = neg ? -ns : ns;
  const sign = neg ? "-" : "";
  const hours = abs / 3_600_000_000_000n;
  const minutes = (abs % 3_600_000_000_000n) / 60_000_000_000n;
  const secs = (abs % 60_000_000_000n) / 1_000_000_000n;
  const nanos = abs % 1_000_000_000n;
  let out = "PT";
  if (hours !== 0n) out += `${sign}${hours}H`;
  if (minutes !== 0n) out += `${sign}${minutes}M`;
  if (secs !== 0n || nanos !== 0n) {
    out += `${sign}${secs}`;
    if (nanos !== 0n) out += `.${nanos.toString().padStart(9, "0").replace(/0+$/, "")}`;
    out += "S";
  }
  return out;
}

function stripUserInfo(text: string): string {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)@/i.exec(text);
  return m === null ? text : `${m[1]}${text.slice(m[0].length)}`;
}

function renderValue(v: unknown): string {
  if (typeof v === "bigint") return durationText(v);
  if (Array.isArray(v)) return v.join(",");
  return stripUserInfo(String(v));
}

function statusOf(
  module: string,
  spec: SettingSpec<unknown, Presence>,
  key: string,
  value: unknown,
  has: boolean,
  origin: string,
): SettingStatus {
  const base = {
    module,
    key,
    type: spec.type,
    secret: spec.type === "secret",
    required: spec.required,
    description: spec.description,
  };
  if (!has) return { ...base, state: "UNSET", source: "not set", withheld: false };
  const state: SettingState = origin === "default" ? "DEFAULT" : "SET";
  if (spec.type === "secret" || CREDENTIAL_KEY.test(key)) {
    return { ...base, state, source: origin, withheld: true };
  }
  return { ...base, state, source: origin, value: renderValue(value), withheld: false };
}

function settingStatus(
  decl: DeclaredSetting,
  value: unknown,
  has: boolean,
  origin: string,
): SettingStatus {
  return statusOf(decl.module, decl.spec, decl.spec.key, value, has, origin);
}

const GUIDE_HINT = " (see /framework/core/config/#migrating-older-configuration)";

function matchesRemoved(r: RemovedKey, key: string): boolean {
  const k = key.split(".");
  const p = r.pattern.split(".");
  if (k.length < p.length) return false;
  return p.every((seg, i) => seg === "*" || seg === k[i]);
}

function firstRemoved(removed: readonly RemovedKey[], key: string): RemovedKey | undefined {
  return removed.find((r) => matchesRemoved(r, key));
}

const COMPONENT_RE = /^[a-z][a-z0-9_-]*$/;

function movedProblem(r: RemovedKey, key: string, source: string): StartupProblem {
  return {
    module: r.module,
    key,
    message: `module '${r.module}': key '${key}' (from ${source}): moved to code: ${r.movedTo}${GUIDE_HINT}`,
  };
}

/** Each `*` of the pattern replaced by the names found at that position in the file keys. */
function expandPattern(pattern: readonly string[], fileKeys: readonly string[]): readonly string[] {
  let prefixes: string[] = [""];
  for (const seg of pattern) {
    const next: string[] = [];
    for (const prefix of prefixes) {
      if (seg !== "*") {
        next.push(prefix === "" ? seg : `${prefix}.${seg}`);
        continue;
      }
      const head = `${prefix}.`;
      const names: string[] = [];
      for (const k of fileKeys) {
        if (k.startsWith(head)) {
          const name = k.slice(head.length).split(".")[0]!;
          if (!names.includes(name)) names.push(name);
        }
      }
      for (const n of names) next.push(`${head}${n}`);
    }
    prefixes = next;
  }
  return prefixes;
}

function checkKeyRules(args: {
  readonly rawEntries: ReadonlyMap<string, RawConfigEntry>;
  readonly env: EnvironmentPort;
  readonly declared: readonly DeclaredSetting[];
  readonly declaredKeys: ReadonlySet<string>;
  readonly removed: readonly RemovedKey[];
  readonly claims: readonly ComponentClaim[];
  readonly problems: StartupProblem[];
}): void {
  const { rawEntries, env, declared, declaredKeys, removed, claims, problems } = args;
  const claimedBy = new Map<string, string>();
  for (const c of claims) {
    if (!COMPONENT_RE.test(c.component)) {
      problems.push({
        module: c.module,
        key: c.component,
        message: `module '${c.module}': key '${c.component}': a claimed component must match [a-z][a-z0-9_-]*`,
      });
      continue;
    }
    const earlier = claimedBy.get(c.component);
    if (earlier !== undefined) {
      problems.push({
        module: c.module,
        key: c.component,
        message: `module '${c.module}': key '${c.component}': component '${c.component}' is already claimed by module '${earlier}'`,
      });
      continue;
    }
    claimedBy.set(c.component, c.module);
  }

  const fileKeys = [...rawEntries.keys()];
  const reported = new Set<string>();
  for (const key of fileKeys) {
    if (declaredKeys.has(key)) continue;
    const source = rawEntries.get(key)!.source;
    const r = firstRemoved(removed, key);
    if (r !== undefined) {
      problems.push(movedProblem(r, key, source));
      reported.add(key);
      continue;
    }
    const component = key.split(".")[0]!;
    const claimer = claimedBy.get(component);
    if (claimer !== undefined) {
      const under = declared
        .map((d) => d.spec.key)
        .filter((k) => k.startsWith(`${component}.`))
        .sort();
      const reads =
        under.length === 0
          ? "no key under it (its behaviour is set in code)"
          : `only ${under.join(", ")}`;
      problems.push({
        module: claimer,
        key,
        message: `module '${claimer}': key '${key}' (from ${source}): unknown key: component '${component}' belongs to module '${claimer}', which reads ${reads}`,
      });
      reported.add(key);
    }
  }

  // The environment is never scanned: names derived from removed patterns of two or more segments.
  for (const r of removed) {
    const segs = r.pattern.split(".");
    if (segs.length < 2) continue;
    for (const key of expandPattern(segs, fileKeys)) {
      if (declaredKeys.has(key) || reported.has(key)) continue;
      const name = keyToEnvName(key);
      if (env.get(name) !== undefined) {
        problems.push(movedProblem(r, key, `environment variable ${name}`));
        reported.add(key);
      }
    }
  }
}

function checkSection(args: {
  readonly sec: InstanceSectionSpec;
  readonly rawEntries: ReadonlyMap<string, RawConfigEntry>;
  readonly env: EnvironmentPort;
  readonly removed: readonly RemovedKey[];
  readonly problems: StartupProblem[];
  readonly statuses: SettingStatus[];
}): ConfigInstances {
  const { sec, rawEntries, env, removed, problems, statuses } = args;
  const add = (key: string, source: string | undefined, msg: string): void => {
    problems.push({
      module: sec.module,
      key,
      message: `module '${sec.module}': key '${key}'${source !== undefined && source !== "" ? ` (from ${source})` : ""}: ${msg}`,
    });
  };
  const find = (key: string): { readonly raw: string | readonly string[]; readonly source: string } | undefined => {
    const envName = keyToEnvName(key);
    const ev = env.get(envName);
    if (ev !== undefined) return { raw: ev, source: `environment variable ${envName}` };
    const entry = rawEntries.get(key);
    if (entry === undefined) return undefined;
    const raw = entry.kind === "list" ? entry.list : entry.text;
    return raw === undefined ? undefined : { raw, source: entry.source };
  };

  const fileKeys = [...rawEntries.keys()];
  let defaultName: string | undefined;
  if (!sec.noDefault) {
    const found = find(`${sec.path}.default`);
    if (found !== undefined) {
      if (typeof found.raw === "string") defaultName = found.raw;
      else add(`${sec.path}.default`, found.source, "expected a string, found 'a list'");
    }
  }

  const prefix = `${sec.path}.`;
  for (const full of fileKeys) {
    if (!full.startsWith(prefix)) continue;
    const rest = full.slice(prefix.length);
    if (rest === "default" || rest === "instances" || rest.startsWith("instances.")) continue;
    if (firstRemoved(removed, full) !== undefined) continue;
    add(full, rawEntries.get(full)!.source, `unknown key in section '${sec.path}'`);
  }

  const instPrefix = `${sec.path}.instances.`;
  const names: string[] = [];
  for (const full of fileKeys) {
    if (full.startsWith(instPrefix)) {
      const name = full.slice(instPrefix.length).split(".")[0]!;
      if (!names.includes(name)) names.push(name);
    }
  }

  const byName = new Map<string, ConfigInstance>();
  for (const name of names) {
    const path = `${instPrefix}${name}`;
    const values = new Map<string, unknown>();
    let failed = false;
    const declared = new Set<string>();
    for (const spec of sec.keys) {
      declared.add(spec.key);
      const full = `${path}.${spec.key}`;
      const found = find(full);
      let value: unknown;
      let has = false;
      let origin = "default";
      if (found !== undefined) {
        const parsed = parseSetting(spec, found.raw);
        if (!parsed.ok) {
          const shown =
            spec.type === "secret"
              ? "invalid value (redacted)"
              : `found '${Array.isArray(found.raw) ? found.raw.join(",") : found.raw}'`;
          add(full, found.source, `expected ${parsed.error}, ${shown}`);
          failed = true;
          continue;
        }
        value = parsed.value;
        has = true;
        origin = found.source;
      } else if (spec.hasDefault) {
        value = spec.defaultValue;
        has = true;
      }
      if (has) {
        const msg = spec.check?.(value as never);
        if (msg !== undefined) {
          add(full, found?.source, msg);
          failed = true;
          continue;
        }
        values.set(spec.key, value);
        statuses.push(statusOf(sec.module, spec, full, value, true, origin));
      } else if (spec.required) {
        add(
          full,
          undefined,
          `missing required key; set it in a config file or as environment variable ${keyToEnvName(full)}`,
        );
        failed = true;
      } else {
        statuses.push(statusOf(sec.module, spec, full, undefined, false, ""));
      }
    }
    for (const full of fileKeys) {
      if (!full.startsWith(`${path}.`)) continue;
      const rel = full.slice(path.length + 1);
      if (declared.has(rel)) continue;
      failed = true;
      if (firstRemoved(removed, full) !== undefined) continue; // reported once, as a removed key
      add(full, rawEntries.get(full)!.source, `unknown key for ${sec.capability} instance '${name}'`);
    }
    if (!failed) {
      byName.set(name, {
        name,
        get: ((spec: SettingSpec<unknown, Presence>) => values.get(spec.key)) as ConfigInstance["get"],
      });
    }
  }

  let resolvedDefault: string | undefined;
  if (!sec.noDefault) {
    if (defaultName !== undefined) {
      if (names.includes(defaultName)) resolvedDefault = defaultName;
      else {
        add(
          `${sec.path}.default`,
          undefined,
          `names instance '${defaultName}', which is not configured; known: ${names.length === 0 ? "(none)" : names.join(", ")}`,
        );
      }
    } else if (names.length === 1) {
      resolvedDefault = names[0];
    } else if (names.length > 1) {
      add(
        `${sec.path}.default`,
        undefined,
        `missing; several instances are configured (${names.join(", ")}) so one must be named as the default`,
      );
    }
  }
  return { path: sec.path, default: resolvedDefault, names, byName };
}

/**
 * The framework's removed keys (config-and-code contract section 8), most specific first. The
 * moved-to text is the TypeScript spelling.
 */
export const FRAMEWORK_REMOVED_KEYS: readonly RemovedKey[] = (() => {
  const l: RemovedKey[] = [];
  const k = (pattern: string, module: string, movedTo: string): void => {
    l.push({ pattern, module, movedTo });
  };
  k("database.instances.*.driver", "database", "nothing: PostgreSQL is the only database driver");
  k("redis.instances.*.driver", "redis", "nothing: one Redis driver");
  const stores =
    "locksModule().build(boot, { stores: { name: memoryLockStore() | databaseLockStore(db) | redisLockStore(redis) } })";
  k("locks.default", "locks", "the `default` option of locksModule().build");
  for (const s of ["driver", "database", "connection", "prefix"]) k(`locks.instances.*.${s}`, "locks", stores);
  k("locks", "locks", stores);
  const clients =
    "HTTP clients are registered in code with clients.register({ name, baseUrl, ... }); deployment URLs and secrets come from the application's own declared settings";
  k("http-clients.default", "http-client", clients);
  k("http-clients.instances.*", "http-client", clients);
  k("http-clients", "http-client", clients);
  const secretStores =
    "secretsModule().build(boot, { stores: { name: envSecretStore(...) | fileSecretStore(...) } })";
  k("secrets.default", "secrets", "the `default` option of secretsModule().build");
  for (const s of ["driver", "directory", "prefix", "max-bytes", "cache-ttl", "cache-max"]) {
    k(`secrets.instances.*.${s}`, "secrets", secretStores);
  }
  k("secrets", "secrets", secretStores);
  const limiters = "rate limiters built in code: MemoryRateLimiter.create | RedisRateLimiter.create";
  k("rate-limits.default", "rate-limit", limiters);
  for (const s of ["driver", "limit", "period", "burst", "max-keys", "connection", "prefix"]) {
    k(`rate-limits.instances.*.${s}`, "rate-limit", limiters);
  }
  k("rate-limits", "rate-limit", limiters);
  return l;
})();

/** Go's text of a duration (`time.Duration.String`): 10s, 5m0s, 1h30m0s, 500ms, 1.5s. */
function goDuration(ns: bigint): string {
  if (ns === 0n) return "0s";
  const sign = ns < 0n ? "-" : "";
  const abs = ns < 0n ? -ns : ns;
  const fraction = (value: bigint, unit: bigint): string => {
    const rest = value % unit;
    const digits = rest === 0n ? "" : `.${rest.toString().padStart(unit.toString().length - 1, "0").replace(/0+$/, "")}`;
    return `${value / unit}${digits}`;
  };
  if (abs < 1_000n) return `${sign}${abs}ns`;
  if (abs < 1_000_000n) return `${sign}${fraction(abs, 1_000n)}\u00b5s`;
  if (abs < 1_000_000_000n) return `${sign}${fraction(abs, 1_000_000n)}ms`;
  const minutes = abs / 60_000_000_000n;
  const seconds = `${fraction(abs % 60_000_000_000n, 1_000_000_000n)}s`;
  if (minutes === 0n) return `${sign}${seconds}`;
  if (minutes < 60n) return `${sign}${minutes}m${seconds}`;
  return `${sign}${minutes / 60n}h${minutes % 60n}m${seconds}`;
}

function typeText(spec: SettingSpec<unknown, Presence>): string {
  switch (spec.type) {
    case "string":
      return spec.format === "uri" ? "a URI" : "a string";
    case "secret":
      return "a string";
    case "integer":
      return "an integer";
    case "long":
      return "a long integer";
    case "boolean":
      return "true or false";
    case "duration":
      return "a duration such as 500ms, 30s, 5m, 2h, 1d or PT30S";
    case "stringList":
      return "a list of strings (YAML list, or comma-separated text)";
    case "enum":
      return `one of ${(spec.enumValues ?? []).join(", ")}`;
  }
}

/** A declared setting as the `config-schema` command prints it: Go's keys, in Go's order. */
export interface SettingSchema {
  readonly key: string;
  readonly env: string;
  readonly type: string;
  /** Never given for a secret. */
  readonly default?: string;
  readonly hasDefault: boolean;
  readonly required: boolean;
  readonly secret: boolean;
  readonly description?: string;
}

export function schemaOf(spec: SettingSpec<unknown, Presence>): SettingSchema {
  const secret = spec.type === "secret";
  const hasDefault = spec.hasDefault && !secret;
  const v = spec.defaultValue;
  const text = typeof v === "bigint" ? goDuration(v) : Array.isArray(v) ? `[${v.join(" ")}]` : String(v);
  return {
    key: spec.key,
    env: keyToEnvName(spec.key),
    type: typeText(spec),
    ...(hasDefault && text !== "" ? { default: text } : {}),
    hasDefault,
    required: spec.required,
    secret,
    ...(spec.description !== "" ? { description: spec.description } : {}),
  };
}

/** Nanoseconds as a short duration: 250ms, 5s, 1m30s, 2h. */
export function formatNanos(ns: bigint): string {
  if (ns === 0n) return "0s";
  if (ns < 1_000_000_000n) {
    const ms = ns / 1_000_000n;
    return ns % 1_000_000n === 0n ? `${ms}ms` : `${ns}ns`;
  }
  let rest = ns;
  let out = "";
  const unit = (size: bigint, label: string): void => {
    if (rest >= size) {
      out += `${rest / size}${label}`;
      rest %= size;
    }
  };
  unit(3_600_000_000_000n, "h");
  unit(60_000_000_000n, "m");
  unit(1_000_000_000n, "s");
  if (rest > 0n) out += `${rest / 1_000_000n}ms`;
  return out;
}

/** A range check for `Setting.xxx().checked(...)`: `lo` to `hi` inclusive, "must be <lo> to <hi>, was <value>". */
export function between(
  lo: number,
  hi: number,
  show?: (v: number) => string,
): (value: number) => string | undefined;
export function between(
  lo: bigint,
  hi: bigint,
  show?: (v: bigint) => string,
): (value: bigint) => string | undefined;
export function between(
  lo: number | bigint,
  hi: number | bigint,
  show: (v: never) => string = (v) => String(v),
): (value: never) => string | undefined {
  const fmt = show as (v: number | bigint) => string;
  return (v) => {
    const x = v as number | bigint;
    return x < lo || x > hi ? `must be ${fmt(lo)} to ${fmt(hi)}, was ${fmt(x)}` : undefined;
  };
}
