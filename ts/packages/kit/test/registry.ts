import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Renderer } from "./fixture.ts";

/** The UI kit's fixtures (ui-kit/fixtures of this repository, read in place, or UI_KIT_FIXTURES). */
const here = fileURLToPath(new URL(".", import.meta.url));
export const fixturesRoot = process.env["UI_KIT_FIXTURES"] || join(here, "..", "..", "..", "..", "ui-kit", "fixtures");

/** Every renderer under test/renderers, by fixture directory; a name registered twice fails. */
export const renderers = new Map<string, Renderer>();
const renderersDir = join(here, "renderers");
for (const file of readdirSync(renderersDir).filter((f) => f.endsWith(".ts")).sort()) {
  const mod = (await import(join(renderersDir, file))) as { renderers?: Readonly<Record<string, Renderer>> };
  assert.ok(mod.renderers, `${file} exports no renderers`);
  for (const [name, r] of Object.entries(mod.renderers)) {
    assert.ok(!renderers.has(name), `${name} has two renderers (${file})`);
    renderers.set(name, r);
  }
}

/** The fixture directories, sorted. */
export const components: readonly string[] = readdirSync(fixturesRoot)
  .filter((d) => statSync(join(fixturesRoot, d)).isDirectory())
  .sort();

/** A directory's cases (.json files), sorted. */
export function cases(component: string): string[] {
  return readdirSync(join(fixturesRoot, component))
    .filter((f) => f.endsWith(".json"))
    .sort();
}
