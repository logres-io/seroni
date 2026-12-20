import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { conformancePath, readConformanceJson } from "@seroni/testing";
import {
  MAX_BRAND_LOGO_SVG,
  checkThemeFile,
  checkTokenValue,
  clientThemeProblem,
  isModeKind,
  lookupToken,
  tokenValuesCss,
  tokenValuesEmpty,
  tokenValuesProblem,
  tokens,
  type ClientTheme,
} from "../src/index.ts";

// conformance/ui-theme/*.json (server-rendered UI contract section 18): the strict value grammar, a client's
// override and its stylesheet, and the application's theme file; and the list's agreement with ui-kit/theme.

const uiKit = (rel: string): string => path.join(path.dirname(conformancePath("x")), "..", "ui-kit", rel);

describe("conformance/ui-theme", () => {
  it("values.json: the strict grammar of each kind", () => {
    const v = readConformanceJson<{ cases: { token: string; value: string; ok: boolean }[] }>("ui-theme/values.json");
    assert.ok(v.cases.length > 0);
    for (const c of v.cases) {
      const p = checkTokenValue(c.token, c.value);
      assert.equal(p === undefined, c.ok, `${c.token}: ${JSON.stringify(c.value)} (${p ?? "accepted"})`);
      if (p !== undefined) assert.ok(c.value.length < 4 || !p.includes(c.value), "a problem never repeats the value");
    }
  });

  it("client-themes.json: accepted or not, and the exact stylesheet", () => {
    const v = readConformanceJson<{ cases: { name: string; theme: ClientTheme; ok: boolean; css?: string }[] }>("ui-theme/client-themes.json");
    assert.ok(v.cases.length > 0);
    for (const c of v.cases) {
      const p = clientThemeProblem(c.theme);
      assert.equal(p === undefined, c.ok, `${c.name}: ${p ?? "accepted"}`);
      if (c.ok) {
        const tokens = c.theme.tokens ?? {};
        assert.equal(tokenValuesEmpty(tokens) ? "" : tokenValuesCss(tokens), c.css ?? "", c.name);
      }
    }
  });

  it("theme-files.json: the application's theme file", () => {
    const v = readConformanceJson<{ cases: { name: string; css: string; ok: boolean }[] }>("ui-theme/theme-files.json");
    assert.ok(v.cases.length > 0);
    for (const c of v.cases) {
      const p = checkThemeFile(c.css);
      assert.equal(p === undefined, c.ok, `${c.name}: ${p ?? "accepted"}`);
    }
  });
});

describe("the token list", () => {
  it("is a byte copy of ui-kit/theme/tokens.json", () => {
    const own = readFileSync(new URL("../src/tokens.json", import.meta.url));
    assert.ok(own.equals(readFileSync(uiKit("theme/tokens.json"))), "src/tokens.json differs from ui-kit/theme/tokens.json: copy it again");
  });

  /** The custom properties declared in the block of tokens.css that starts with the header. */
  const declared = (css: string, header: string): string[] => {
    const i = css.indexOf(header);
    assert.ok(i >= 0, `tokens.css has no ${JSON.stringify(header)} block`);
    const end = css.indexOf("\n}", i);
    assert.ok(end >= 0, `the ${header} block is not closed`);
    return [...css.slice(i, end).matchAll(/^\s*(--[a-z0-9-]+)\s*:/gm)].map((m) => m[1] as string);
  };

  it("agrees with tokens.css: every token declared, mode tokens in .dark too, nothing else", () => {
    const css = readFileSync(uiKit("theme/tokens.css"), "utf8");
    const themed = declared(css, "\n@theme {");
    const root = declared(css, "\n:root {");
    const dark = declared(css, "\n.dark {");
    for (const name of [...themed, ...root, ...dark]) assert.ok(lookupToken(name) !== undefined, `tokens.css declares ${name}, which tokens.json does not list`);
    for (const t of tokens()) {
      assert.ok(themed.includes(t.name) || root.includes(t.name), `tokens.css does not declare ${t.name}`);
      assert.equal(dark.includes(t.name), isModeKind(t.kind), `${t.name}: a mode token is declared in .dark and no other token is`);
    }
    assert.ok(tokens().length >= 100, `only ${tokens().length} tokens listed`);
  });
});

describe("a theme file", () => {
  it("passes for the kit's example", () => {
    assert.equal(checkThemeFile(readFileSync(uiKit("theme/example-theme.css"), "utf8")), undefined);
  });

  it("is refused naming the line and the rule", () => {
    const p = checkThemeFile(":root {\n  --radius-md: 6px;\n  --primray: #000;\n}\n");
    assert.ok(p?.includes("line 3") && p.includes("--primray"), p);
    const comment = checkThemeFile("/* a\nb\nc */\n:root {\n  color: red;\n}");
    assert.ok(comment?.includes("line 5") && comment.includes("not a custom property"), comment);
    assert.match(checkThemeFile(":root { --primary: #000; }") ?? "", /--primary is set on :root but not on \.dark/);
  });
});

describe("a client's override", () => {
  it("renders sorted, leaving out an empty rule", () => {
    assert.equal(
      tokenValuesCss({ root: { "--ring": "#000", "--background": "#fff" }, dark: { "--ring": "#fff", "--background": "#000" } }),
      ":root{--background:#fff;--ring:#000}\n.dark{--background:#000;--ring:#fff}\n",
    );
    assert.equal(tokenValuesCss({ root: { "--radius-md": "4px" } }), ":root{--radius-md:4px}\n");
    assert.equal(tokenValuesCss({}), "");
  });

  it("never becomes CSS when it is refused", () => {
    assert.throws(() => tokenValuesCss({ root: { "--primary": "red;}" } }));
  });

  it("refuses a value that is not text, without repeating values", () => {
    assert.ok(tokenValuesProblem({ root: { "--radius-md": 6 as unknown as string } }) !== undefined);
    assert.ok(tokenValuesProblem({ root: ["#000"] as unknown as Record<string, string> }) !== undefined);
    const p = tokenValuesProblem({ root: { "--primary": "url(https://evil.example/x)" }, dark: { "--primary": "#000" } });
    assert.ok(p !== undefined && !p.includes("evil"), p);
    assert.equal(checkTokenValue("--primary", "#ééé"), "the value of --primary may only have printable ASCII characters");
    assert.equal(checkTokenValue("--primary", "é".repeat(101)), "the value of --primary must have 1 to 200 characters", "bytes, as Go counts them");
  });

  it("checks the brand as Go's net/url does where the WHATWG parser is looser", () => {
    const url = (logoUrl: string): boolean => clientThemeProblem({ brand: { logoUrl } }) === undefined;
    for (const good of ["/logo.svg?v=2#x", "https://cdn.example.org/a/logo.png", "HTTP://cdn.example.org/l.png", "https://cdn.example.org:8443/l%20.png"]) {
      assert.ok(url(good), good);
    }
    for (const bad of ["http:cdn.example.org/l.png", "https://@cdn.example.org/l.png", "https://u:p@cdn.example.org/l.png", "https:///l.png", "https://cdn.example.org/%zz.png", "/a\\b", "ftp://cdn.example.org/l.png", `https://cdn.example.org/${"x".repeat(2048)}`]) {
      assert.ok(!url(bad), bad);
    }
    assert.equal(clientThemeProblem({ brand: { name: "é".repeat(100) } }), undefined, "the name counts characters, not bytes");
    assert.ok(clientThemeProblem({ brand: { logoSvg: `<svg>${"x".repeat(MAX_BRAND_LOGO_SVG)}</svg>` } }) !== undefined);
    assert.ok(clientThemeProblem({ brand: { logoHeight: 1.5 } }) !== undefined);
    assert.ok(clientThemeProblem({ brand: { name: 7 as unknown as string } }) !== undefined);
  });
});
