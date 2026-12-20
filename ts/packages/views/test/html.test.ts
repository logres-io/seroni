import assert from "node:assert/strict";
import { test } from "node:test";
import { kitBundle } from "@seroni/i18n";
import { BLOCKED_URL, contextKey, escapeHtml, fragment, h, raw, render, RenderContext, RenderRefused, safeUrl, svgImageSource, withContext } from "../src/html.ts";
import { id, isLocalPath, path, signal, signalAttr, validId, validRecordId } from "../src/markup.ts";

test("escaping covers the five characters", () => {
  assert.equal(escapeHtml(`<a href="x" title='y'>&</a>`), "&lt;a href=&#34;x&#34; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
  assert.equal(escapeHtml("plain ☃"), "plain ☃");
});

test("text and attribute values are escaped and cannot break out", () => {
  const evil = `"><script>alert(1)</script><x a='`;
  const out = render(h("div", { title: evil, "data-id": evil }, evil));
  assert.ok(!out.includes("<script>"), out);
  assert.equal(
    out,
    `<div title="&#34;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;x a=&#39;" data-id="&#34;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;x a=&#39;">` +
      "&#34;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;x a=&#39;</div>",
  );
});

test("attributes: false and nothing are left out, true is bare, numbers are written, order is kept", () => {
  assert.equal(
    render(h("input", { type: "checkbox", checked: true, disabled: false, required: null, title: undefined, tabindex: -1, "data-n": 10n })),
    `<input type="checkbox" checked tabindex="-1" data-n="10">`,
  );
  assert.throws(() => render(h("p", { "data-x": Number.NaN })), RenderRefused);
});

test("event handler attributes and malformed names are refused", () => {
  for (const name of ["onclick", "ONLOAD", "OnError", "on", "1a", "a b", "a\"", "a>b", "", "-x", "a=b", "a/b"]) {
    assert.throws(() => h("p", { [name]: "x" }), RenderRefused, name);
  }
  for (const name of ["data-on:click", "data-class:dark", "aria-label", "xlink:href", "_x", "a.b", "data-attr:aria-hidden"]) {
    assert.doesNotThrow(() => h("p", { [name]: "x" }), name);
  }
});

test("the URL check keeps http, https, mailto, tel and no scheme, and blocks the rest", () => {
  const kept = ["/x", "x", "#a", "?q=1", "https://a.example/x", "HTTP://a", "mailto:a@b", "tel:+27", "/a:b", "x/y:z", "?a:b", "#a:b", "", " https://a", "\thttps://a", "ht tps://a", "\x00mailto:a@b"];
  for (const u of kept) assert.equal(safeUrl(u), u, u);
  const blocked = ["javascript:alert(1)", "JaVaScRiPt:x", " javascript:x", "java\tscript:x", "java\nscript:x", "\x00javascript:x", "data:text/html,x", "vbscript:x", "jav\x7fascript:x", "blob:x", "file:///etc"];
  for (const u of blocked) assert.equal(safeUrl(u), BLOCKED_URL, JSON.stringify(u));
  for (const attr of ["href", "action", "formaction", "src", "xlink:href", "HREF"]) {
    assert.equal(render(h("a", { [attr]: "javascript:x" })), `<a ${attr}="about:invalid#blocked"></a>`);
  }
  assert.equal(render(h("a", { title: "javascript:x" })), `<a title="javascript:x"></a>`);
});

test("void elements take no children; style is refused; script takes no content", () => {
  assert.equal(render(h("br")), "<br>");
  assert.throws(() => h("input", null, "x"), RenderRefused);
  assert.throws(() => h("style", null, "p{}"), RenderRefused);
  assert.throws(() => h("STYLE"), RenderRefused);
  assert.throws(() => h("script", null, "alert(1)"), RenderRefused);
  assert.equal(render(h("script", { type: "module", src: "/fw-ui/x.js?v=1" })), `<script type="module" src="/fw-ui/x.js?v=1"></script>`);
  for (const tag of ["", "1p", "p x", "p>", "<p"]) assert.throws(() => h(tag), RenderRefused, tag);
});

test("children: nothing, lists, numbers, fragments", () => {
  assert.equal(render(h("ul", null, [1, 2].map((n) => h("li", null, n)), null, false, undefined, [])), "<ul><li>1</li><li>2</li></ul>");
  assert.equal(render(fragment("a", h("b", null, "<"), ["c", ["d"]])), "a<b>&lt;</b>cd");
  assert.throws(() => render(fragment(Number.POSITIVE_INFINITY)), RenderRefused);
  assert.throws(() => render(fragment({} as never)), RenderRefused);
});

test("raw is the only unescaped path", () => {
  assert.equal(render(h("div", null, raw("<b>trusted</b>"), "<b>")), "<div><b>trusted</b>&lt;b&gt;</div>");
});

test("markup reads the render context lazily: words and keyed values", () => {
  const sprite = contextKey<string>("sprite");
  const node = withContext((cx) => h("use", { href: `${cx.get(sprite) ?? "/icons/lucide-sprite.svg"}#i-x` }, cx.messages.t("kit.appshell.open_nav")));
  const bundle = kitBundle();
  const en = render(node, RenderContext.of(bundle.messages("en")));
  const af = render(node, RenderContext.of(bundle.messages("af")).with(sprite, "/fw-ui/lucide-sprite.svg"));
  assert.match(en, /^<use href="\/icons\/lucide-sprite\.svg#i-x">/);
  assert.match(af, /^<use href="\/fw-ui\/lucide-sprite\.svg#i-x">/);
  assert.ok(en.endsWith(">Open navigation</use>"), en);
  assert.ok(af.endsWith(">Maak navigasie oop</use>"), af);
  assert.equal(RenderContext.of(bundle.messages("af")).locale, "af");
  // a key is its object, not its name
  assert.equal(RenderContext.of().with(sprite, "x").get(contextKey<string>("sprite")), undefined);
});

test("ids, signals and paths that reach expressions are validated, not escaped", () => {
  for (const ok of ["a", "edit-dlg", "a_1", "Z9"]) assert.equal(id(ok), ok);
  for (const bad of ["", "1a", "-a", "a b", "a'", "a\"", "a)", "a;b"]) {
    assert.throws(() => id(bad), RenderRefused, bad);
    assert.equal(validId(bad), false);
  }
  for (const ok of ["q", "sidebarCollapsed", "a1"]) assert.equal(signal(ok), ok);
  for (const bad of ["", "1a", "a-b", "a_b", "a.b", "a b", "$a"]) assert.throws(() => signal(bad), RenderRefused, bad);
  for (const ok of ["/", "/orders", "/a/b_c-d/1"]) assert.equal(path(ok), ok);
  for (const bad of ["", "orders", "//evil", "/a?b", "/a b", "/a'", "/a.b", "/a#b"]) assert.throws(() => path(bad), RenderRefused, bad);
  assert.equal(validRecordId("ord_0123-x"), true);
  assert.equal(validRecordId("a".repeat(65)), false);
  assert.equal(validRecordId("a b"), false);
});

test("a signal's attribute form is kebab case", () => {
  for (const [name, want] of [
    ["sidebarCollapsed", "sidebar-collapsed"],
    ["q", "q"],
    ["a1B", "a1-b"],
    ["ABc", "abc"],
    ["isHTMLOk", "is-htmlok"],
  ] as const) {
    assert.equal(signalAttr(name), want, name);
  }
});

test("a local path starts with one slash and has no control character or backslash", () => {
  const cases: Record<string, boolean> = {
    "/": true,
    "/x": true,
    "/x?a=b&c=d#f": true,
    "/a/b%20c": true,
    "": false,
    x: false,
    "//h": false,
    "/\\h": false,
    "/a\\b": false,
    "/a\tb": false,
    "/a\x00": false,
    "http://h/": false,
    "/a\x7f": false,
  };
  for (const [p, want] of Object.entries(cases)) assert.equal(isLocalPath(p), want, JSON.stringify(p));
});

test("an svgImageSource is written as a src, as the data URL the URL check would refuse", () => {
    const src = svgImageSource('<svg xmlns="http://www.w3.org/2000/svg"><text>é"</text></svg>');
    assert.equal(src.url, `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>é"</text></svg>').toString("base64")}`);
    assert.equal(render(h("img", { src, alt: "logo" })), `<img src="${src.url}" alt="logo">`);
    assert.throws(() => render(h("a", { href: src as never })), /only as a src/);
    assert.throws(() => render(h("img", { srcset: src as never })), /only as a src/);
    assert.equal(render(h("img", { src: src.url })), '<img src="about:invalid#blocked">');
});
