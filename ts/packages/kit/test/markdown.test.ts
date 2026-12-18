import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultTreeAdapter, html as html5, parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { render } from "@seroni/views";
import { Markdown, markdownHtml } from "../src/markdown.ts";
import { allowedUrl, prefixUserContent, sanitizeHtml, USER_CONTENT_PREFIX } from "../src/sanitize.ts";

const repo = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..", "..");

// Go's md_test.go, case for case.
describe("markdown: Go's md cases", () => {
  const gone: [string, string, string[]][] = [
    ["script tag", "<script>alert(1)</script>hello", ["<script", "alert(1)"]],
    ["javascript url", "[x](javascript:alert(1))", ["javascript:"]],
    ["javascript upper", "[x](JaVaScRiPt:alert(1))", ["avascript"]],
    ["data url link", "[x](data:text/html;base64,PHNjcmlwdD4=)", ["data:"]],
    ["on attribute", `<a href="/x" onclick="alert(1)">x</a>`, ["onclick"]],
    ["img onerror", `<img src=x onerror=alert(1)>`, ["onerror"]],
    ["raw html iframe", `<iframe src="https://evil.example"></iframe>`, ["<iframe"]],
    ["style tag", `<style>body{display:none}</style>`, ["<style"]],
    ["svg onload", `<svg onload=alert(1)></svg>`, ["onload", "<svg"]],
    ["form", `<form action="/x"><input name=a></form>`, ["<form"]],
    ["id attr on para", `<p id="x" onmouseover="a()">t</p>`, ["onmouseover"]],
    ["autolink js", "<javascript:alert(1)>", ['href="javascript']],
    ["code class inject", '<code class="x" onmouseover="a()">c</code>', ["onmouseover"]],
    ["datastar data-init", `<div data-init="alert(1)">x</div>`, ["data-init", "alert(1)"]],
    ["datastar data-on", `<span data-on:click="alert(1)">x</span>`, ["data-on", "alert(1)"]],
    ["datastar data-signals", `<p data-signals='{"x":1}' data-effect="alert(1)">x</p>`, ["data-signals", "data-effect", "alert(1)"]],
    ["datastar in a link", `<a href="/x" data-init="alert(1)">x</a>`, ["data-init"]],
  ];
  for (const [name, src, words] of gone) {
    it(`sanitises: ${name}`, () => {
      const out = markdownHtml(src).toLowerCase();
      for (const w of words) assert.ok(!out.includes(w.toLowerCase()), `output still contains ${w}:\n${out}`);
    });
  }

  it("keeps the structure", () => {
    const out = markdownHtml('# Title\n\n| a | b |\n|---|:-:|\n| 1 | 2 |\n\n```go\nfmt.Println("x")\n```\n\n[ok](https://example.com) and `inline`\n\n- [x] done\n');
    for (const want of ['<h1 id="user-content-title">Title</h1>', "<table>", '<th style="text-align:center">b</th>', '<code class="language-go">', 'href="https://example.com"', "<code>inline</code>", 'type="checkbox"']) {
      assert.ok(out.includes(want), `output lacks ${want}:\n${out}`);
    }
  });

  it("keeps only the allowed link schemes", () => {
    const out = markdownHtml("[a](https://example.com) [b](http://example.com) [c](mailto:a@b.c) [d](/relative) [e](ftp://example.com) [f](tel:123)");
    for (const want of ['href="https://example.com"', 'href="http://example.com"', 'href="mailto:a@b.c"', 'href="/relative"']) assert.ok(out.includes(want), out);
    for (const g of ["ftp:", "tel:"]) assert.ok(!out.includes(g), out);
  });

  const headingLine = /^#{1,6} /;
  const tableSep = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
  const docs = join(repo, "go", "ui", "md", "testdata");
  for (const file of readdirSync(docs).filter((f) => f.endsWith(".md"))) {
    it(`renders ${file} without losing headings, ids, tables or fences`, () => {
      const src = readFileSync(join(docs, file), "utf8");
      const out = markdownHtml(src);
      let inFence = false;
      let headings = 0;
      let tables = 0;
      let fences = 0;
      for (const line of src.split("\n")) {
        if (line.trimStart().startsWith("```")) {
          if (!inFence) fences++;
          inFence = !inFence;
          continue;
        }
        if (!inFence && headingLine.test(line)) headings++;
        if (!inFence && line.includes("|") && tableSep.test(line.trim())) tables++;
      }
      const hs = out.split("<h").length - 1 - (out.split("<hr").length - 1);
      assert.equal(hs, headings, "heading count");
      assert.equal(out.match(/<h[1-6] id="user-content-/g)?.length ?? 0, hs, "every heading has a prefixed id");
      checkUserContent(out, true);
      assert.equal(out.split("<table>").length - 1, tables, "tables");
      assert.equal(out.split("<pre>").length - 1, fences, "code fences");
      assert.ok(!out.includes("<script"));
    });
  }
});

describe("markdown: goldmark's heading ids and GFM task lists", () => {
  it("derives ids from the heading's source text", () => {
    const out = markdownHtml("# Second factors\n\n## *Emphasis* and `code`\n\n## Second factors\n\n## Second factors\n\n## Ünïcode — dash_under\n\n## !!!\n");
    for (const id of ["second-factors", "emphasis-and-code", "second-factors-1", "second-factors-2", "ncode--dash-under", "heading"]) {
      assert.ok(out.includes(`id="user-content-${id}"`), `${id}:\n${out}`);
    }
  });

  it("makes a display-only checkbox of a task list item", () => {
    const out = markdownHtml("- [x] done\n- [ ] open\n- [y] not a task\n");
    assert.ok(out.includes('<li><input type="checkbox" checked disabled> done</li>'), out);
    assert.ok(out.includes('<li><input type="checkbox" disabled> open</li>'), out);
    assert.ok(out.includes("<li>[y] not a task</li>"), out);
  });

  it("keeps a source checkbox only as a disabled checkbox, and drops any other input", () => {
    assert.equal(sanitizeHtml('<input type="checkbox" name="x" checked onclick="a()">'), '<input type="checkbox" checked disabled>');
    assert.equal(sanitizeHtml('<input type="text" value="x"><input type="image" src="javascript:a()">'), "");
  });

  it("shows the source when rendering fails", () => {
    assert.equal(render(Markdown({ source: "**b** <i>i</i>", class: "max-w-prose" })), '<div class="fc-markdown max-w-prose"><p><strong>b</strong> <i>i</i></p>\n</div>');
  });
});

// A hostile corpus, written for this test from the OWASP XSS filter evasion classes: script and event attributes,
// URL schemes hidden by case, entities, whitespace and control characters, foreign content (svg, math), parser
// differentials (comments, CDATA, misnesting, noscript, template, rawtext), CSS and Datastar attributes.
const HOSTILE: string[] = [
  "<script>alert(1)</script>",
  "<SCRIPT SRC=//evil.example/x.js></SCRIPT>",
  "<scr<script>ipt>alert(1)</script>",
  "<img src=x onerror=alert(1)>",
  "<IMG SRC=\"jav&#x09;ascript:alert('XSS');\">",
  "<IMG SRC=\"jav&#x0A;ascript:alert('XSS');\">",
  "<IMG SRC=\" &#14;  javascript:alert('XSS');\">",
  "<IMG SRC=&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;&#97;&#108;&#101;&#114;&#116;&#40;&#39;&#88;&#83;&#83;&#39;&#41;>",
  "<IMG SRC=&#0000106&#0000097&#0000118&#0000097&#0000115&#0000099&#0000114&#0000105&#0000112&#0000116&#0000058&#0000097>",
  "<IMG SRC=&#x6A&#x61&#x76&#x61&#x73&#x63&#x72&#x69&#x70&#x74&#x3A&#x61&#x6C&#x65&#x72&#x74>",
  '<a href="javascript:alert(1)">x</a>',
  '<a href="JAVASCRIPT:alert(1)">x</a>',
  '<a href=" javascript:alert(1)">x</a>',
  '<a href="&#1;javascript:alert(1)">x</a>',
  '<a href="java\u0000script:alert(1)">x</a>',
  '<a href="java&#9;script:alert(1)">x</a>',
  '<a href="java&Tab;script:alert(1)">x</a>',
  '<a href="java&NewLine;script:alert(1)">x</a>',
  '<a href="javascript&colon;alert(1)">x</a>',
  '<a href="vbscript:msgbox(1)">x</a>',
  '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">x</a>',
  '<a href="DaTa:text/html,<script>alert(1)</script>">x</a>',
  '<a href="//evil.example">x</a>',
  '<a href="javascript://%0Aalert(1)">x</a>',
  '<a href="&#x6a;avascript:alert(1)">x</a>',
  '<a href="\u2028javascript:alert(1)">x</a>',
  '<a href="\u00a0javascript:alert(1)">x</a>',
  '<a href="%6a%61vascript:alert(1)">x</a>',
  '<a href="x" onmouseover="alert(1)" style="background:url(javascript:alert(1))">x</a>',
  '<a href="/ok" title="x" data-on:click="alert(1)" data-signals=\'{"a":1}\'>x</a>',
  '<blockquote cite="javascript:alert(1)">q</blockquote>',
  '<q cite="data:text/html,x">q</q>',
  '<del cite="vbscript:x">d</del>',
  '<area href="javascript:alert(1)" alt="a">',
  "<svg><script>alert(1)</script></svg>",
  "<svg onload=alert(1)>",
  "<svg><a xlink:href=\"javascript:alert(1)\"><text>x</text></a></svg>",
  "<svg><foreignObject><p onclick=alert(1)>x</p></foreignObject></svg>",
  "<svg><style><img src=x onerror=alert(1)></style></svg>",
  "<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>",
  "<math><mi xlink:href=\"javascript:alert(1)\">x</mi></math>",
  "<math><annotation-xml encoding=\"text/html\"><img src=x onerror=alert(1)></annotation-xml></math>",
  "<noscript><p title=\"</noscript><img src=x onerror=alert(1)>\"></noscript>",
  "<template><img src=x onerror=alert(1)></template>",
  "<xmp><img src=x onerror=alert(1)></xmp>",
  "<plaintext><img src=x onerror=alert(1)>",
  "<noembed><img src=x onerror=alert(1)></noembed>",
  "<noframes><img src=x onerror=alert(1)></noframes>",
  "<textarea><img src=x onerror=alert(1)></textarea>",
  "<title><img src=x onerror=alert(1)></title>",
  "<iframe src=\"javascript:alert(1)\"></iframe>",
  "<iframe srcdoc=\"<script>alert(1)</script>\"></iframe>",
  "<object data=\"javascript:alert(1)\"></object>",
  "<embed src=\"javascript:alert(1)\">",
  "<form action=\"javascript:alert(1)\"><button>x</button></form>",
  "<button formaction=\"javascript:alert(1)\">x</button>",
  "<input type=\"image\" src=\"javascript:alert(1)\">",
  "<input onfocus=alert(1) autofocus>",
  "<base href=\"javascript:alert(1)//\">",
  "<meta http-equiv=\"refresh\" content=\"0;url=javascript:alert(1)\">",
  "<link rel=\"stylesheet\" href=\"javascript:alert(1)\">",
  "<style>@import 'javascript:alert(1)';</style>",
  "<div style=\"background-image:url(javascript:alert(1))\">x</div>",
  "<td style=\"text-align:center;background:url(javascript:alert(1))\">x</td>",
  "<table><tr><td style=\"text-align:center\">ok</td></tr></table>",
  "<body onload=alert(1)>",
  "<details open ontoggle=alert(1)>x</details>",
  "<video><source onerror=alert(1)></video>",
  "<audio src=x onerror=alert(1)>",
  "<marquee onstart=alert(1)>x</marquee>",
  "<isindex action=javascript:alert(1) type=image>",
  "<!--<img src=x onerror=alert(1)>-->",
  "<!--><img src=x onerror=alert(1)>-->",
  "<![CDATA[<img src=x onerror=alert(1)>]]>",
  "<p>a<!-- x --!><img src=x onerror=alert(1)></p>",
  "<img src=\"x` `<script>alert(1)</script>\"` `>",
  "<img \"\"\"><script>alert(1)</script>\">",
  "<img src=x onerror\x0b=alert(1)>",
  "<img/src=x/onerror=alert(1)>",
  "<a/href=javascript:alert(1)>x</a>",
  "<<img src=x onerror=alert(1)>>",
  "<p><button><p>x</p></button></p>",
  "<a href=\"/a\"><a href=\"javascript:alert(1)\">x</a></a>",
  "<select><option><img src=x onerror=alert(1)></option></select>",
  "<table><img src=x onerror=alert(1)><tr><td>x</td></tr></table>",
  "<code class=\"language-js\" onclick=\"a()\">x</code><code class=\"x language-js\">y</code>",
  "<h1 id=\"location\" onclick=\"a()\">x</h1>",
  "<p dir=\"rtl\" lang=\"en\" title=\"t\" id=\"x\" class=\"c\">x</p>",
  "<div data-init=\"alert(1)\" data-on-load=\"alert(1)\" data-attr:href=\"'javascript:alert(1)'\">x</div>",
  "<div data-effect=\"alert(1)\" data-computed:x=\"alert(1)\" data-on:click__window=\"alert(1)\">x</div>",
  "[x](javascript:alert(1))",
  "[x](  javascript:alert(1)  )",
  "[x](<javascript:alert(1)>)",
  "[x](java%0ascript:alert(1))",
  "[x](&#x6a;avascript:alert(1))",
  "![x](javascript:alert(1))",
  "![x](data:image/svg+xml;base64,PHN2Zz4=)",
  "<javascript:alert(1)>",
  "[x]: javascript:alert(1)\n\n[link][x]",
  "www.example.com javascript:alert(1) http://ok.example",
  "```\n<script>alert(1)</script>\n```",
  "`<img src=x onerror=alert(1)>`",
  "<pre>\n\nx</pre>",
  "<pre>\nx</pre>",
  "<table><td>a</td></table><caption>x</caption>",
  // names an object literal would answer from its prototype, as attributes and as elements
  '<p constructor="x">a</p><constructor title="t">b</constructor>',
  '<p __proto__="x">a</p><__proto__ title="t">b</__proto__>',
  '<p toString="x">a</p><toString title="t">b</toString>',
  '<p valueOf="x">a</p><valueOf title="t">b</valueOf>',
  '<p hasOwnProperty="x">a</p><hasOwnProperty title="t">b</hasOwnProperty>',
  '<p prototype="x">a</p><prototype title="t">b</prototype>',
];

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

const ALLOWED = new Set(
  "a abbr acronym area article aside b bdi bdo blockquote br caption cite code col colgroup dd del details dfn div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hgroup hr i img input ins li map mark meter ol p pre progress q rp rt ruby s samp section small span strike strong sub summary sup table tbody td tfoot th thead time tr tt u ul var wbr".split(
    " ",
  ),
);

// What a URL parser makes of the scheme: leading C0 controls and spaces stripped, tabs and newlines removed anywhere.
function urlScheme(value: string): string | undefined {
  const v = value.replace(/^[\u0000-\u0020]+/, "").replace(/[\t\n\r]/g, "");
  return /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(v)?.[1]?.toLowerCase();
}

function unsafe(html: string): string[] {
  const problems: string[] = [];
  const walk = (n: Node): void => {
    if (n.nodeName === "#comment") problems.push("comment");
    if (!("tagName" in n)) {
      for (const c of (n as { childNodes?: Node[] }).childNodes ?? []) walk(c);
      return;
    }
    const el = n as Element;
    if (el.namespaceURI !== html5.NS.HTML) problems.push(`foreign ${el.tagName}`);
    if (!ALLOWED.has(el.tagName)) problems.push(`element ${el.tagName}`);
    for (const a of el.attrs) {
      const name = a.prefix ? `${a.prefix}:${a.name}` : a.name;
      if (/^on/i.test(name)) problems.push(`attribute ${name}`);
      if (/^data-/i.test(name)) problems.push(`attribute ${name}`);
      if (name === "style" && !/^text-align:\s?(left|right|center)$/.test(a.value)) problems.push(`style ${a.value}`);
      const scheme = urlScheme(a.value);
      if (scheme !== undefined && ["javascript", "vbscript", "data"].includes(scheme)) problems.push(`${name}=${a.value}`);
      if (["href", "src", "cite", "action", "formaction", "srcdoc", "xlink:href"].includes(name) && !allowedUrl(a.value)) problems.push(`url ${name}=${a.value}`);
    }
    for (const c of el.childNodes) walk(c);
  };
  walk(parseFragment(defaultTreeAdapter.createElement("body", html5.NS.HTML, []), html, {}));
  return problems;
}

describe("sanitiser: a hostile corpus", () => {
  HOSTILE.forEach((src, i) => {
    it(`case ${i}: ${JSON.stringify(src).slice(0, 70)}`, () => {
      for (const [what, out] of [
        ["sanitizeHtml", sanitizeHtml(src)],
        ["markdownHtml", markdownHtml(src)],
      ] as const) {
        assert.deepEqual(unsafe(out), [], `${what} left something unsafe:\n${out}`);
        // a fixed point: sanitising again, or parsing and writing again, gives the same text
        assert.equal(sanitizeHtml(out), out, `${what} is not a fixed point:\n${out}`);
      }
    });
  });

  it("keeps what the policy allows", () => {
    assert.equal(
      sanitizeHtml('<p dir="rtl" lang="en" title="t" id="x" class="c">x</p><a href="/ok" title="go">ok</a><img src="https://a.example/x.png" alt="pic" width="10">'),
      '<p dir="rtl" lang="en" title="t" id="x">x</p><a href="/ok" title="go">ok</a><img src="https://a.example/x.png" alt="pic" width="10">',
    );
    assert.equal(sanitizeHtml('<a href="javascript:alert(1)">click</a> <img src="data:x" alt="a">'), 'click <img alt="a">');
    assert.equal(sanitizeHtml('<code class="language-go">x</code><code class="x">y</code>'), '<code class="language-go">x</code><code>y</code>');
  });

  it("unwraps an element outside the allow-list even with an allowed attribute", () => {
    assert.equal(sanitizeHtml('<button id="b" title="t">x</button><textarea title="t">y</textarea><font dir="rtl">z</font>'), "xyz");
  });

  it("checks the values of the global attributes", () => {
    assert.equal(sanitizeHtml('<p title="a<b" dir="up" lang="1">x</p>'), "<p>x</p>");
    assert.equal(sanitizeHtml('<p title="it\'s (ok)." dir="RTL">x</p>'), '<p title="it&#39;s (ok)." dir="RTL">x</p>');
  });

  it("keeps the text of a <pre> that starts with a newline", () => {
    assert.equal(sanitizeHtml("<pre>\n\nx</pre>"), "<pre>\n\nx</pre>");
    assert.equal(sanitizeHtml("<pre>\nx</pre>"), "<pre>x</pre>");
  });

  it("drops svg and math whole, whatever their content", () => {
    assert.equal(sanitizeHtml("a<svg><a href=\"/x\"><text>t</text></a><foreignObject><p>p</p></foreignObject></svg>b<math><mi>m</mi></math>c"), "abc");
  });

  it("checks the URL of a cite that the paragraph rule allows", () => {
    assert.equal(sanitizeHtml('<del cite="a:b">x</del><del cite="/why">y</del>'), '<del>x</del><del cite="/why">y</del>');
  });

  it("treats names an object would inherit as unknown", () => {
    for (const n of ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty", "prototype"]) {
      assert.equal(sanitizeHtml(`<p ${n}="x">a</p><a href="/x" ${n}="y">b</a><${n}>c</${n}>`).replace(/&lt;.*$/, ""), '<p>a</p><a href="/x">b</a>' + (n === "__proto__" ? "" : "c"));
    }
  });

  it("judges URLs as a URL parser reads them", () => {
    for (const ok of ["/x", "x", "#a", "?q=1", "https://a.example/p?q#f", "HTTP://A.EXAMPLE", "mailto:a@b.c", "../a:b", "/a:b", " https://x.example "]) assert.ok(allowedUrl(ok), ok);
    for (const bad of ["javascript:a()", "JaVaScRiPt:a()", "\u0001javascript:a()", "java\tscript:a()", "java\nscript:a()", "java\u0000script:a()", "data:text/html,x", "vbscript:x", "ftp://x", "tel:1", "a:b", "x y", "%zz", "", "1a:b", "-x:y", "_j:x", "\u00a0javascript:a()", "\ufeffjavascript:a()"]) {
      assert.ok(!allowedUrl(bad), JSON.stringify(bad));
    }
  });
});

// checkUserContent (Go md_test.go): every id and name has the prefix, so does every in-page link and usemap, and
// in a whole document every in-page link lands on an id the document has.
function checkUserContent(out: string, document: boolean): void {
  const ids = new Set<string>();
  const fragments: string[] = [];
  const visit = (n: DefaultTreeAdapterMap["node"]): void => {
    if (!("tagName" in n)) return;
    for (const a of n.attrs) {
      if (a.name === "id" || a.name === "name") {
        assert.ok(a.value.startsWith(USER_CONTENT_PREFIX), `<${n.tagName} ${a.name}="${a.value}"> lacks the prefix`);
        ids.add(a.value);
      } else if ((a.name === "href" || a.name === "usemap") && a.value.length > 1 && a.value.startsWith("#")) {
        assert.ok(a.value.startsWith(`#${USER_CONTENT_PREFIX}`), `<${n.tagName} ${a.name}="${a.value}"> lacks the prefix`);
        fragments.push(a.value.slice(1));
      }
    }
    for (const c of n.childNodes) visit(c);
  };
  for (const c of parseFragment(defaultTreeAdapter.createElement("body", html5.NS.HTML, []), out, {}).childNodes) visit(c);
  if (!document) return;
  for (const f of fragments) assert.ok(ids.has(f), `in-page link to ${f}, which is not one of ${[...ids].sort().join(", ")}`);
}

// Go's TestUserContentPrefix, case for case (contract 11.1, markdown.md "Ids from the content").
describe("markdown: ids from the content start with user-content-", () => {
  const cases: [string, string, string][] = [
    ["rule 1: a heading's id", "# Setup\n", '<h1 id="user-content-setup">Setup</h1>'],
    ["rule 1: a repeated heading is numbered before the prefix", "# Setup\n\n## Setup\n", '<h2 id="user-content-setup-1">Setup</h2>'],
    ["rule 1: always prefixed, even when it starts with the prefix", "# user-content-x\n", '<h1 id="user-content-user-content-x">'],
    ["rule 1: an id in raw HTML", '<p id="flash">x</p>', '<p id="user-content-flash">x</p>'],
    ["rule 1: a raw id on a link", '<a id="top" href="/a">t</a>', '<a id="user-content-top" href="/a">t</a>'],
    ["rule 2: a name the policy keeps", '<map name="m"></map>', '<map name="user-content-m">'],
    ["rule 3: an in-page link", "[go](#setup)", '<a href="#user-content-setup">go</a>'],
    ["rule 3: an absolute link with a fragment stays", "[go](https://example.com/page#setup)", '<a href="https://example.com/page#setup">go</a>'],
    ["rule 3: a relative link with a fragment stays", "[go](/docs#setup)", '<a href="/docs#setup">go</a>'],
    ["rule 3: an encoded fragment keeps its encoding", "[go](#caf%C3%A9)", '<a href="#user-content-caf%C3%A9">go</a>'],
    ["rule 3: an area link", '<map name="m"><area href="#top" shape="rect" coords="1,2,3,4"></map>', '<area href="#user-content-top"'],
    ["rule 3: usemap", '<img src="/a.png" usemap="#m">', 'usemap="#user-content-m"'],
    ["rule 3: a cell's headers", '<table><tr><td headers="a  b">1</td></tr></table>', '<td headers="user-content-a user-content-b">'],
    ["rule 4: the value is escaped as before", '<span id="a&amp;b">z</span>', '<span id="user-content-a&amp;b">z</span>'],
    ["rule 4: a refused id is not given one", '<p id="">x</p>', "<p>x</p>"],
  ];
  for (const [name, src, want] of cases) {
    it(name, () => {
      const out = markdownHtml(src);
      assert.ok(out.includes(want), `output lacks ${want}:\n${out}`);
      checkUserContent(out, false);
    });
  }

  it("leaves \"#\" alone and a link that is not a, area or img", () => {
    assert.ok(markdownHtml("[top](#)").includes('<a href="#">top</a>'));
    // blockquote cite is a URL the policy keeps, but not a reference to an id on this page
    assert.ok(markdownHtml('<blockquote cite="#x">q</blockquote>').includes('cite="#x"'));
  });

  // Go's TestUserContentPrefixLeavesOtherTagsAlone
  it("writes a tag with nothing to prefix byte for byte as the sanitiser wrote it", () => {
    const sanitised = sanitizeHtml("<p><input type=checkbox disabled checked> <a href=\"/a\">x</a> <code>c</code></p>\n<table><thead><tr><th style=\"text-align:center\">a</th></tr></thead><tbody><tr><td style=\"text-align:center\">1</td></tr></tbody></table>\n");
    assert.equal(prefixUserContent(sanitised), sanitised);
  });

  it("prefixes once per rendering, and plain sanitising prefixes nothing", () => {
    assert.equal(sanitizeHtml('<p id="a">x</p>'), '<p id="a">x</p>');
    assert.equal(prefixUserContent(sanitizeHtml('<p id="a">x</p>')), '<p id="user-content-a">x</p>');
  });
});
