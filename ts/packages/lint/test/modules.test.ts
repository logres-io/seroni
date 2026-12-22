import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { compareBaseline, findFindings, type Finding, type Unit } from "../src/modules/check.ts";
import { modulesCommand } from "../src/modules/command.ts";
import { readSources } from "../src/modules/source.ts";
import { parseConfig } from "../src/modules/config.ts";
import { followMigration, tableUses } from "../src/modules/sql.ts";

const VECTORS = path.join(import.meta.dirname, "../../../../conformance/modules");
const CLI = path.join(import.meta.dirname, "../dist/cli.js");
const TEMPLATE = path.join(import.meta.dirname, "../../../../go/fwcli/_template/ts-service");

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function write(dir: string, files: Readonly<Record<string, string>>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
}

function temporary(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "seroni-modules-"));
  scratch.push(dir);
  write(dir, files);
  return dir;
}

interface SqlVector {
  readonly known: readonly string[];
  readonly uses: readonly {
    readonly name: string;
    readonly sql: string;
    readonly expect: readonly { readonly table: string; readonly write: boolean; readonly line?: number }[];
  }[];
  readonly owned: readonly { readonly name: string; readonly migrations: readonly string[]; readonly expect: readonly string[] }[];
}

interface RulesVector {
  readonly cases: readonly {
    readonly name: string;
    readonly config: unknown;
    readonly units: readonly string[];
    readonly imports: readonly (readonly [string, string])[];
    readonly files: Readonly<Record<string, string>>;
    readonly baseline?: readonly string[];
    readonly expect: { readonly new?: readonly string[]; readonly fixed?: readonly string[]; readonly error?: boolean };
  }[];
}

describe("conformance/modules/sql.json", () => {
  const vector = JSON.parse(readFileSync(path.join(VECTORS, "sql.json"), "utf8")) as SqlVector;
  const known = new Set(vector.known);

  for (const c of vector.uses) {
    it(c.name, () => {
      const got = tableUses(c.sql, known);
      const compared = got.map((u, i) => (c.expect[i]?.line === undefined ? { table: u.table, write: u.write } : u));
      assert.deepEqual(compared, c.expect);
    });
  }
  for (const c of vector.owned) {
    it(c.name, () => {
      const owned = new Set<string>();
      for (const migration of c.migrations) followMigration(migration, owned);
      assert.deepEqual([...owned].sort(), c.expect);
    });
  }
});

describe("conformance/modules/rules.json", () => {
  const vector = JSON.parse(readFileSync(path.join(VECTORS, "rules.json"), "utf8")) as RulesVector;

  for (const c of vector.cases) {
    it(c.name, () => {
      const dir = temporary(c.files);
      for (const unit of c.units) mkdirSync(path.join(dir, unit), { recursive: true });
      // the vector's units are directories: each stands for itself
      const units: Unit[] = c.units.map((name) => ({
        name,
        dir: name,
        imports: c.imports.filter(([from]) => from === name).map(([, to]) => ({ unit: to, dir: to })),
      }));
      const config = parseConfig(JSON.stringify(c.config));
      const found = config.ok ? findFindings(dir, config.value, { units, statements: [], mentions: [] }) : config;
      assert.equal(!found.ok, c.expect.error === true, found.ok ? "it ran" : found.error);
      const findings: readonly Finding[] = found.ok ? found.value : [];
      const { fresh, fixed } = compareBaseline(findings, c.baseline ?? []);
      assert.deepEqual(fresh.map((f) => f.key), c.expect.new ?? []);
      if (c.expect.fixed !== undefined) assert.deepEqual(fixed, c.expect.fixed);
    });
  }
});

describe("modules.yaml", () => {
  it("is read in its usual YAML form", () => {
    const config = parseConfig("version: 1\nroots: [., app] # the start\nmodules:\n  orders:\n    paths:\n      - src/orders\n    tables: [orders]\n");
    assert.ok(config.ok, config.ok ? "" : config.error);
    assert.deepEqual(config.value.roots, [".", "app"]);
    assert.deepEqual(config.value.modules.get("orders")?.paths, ["src/orders"]);
  });

  it("is refused with a path that is not clean, a key given twice or a value of another kind", () => {
    for (const text of [
      "version: 1\nmodules:\n  a:\n    paths: [./a]\n",
      "version: 1\nmodules:\n  a:\n    paths: [a/]\n",
      "version: 1\nmodules:\n  a:\n    paths: [a]\n  a:\n    paths: [b]\n",
      "version: 1\nmodules:\n  a:\n    paths: a\n",
    ]) {
      assert.equal(parseConfig(text).ok, false, text);
    }
  });
});

// An application of two modules: orders owns a table by its migration, transport uses orders through module.ts.
const APPLICATION: Readonly<Record<string, string>> = {
  "package.json": `{"type":"module"}`,
  "tsconfig.json": JSON.stringify({
    compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", allowImportingTsExtensions: true, noEmit: true, baseUrl: ".", paths: { "@orders/*": ["src/orders/*"] } },
    include: ["src/**/*.ts", "test/**/*.ts"],
  }),
  "modules.yaml": [
    "version: 1",
    "roots: [src/main]",
    "modules:",
    "  orders:",
    "    paths: [src/orders]",
    "  transport:",
    "    paths: [src/transport]",
    "    uses: [orders]",
    "",
  ].join("\n"),
  "src/main.ts": `export const start = async () => [await import("./orders/module.ts"), await import("./transport/trips.ts")];\n`,
  "src/orders/module.ts": `export interface Order { readonly id: string }\nexport const find = (id: string): Order => ({ id });\n`,
  "src/orders/migrations/V0001__orders.sql": "CREATE TABLE orders (id text);\n",
  "src/orders/queries.sql": "SELECT id FROM orders;\n",
  "src/transport/trips.ts": `import { find } from "../orders/module.ts";\nexport const trip = find("1");\n`,
  "test/trips.test.ts": `import { find } from "../src/orders/module.ts";\nexport const wipe = "DELETE FROM orders WHERE id = " + find("1").id;\n`,
  "src/transport/trips.test.ts": `export const wipe = "DELETE FROM orders";\n`,
};

const HOLDS = "module boundaries hold (0 old findings in the baseline)\n";

function application(changes: Readonly<Record<string, string>> = {}): string {
  return temporary({ ...APPLICATION, ...changes });
}

const check = (dir: string, ...args: readonly string[]) => modulesCommand(["--dir", dir, ...args]);

/** The keys the check would record: what the command finds, as the baseline writes it. */
function keys(dir: string): readonly string[] {
  check(dir, "--baseline", "--accept-new");
  const file = path.join(dir, "modules.baseline");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l !== "" && !l.startsWith("#"));
}

describe("seroni-lint modules", () => {
  it("holds over an application that keeps its rules, its tests left out", () => {
    assert.deepEqual(check(application()), { code: 0, stdout: HOLDS, stderr: "" });
  });

  it("finds an import that is not declared, a type-only one too, and a use that nothing needs", () => {
    const dir = application({ "src/orders/model.ts": `import type { trip } from "../transport/trips.ts";\nexport type Trip = typeof trip;\n` });
    const found = check(dir);
    assert.equal(found.code, 1);
    assert.match(found.stdout, /^src\/orders\/model\.ts:1: src\/orders\/model imports src\/transport\/trips, but module orders does not use module transport$/m);

    const unused = check(application({ "src/transport/trips.ts": "export const trip = 1;\n" }));
    assert.equal(unused.code, 1);
    assert.match(unused.stdout, /module transport no longer imports module orders/);
  });

  it("follows re-exports, import types, path aliases and .js specifiers", () => {
    const dir = application({
      "src/orders/a.ts": `export * from "../transport/trips.ts";\n`,
      "src/orders/b.ts": `export type Trip = import("../transport/trips.js").Trip;\n`,
      "src/shared.ts": `import { find } from "@orders/module.ts";\nexport const one = find("1");\n`,
      "modules.yaml": APPLICATION["modules.yaml"]!.replace("roots: [src/main]", "roots: [src/main]\nshared: [src/shared]"),
    });
    assert.deepEqual(keys(dir), [
      "import src/orders/a -> src/transport/trips",
      "import src/orders/b -> src/transport/trips",
      "import src/shared -> src/orders/module",
    ]);
  });

  it("finds a type taken from another module's declaration file", () => {
    const dir = application({
      "src/transport/shapes.d.ts": "export interface Shape { readonly id: string }\n",
      "src/orders/model.ts": `import type { Shape } from "../transport/shapes.d.ts";\nexport type S = Shape;\n`,
    });
    assert.deepEqual(keys(dir), ["import src/orders/model -> src/transport/shapes"]);
  });

  it("reads SQL in template literals, concatenations and the literals inside an interpolation", () => {
    const dir = application({
      "src/transport/repository.ts": [
        "export const touch = (table: string, id: string) => `",
        "  UPDATE orders SET id = ${id}`;",
        'export const count = (where: string) => "SELECT count(*) FROM " + "orders " + where;',
        'export const list = (all: boolean) => `SELECT 1 FROM ${all ? "x" : `y`} ${"DELETE FROM orders"}`;',
        "",
      ].join("\n"),
    });
    const found = check(dir);
    assert.equal(found.code, 1);
    assert.match(found.stdout, /^src\/transport\/repository\.ts:2: module transport writes orders/m);
    assert.deepEqual(keys(dir), ["read src/transport/repository.ts -> orders", "write src/transport/repository.ts -> orders"]);
  });

  it("reads the tables named to Kysely's calls, with a schema, an alias or in an array", () => {
    const repository = (body: string) => application({ "src/transport/repository.ts": `export const q = (db: any) => ${body};\n` });
    const read = ["read src/transport/repository.ts -> orders"];
    const write = ["write src/transport/repository.ts -> orders"];
    for (const [body, want] of [
      [`db.selectFrom("orders")`, read],
      [`db.selectFrom(["trips", "public.orders as o"] as const)`, read],
      [`db.selectFrom("trips").innerJoin("orders as o", "o.id", "trips.id")`, read],
      [`db.selectFrom("trips").leftJoin("orders", "a", "b").fullJoin("trips", "a", "b")`, read],
      [`db.selectFrom("trips").rightJoin("orders", "a", "b")`, read],
      [`db.selectFrom("trips").crossJoin("orders")`, read],
      [`db.selectFrom("trips").innerJoinLateral("orders", "a", "b")`, read],
      [`db.updateTable("trips").from("orders")`, read],
      [`db.deleteFrom("trips").using("orders")`, read],
      [`db.mergeInto("trips").using("orders as o", "o.id", "trips.id")`, read],
      [`db.insertInto("orders")`, write],
      [`db.replaceInto("orders")`, write],
      [`db.updateTable("orders as o")`, write],
      [`db.deleteFrom("public.orders")`, write],
      [`db.mergeInto("orders")`, write],
      [`db.with("orders", (d: any) => d.selectFrom("trips")).selectFrom("orders")`, []],
      [`db.withRecursive("orders(id)", (d: any) => d).selectFrom("orders as o")`, []],
      [`db.with("orders", (d: any) => d).deleteFrom("orders")`, write],
      [`[Array.from("orders"), Buffer.from("orders"), db.selectFrom(db.name), db.where("orders", "=", 1)]`, []],
    ] as const) {
      assert.deepEqual(keys(repository(body)), want, body);
    }
    const found = check(repository(`db\n  .selectFrom("trips")\n  .innerJoin("orders", "a", "b")`));
    assert.match(found.stdout, /^src\/transport\/repository\.ts:3: module transport reads orders/m);
  });

  it("sees the template's own repository, in its SQL and in Kysely", () => {
    const file = "src/sample-items/repository.ts";
    const repository = readFileSync(path.join(TEMPLATE, file), "utf8");
    const line = repository.split("\n").findIndex((l) => l.includes('.selectFrom("sample_items")')) + 1;
    assert.ok(line > 0);
    const dir = temporary({
      "package.json": `{"type":"module"}`,
      "tsconfig.json": readFileSync(path.join(TEMPLATE, "tsconfig.json"), "utf8"),
      // the table is another module's
      "modules.yaml": "version: 1\nmodules:\n  sample-items:\n    paths: [src/sample-items]\n  other:\n    paths: [src/other]\n    tables: [sample_items]\n",
      "src/other/module.ts": "export {};\n",
      // only what the repository says matters here, not what it imports
      [file]: repository.replaceAll(/from "\.[^"]*"/g, 'from "@seroni/core"'),
    });
    const sources = readSources(dir);
    assert.ok(sources.ok, sources.ok ? "" : sources.error);
    assert.deepEqual(sources.value.mentions.map((m) => [m.table, m.write, m.line]), [["sample_items", false, line]]);
    assert.deepEqual(keys(dir), [`read ${file} -> sample_items`, `write ${file} -> sample_items`]);
  });

  it("does not read the statements of a generated file", () => {
    const dir = application({ "src/transport/queries.gen.ts": '// Code generated by a tool. DO NOT EDIT.\nexport const q = "DELETE FROM orders";\nexport const k = (db: any) => db.deleteFrom("orders");\n' });
    assert.equal(check(dir).code, 0);
  });

  it("wants an owner for each table of a migration outside the modules, dependencies and build output apart", () => {
    const create = (table: string) => `CREATE TABLE ${table} (id text);\n`;
    const dir = application({
      "migrations/V0001__notes.sql": create("notes"),
      "node_modules/pkg/migrations/V0001__a.sql": create("a"),
      "dist/migrations/V0001__b.sql": create("b"),
    });
    const found = check(dir);
    assert.equal(found.code, 1);
    assert.match(found.stdout, /^notes: a migration outside every module creates this table/m);
    assert.match(found.stdout, /^1 new, 0 fixed/m);
    assert.equal(check(dir, "--baseline", "--accept-new").code, 1);
    assert.equal(existsSync(path.join(dir, "modules.baseline")), false);
  });

  it("has a baseline that only shrinks", () => {
    const dir = application({ "src/transport/repository.ts": 'export const a = "DELETE FROM orders";\n' });
    const baseline = path.join(dir, "modules.baseline");
    const refused = check(dir, "--baseline");
    assert.equal(refused.code, 1);
    assert.equal(existsSync(baseline), false);
    assert.equal(check(dir, "--baseline", "--accept-new").code, 0);
    assert.match(readFileSync(baseline, "utf8"), /^write src\/transport\/repository\.ts -> orders$/m);
    assert.match(check(dir).stdout, /hold \(1 old findings/);

    write(dir, { "src/transport/repository.ts": "export const a = 1;\n" });
    const fixed = check(dir);
    assert.equal(fixed.code, 1);
    assert.match(fixed.stdout, /"write src\/transport\/repository\.ts -> orders" is fixed/);
    assert.equal(check(dir, "--baseline").code, 0);
    assert.equal(existsSync(baseline), false);
  });

  it("could not run: no declaration, no tsconfig, an import that leads nowhere, a file that does not parse", () => {
    for (const dir of [
      temporary({ "tsconfig.json": "{}" }),
      temporary({ "modules.yaml": "version: 1\nmodules:\n  a:\n    paths: [a]\n", "a/x.ts": "" }),
      application({ "src/transport/lost.ts": `import "./gone.ts";\n` }),
      application({ "src/transport/broken.ts": "export const = ;\n" }),
    ]) {
      const outcome = check(dir);
      assert.equal(outcome.code, 2, outcome.stdout);
      assert.match(outcome.stderr, /^seroni-lint modules: /);
    }
    assert.equal(modulesCommand(["--accept-new"]).code, 2);
    assert.equal(modulesCommand(["--nope"]).code, 2);
    assert.equal(modulesCommand(["--help"]).code, 0);
  });

  it("answers through seroni-lint with the same exit codes", async () => {
    const run = (cwd: string, ...args: readonly string[]): Promise<{ readonly code: number; readonly out: string }> =>
      new Promise((done) => execFile(process.execPath, [CLI, ...args], { cwd }, (e, out) => done({ code: e === null ? 0 : Number(e.code), out })));
    assert.deepEqual(await run(application(), "modules"), { code: 0, out: HOLDS });
    assert.equal((await run(application({ "src/stray.ts": "export {};\n" }), "modules")).code, 1);
    assert.equal((await run(temporary({}), "modules")).code, 2);
  });
});
