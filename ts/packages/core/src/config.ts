import { parseDurationNanos } from "./clock.ts";
import type { EnvironmentPort, FileSystemPort } from "./ports.ts";
import { err, ok, startupError, type Result, type StartupError, type StartupProblem } from "./result.ts";
import { Secret } from "./secret.ts";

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
  /**
   * Older spellings of the key that are still read (config-and-code contract section 8a). Core
   * never uses one as a key: a handle, `get` and the reports use the canonical `key`.
   */
  readonly legacyKeys?: readonly string[];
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

  /**
   * Declares legacy keys: older spellings of this setting that are still read, each with one
   * deprecation warning at start-up (config-and-code contract section 8a). The environment variable
   * of a legacy key is derived from it by the usual rule.
   */
  legacy(...keys: readonly string[]): SettingBuilder<T> {
    return new SettingBuilder<T>({ ...this.#spec, legacyKeys: [...(this.#spec.legacyKeys ?? []), ...keys] });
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
      ...(this.#spec.legacyKeys !== undefined ? { legacyKeys: this.#spec.legacyKeys } : {}),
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
      ...(this.#spec.legacyKeys !== undefined ? { legacyKeys: this.#spec.legacyKeys } : {}),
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
 * Parses a setting's text according to Seroni config rules (conformance/config/config.json). A list is
 * comma-separated text.
 */
export function parseConfigValue(
  type: SettingType,
  text: string,
  enumValues?: readonly string[],
): Result<unknown, string> {
  if (type === "stringList") {
    if (text.trim().length === 0) {
      return ok([]);
    }
    return ok(text.split(",").map((part) => part.trim()));
  }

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

function parseSetting(spec: SettingSpec<unknown, Presence>, text: string): Result<unknown, string> {
  const parsed = parseConfigValue(spec.type, text, spec.enumValues);
  if (spec.format !== "uri" || !parsed.ok) return parsed;
  const uri = (parsed.value as string).trim();
  return isUri(uri) ? ok(uri) : err("a URI");
}

export interface DeclaredSetting {
  readonly module: string;
  readonly spec: SettingSpec<unknown, Presence>;
}

/** A setting read under a legacy key (contract section 8a item 7): never the value. */
export interface LegacyKeyUse {
  readonly module: string;
  /** The canonical key. */
  readonly key: string;
  readonly legacyKey: string;
  /** The highest-precedence source that gave the legacy spelling: a file path or `environment variable NAME`. */
  readonly source: string;
}
export interface ConfigSnapshot {
  readonly appEnv: string;
  readonly values: ReadonlyMap<string, unknown>;
  /** Where each declared setting's value comes from, in declaration order; never a secret's value. */
  statuses(): readonly SettingStatus[];
  /** The legacy spellings in use, one per setting in declaration order; the framework logs a warning for each. */
  readonly legacyUses: readonly LegacyKeyUse[];
  /**
   * The start-up warnings of loading (env-files contract sections 2 and 5): a file ignored because APP_ENV is not
   * local or test, and the names in a file that are not settings. Never a value; the framework logs each at WARN.
   */
  readonly warnings: readonly string[];
  get<T>(handle: SettingHandle<T, "present">): T;
  get<T>(handle: SettingHandle<T, "optional">): T | undefined;
  getRaw(key: string): unknown;
}

// ---------------------------------------------------------------------------
// The .env format (env-files contract section 4). The vector is conformance/config/dotenv.json.
// ---------------------------------------------------------------------------

/** One `NAME=value` line of a file. */
export interface DotenvEntry {
  readonly name: string;
  readonly value: string;
  /** From 1. */
  readonly line: number;
}

/** The kinds of a failing line, as the vector names them. */
export type DotenvFailureKind =
  | "bad-name"
  | "no-equals"
  | "unquoted-comment"
  | "unclosed-quote"
  | "bad-escape"
  | "after-quote"
  | "duplicate";

/** One line that does not follow the format. `name` is the line's name when it has one; the value is never kept. */
export interface DotenvFailure {
  readonly line: number;
  readonly kind: DotenvFailureKind;
  readonly name: string;
  /** The line of the first `NAME=value` of a duplicate. */
  readonly first?: number;
}

const DOTENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const trimLeftBlanks = (s: string): string => s.replace(/^[ \t]+/, "");
const trimRightBlanks = (s: string): string => s.replace(/[ \t]+$/, "");

/** After a closing quote only blanks may follow, or blanks and then a comment. */
function afterQuote(rest: string): boolean {
  const t = trimLeftBlanks(rest);
  return t === "" || (t.startsWith("#") && t.length < rest.length);
}

/** What follows `NAME=` (its leading blanks removed): the value, or the kind of the failure. */
function dotenvValue(rest: string): { readonly value: string } | { readonly kind: DotenvFailureKind } {
  if (rest.startsWith("'")) {
    const end = rest.indexOf("'", 1);
    if (end < 0) return { kind: "unclosed-quote" };
    return afterQuote(rest.slice(end + 1)) ? { value: rest.slice(1, end) } : { kind: "after-quote" };
  }
  if (rest.startsWith('"')) {
    let out = "";
    for (let i = 1; i < rest.length; i++) {
      const c = rest[i]!;
      if (c === '"') return afterQuote(rest.slice(i + 1)) ? { value: out } : { kind: "after-quote" };
      if (c !== "\\") {
        out += c;
        continue;
      }
      if (i + 1 === rest.length) return { kind: "unclosed-quote" };
      i++;
      const e = rest[i]!;
      if (e === "\\" || e === '"') out += e;
      else if (e === "n") out += "\n";
      else return { kind: "bad-escape" };
    }
    return { kind: "unclosed-quote" };
  }
  const text = trimRightBlanks(rest);
  if (text.startsWith("#") || text.includes(" #") || text.includes("\t#")) return { kind: "unquoted-comment" };
  return { value: text };
}

/** Reads one line: an entry, a failure, or neither for a blank or comment line. */
function dotenvLine(line: string): { readonly name: string; readonly value: string } | { readonly kind: DotenvFailureKind; readonly name: string } | undefined {
  let s = trimLeftBlanks(line);
  if (s === "" || s.startsWith("#")) return undefined;
  if (s.startsWith("export")) {
    const after = s.slice(6);
    if (after !== "" && (after[0] === " " || after[0] === "\t")) s = trimLeftBlanks(after);
  }
  const eq = s.indexOf("=");
  if (eq < 0) return { kind: "no-equals", name: "" };
  const name = trimRightBlanks(s.slice(0, eq));
  if (!DOTENV_NAME.test(name)) return { kind: "bad-name", name };
  const v = dotenvValue(trimLeftBlanks(s.slice(eq + 1)));
  return "kind" in v ? { kind: v.kind, name } : { name, value: v.value };
}

/** Reads the text of a file: its entries in file order, and every failing line. */
export function parseDotenv(text: string): { readonly entries: readonly DotenvEntry[]; readonly failures: readonly DotenvFailure[] } {
  const entries: DotenvEntry[] = [];
  const failures: DotenvFailure[] = [];
  const firstLine = new Map<string, number>();
  const body = text.startsWith("﻿") ? text.slice(1) : text;
  body.split("\n").forEach((raw, i) => {
    const no = i + 1;
    const r = dotenvLine(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
    if (r === undefined) return;
    if ("kind" in r) {
      failures.push({ line: no, kind: r.kind, name: r.name });
      return;
    }
    const first = firstLine.get(r.name);
    if (first !== undefined) {
      failures.push({ line: no, kind: "duplicate", name: r.name, first });
      return;
    }
    firstLine.set(r.name, no);
    entries.push({ name: r.name, value: r.value, line: no });
  });
  return { entries, failures };
}

/** The problem message of a failing line (never the value). */
function failureText(f: DotenvFailure): string {
  const at = `line ${f.line}: `;
  switch (f.kind) {
    case "bad-name":
      return f.name === ""
        ? `${at}no name before '='; names match [A-Z_][A-Z0-9_]*`
        : `${at}'${f.name}' is not a name; names match [A-Z_][A-Z0-9_]*`;
    case "no-equals":
      return `${at}expected NAME=value`;
    case "unquoted-comment":
      return `${at}${f.name}: a '#' in an unquoted value; quote the value, or put the comment on a line of its own`;
    case "unclosed-quote":
      return `${at}${f.name}: the closing quote is missing; a quoted value ends on the line it starts on`;
    case "bad-escape":
      return `${at}${f.name}: unknown escape in a double-quoted value; only \\\\, \\" and \\n are escapes`;
    case "after-quote":
      return `${at}${f.name}: text after the closing quote; only blanks or a comment may follow it`;
    case "duplicate":
      return `${at}${f.name}: given twice in this file (first at line ${f.first})`;
  }
}

// ---------------------------------------------------------------------------
// Loading (env-files contract sections 2, 5, 6 and 8)
// ---------------------------------------------------------------------------

export interface LoadConfigOptions {
  readonly declarations: readonly DeclaredSetting[];
  readonly fs: FileSystemPort;
  readonly env: EnvironmentPort;
  /** Where `.env` and `.env.local` are read: the working directory when absent. */
  readonly configDir?: string;
  /**
   * The application's defaults (env-files contract section 6), by dotted key, as text: above a declaration's
   * default, below the files and the environment.
   */
  readonly defaults?: Readonly<Record<string, string>>;
  /** Components a module owns: any undeclared name under one fails start-up. */
  readonly claims?: readonly ComponentClaim[];
  /**
   * Legacy components a module claims: under one only the legacy keys of declared settings are
   * known, any other name fails start-up (contract section 8a item 9).
   */
  readonly legacyClaims?: readonly ComponentClaim[];
  /** Keys that moved to code: giving one fails start-up. */
  readonly removed?: readonly RemovedKey[];
}

const FILE_ENV = ".env";
const FILE_ENV_LOCAL = ".env.local";
const SOURCE_DEFAULTS = "application defaults";

/** One start-up problem, before it is a message: the text is the one every language writes (module, key, source, message). */
interface Prob {
  readonly module?: string;
  readonly key?: string;
  readonly source?: string;
  readonly message: string;
}

function problemOf(p: Prob): StartupProblem {
  let text = "";
  if (p.module !== undefined && p.module !== "") text += `module '${p.module}': `;
  if (p.key !== undefined && p.key !== "") {
    text += `key '${p.key}'`;
    if (p.source !== undefined && p.source !== "") text += ` (from ${p.source})`;
    text += ": ";
  } else if (p.source !== undefined && p.source !== "") {
    text += `${p.source}: `;
  }
  text += p.message;
  return {
    ...(p.module !== undefined && p.module !== "" ? { module: p.module } : {}),
    ...(p.key !== undefined && p.key !== "" ? { key: p.key } : {}),
    message: text,
  };
}

function joinPath(dir: string, name: string): string {
  return dir === "" || dir === "." ? name : `${dir.replace(/\/+$/, "")}/${name}`;
}

const isYamlConfigName = (name: string): boolean =>
  name === "application.yaml" ||
  name === "secrets.local.yaml" ||
  (name.startsWith("application-") && name.endsWith(".yaml"));

/** Levenshtein distance of two names. */
function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/** Up to three of the names nearest to `name`, nearest first, ties in name order. */
function closestNames(name: string, pool: readonly string[]): string[] {
  return [...pool]
    .sort()
    .map((n) => ({ n, d: editDistance(name, n) }))
    .sort((x, y) => x.d - y.d)
    .slice(0, 3)
    .map((x) => x.n);
}

const quoteList = (keys: readonly string[]): string => keys.map((k) => `'${k}'`).join(" and ");

/**
 * Loads configuration (env-files contract section 2): the declaration's default, the application's defaults,
 * `.env` and `.env.local` in the configuration directory (only when APP_ENV is local or test), then the
 * environment. Collects EVERY start-up problem into one report. The files never set process environment variables.
 */
export async function loadConfig(opts: LoadConfigOptions): Promise<Result<ConfigSnapshot, StartupError>> {
  const problems: StartupProblem[] = [];
  const warnings: string[] = [];
  const add = (p: Prob): void => void problems.push(problemOf(p));
  const dir = opts.configDir ?? "";
  const removedRules = opts.removed ?? [];

  const rawAppEnv = opts.env.get("APP_ENV");
  const appEnv = rawAppEnv === undefined || rawAppEnv.trim().length === 0 ? "local" : rawAppEnv.trim();

  // 1. YAML configuration files fail the start in every environment (section 8)
  const seenYaml = new Set<string>();
  for (const d of [dir, "config"]) {
    const listed = await opts.fs.listFiles(d === "" ? "." : d);
    if (!listed.ok) continue;
    for (const name of [...listed.value].sort()) {
      const path = joinPath(d, name);
      if (!isYamlConfigName(name) || seenYaml.has(path)) continue;
      seenYaml.add(path);
      add({
        message: `${path} is no longer read: move its values to .env, the defaults of the application, or the deployment's environment (\`seroni config from-yaml\` converts it)`,
      });
    }
  }

  // 2. Declarations: duplicates and legacy keys
  const accepted: DeclaredSetting[] = [];
  const declaredBy = new Map<string, string>();
  const decls = new Map<string, SettingSpec<unknown, Presence>>();
  /** A canonical key to its legacy keys; a legacy key to its canonical key and declaring module. */
  const legacyOf = new Map<string, string[]>();
  const legacyOwner = new Map<string, { readonly key: string; readonly module: string }>();
  for (const decl of opts.declarations) {
    const key = decl.spec.key;
    const earlier = declaredBy.get(key);
    if (earlier !== undefined) {
      add({ module: decl.module, key, message: `declared twice (first by module '${earlier}')` });
      continue;
    }
    const asLegacy = legacyOwner.get(key);
    if (asLegacy !== undefined) {
      add({ module: decl.module, key, message: `is a legacy key of '${asLegacy.key}' (declared by module '${asLegacy.module}')` });
      continue;
    }
    declaredBy.set(key, decl.module);
    decls.set(key, decl.spec);
    accepted.push(decl);
    for (const lk of decl.spec.legacyKeys ?? []) {
      const owner = legacyOwner.get(lk);
      if (!isValidConfigKey(lk)) {
        add({ module: decl.module, key, message: `legacy key '${lk}' is not a valid key` });
      } else if (lk === key) {
        add({ module: decl.module, key, message: "declares itself as its legacy key" });
      } else if (declaredBy.has(lk)) {
        add({ module: decl.module, key, message: `legacy key '${lk}' is the key of a setting declared by module '${declaredBy.get(lk)!}'` });
      } else if (owner !== undefined) {
        add({ module: decl.module, key, message: `legacy key '${lk}' is already a legacy key of '${owner.key}' (module '${owner.module}')` });
      } else {
        legacyOwner.set(lk, { key, module: decl.module });
        legacyOf.set(key, [...(legacyOf.get(key) ?? []), lk]);
      }
    }
  }
  /** The environment variable of a declared key, or of one of its legacy keys, to the key it gives (section 5, rule 1). */
  const envKeys = new Map<string, { readonly key: string; readonly legacy?: string }>();
  for (const decl of accepted) {
    const key = decl.spec.key;
    if (!envKeys.has(keyToEnvName(key))) envKeys.set(keyToEnvName(key), { key });
    for (const lk of legacyOf.get(key) ?? []) {
      if (!envKeys.has(keyToEnvName(lk))) envKeys.set(keyToEnvName(lk), { key, legacy: lk });
    }
  }

  // 3. The key rules, and the components a name in a file may be under (section 5, rules 2 and 3)
  const prefixes = new Map<string, string>();
  for (const [key, module] of declaredBy) {
    const p = keyToEnvName(key.split(".")[0]!);
    const current = prefixes.get(p);
    if (current === undefined || module < current) prefixes.set(p, module);
  }
  const claimedBy = new Map<string, string>();
  for (const c of opts.claims ?? []) {
    if (!COMPONENT_RE.test(c.component)) {
      add({ module: c.module, key: c.component, message: "a claimed component must match [a-z][a-z0-9_-]*" });
      continue;
    }
    const earlier = claimedBy.get(c.component);
    if (earlier !== undefined) {
      add({ module: c.module, key: c.component, message: `component '${c.component}' is already claimed by module '${earlier}'` });
      continue;
    }
    claimedBy.set(c.component, c.module);
    prefixes.set(keyToEnvName(c.component), c.module);
  }
  const legacyClaimedBy = new Map<string, string>();
  for (const c of opts.legacyClaims ?? []) {
    if (!COMPONENT_RE.test(c.component)) {
      add({ module: c.module, key: c.component, message: "a claimed legacy component must match [a-z][a-z0-9_-]*" });
      continue;
    }
    const owner = claimedBy.get(c.component);
    if (owner !== undefined) {
      add({ module: c.module, key: c.component, message: `legacy component '${c.component}' is a component claimed by module '${owner}'` });
      continue;
    }
    const earlier = legacyClaimedBy.get(c.component);
    if (earlier !== undefined) {
      add({ module: c.module, key: c.component, message: `legacy component '${c.component}' is already claimed by module '${earlier}'` });
      continue;
    }
    legacyClaimedBy.set(c.component, c.module);
    prefixes.set(keyToEnvName(c.component), c.module);
  }
  const components = [...prefixes].map(([prefix, module]) => ({ prefix, module })).sort((a, b) => (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0));

  // 4. The application's defaults (section 6), then the files
  /** The values the application's defaults and the files gave, the highest source last read winning, by canonical key. */
  const given = new Map<string, { readonly text: string; readonly source: string; readonly legacy?: string }>();
  const used = new Map<string, { readonly legacyKey: string; readonly source: string }[]>();
  for (const key of Object.keys(opts.defaults ?? {}).sort()) {
    const spec = decls.get(key);
    const text = opts.defaults![key]!;
    if (spec === undefined) {
      const r = firstRemoved(removedRules, key);
      if (r !== undefined) problems.push(movedProblem(r, key, SOURCE_DEFAULTS));
      else add({ key, source: SOURCE_DEFAULTS, message: "unknown key: no module declares it" });
    } else if (spec.type === "secret") {
      add({ module: declaredBy.get(key)!, key, source: SOURCE_DEFAULTS, message: `secret setting '${key}' cannot have a default` });
    } else {
      given.set(key, { text, source: SOURCE_DEFAULTS });
    }
  }

  const rejectName = (path: string, e: DotenvEntry): boolean => {
    const at = `line ${e.line}: ${e.name}: `;
    const r = removedNameMatch(removedRules, e.name);
    if (r !== undefined) {
      add({ module: r.module, source: path, message: `${at}moved to code: ${r.movedTo}${GUIDE_HINT}` });
      return true;
    }
    const under = components.filter((c) => e.name.startsWith(`${c.prefix}_`));
    if (under.length === 0) return false;
    const pool = [...envKeys.keys()].filter((n) => under.some((c) => n.startsWith(`${c.prefix}_`)));
    const closest = closestNames(e.name, pool);
    add({
      module: under[0]!.module,
      source: path,
      message:
        closest.length > 0
          ? `${at}unknown setting; the closest declared names are ${closest.join(", ")}`
          : `${at}not a setting; no setting is declared under ${under[0]!.prefix}_`,
    });
    return true;
  };

  /** The entries of one file (section 5): the environment variable of a declared setting gives its value; the others fail or are ignored. */
  const readNames = (path: string, committed: boolean, entries: readonly DotenvEntry[]): void => {
    const values: { readonly key: string; readonly legacy: string | undefined; readonly text: string }[] = [];
    const order: string[] = [];
    const spellings = new Map<string, string[]>();
    const ignored: string[] = [];
    for (const e of entries) {
      const at = `line ${e.line}: ${e.name}: `;
      if (e.name === "APP_ENV") {
        add({ source: path, message: `${at}APP_ENV decides whether this file is read, so it is read from the environment only` });
        continue;
      }
      const o = envKeys.get(e.name);
      if (o === undefined) {
        if (!rejectName(path, e)) ignored.push(e.name);
        continue;
      }
      if (committed && decls.get(o.key)?.type === "secret" && e.value !== "") {
        add({
          module: declaredBy.get(o.key)!,
          key: o.key,
          source: path,
          message: `${at}a secret is not given in this file, which is committed; put it in ${FILE_ENV_LOCAL} or the environment`,
        });
        continue;
      }
      if (!spellings.has(o.key)) {
        order.push(o.key);
        spellings.set(o.key, []);
      }
      spellings.get(o.key)!.push(o.legacy ?? o.key);
      values.push({ key: o.key, legacy: o.legacy, text: e.value });
    }
    const clash = new Set<string>();
    for (const key of order) {
      const s = spellings.get(key)!;
      if (s.length < 2) continue;
      clash.add(key);
      add({ module: declaredBy.get(key)!, key, source: path, message: `given under more than one spelling: ${quoteList(s)}; give it once, as '${key}'` });
    }
    for (const v of values) {
      if (v.legacy !== undefined) {
        if (clash.has(v.key)) continue; // already reported
        used.set(v.key, [...(used.get(v.key) ?? []), { legacyKey: v.legacy, source: path }]);
      }
      given.set(v.key, { text: v.text, source: path, ...(v.legacy !== undefined ? { legacy: v.legacy } : {}) });
    }
    if (ignored.length > 0) {
      warnings.push(`${path}: these names are not settings and are not passed to the environment, so they are ignored: ${ignored.join(", ")}`);
    }
  };

  for (const name of [FILE_ENV, FILE_ENV_LOCAL]) {
    const path = joinPath(dir, name);
    const read = await opts.fs.readBytes(path);
    if (!read.ok) {
      if (read.error !== "not-found") add({ source: path, message: `cannot read file: ${read.error}` });
      continue;
    }
    if (appEnv !== "local" && appEnv !== "test") {
      warnings.push(`${path} is ignored: APP_ENV is '${appEnv}', and the configuration files are read only when it is local or test`);
      continue;
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read.value);
    } catch {
      add({ source: path, message: "is not valid UTF-8 text" });
      continue;
    }
    const parsed = parseDotenv(text);
    for (const f of parsed.failures) add({ source: path, message: failureText(f) });
    readNames(path, name === FILE_ENV, parsed.entries);
  }

  // 5. The environment: two spellings of one setting are a problem (section 8a item 6)
  for (const decl of accepted) {
    const key = decl.spec.key;
    const legacy = legacyOf.get(key);
    if (legacy === undefined) continue;
    const keys: string[] = [];
    if (opts.env.get(keyToEnvName(key)) !== undefined) keys.push(key);
    for (const lk of legacy) {
      const name = keyToEnvName(lk);
      if (opts.env.get(name) === undefined) continue;
      keys.push(lk);
      used.set(key, [...(used.get(key) ?? []), { legacyKey: lk, source: `environment variable ${name}` }]);
    }
    if (keys.length > 1) {
      add({
        module: decl.module,
        key,
        source: "environment",
        message: `given under more than one spelling: environment variables ${keys.map(keyToEnvName).join(" and ")} (keys ${quoteList(keys)}); set only '${key}'`,
      });
    }
  }

  // 6. Resolve every declared setting
  const lookup = (key: string): { readonly text: string; readonly source: string; readonly legacy?: string } | undefined => {
    const name = keyToEnvName(key);
    const v = opts.env.get(name);
    if (v !== undefined) return { text: v, source: `environment variable ${name}` };
    for (const lk of legacyOf.get(key) ?? []) {
      const lv = opts.env.get(keyToEnvName(lk));
      if (lv !== undefined) return { text: lv, source: `environment variable ${keyToEnvName(lk)} (legacy key ${lk})`, legacy: lk };
    }
    const g = given.get(key);
    if (g === undefined) return undefined;
    return g.legacy !== undefined ? { ...g, source: `${g.source} (legacy key ${g.legacy})` } : g;
  };
  const values = new Map<string, unknown>();
  const statuses: SettingStatus[] = [];
  const applyCheck = (decl: DeclaredSetting, key: string, value: unknown, source: string | undefined): boolean => {
    const msg = decl.spec.check?.(value as never);
    if (msg === undefined) return true;
    add({ module: decl.module, key, ...(source !== undefined ? { source } : {}), message: msg });
    return false;
  };
  for (const decl of accepted) {
    const spec = decl.spec;
    const key = spec.key;
    const found = lookup(key);
    if (found === undefined) {
      if (spec.hasDefault) {
        if (applyCheck(decl, key, spec.defaultValue, undefined)) {
          values.set(key, spec.defaultValue);
          statuses.push(settingStatus(decl, spec.defaultValue, true, "default"));
        }
      } else if (spec.required) {
        const hint = spec.type === "secret" ? `${FILE_ENV_LOCAL} (local and test only)` : `${FILE_ENV} (local and test only)`;
        add({ module: decl.module, key, message: `missing required setting; set it in ${hint} or as environment variable ${keyToEnvName(key)}` });
      } else {
        values.set(key, undefined);
        statuses.push(settingStatus(decl, undefined, false, ""));
      }
      continue;
    }
    const parsed = parseSetting(spec, found.text);
    if (!parsed.ok) {
      const shown = spec.type === "secret" ? "invalid value (redacted)" : `found '${found.text}'`;
      add({ module: decl.module, key, source: found.source, message: `expected ${parsed.error}, ${shown}` });
      continue;
    }
    if (!applyCheck(decl, key, parsed.value, found.source)) continue;
    values.set(key, parsed.value);
    statuses.push(settingStatus(decl, parsed.value, true, found.source, found.legacy !== undefined));
  }

  // 7. Two different declared keys reading one environment variable
  const claimed = new Map<string, { readonly key: string; readonly label: string }>();
  const tryClaim = (key: string, label: string, module: string): void => {
    const name = keyToEnvName(key);
    const first = claimed.get(name);
    if (first === undefined) claimed.set(name, { key, label });
    else if (first.key !== key) {
      add({
        module,
        key,
        message: `reads environment variable ${name}, which key '${first.key}' (${first.label}) reads too; keys may contain '_' and both '.' and '-' become '_', so rename one of them`,
      });
    }
  };
  for (const decl of opts.declarations) {
    tryClaim(decl.spec.key, `declared by module '${decl.module}'`, decl.module);
    for (const lk of decl.spec.legacyKeys ?? []) {
      tryClaim(lk, `a legacy key of '${decl.spec.key}', declared by module '${decl.module}'`, decl.module);
    }
  }

  // 8. Removed keys in the environment: the environment is never scanned, so only names derived from the declared keys are looked up
  const declaredKeys = [...declaredBy.keys()].sort();
  for (const r of removedRules) {
    const segs = r.pattern.split(".");
    if (segs.length < 2) continue;
    for (const key of expandPattern(segs, declaredKeys)) {
      if (declaredBy.has(key)) continue;
      const name = keyToEnvName(key);
      if (opts.env.get(name) !== undefined) problems.push(movedProblem(r, key, `environment variable ${name}`));
    }
  }

  if (problems.length > 0) return err(startupError(problems));

  // The legacy keys in use, one per setting in declaration order, naming the highest-precedence source.
  const legacyUses: LegacyKeyUse[] = [];
  for (const decl of accepted) {
    const list = used.get(decl.spec.key);
    const last = list?.[list.length - 1];
    if (last === undefined) continue;
    legacyUses.push({ module: decl.module, key: decl.spec.key, legacyKey: last.legacyKey, source: last.source });
  }

  const snapshot: ConfigSnapshot = {
    appEnv,
    values,
    statuses: () => statuses,
    legacyUses,
    warnings,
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
// Removed keys, claimed components, status (core contract section 4; config-and-code contract sections 5 and 8)
// ---------------------------------------------------------------------------

/** A key that moved to code: giving it in a file, or its environment variable, fails start-up. */
export interface RemovedKey {
  /** Dotted segments; `*` matches one segment. A name matches when its leading segments match. */
  readonly pattern: string;
  readonly module: string;
  readonly movedTo: string;
}

/** A module's claim on a component: every name under it in a file must be a declared setting's environment variable. */
export interface ComponentClaim {
  readonly module: string;
  readonly component: string;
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
  /** The other spellings the setting is also read under; absent when it has none. */
  readonly legacyKeys?: readonly string[];
  /** The value came from a legacy spelling; `source` then names it. */
  readonly fromLegacyKey: boolean;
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
  fromLegacyKey = false,
): SettingStatus {
  const base = {
    module,
    key,
    type: spec.type,
    secret: spec.type === "secret",
    required: spec.required,
    description: spec.description,
    ...(spec.legacyKeys !== undefined && spec.legacyKeys.length > 0 ? { legacyKeys: spec.legacyKeys } : {}),
    fromLegacyKey,
  };
  if (!has) return { ...base, state: "UNSET", source: "not set", withheld: false, fromLegacyKey: false };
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
  fromLegacyKey = false,
): SettingStatus {
  return statusOf(decl.module, decl.spec, decl.spec.key, value, has, origin, fromLegacyKey);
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
  return problemOf({ module: r.module, key, source, message: `moved to code: ${r.movedTo}${GUIDE_HINT}` });
}

/** The first removed key an environment variable name of a file matches: its segments in the environment form, `*` for any text. */
function removedNameMatch(removed: readonly RemovedKey[], name: string): RemovedKey | undefined {
  for (const r of removed) {
    const parts = r.pattern
      .split(".")
      .map((seg) => (seg === "*" ? "[A-Z0-9_]+" : keyToEnvName(seg).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    if (new RegExp(`^${parts.join("_")}(_[A-Z0-9_]*)?$`).test(name)) return r;
  }
  return undefined;
}

/** Each `*` of the pattern replaced by the names found at that position in the keys. */
function expandPattern(pattern: readonly string[], keys: readonly string[]): readonly string[] {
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
      for (const k of keys) {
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
  k(
    "database.default",
    "database",
    "the first instance named in code: databaseModule({ instances: [\"main\", ...] })",
  );
  k("redis.default", "redis", "the first instance named in code: redisModule({ instances: [\"main\", ...] })");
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
export function formatGoDuration(ns: bigint): string {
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
      return "a list of strings (comma-separated text)";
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
  /** Other spellings the setting is read under; absent when there are none. */
  readonly legacyKeys?: readonly string[];
  /** The environment variables of `legacyKeys`, in the same order; absent when there are none. */
  readonly legacyEnvs?: readonly string[];
}

export function schemaOf(spec: SettingSpec<unknown, Presence>): SettingSchema {
  const secret = spec.type === "secret";
  const hasDefault = spec.hasDefault && !secret;
  const v = spec.defaultValue;
  const legacy = spec.legacyKeys ?? [];
  const text = typeof v === "bigint" ? formatGoDuration(v) : Array.isArray(v) ? `[${v.join(" ")}]` : String(v);
  return {
    key: spec.key,
    env: keyToEnvName(spec.key),
    type: typeText(spec),
    ...(hasDefault && text !== "" ? { default: text } : {}),
    hasDefault,
    required: spec.required,
    secret,
    ...(spec.description !== "" ? { description: spec.description } : {}),
    ...(legacy.length > 0 ? { legacyKeys: legacy, legacyEnvs: legacy.map(keyToEnvName) } : {}),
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
