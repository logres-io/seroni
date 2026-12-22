// The findings (docs/contracts/module-boundaries.md sections 3 to 5). It takes the units and their statements as
// values: `source.ts` reads them from TypeScript, and the vector conformance/modules/rules.json gives its own.
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { err, ok, type Result } from "@seroni/core";
import { CONFIG_FILE, ownerOf, type Config } from "./config.ts";
import type { TableMention } from "./kysely.ts";
import { followMigration, tableUses, type TableUse } from "./sql.ts";

/** A unit: a source file without its extension, and what it imports of the application. */
export interface Unit {
  readonly name: string;
  /** The directory it stands in, `.` for the top one. */
  readonly dir: string;
  readonly imports: readonly Import[];
}

export interface Import {
  readonly unit: string;
  readonly dir: string;
  /** `file:line` of the import, for the message. */
  readonly at?: string;
}

/** A statement written as a string in the source of a unit. */
export interface Statement {
  readonly unit: string;
  readonly dir: string;
  readonly file: string;
  readonly sql: string;
  readonly line: number;
}

/** A table a unit names to its query builder. */
export interface Mention extends TableMention {
  readonly unit: string;
  readonly dir: string;
  readonly file: string;
}

export interface Application {
  readonly units: readonly Unit[];
  readonly statements: readonly Statement[];
  readonly mentions: readonly Mention[];
}

/** One breach of modules.yaml. */
export interface Finding {
  /** What identifies it in the baseline. It holds no line number. */
  readonly key: string;
  readonly detail: string;
  /** False for a mistake in the declaration itself: it never goes into the baseline. */
  readonly recordable: boolean;
}

const SOURCE_EXTENSIONS = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];
const SKIPPED = new Set(["node_modules", "dist", "test", "tests", "__tests__", "testdata"]);

/** Whether a directory holds nothing the check reads: dependencies, build output, tests, hidden files. */
export function isSkippedDirectory(name: string): boolean {
  return SKIPPED.has(name) || (name.startsWith(".") && name !== "." && name !== "..");
}

function isDirectory(file: string): boolean {
  return statSync(file, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function isThere(file: string): boolean {
  return statSync(file, { throwIfNoEntry: false }) !== undefined;
}

function isMigration(file: string): boolean {
  return file.split("/").slice(0, -1).includes("migrations");
}

/** The `.sql` files at or below `paths`, sorted. */
function sqlUnder(dir: string, paths: readonly string[]): string[] {
  const out = new Set<string>();
  const walk = (at: string): void => {
    for (const entry of readdirSync(path.join(dir, at), { withFileTypes: true })) {
      const child = path.posix.join(at, entry.name);
      if (entry.isDirectory()) {
        if (!isSkippedDirectory(entry.name)) walk(child);
      } else if (entry.name.endsWith(".sql")) {
        out.add(child);
      }
    }
  };
  // a path of a module may be one file's unit, with no directory of its name
  for (const p of paths) if (isDirectory(path.join(dir, p))) walk(p);
  return [...out].sort();
}

const sqlOwner = (config: Config, file: string): ReturnType<typeof ownerOf> => {
  const dir = path.posix.dirname(file);
  return ownerOf(config, dir, dir);
};

interface Tables {
  /** Each table a module owns, and that module. */
  readonly owned: ReadonlyMap<string, string>;
  /** The tables of migrations in no module that no module claims, sorted. */
  readonly unowned: readonly string[];
}

function readTables(dir: string, config: Config): Result<Tables, string> {
  const units = [...config.roots, ...config.shared, ...[...config.modules.values()].flatMap((m) => m.paths)];
  const files = [...config.queries, ...[...config.modules.values()].flatMap((m) => m.queries)];
  for (const p of units) {
    const file = path.join(dir, p);
    if (!isThere(file) && !SOURCE_EXTENSIONS.some((ext) => isThere(`${file}.${ext}`))) return err(`${CONFIG_FILE}: "${p}" is not there`);
  }
  for (const p of files) if (!isThere(path.join(dir, p))) return err(`${CONFIG_FILE}: "${p}" is not there`);

  const tables = new Map<string, string>();
  for (const [name, m] of config.modules) {
    for (const table of m.tables) {
      const prev = tables.get(table);
      if (prev !== undefined) return err(`${CONFIG_FILE}: table ${table} is claimed by both ${prev} and ${name}`);
      tables.set(table, name);
    }
  }
  const claimed = new Set(tables.keys());
  // every migration of the application, by the module whose path covers it (the longest); "" is no module
  const created = new Map<string, Set<string>>();
  for (const file of sqlUnder(dir, ["."])) {
    if (!isMigration(file)) continue;
    const owner = sqlOwner(config, file);
    const module = owner.kind === "module" ? owner.name : "";
    const ofModule = created.get(module) ?? new Set<string>();
    created.set(module, ofModule);
    followMigration(readFileSync(path.join(dir, file), "utf8"), ofModule);
  }
  for (const module of [...created.keys()].sort()) {
    if (module === "") continue;
    for (const table of [...(created.get(module) ?? [])].sort()) {
      if (claimed.has(table)) continue;
      const prev = tables.get(table);
      if (prev !== undefined) return err(`table ${table} belongs to both ${prev} and ${module}: its migrations are in one module only`);
      tables.set(table, module);
    }
  }
  const unowned = [...(created.get("") ?? [])].filter((table) => !tables.has(table)).sort();
  for (const [name, m] of config.modules) {
    for (const table of m.reads) {
      const owner = tables.get(table);
      if (owner === undefined || owner === name) return err(`${CONFIG_FILE}: module ${name} reads "${table}", which is no table of another module`);
    }
  }
  return ok({ owned: tables, unowned });
}

function checkImports(config: Config, units: readonly Unit[]): Finding[] {
  const out: Finding[] = [];
  const used = new Set<string>();
  for (const unit of units) {
    const from = ownerOf(config, unit.name, unit.dir);
    if (from.kind === "none") {
      out.push({
        key: `unplaced ${unit.name}`,
        recordable: false,
        detail: `${unit.name}: the file belongs to no module; add it to a module's paths, to shared or to roots in ${CONFIG_FILE}`,
      });
      continue;
    }
    if (from.kind === "root") continue;
    for (const imported of unit.imports) {
      const to = ownerOf(config, imported.unit, imported.dir);
      const where = imported.at === undefined ? "" : `${imported.at}: `;
      const breach = (why: string): void =>
        void out.push({ key: `import ${unit.name} -> ${imported.unit}`, recordable: true, detail: `${where}${why}` });
      switch (to.kind) {
        case "none": // reported at the unit itself
        case "shared":
          break;
        case "root":
          breach(`${unit.name} imports ${imported.unit}, which puts the application together; only a root may import it`);
          break;
        case "module":
          if (from.kind === "shared") {
            breach(`${unit.name} is shared, so it may not import module ${to.name} (${imported.unit})`);
          } else if (from.name !== to.name) {
            used.add(`${from.name} -> ${to.name}`);
            if (!config.modules.get(from.name)?.uses.includes(to.name)) {
              breach(`${unit.name} imports ${imported.unit}, but module ${from.name} does not use module ${to.name}`);
            }
          }
          break;
      }
    }
  }
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set([from]);
    // a Set is read while it grows: every module added is followed too
    for (const next of seen) for (const use of config.modules.get(next)?.uses ?? []) seen.add(use);
    return seen.has(to);
  };
  for (const [name, m] of config.modules) {
    for (const use of m.uses) {
      if (!used.has(`${name} -> ${use}`)) {
        out.push({
          key: `unneeded-use ${name} -> ${use}`,
          recordable: false,
          detail: `module ${name} no longer imports module ${use}; remove it from uses in ${CONFIG_FILE}`,
        });
      }
      if (reaches(use, name)) {
        out.push({ key: `cycle ${name} -> ${use}`, recordable: true, detail: `module ${name} uses module ${use}, which leads back to ${name}` });
      }
    }
  }
  return out;
}

function checkTables(dir: string, config: Config, tables: ReadonlyMap<string, string>, app: Application): Result<Finding[], string> {
  const out: Finding[] = [];
  const readsUsed = new Set<string>();
  const judge = (module: string, file: string, use: TableUse): void => {
    const owner = tables.get(use.table);
    if (owner === undefined || owner === module) return;
    const where = `${file}:${use.line}`;
    if (use.write) {
      out.push({
        key: `write ${file} -> ${use.table}`,
        recordable: true,
        detail: `${where}: module ${module} writes ${use.table}, a table of module ${owner}; call that module instead`,
      });
      return;
    }
    readsUsed.add(`${module} -> ${use.table}`);
    if (!config.modules.get(module)?.reads.includes(use.table)) {
      out.push({
        key: `read ${file} -> ${use.table}`,
        recordable: true,
        detail: `${where}: module ${module} reads ${use.table}, a table of module ${owner}; call that module, or name the table in reads`,
      });
    }
  };
  const report = (module: string, file: string, sql: string, firstLine: number): void => {
    for (const use of tableUses(sql, tables)) judge(module, file, { ...use, line: firstLine + use.line - 1 });
  };

  const claimed = new Map<string, string>();
  for (const [name, m] of config.modules) {
    const own = sqlUnder(dir, m.paths).filter((file) => {
      const owner = sqlOwner(config, file);
      return !isMigration(file) && owner.kind === "module" && owner.name === name;
    });
    for (const file of m.queries) {
      const prev = claimed.get(file);
      if (prev !== undefined) return err(`${CONFIG_FILE}: ${file} is claimed by both ${prev} and ${name}`);
      claimed.set(file, name);
    }
    for (const file of [...own, ...m.queries]) report(name, file, readFileSync(path.join(dir, file), "utf8"), 1);
  }
  for (const file of sqlUnder(dir, config.queries)) {
    if (!claimed.has(file)) {
      out.push({ key: `unclaimed ${file}`, recordable: false, detail: `${file}: no module claims this file; name it in a module's queries in ${CONFIG_FILE}` });
    }
  }
  for (const s of app.statements) {
    const owner = ownerOf(config, s.unit, s.dir);
    if (owner.kind === "module") report(owner.name, s.file, s.sql, s.line);
  }
  for (const m of app.mentions) {
    const owner = ownerOf(config, m.unit, m.dir);
    if (owner.kind === "module") judge(owner.name, m.file, m);
  }
  for (const [name, m] of config.modules) {
    for (const table of m.reads) {
      if (!readsUsed.has(`${name} -> ${table}`)) {
        out.push({ key: `unneeded-read ${name} -> ${table}`, recordable: false, detail: `module ${name} no longer reads ${table}; remove it from reads in ${CONFIG_FILE}` });
      }
    }
  }
  return ok(out);
}

/** The findings of the application in `dir`, sorted by key, each key once. */
export function findFindings(dir: string, config: Config, app: Application): Result<readonly Finding[], string> {
  const tables = readTables(dir, config);
  if (!tables.ok) return tables;
  const sql = checkTables(dir, config, tables.value.owned, app);
  if (!sql.ok) return sql;
  const byKey = new Map<string, Finding>();
  const unowned = tables.value.unowned.map((table): Finding => ({
    key: `unowned ${table}`,
    recordable: false,
    detail: `${table}: a migration outside every module creates this table; name it in a module's tables in ${CONFIG_FILE}`,
  }));
  for (const f of [...checkImports(config, app.units), ...unowned, ...sql.value]) if (!byKey.has(f.key)) byKey.set(f.key, f);
  return ok([...byKey.keys()].sort().map((key) => byKey.get(key)!));
}

/** The findings the baseline does not excuse, and its lines that no longer match one. */
export function compareBaseline(
  found: readonly Finding[],
  baseline: readonly string[],
): { readonly fresh: readonly Finding[]; readonly fixed: readonly string[] } {
  const present = new Set(found.map((f) => f.key));
  const recorded = new Set(baseline);
  return {
    fresh: found.filter((f) => !f.recordable || !recorded.has(f.key)),
    fixed: baseline.filter((key) => !present.has(key)),
  };
}
