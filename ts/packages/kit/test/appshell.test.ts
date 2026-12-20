import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { render } from "@seroni/views";
import { htmlAttrs, shellHtmlAttrs, sidebarCollapsed } from "../src/appshell.ts";
import { navKey, navOpenFromRequest, navScrollFromRequest, navScrollStyle, navSignalsJson, navToggleExpr } from "../src/nav.ts";
import { themeFromRequest, themeHtmlAttrs } from "../src/theme.ts";

const req = (cookie?: string): Request => new Request("http://x.test/", cookie === undefined ? {} : { headers: { cookie } });

describe("request readers (Go's look.go)", () => {
  it("reads the theme cookies", () => {
    assert.deepEqual(themeFromRequest(req()), { choice: "system", dark: false });
    assert.deepEqual(themeFromRequest(req("fc_theme=dark")), { choice: "dark", dark: true });
    assert.deepEqual(themeFromRequest(req("fc_theme=light; fc_scheme=dark")), { choice: "light", dark: false });
    assert.deepEqual(themeFromRequest(req("fc_theme=bogus; fc_scheme=dark")), { choice: "system", dark: true });
    assert.deepEqual(themeFromRequest(req("fc_scheme=light")), { choice: "system", dark: false });
  });
  it("reads the sidebar and navigation cookies", () => {
    assert.equal(sidebarCollapsed(req("a=b; fc_sidebar=collapsed")), true);
    assert.equal(sidebarCollapsed(req("fc_sidebar=")), false);
    assert.equal(navOpenFromRequest(req("fc_nav=settings")), "settings");
    assert.equal(navOpenFromRequest(req("fc_nav=-")), "-");
    assert.equal(navOpenFromRequest(req()), "");
    assert.equal(navOpenFromRequest(req('fc_nav="quoted"')), "quoted");
    assert.equal(navOpenFromRequest(req("fc_nav=a\\b")), "", "a value Go refuses is skipped");
    assert.equal(navOpenFromRequest(req("xfc_nav=1")), "");
  });
  it("reads the scroll offset as Go's Atoi in range", () => {
    for (const [c, want] of [["120", 120], ["+7", 7], ["0", 0], ["100000", 100000], ["100001", 0], ["-1", 0], ["1.5", 0], ["", 0], ["abc", 0], [" 5", 0]] as const) {
      assert.equal(navScrollFromRequest(req(`fc_nav_scroll=${c}`)), want, c);
    }
    assert.equal(navScrollFromRequest(req()), 0);
  });
});

describe("nav and attributes", () => {
  it("slugs keys", () => {
    assert.equal(navKey({ label: "Identity & Access" }), "identity-access");
    assert.equal(navKey({ label: "x", key: "Authz" }), "authz");
    assert.equal(navKey({ label: "  --A  b-- " }), "a-b");
    assert.equal(navKey({ label: "\u0130x" }), "ix");
  });
  it("escapes JSON as Go does", () => {
    assert.equal(navSignalsJson([{ label: "A&B<", items: [{ label: "p", href: "#", icon: "x", current: true }] }], undefined), '{"navOpen":"a-b"}');
    assert.match(navToggleExpr("a<b"), /"a\\u003cb"/);
  });
  it("styles the scroll offset", () => {
    assert.deepEqual(navScrollStyle(0), {});
    assert.deepEqual(navScrollStyle(-5), {});
    assert.deepEqual(navScrollStyle(200000), { style: "--fc-nav-scroll: 100000px;" });
    assert.throws(() => navScrollStyle(1.5));
    assert.throws(() => navScrollStyle(Number.NaN));
  });
  it("joins the html attributes, class with a space", () => {
    const a = htmlAttrs(themeHtmlAttrs("dark", true), shellHtmlAttrs(true));
    assert.equal(a["class"], "dark fc-collapsed");
    assert.equal(a["data-signals:sidebar-collapsed"], "true");
    assert.equal(a["data-signals:dark"], "true");
    assert.equal(themeHtmlAttrs("light", false)["data-signals:theme"], "'light'");
    assert.equal(themeHtmlAttrs("bogus" as "light", false)["data-signals:theme"], "'system'");
    assert.equal(htmlAttrs({ class: "a" }, { class: "" }).class, "");
    assert.equal(render(null), "");
  });
});
