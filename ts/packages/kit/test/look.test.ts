import assert from "node:assert/strict";
import { test } from "node:test";
import { Assets, h, render, Views } from "@seroni/views";
import { Icon } from "../src/icon.ts";
import { kitLook } from "../src/look.ts";

// Go's kit.Look: the kit as the views' component kit (server-rendered-ui contract section 5).

function views(): Views {
  const a = Assets.load({});
  assert.ok(a.ok, a.ok ? "" : a.error);
  const v = Views.create(a.value, { look: kitLook });
  assert.ok(v.ok, v.ok ? "" : v.error);
  return v.value;
}

const withCookie = (cookie: string): Request => new Request("https://app.test/ui", { headers: { Cookie: cookie } });

test("kitLook links kit.css and puts the served sprite's URL where the icons read it", async () => {
  const v = views();
  assert.equal(kitLook.stylesheet(), "kit.css");
  const html = await (await v.page(new Request("https://app.test/ui"), "Home", Icon({ name: "check" }))).text();
  assert.match(html, new RegExp(`<link rel="stylesheet" href="${v.assets.url("kit.css").replace(/[.?]/g, "\\$&")}">`));
  assert.ok(html.includes(`href="${v.assets.spriteUrl()}#i-check"`), html);
  assert.ok(html.includes('<main class="mx-auto max-w-xl p-[24px]">'), html);
});

test("kitLook's <html> attributes follow the theme cookies, and the sidebar's with a shell", () => {
  const light = kitLook.htmlAttrs(withCookie("fc_theme=light"), false);
  assert.equal(light["data-signals:theme"], "'light'");
  assert.equal(light["class"], undefined);
  assert.equal(kitLook.htmlAttrs(withCookie("fc_theme=dark"), false)["class"], "dark");
  assert.equal(kitLook.htmlAttrs(withCookie("fc_scheme=dark"), false)["class"], "dark", "system mode follows the scheme cookie");
  assert.equal(kitLook.htmlAttrs(withCookie("fc_theme=light; fc_scheme=dark"), false)["class"], undefined);
  assert.equal(kitLook.htmlAttrs(withCookie(""), false)["data-signals:sidebar-collapsed"], undefined);
  const shell = kitLook.htmlAttrs(withCookie("fc_theme=dark; fc_sidebar=collapsed"), true);
  assert.equal(shell["data-signals:sidebar-collapsed"], "true");
  assert.equal(shell["class"], "dark fc-collapsed");
});

test("kitLook's flash stack and message are the kit's", () => {
  const stack = render(kitLook.flashStack("flash-stack", kitLook.flashMessage({ kind: "success", summary: "Saved." })));
  assert.ok(stack.includes('id="flash-stack"'), stack);
  assert.ok(stack.includes("Saved."), stack);
  assert.equal(render(kitLook.main(h("p", null, "x"))), '<main class="mx-auto max-w-xl p-[24px]"><p>x</p></main>');
});
