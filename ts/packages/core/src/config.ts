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

  default(value: T): SettingSpec<T, "present"> {
    return {
      key: this.#spec.key,
      type: this.#spec.type,
      description: this.#spec.description,
      ...(this.#spec.enumValues !== undefined ? { enumValues: this.#spec.enumValues } : {}),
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

export interface DeclaredSetting {
  readonly module: string;
  readonly spec: SettingSpec<unknown, Presence>;
}

export interface ConfigSnapshot {
  readonly appEnv: string;
  readonly values: ReadonlyMap<string, unknown>;
  readonly rawEntries: ReadonlyMap<string, RawConfigEntry>;
  readonly instanceSections: ReadonlyMap<string, ReadonlyMap<string, ReadonlyMap<string, RawConfigEntry>>>;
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
        values.set(key, spec.defaultValue);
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
      }
      continue;
    }

    const parsed = parseConfigValue(spec.type, chosenRaw, spec.enumValues);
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

    values.set(key, parsed.value);
  }

  if (problems.length > 0) {
    return err(startupError(problems));
  }

  const snapshot: ConfigSnapshot = {
    appEnv,
    values,
    rawEntries,
    instanceSections,
    get<T>(handle: SettingHandle<T, Presence>): T {
      return values.get(handle.key) as T;
    },
    getRaw(key: string): unknown {
      return values.get(key);
    },
  };

  return ok(snapshot);
}
