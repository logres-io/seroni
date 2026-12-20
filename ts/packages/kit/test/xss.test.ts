import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { render, RenderRefused } from "@seroni/views";
import { Badge } from "../src/display.ts";
import { Fixture } from "./fixture.ts";
import { cases, components, fixturesRoot, renderers } from "./registry.ts";

/**
 * The XSS sweep (contract server-rendered-ui.md section 13), as Go's kit/xss_test.go and Java's XssSweepTest: for
 * every fixture and every string value in its props, one at a time, put a payload there and render. Either the
 * component refuses it (RenderRefused: a validated id, signal, path, URL rule or variant) or the output holds no
 * more script or img elements and on* or stray attributes than the fixture's own golden render does: the payload
 * came out as text or as an attribute value. Any other error (a TypeError, a lookup that reached a prototype) fails:
 * a component must never crash on a string.
 */

const PAYLOAD = `"'></textarea></title></style></select><script>alert(1)</script><img src=x onerror=alert(2)><b x='`;

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];
type Path = readonly (string | number)[];

/** Script elements, img elements (unless `images` is false: markdown.md keeps images), on* and `x` attributes. */
function danger(markup: string, images = true): number {
  let n = 0;
  const walk = (node: Node): void => {
    if ("tagName" in node) {
      const el = node as Element;
      if (el.tagName === "script" || (images && el.tagName === "img")) n++;
      for (const a of el.attrs) if (a.name.startsWith("on") || a.name === "x") n++;
      if (el.tagName === "template") walk((el as DefaultTreeAdapterMap["template"]).content as unknown as Node);
    }
    for (const c of (node as { childNodes?: Node[] }).childNodes ?? []) walk(c);
  };
  walk(parse(markup) as unknown as Node);
  return n;
}

/** The path of every string in `node`. */
function leaves(node: unknown, path: Path = [], out: Path[] = []): Path[] {
  if (typeof node === "string") out.push(path);
  else if (Array.isArray(node)) node.forEach((c, i) => leaves(c, [...path, i], out));
  else if (node !== null && typeof node === "object") for (const [k, c] of Object.entries(node)) leaves(c, [...path, k], out);
  return out;
}

/** A deep copy of `props` with the string at `path` replaced by `value`. */
function withLeaf(props: unknown, path: Path, value: string): Record<string, unknown> {
  const copy = structuredClone(props) as Record<string, unknown>;
  let cur = copy as Record<string | number, unknown>;
  path.forEach((step, i) => {
    if (i === path.length - 1) cur[step] = value;
    else cur = cur[step] as Record<string | number, unknown>;
  });
  return copy;
}

describe("kit XSS sweep: a payload in any string prop is refused or neutralised", () => {
  it("covers every fixture", () => {
    let rendered = 0;
    let refused = 0;
    const failures: string[] = [];
    for (const component of components) {
      const renderer = renderers.get(component);
      if (renderer === undefined) continue; // the conformance test reports the missing renderer
      const images = component !== "markdown";
      for (const file of cases(component)) {
        const path = join(fixturesRoot, component, file);
        const original = (JSON.parse(readFileSync(path, "utf8")) as { props?: Record<string, unknown> }).props ?? {};
        // trusted slot markup (the golden's own links with handlers) is the baseline
        const baseline = danger(render(renderer(new Fixture(path))), images);
        for (const leaf of leaves(original)) {
          const where = `${component}/${file} ${JSON.stringify(leaf)}`;
          let out: string;
          try {
            out = render(renderer(new Fixture(path, withLeaf(original, leaf, PAYLOAD))));
          } catch (e) {
            if (e instanceof RenderRefused) {
              refused++;
              continue;
            }
            failures.push(`only validation may refuse (${where}): ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
            continue;
          }
          rendered++;
          const got = danger(out, images);
          if (got !== baseline) failures.push(`payload became live markup in ${where}: ${got} dangerous nodes, the golden render has ${baseline}\n${out}`);
        }
      }
    }
    assert.deepEqual(failures, []);
    assert.ok(rendered > 500, `payloads rendered = ${rendered}, want more than 500`);
    assert.ok(refused > 50, `payloads refused by validation = ${refused}, want more than 50`);
  });

  it("catches an unescaped prop", () => {
    assert.ok(danger(`<span>${PAYLOAD}</span>`) > 0, "danger() does not see the payload in raw markup");
    const good = render(Badge({ class: PAYLOAD }, PAYLOAD));
    assert.equal(danger(good), 0, `escaped payload counted as dangerous: ${good}`);
    assert.ok(!good.includes("<script>"));
  });
});
