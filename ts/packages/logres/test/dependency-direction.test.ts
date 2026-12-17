import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// Ruling: no package depends on the platform integration, so that an application without the
// platform never loads it. `@seroni/logres/<module>` connects a module to it.
const PACKAGES = fileURLToPath(new URL("../../", import.meta.url));
const INTEGRATION = "@seroni/logres";
/** Packages that are about the platform, or compose a whole application; each names why. */
const ALLOWED: Readonly<Record<string, string>> = {
  logres: "the integration itself",
  admin: "its platform pages, an optional peer",
};

const read = (...p: string[]): string => readFileSync(path.join(PACKAGES, ...p), "utf8");
const specifiers = (source: string): string[] =>
  [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g)].map((m) => m[1]!);
const isIntegration = (s: string): boolean => s === INTEGRATION || s.startsWith(`${INTEGRATION}/`);

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && /\.(js|d\.ts)$/.test(e.name))
    .map((e) => path.join(e.parentPath, e.name));
}

const names = readdirSync(PACKAGES).filter(
  (n) => existsSync(path.join(PACKAGES, n, "package.json")) && !(n in ALLOWED),
);

/** The JavaScript files of one `exports` entry, under every condition. */
function outputs(entry: unknown): string[] {
  if (typeof entry === "string") return entry.endsWith(".js") ? [entry] : [];
  return entry !== null && typeof entry === "object" ? Object.values(entry).flatMap(outputs) : [];
}

/** Every file reached from `entry` by static and literal dynamic imports, with the `@seroni/*` names on the way. */
function graph(entry: string): { readonly files: ReadonlySet<string>; readonly packages: ReadonlySet<string> } {
  const seen = new Set<string>();
  const packages = new Set<string>();
  const todo = [entry];
  for (let file = todo.pop(); file !== undefined; file = todo.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const s of specifiers(readFileSync(file, "utf8"))) {
      if (s.startsWith(".")) {
        todo.push(path.resolve(path.dirname(file), s));
      } else if (s.startsWith("@seroni/")) {
        const [, name = "", ...sub] = s.split("/");
        packages.add(name);
        const key = sub.length === 0 ? "." : `./${sub.join("/")}`;
        const manifest = JSON.parse(read(name, "package.json")) as { readonly exports: Record<string, unknown> };
        const targets = outputs(manifest.exports[key]);
        assert.ok(targets.length > 0, `${file} imports ${s}, which is not exported`);
        for (const t of targets) todo.push(path.join(PACKAGES, name, t));
      }
    }
  }
  return { files: seen, packages };
}

describe("the direction of dependencies", () => {
  it("no other package's built code, types, dependencies or project references name the integration", () => {
    assert.ok(["longrun", "workflow", "client-lifecycle", "process", "usecase"].every((n) => names.includes(n)));
    const found: string[] = [];
    for (const name of names) {
      const manifest = JSON.parse(read(name, "package.json")) as Record<string, Record<string, string> | undefined>;
      for (const kind of ["dependencies", "peerDependencies", "optionalDependencies"]) {
        if (manifest[kind]?.[INTEGRATION] !== undefined) found.push(`${name}/package.json ${kind}`);
      }
      if (existsSync(path.join(PACKAGES, name, "tsconfig.json")) && read(name, "tsconfig.json").includes('"../logres"')) {
        found.push(`${name}/tsconfig.json`);
      }
      const dist = path.join(PACKAGES, name, "dist");
      for (const f of existsSync(dist) ? files(dist) : []) {
        // an output whose source is gone is a leftover of an earlier build: nothing imports it
        const source = path.join(PACKAGES, name, "src", path.relative(dist, f).replace(/\.(d\.ts|js)$/, ".ts"));
        if (!existsSync(source) && !existsSync(`${source}x`)) continue;
        if (specifiers(readFileSync(f, "utf8")).some(isIntegration)) found.push(path.relative(PACKAGES, f));
      }
    }
    assert.deepEqual(found, []);
  });

  for (const name of ["longrun", "workflow"]) {
    it(`the standalone ${name} test runs without the integration in its import graph`, () => {
      const g = graph(path.join(PACKAGES, name, "test/standalone.test.ts"));
      assert.ok(g.packages.has("usecase") && g.packages.has("db"), "the walk follows packages");
      assert.ok(g.files.has(path.join(PACKAGES, name, "src/module.ts")), "the walk follows files");
      assert.equal(g.packages.has("logres"), false, [...g.packages].join(", "));
    });
  }

  it("the root of the integration loads none of the modules it can connect", () => {
    const g = graph(path.join(PACKAGES, "logres/dist/index.js"));
    for (const optional of ["longrun", "workflow", "client-lifecycle", "process"]) {
      assert.equal(g.packages.has(optional), false, optional);
    }
  });
});
