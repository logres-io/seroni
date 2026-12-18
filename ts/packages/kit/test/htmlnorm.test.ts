import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { diff, normalize } from "./htmlnorm.ts";

// Go's htmlnorm_test.go, case for case: the fixture comparison must be the same in every language.

describe("htmlnorm: equivalent forms normalize equal", () => {
  const cases: [string, string, string][] = [
    ["attribute order", `<a href="/x" class="c" title="t">x</a>`, `<a title="t" class="c" href="/x">x</a>`],
    ["quoting and entities", `<p data-x='a "b"' title=plain>&lt;&amp;&#39;</p>`, `<p title="plain" data-x="a &quot;b&quot;">&lt;&amp;'</p>`],
    ["whitespace between elements", "<div>\n  <span>a</span>\n  <span>b</span>\n</div>", `<div><span>a</span><span>b</span></div>`],
    ["whitespace inside text and attribute values", '<p class="a\n   b">one   two\n three</p>', `<p class="a b">one two three</p>`],
    ["comments", `<div><!-- slot: body --><b>x</b></div>`, `<div><b>x</b></div>`],
    ["void and self-closing", `<svg><use href="#i"/></svg><input disabled>`, `<svg><use href="#i"></use></svg><input disabled="">`],
    ["table row context", `<tr class="r"><td>1</td></tr>`, '<tr class="r">\n<td>1</td>\n</tr>'],
    ["cell context", `<td class="c">x</td>`, `<td class="c">x</td>`],
    ["option context", `<option value="a" selected>A</option>`, `<option selected value="a">A</option>`],
    ["trailing semicolon of a style value", `<a style="height: 32px">x</a>`, `<a style="height: 32px;">x</a>`],
    ["trailing semicolon after several declarations", `<span style="width: 32px; height: 32px">x</span>`, `<span style="width: 32px; height: 32px; ">x</span>`],
  ];
  for (const [name, a, b] of cases) {
    it(name, () => {
      const x = normalize(a);
      assert.equal(x, normalize(b), diff(x, normalize(b)));
      assert.notEqual(x.trim(), "", "normalized to nothing (wrong parsing context?)");
    });
  }
});

describe("htmlnorm: meaningful differences survive", () => {
  const cases: [string, string, string][] = [
    ["class token order", `<b class="x y">t</b>`, `<b class="y x">t</b>`],
    ["missing class token", `<b class="x y">t</b>`, `<b class="x">t</b>`],
    ["attribute value", `<a href="/a">t</a>`, `<a href="/b">t</a>`],
    ["missing attribute", `<button type="button" disabled>t</button>`, `<button type="button">t</button>`],
    ["text", `<p>Saved</p>`, `<p>Saved.</p>`],
    ["element name", `<span>t</span>`, `<div>t</div>`],
    ["nesting", `<div><span>a</span><span>b</span></div>`, `<div><span>a<span>b</span></span></div>`],
    ["datastar expression", `<button data-on:click="$a = 1">t</button>`, `<button data-on:click="$a = 2">t</button>`],
    ["style value", `<a style="height: 32px">x</a>`, `<a style="height: 40px;">x</a>`],
    ["missing style declaration", `<a style="width: 32px; height: 32px">x</a>`, `<a style="height: 32px;">x</a>`],
    ["trailing semicolon outside a style value", `<a title="a;">x</a>`, `<a title="a">x</a>`],
    ["template content", `<template><b>a</b></template>`, `<template><b>b</b></template>`],
    ["svg attribute namespace", `<svg><use xlink:href="#a"></use></svg>`, `<svg><use href="#a"></use></svg>`],
  ];
  for (const [name, a, b] of cases) {
    it(name, () => assert.notEqual(normalize(a), normalize(b), `${a} and ${b} normalized equal`));
  }
});

describe("htmlnorm: shape", () => {
  it("writes one node per line, indented by depth", () => {
    assert.equal(
      normalize(`<div title="t" class="a  b"><span>x</span> y </div>`),
      '<div class="a b" title="t">\n  <span>\n    x\n  </span>\n  y\n</div>\n',
    );
  });

  it("normalizes a document", () => {
    const got = normalize('<!doctype html><html lang="en"><head><title>T</title></head><body><p>x</p></body></html>');
    assert.match(got, /^<!doctype html>\n/);
    assert.ok(got.includes('<html lang="en">') && got.includes("<title>"), got);
  });

  it("diff shows only the changed lines", () => {
    const d = diff(normalize(`<ul><li>1</li><li>2</li><li>3</li></ul>`), normalize(`<ul><li>1</li><li>two</li><li>3</li></ul>`));
    assert.ok(d.includes("-     2") && d.includes("+     two") && !d.includes("1"), d);
  });
});
