import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { render } from "@seroni/views";
import { Fixture, type Renderer } from "./fixture.ts";
import { diff, normalize } from "./htmlnorm.ts";

/**
 * Every fixture of the UI kit (ui-kit/fixtures of this repository, read in place, or UI_KIT_FIXTURES) rendered by
 * its component and compared with its golden after normalisation, as Go's kit conformance test does. Coverage is
 * checked both ways: a renderer without a fixture directory fails; a fixture directory without a renderer is
 * listed as not yet ported (the port is in progress: the kit's renderers come in batches).
 */

const here = fileURLToPath(new URL(".", import.meta.url));
const root = process.env["UI_KIT_FIXTURES"] || join(here, "..", "..", "..", "..", "ui-kit", "fixtures");

const renderers = new Map<string, Renderer>();
const renderersDir = join(here, "renderers");
for (const file of readdirSync(renderersDir).filter((f) => f.endsWith(".ts")).sort()) {
  const mod = (await import(join(renderersDir, file))) as { renderers?: Readonly<Record<string, Renderer>> };
  assert.ok(mod.renderers, `${file} exports no renderers`);
  for (const [name, r] of Object.entries(mod.renderers)) {
    assert.ok(!renderers.has(name), `${name} has two renderers (${file})`);
    renderers.set(name, r);
  }
}

const components = readdirSync(root)
  .filter((d) => statSync(join(root, d)).isDirectory())
  .sort();

describe("kit conformance: ui-kit/fixtures", () => {
  it("has a fixture directory for every renderer", () => {
    const missing = [...renderers.keys()].filter((r) => !components.includes(r)).sort();
    assert.deepEqual(missing, [], `renderers without fixtures (every component needs at least one): ${missing.join(", ")}`);
  });

  for (const component of components) {
    const render1 = renderers.get(component);
    const cases = readdirSync(join(root, component))
      .filter((f) => f.endsWith(".json"))
      .sort();
    if (render1 === undefined) {
      // every component of the kit is ported: a fixture directory without a renderer is a component TypeScript lacks
      it(`${component}: has a renderer`, () => assert.fail(`no renderer for ${component} (${cases.length} cases): port it and register it under test/renderers/`));
      continue;
    }
    describe(component, () => {
      it("has cases", () => assert.ok(cases.length > 0, `${component}: no fixtures`));
      for (const file of cases) {
        it(file.replace(/\.json$/, ""), () => {
          const jsonPath = join(root, component, file);
          const goldenPath = jsonPath.replace(/\.json$/, ".html");
          assert.ok(existsSync(goldenPath), `no golden for ${file}`);
          const f = new Fixture(jsonPath);
          const got = normalize(render(render1(f)));
          assert.deepEqual(f.leftovers(), [], `${file}: the component did not take these (a misspelt prop or a slot it does not have)`);
          const want = normalize(readFileSync(goldenPath, "utf8"));
          if (want !== got) assert.fail(`${file} differs from its golden (source: ${f.source})\n${diff(want, got)}`);
        });
      }
    });
  }
});
