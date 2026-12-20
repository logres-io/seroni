import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Bundle } from "@seroni/i18n";
import { h, render, RenderContext, RenderRefused } from "@seroni/views";
import { Button, buttonClasses, Icon, LegacyButton } from "../src/index.ts";
import { htmlMessage, iconHref, jsMessage, jsq, num, oneOf, openConfirm, showModal, spread, SPRITE_URL } from "../src/kit.ts";

function words(text: string): RenderContext {
  const layer = new Map([["en", new Map([["k", { kind: "text" as const, text }]])]]);
  return RenderContext.of(new Bundle([layer]).messages("en"));
}

describe("kit base", () => {
  it("writes numbers without an exponent, as Go's FormatFloat 'f' -1", () => {
    for (const [n, want] of [
      [0, "0"],
      [42.5, "42.5"],
      [-3, "-3"],
      [1e21, "1000000000000000000000"],
      [1.5e-7, "0.00000015"],
      [-2.5e-8, "-0.000000025"],
      [1.23e22, "12300000000000000000000"],
    ] as const) {
      assert.equal(num(n), want, String(n));
    }
    assert.throws(() => num(Number.NaN), RenderRefused);
  });

  it("quotes a JavaScript string literal", () => {
    assert.equal(jsq(`it's a \\ "test"\n\r`), `'it\\'s a \\\\ "test"\\n\\r'`);
  });

  it("writes a catalog message around a JavaScript expression", () => {
    assert.equal(jsMessage(words("Remove {label}"), "k", "label", "t.textContent"), "'Remove ' + t.textContent");
    assert.equal(jsMessage(words("{label} removed, it's gone"), "k", "label", "x"), "x + ' removed, it\\'s gone'");
    assert.equal(jsMessage(words("{label}"), "k", "label", "x"), "x");
    assert.equal(jsMessage(words(""), "k", "label", "x"), "''");
  });

  it("writes a catalog message as markup, escaping its text", () => {
    const m = htmlMessage(words("Needs {permission} & <more>"), "k", { permission: "<code>a&amp;b</code>" });
    assert.equal(render(m), "Needs <code>a&amp;b</code> &amp; &lt;more&gt;");
  });

  it("refuses an unknown variant or size instead of using the default", () => {
    assert.throws(() => buttonClasses("huge" as never), (e: unknown) => e instanceof RenderRefused && /unknown button variant "huge"/.test(e.message));
    assert.throws(() => buttonClasses("primary", "xl" as never), /unknown button size "xl"/);
    assert.throws(() => render(LegacyButton({ variant: "loud" as never })), /unknown legacy button variant "loud"/);
    assert.equal(oneOf("x", "", "a", ["a", "b"]), "a");
    assert.throws(() => buttonClasses("toString" as never), /unknown button variant "toString"/);
  });

  it("keeps a component's own attribute over the caller's, unless the component leaves it out", () => {
    assert.deepEqual(spread({ type: "button", disabled: false }, { type: "submit", disabled: true, "data-x": "1" }), {
      type: "button",
      disabled: true,
      "data-x": "1",
    });
    assert.deepEqual(spread({ a: "1" }, undefined), { a: "1" });
  });

  it("checks the caller's attributes when they are written", () => {
    assert.throws(() => render(Button({ attrs: { onclick: "alert(1)" } }, "x")), /refused/);
    assert.equal(render(Button({ href: "javascript:alert(1)" }, "x")).includes('href="about:invalid#blocked"'), true);
    assert.equal(render(Button({ attrs: { title: `"><script>` } }, "x")).includes('title="&#34;&gt;&lt;script&gt;"'), true);
  });

  it("reads the sprite URL from the render context", () => {
    assert.equal(iconHref(RenderContext.of(), "x"), "/icons/lucide-sprite.svg#i-x");
    const cx = RenderContext.of().with(SPRITE_URL, "/assets/lucide-sprite.abc.svg");
    assert.equal(render(Icon({ name: "search" }), cx), '<svg width="1em" height="1em" aria-hidden="true"><use href="/assets/lucide-sprite.abc.svg#i-search"></use></svg>');
    assert.equal(render(h("p", null, Icon({ name: "x", label: "Close" }))), '<p><svg width="1em" height="1em" role="img" aria-label="Close"><use href="/icons/lucide-sprite.svg#i-x"></use></svg></p>');
  });

  it("validates the ids that enter Datastar expressions", () => {
    assert.equal(showModal("confirm-1"), "document.getElementById('confirm-1').showModal()");
    assert.throws(() => showModal("x');alert(1);('"), RenderRefused);
    assert.throws(() => openConfirm("1abc"), RenderRefused);
  });
});

describe("fixture props", () => {
  it("fail a prop the component never reads, also when the renderer adds slots", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { Fixture } = await import("./fixture.ts");
    const dir = mkdtempSync(join(tmpdir(), "kit-fixture-"));
    const path = join(dir, "case.json");
    writeFileSync(path, JSON.stringify({ props: { title: "t", varaint: "x", items: [{ a: 1, b: 2 }] }, slots: { footer: "<b>f</b>" } }));
    const f = new Fixture(path);
    const p = f.props<{ title: string; footer: unknown; items: { a: number }[] }>({ footer: f.slot("footer") });
    assert.equal(p.title, "t");
    assert.ok(p.footer !== undefined);
    assert.equal(p.items[0]!.a, 1);
    assert.deepEqual(f.leftovers(), ["prop varaint", "prop items[].b"]);
  });
});
