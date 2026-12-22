// modules.yaml (docs/contracts/module-boundaries.md section 2).
import path from "node:path";
import { err, ok, parseYaml, type Result } from "@seroni/core";

export const CONFIG_FILE = "modules.yaml";

/** One module. Every path is relative to the directory of modules.yaml, with `/`. */
export interface ModuleDecl {
  readonly paths: readonly string[];
  readonly uses: readonly string[];
  readonly queries: readonly string[];
  readonly tables: readonly string[];
  readonly reads: readonly string[];
}

export interface Config {
  readonly roots: readonly string[];
  readonly shared: readonly string[];
  readonly queries: readonly string[];
  /** By name, in the order of the names. */
  readonly modules: ReadonlyMap<string, ModuleDecl>;
}

/** What a unit, or a directory, belongs to. */
export type Owner =
  | { readonly kind: "none" }
  | { readonly kind: "root" }
  | { readonly kind: "shared" }
  | { readonly kind: "module"; readonly name: string };

const TOP_KEYS = ["version", "roots", "shared", "queries", "modules"];
const MODULE_KEYS = ["paths", "uses", "queries", "tables", "reads"];

function isMapping(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON is YAML, and the parser of `@seroni/core` reads only the block form and one-line flow values. */
function parseDocument(text: string): Result<unknown, string> {
  if (!text.trimStart().startsWith("{")) return parseYaml(text);
  try {
    const value: unknown = JSON.parse(text);
    return ok(value);
  } catch (cause) {
    return err(cause instanceof Error ? cause.message : String(cause));
  }
}

/** Reads and checks the text of modules.yaml. Whether its paths are there is checked with the application. */
export function parseConfig(text: string): Result<Config, string> {
  const parsed = parseDocument(text);
  if (!parsed.ok) return err(`${CONFIG_FILE}: ${parsed.error}`);
  const root = parsed.value;
  if (!isMapping(root)) return err(`${CONFIG_FILE}: the document is not a mapping`);
  const problems: string[] = [];

  const unknown = (where: string, value: Readonly<Record<string, unknown>>, known: readonly string[]): void => {
    for (const key of Object.keys(value)) if (!known.includes(key)) problems.push(`${where}unknown key "${key}"`);
  };
  const list = (where: string, value: unknown): readonly string[] => {
    if (value === undefined || value === null) return [];
    if (Array.isArray(value) && value.every((v): v is string => typeof v === "string")) return value;
    problems.push(`${where} is not a list of names`);
    return [];
  };
  const cleanPaths = (owner: string, paths: readonly string[]): void => {
    for (const p of paths) {
      const clean = p === path.posix.normalize(p) && !p.endsWith("/") && !p.includes("\\");
      if (!clean || path.posix.isAbsolute(p) || p === ".." || p.startsWith("../")) problems.push(`${owner}: path "${p}" is not a clean relative path`);
    }
  };

  unknown("", root, TOP_KEYS);
  if (root["version"] !== 1) problems.push(`version is ${String(root["version"])}; this command reads version 1`);
  const roots = list("roots", root["roots"]);
  const shared = list("shared", root["shared"]);
  const queries = list("queries", root["queries"]);
  cleanPaths("queries", queries);

  const declared = root["modules"] ?? {};
  const modules = new Map<string, ModuleDecl>();
  if (!isMapping(declared)) {
    problems.push("modules is not a mapping of names to modules");
  } else {
    for (const name of Object.keys(declared).sort()) {
      const m = declared[name] ?? {};
      if (!isMapping(m)) {
        problems.push(`module ${name} is not a mapping`);
        continue;
      }
      unknown(`module ${name}: `, m, MODULE_KEYS);
      modules.set(name, {
        paths: list(`module ${name}: paths`, m["paths"]),
        uses: list(`module ${name}: uses`, m["uses"]),
        queries: list(`module ${name}: queries`, m["queries"]),
        tables: list(`module ${name}: tables`, m["tables"]),
        reads: list(`module ${name}: reads`, m["reads"]),
      });
    }
  }
  if (modules.size === 0) problems.push("no modules are declared");

  const taken = new Map<string, string>();
  const claim = (owner: string, paths: readonly string[]): void => {
    cleanPaths(owner, paths);
    for (const p of paths) {
      const prev = taken.get(p);
      if (prev !== undefined) problems.push(`path "${p}" is given to both ${prev} and ${owner}`);
      taken.set(p, owner);
    }
  };
  claim("roots", roots);
  claim("shared", shared);
  for (const [name, m] of modules) {
    if (m.paths.length === 0) problems.push(`module ${name} has no paths`);
    claim(`module ${name}`, m.paths);
    cleanPaths(`module ${name}: queries`, m.queries);
    for (const use of m.uses) {
      if (use === name || !modules.has(use)) problems.push(`module ${name} uses "${use}", which is not another module`);
    }
  }
  if (problems.length > 0) return err(problems.map((p) => `${CONFIG_FILE}: ${p}`).join("\n"));
  return ok({ roots, shared, queries, modules });
}

/**
 * The entry whose path covers `name` (a unit, or a directory), the longest one if several do. The path `.` covers
 * what stands directly in the directory (`dir` is `.`), and nothing below it.
 */
export function ownerOf(config: Config, name: string, dir: string): Owner {
  let best: Owner = { kind: "none" };
  let bestLength = -1;
  const consider = (owner: Owner, paths: readonly string[]): void => {
    for (const p of paths) {
      const covers = p === "." ? dir === "." : name === p || name.startsWith(`${p}/`);
      const length = p === "." ? 0 : p.length;
      if (covers && length > bestLength) {
        best = owner;
        bestLength = length;
      }
    }
  };
  consider({ kind: "root" }, config.roots);
  consider({ kind: "shared" }, config.shared);
  for (const [module, m] of config.modules) consider({ kind: "module", name: module }, m.paths);
  return best;
}
