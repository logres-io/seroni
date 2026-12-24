import assert from "node:assert/strict";
import { test } from "node:test";
import { kitBundle, LocaleResolver } from "@seroni/i18n";
import { Assets } from "../src/assets.ts";
import { contextKey, fragment, h, type Html, withContext } from "../src/html.ts";
import type { Flash, Look } from "../src/look.ts";
import { FLASH_COOKIE, Views, type ViewsOptions } from "../src/views.ts";
import { WANT_CSP } from "./want-csp.ts";

const SPRITE = contextKey<string>("test.sprite");

/** A look with just enough markup to see where each part lands. */
const testLook: Look = {
  stylesheet: () => "kit.css",
  context: (cx, assets) => cx.with(SPRITE, assets.spriteUrl()),
  htmlAttrs: (req, shell) => ({ class: (req.headers.get("Cookie") ?? "").includes("fc_theme=dark") ? "dark" : null, "data-shell": shell }),
  main: (children) => h("main", { class: "test-main" }, children),
  flashStack: (id, children) => h("div", { id, class: "test-flashes" }, children),
  flashMessage: (f: Flash) => h("div", { class: `test-flash test-flash-${f.kind ?? "info"}` }, h("strong", null, f.summary), f.detail === undefined || f.detail === "" ? null : h("p", null, f.detail)),
};

const ASSETS = (() => {
  const r = Assets.load({ files: [{ name: "app.css", body: ".app{}" }, { name: "theme.css", body: ":root {\n  --fc-radius-card: 8px;\n}\n" }, { name: "bad-theme.css", body: "p { color: red }" }] });
  if (!r.ok) throw new Error(r.error);
  return r.value;
})();

function views(o: Partial<ViewsOptions> = {}): Views {
  const r = Views.create(ASSETS, { look: testLook, titleSuffix: " - Demo", login: { path: "/auth/login" }, flashes: { saved: { kind: "success", summary: "Saved." } }, plainHttpCookies: true, ...o });
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

const searched = (req: Request): Html => h("section", null, h("h1", null, "Searched"), h("p", { "data-q": new URL(req.url).searchParams.get("q") ?? "" }, new URL(req.url).searchParams.get("q") ?? ""));
const nav = (path: string, headers: Record<string, string> = {}): Request => new Request(`http://h${path}`, { headers });
const ds = (path: string, headers: Record<string, string> = {}): Request => nav(path, { "Datastar-Request": "true", ...headers });

test("a navigation gets the full document with the page policy and headers", async () => {
  const v = views();
  const req = nav("/orders?q=x");
  const res = await v.page(req, "Orders", searched(req));
  assert.equal(res.status, 200);
  const want: Record<string, string> = {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": WANT_CSP,
    "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-cache",
  };
  for (const [k, val] of Object.entries(want)) assert.equal(res.headers.get(k), val, k);
  const body = await res.text();
  assert.equal(
    body,
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<title>Orders - Demo</title><link rel="icon" href="data:,"><link rel="stylesheet" href="${ASSETS.url("kit.css")}">` +
      `<script type="module" src="${ASSETS.url("datastar.js")}"></script></head>` +
      `<body data-on:datastar-fetch="evt.detail.type === &#39;error&#39; &amp;&amp; evt.detail.argsRaw.status === &#39;401&#39; &amp;&amp; ` +
      `window.location.assign(&#39;/auth/login?returnTo=&#39; + encodeURIComponent(location.pathname + location.search))">` +
      `<main class="test-main"><div id="flash-stack" class="test-flashes"></div><div id="fw-page"><section><h1>Searched</h1><p data-q="x">x</p></section></div></main></body></html>`,
  );
});

test("the document has no inline script, style element or event handler attribute", async () => {
  const req = nav("/orders?q=x");
  const body = await (await views().page(req, "Orders", searched(req))).text();
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(body), "every script has a src");
  assert.ok(!/<style\b/i.test(body));
  assert.ok(!/\son[a-z]+=/i.test(body));
});

test("a Datastar request gets only a patch of the page content, always 200, without a policy", async () => {
  const req = ds("/orders?q=x");
  for (const status of [200, 422]) {
    const res = await views().page(req, "Orders", searched(req), { status });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Type"), "text/event-stream");
    assert.equal(res.headers.get("Content-Security-Policy"), null);
    assert.equal(await res.text(), `event: datastar-patch-elements\ndata: elements <div id="fw-page"><section><h1>Searched</h1><p data-q="x">x</p></section></div>\n\n`);
  }
});

test("request data and the title are escaped in both answers", async () => {
  const evil = `"><script>alert(1)</script>`;
  const q = `/orders?q=${encodeURIComponent(evil)}`;
  const doc = await (await views().page(nav(q), `<b>${evil}`, searched(nav(q)))).text();
  const patch = await (await views().page(ds(q), "x", searched(ds(q)))).text();
  for (const body of [doc, patch]) assert.ok(!body.includes("<script>alert"), body);
  assert.ok(doc.includes("<title>&lt;b&gt;&#34;&gt;&lt;script&gt;alert(1)&lt;/script&gt; - Demo</title>"));
});

test("only a document with a script that writes a <style> allows inline styles", async () => {
  const policy = async (o: Partial<ViewsOptions>, scripts: readonly string[]): Promise<string> =>
    (await views(o).page(nav("/"), "X", h("p"), { scripts })).headers.get("content-security-policy") ?? "";
  const plain = await policy({}, ["fc-push.js"]);
  assert.equal(plain, WANT_CSP);
  const styled = plain.replace("; style-src 'self';", "; style-src 'self' 'unsafe-inline';");
  assert.notEqual(styled, plain);
  assert.equal(await policy({}, []), plain);
  assert.equal(await policy({}, ["fc-code-editor.js"]), styled);
  assert.equal(await policy({}, ["fc-diagram.js"]), styled);
  assert.equal(await policy({ documentScripts: ["fc-diagram.js"] }, []), styled);
});

test("status, island scripts and document scripts", async () => {
  const v = views({ documentScripts: ["fc-push.js", "datastar.js"] });
  const req = nav("/x");
  const res = await v.page(req, "X", h("p"), { status: 422, scripts: ["fc-diagram.js", "fc-push.js", "fc-diagram.js"] });
  assert.equal(res.status, 422);
  const srcs = [...(await res.text()).matchAll(/<script type="module" src="([^"]+)"/g)].map((m) => m[1]?.split("?")[0]);
  assert.deepEqual(srcs, ["/fw-ui/datastar.js", "/fw-ui/fc-push.js", "/fw-ui/fc-diagram.js"]);
  for (const status of [199, 204, 304, 600, 200.5]) await assert.rejects(v.page(req, "X", h("p"), { status }), /is not a status a document can have/, String(status));
  await assert.rejects(v.page(req, "X", h("p"), { scripts: ["kit.css"] }));
  await assert.rejects(v.page(req, "X", h("p"), { scripts: ["nope.js"] }));
  assert.equal(Views.create(ASSETS, { look: testLook, documentScripts: ["nope.js"] }).ok, false);
  const noStore = await v.page(req, "X", h("p"), { noStore: true });
  assert.equal(noStore.headers.get("Cache-Control"), "no-store");
  const dsNoStore = await v.page(ds("/x"), "X", h("p"), { noStore: true });
  assert.equal(dsNoStore.headers.get("Cache-Control"), "no-store");
});

test("stylesheets: the look's, then the theme, then the further ones, once each", async () => {
  const v = views({ theme: "theme.css", stylesheets: ["app.css", "theme.css", "kit.css", "app.css"] });
  const body = await (await v.page(nav("/x"), "X", h("p"))).text();
  const hrefs = [...body.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1]?.split("?")[0]);
  assert.deepEqual(hrefs, ["/fw-ui/kit.css", "/fw-ui/theme.css", "/fw-ui/app.css"]);
  for (const bad of [{ stylesheets: ["datastar.js"] }, { stylesheets: ["nope.css"] }, { theme: "bad-theme.css" }, { theme: "nope.css" }, { theme: "datastar.js" }]) {
    assert.equal(Views.create(ASSETS, { look: testLook, ...bad }).ok, false, JSON.stringify(bad));
  }
  const bad = Views.create(ASSETS, { look: testLook, theme: "bad-theme.css" });
  assert.ok(!bad.ok && bad.error.startsWith("views: theme bad-theme.css: theme: line 1"), bad.ok ? "" : bad.error);
});

test("the session-expired listener carries returnTo by default, or the given parameter; a bad login is refused", async () => {
  const body = await (await views({ login: { path: "/sso/start", param: "next" } }).page(nav("/x"), "X", h("p"))).text();
  assert.ok(body.includes("window.location.assign(&#39;/sso/start?next=&#39; + encodeURIComponent(location.pathname + location.search))"));
  const open = Views.create(ASSETS, { look: testLook });
  assert.ok(open.ok);
  const none = await (await open.value.page(nav("/x"), "X", h("p"))).text();
  assert.ok(none.includes("<body><main"));
  for (const login of [{ path: "login" }, { path: "//evil" }, { path: "/a?b" }, { path: "/a'" }, { path: "/x", param: "1a" }, { path: "/x", param: "a-b" }, { path: "/x", param: "" }]) {
    assert.equal(Views.create(ASSETS, { look: testLook, login }).ok, false, JSON.stringify(login));
  }
  assert.equal(Views.create(ASSETS, { look: testLook, pagePolicy: { scriptHashes: ["nope"] } }).ok, false);
  const hashed = await views({ pagePolicy: { scriptHashes: ["sha256-abc="] } }).page(nav("/x"), "X", h("p"));
  assert.ok(hashed.headers.get("Content-Security-Policy")?.includes("'unsafe-eval' 'sha256-abc=';"));
});

test("the flash cookie: set by seeOther, shown by the next document and cleared", async () => {
  const v = views();
  const r = await v.seeOther(nav("/orders/new"), "/orders?saved=1", "saved");
  assert.ok(r.ok);
  assert.equal(r.value.status, 303);
  assert.equal(r.value.headers.get("Location"), "/orders?saved=1");
  assert.equal(r.value.headers.get("Set-Cookie"), `${FLASH_COOKIE}=saved; Path=/; Max-Age=60; HttpOnly; SameSite=Lax`);
  const next = await v.page(nav("/orders", { Cookie: "a=b; fw_flash=saved" }), "Orders", h("p"));
  const body = await next.text();
  assert.ok(body.includes(`<div id="flash-stack" class="test-flashes"><div class="test-flash test-flash-success"><strong>Saved.</strong></div></div>`), body);
  assert.equal(next.headers.get("Set-Cookie"), `${FLASH_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
  // an unknown key is cleared and shows nothing
  const unknown = await v.page(nav("/orders", { Cookie: "fw_flash=nope" }), "Orders", h("p"));
  assert.ok((await unknown.text()).includes(`<div id="flash-stack" class="test-flashes"></div>`));
  assert.ok(unknown.headers.get("Set-Cookie")?.includes("Max-Age=0"));
  // no cookie, nothing set
  assert.equal((await v.page(nav("/orders"), "Orders", h("p"))).headers.get("Set-Cookie"), null);
});

test("the flash cookie is Secure unless plain cookies on plain http", () => {
  const secure = (o: Partial<ViewsOptions>, url: string): boolean => {
    const c = views(o).flashCookie(new Request(url), "saved");
    assert.ok(c.ok);
    return c.value.endsWith("; Secure");
  };
  assert.equal(secure({}, "http://h/"), false);
  assert.equal(secure({}, "https://h/"), true);
  assert.equal(secure({ plainHttpCookies: false }, "http://h/"), true);
  assert.equal(secure({ plainHttpCookies: false }, "https://h/"), true);
});

test("a flash key must be registered and well formed; a bad registration fails the build", async () => {
  const v = views();
  for (const key of ["Saved", "a b", "", "a".repeat(65), "a_b", "nope"]) assert.equal(v.flashCookie(nav("/"), key).ok, false, key);
  assert.equal((await v.seeOther(nav("/"), "/x", "nope")).ok, false);
  const badFlashes: Readonly<Record<string, Flash>>[] = [{ Saved: { summary: "x" } }, { "a b": { summary: "x" } }, { ok: { kind: "loud" as never, summary: "x" } }];
  for (const flashes of badFlashes) {
    assert.equal(Views.create(ASSETS, { look: testLook, flashes }).ok, false, JSON.stringify(flashes));
  }
});

test("seeOther goes to a local path only; a Datastar request gets a redirect patch and the cookie", async () => {
  const v = views();
  for (const bad of ["https://evil.example/", "//evil", "/\\evil", "x"]) assert.equal((await v.seeOther(nav("/"), bad)).ok, false, bad);
  const r = await v.seeOther(ds("/orders/new"), "/orders", "saved");
  assert.ok(r.ok);
  assert.equal(r.value.status, 200);
  assert.ok(r.value.headers.get("Set-Cookie")?.startsWith("fw_flash=saved;"));
  assert.equal(
    await r.value.text(),
    `event: datastar-patch-elements\ndata: selector body\ndata: mode append\ndata: elements <span hidden data-init="window.location.assign(&quot;/orders&quot;)"></span>\n\n`,
  );
  const plain = await v.seeOther(nav("/"), "/x");
  assert.ok(plain.ok && plain.value.headers.get("Set-Cookie") === null);
});

test("the stream helpers write each patch", async () => {
  const res = await views().stream(ds("/x"), (p) => {
    p.inner("#list", h("li", null, "a"));
    p.append("#list", h("li", null, "b"));
    p.prepend("#list", h("li", null, "c"));
    p.remove("#old");
    p.replace("#dlg", h("p", { id: "done" }));
    p.outer(h("p", { id: "a" }, "1"));
    p.page(h("p", null, "page"));
    p.focus("name");
    p.closeDialog("dlg");
    p.replaceUrl("/x?q=1");
    p.flash("warn", "Careful.", "Check it.");
    p.signals({ n: 2 });
    p.ping();
  });
  const text = await res.text();
  const events = text.split("\n\n").filter((e) => e !== "");
  assert.equal(events.length, 13);
  assert.equal(events[0], "event: datastar-patch-elements\ndata: selector #list\ndata: mode inner\ndata: elements <li>a</li>");
  assert.equal(events[3], "event: datastar-patch-elements\ndata: selector #old\ndata: mode remove");
  assert.equal(events[4], `event: datastar-patch-elements\ndata: selector #dlg\ndata: mode replace\ndata: elements <p id="done"></p>`);
  assert.equal(events[6], `event: datastar-patch-elements\ndata: elements <div id="fw-page"><p>page</p></div>`);
  assert.equal(
    events[10],
    `event: datastar-patch-elements\ndata: selector #flash-stack\ndata: mode append\ndata: elements <div class="test-flash test-flash-warn"><strong>Careful.</strong><p>Check it.</p></div>`,
  );
  assert.equal(events[11], `event: datastar-patch-signals\ndata: signals {"n":2}`);
  assert.equal(events[12], ": ping");
});

test("a render refusal fails the request and writes nothing", async () => {
  const v = views();
  const bad = withContext(() => h("p", { onclick: "x" }));
  await assert.rejects(v.page(nav("/x"), "X", bad), /RenderRefused|refused/);
  await assert.rejects(v.page(ds("/x"), "X", bad), /refused/);
  await assert.rejects(
    v.stream(ds("/x"), (p) => {
      p.outer(h("p", { id: "a" }));
      p.outer(bad);
    }),
    /refused/,
  );
});

test("page flashes render in the stack, after a cookie's", async () => {
  const res = await views().page(nav("/x", { Cookie: "fw_flash=saved" }), "X", h("p"), { flashes: [{ kind: "warn", summary: "Careful.", detail: "Check it." }] });
  assert.ok(
    (await res.text()).includes(
      `<div id="flash-stack" class="test-flashes"><div class="test-flash test-flash-success"><strong>Saved.</strong></div><div class="test-flash test-flash-warn"><strong>Careful.</strong><p>Check it.</p></div></div>`,
    ),
  );
});

test("the document is rendered through the look: its context, its html attributes and its shell", async () => {
  const icon = withContext((cx) => h("svg", null, h("use", { href: `${cx.get(SPRITE) ?? ""}#i-x` })));
  const v = views({ shell: (req) => (new URL(req.url).pathname === "/bare" ? undefined : (children) => h("div", { class: "app-shell" }, h("nav"), children)) });
  const doc = await (await v.page(nav("/x", { Cookie: "fc_theme=dark" }), "X", icon)).text();
  assert.ok(doc.startsWith(`<!DOCTYPE html><html lang="en" class="dark" data-shell>`), doc.slice(0, 80));
  assert.ok(doc.includes(`<body data-on:datastar-fetch=`));
  assert.ok(doc.includes(`<div class="app-shell"><nav></nav><div id="flash-stack" class="test-flashes"></div><div id="fw-page"><svg><use href="/fw-ui/lucide-sprite.svg#i-x"></use></svg></div></div></body>`));
  const bare = await (await v.page(nav("/bare"), "X", h("p"))).text();
  assert.ok(bare.includes(`<html lang="en"><head>`), "no shell, no shell attribute");
  assert.ok(bare.includes(`<main class="test-main"><div id="flash-stack"`));
  const patch = await (await v.page(ds("/x"), "X", icon)).text();
  assert.ok(patch.includes(`<use href="/fw-ui/lucide-sprite.svg#i-x">`));
  assert.equal(v.context(nav("/x")).get(SPRITE), "/fw-ui/lucide-sprite.svg");
});

test("the document's lang and words are the resolved locale's, in documents and patches", async () => {
  const words = withContext((cx) => h("p", null, cx.messages.t("kit.appshell.open_nav")));
  const v = views({ locales: { resolver: new LocaleResolver({ supported: ["en", "af"] }), bundle: kitBundle() } });
  const af = await (await v.page(nav("/x", { "Accept-Language": "af-ZA, en;q=0.5" }), "X", words)).text();
  assert.ok(af.startsWith(`<!DOCTYPE html><html lang="af">`));
  assert.ok(af.includes("<p>Maak navigasie oop</p>"));
  const patch = await (await v.page(ds("/x", { "Accept-Language": "af" }), "X", words)).text();
  assert.ok(patch.includes("<p>Maak navigasie oop</p>"));
  const en = await (await views().page(nav("/x", { "Accept-Language": "af" }), "X", words)).text();
  assert.ok(en.startsWith(`<!DOCTYPE html><html lang="en">`) && en.includes("<p>Open navigation</p>"), "without locales every page is English");
});

const tokens = { tokens: { root: { "--fc-radius-card": "12px" } } };

test("a client's override is linked last, with its version, on that client's pages only", async () => {
  const reports: Error[] = [];
  const v = views({
    stylesheets: ["app.css"],
    clientTheme: { source: async (req) => (req.headers.get("X-Test-Client") === "acme" ? tokens : {}), report: (_r, e) => reports.push(e) },
  });
  const acme = await (await v.page(nav("/x", { "X-Test-Client": "acme" }), "X", h("p"))).text();
  const hrefs = [...acme.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1] ?? "");
  assert.equal(hrefs.length, 3);
  assert.match(hrefs[2] ?? "", /^\/fw-ui\/client\/theme\.css\?v=[0-9a-f]{12}$/);
  const other = await (await v.page(nav("/x"), "X", h("p"))).text();
  assert.ok(!other.includes("client/theme.css"));
  assert.deepEqual(reports, []);
  const route = v.routes();
  assert.equal(route.length, 1);
  assert.equal(views().routes().length, 0, "nothing is added when the override is unused");
});

test("the client stylesheet: a year for its version, no-cache otherwise, 304, 404 without tokens", async () => {
  const v = views({ clientTheme: { source: async (req) => (req.headers.get("X-Test-Client") === "acme" ? tokens : {}) } });
  const page = await (await v.page(nav("/x", { "X-Test-Client": "acme" }), "X", h("p"))).text();
  const href = /href="(\/fw-ui\/client\/theme\.css\?v=[0-9a-f]{12})"/.exec(page)?.[1] ?? "";
  const res = await v.clientTheme(nav(href, { "X-Test-Client": "acme" }), undefined);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "text/css; charset=utf-8");
  assert.equal(res.headers.get("Cache-Control"), "private, max-age=31536000, immutable");
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  const css = await res.text();
  assert.equal(css, ":root{--fc-radius-card:12px}\n");
  assert.equal(res.headers.get("Content-Length"), String(css.length));
  const etag = res.headers.get("ETag") ?? "";
  assert.match(etag, /^"[0-9a-f]{32}"$/);
  const old = await v.clientTheme(nav("/fw-ui/client/theme.css?v=000000000000", { "X-Test-Client": "acme" }), undefined);
  assert.equal(old.headers.get("Cache-Control"), "private, no-cache");
  for (const inm of [etag, `W/${etag}`, "*", `"x", ${etag}`]) {
    const nm = await v.clientTheme(nav(href, { "X-Test-Client": "acme", "If-None-Match": inm }), undefined);
    assert.equal(nm.status, 304, inm);
    assert.equal(nm.headers.get("ETag"), etag);
  }
  const none = await v.clientTheme(nav(href), undefined);
  assert.equal(none.status, 404);
  assert.equal(none.headers.get("Cache-Control"), "private, no-cache");
});

test("a refused override is dropped whole and reported; a failing source makes the stylesheet unavailable", async () => {
  const reports: string[] = [];
  const refused = views({ clientTheme: { source: async () => ({ tokens: { root: { "--fc-radius-card": "red; } body { x: y" } } }), report: (_r, e) => reports.push(e.message) } });
  const page = await (await refused.page(nav("/x"), "X", h("p"))).text();
  assert.ok(!page.includes("client/theme.css"));
  assert.equal((await refused.clientTheme(nav("/fw-ui/client/theme.css"), undefined)).status, 404);
  assert.ok(reports.length === 2 && reports.every((m) => m.startsWith("views: the client theme is refused")), reports.join("|"));
  const failing = views({
    clientTheme: {
      source: async () => {
        throw new Error("db down");
      },
    },
  });
  const ok = await failing.page(nav("/x"), "X", h("p"));
  assert.equal(ok.status, 200, "the page shows the application's theme");
  const unavailable = await failing.clientTheme(nav("/fw-ui/client/theme.css"), undefined);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("Cache-Control"), "no-store");
});

test("words from the catalog replace a flash's when it has the key", async () => {
  // the kit catalog has no flash keys: an application's layer adds them
  const bundle = kitBundle().with(new Map([["af", new Map([["flash.saved", { kind: "text", text: "Gestoor." } as const]])]]));
  const v = views({ locales: { resolver: new LocaleResolver({ supported: ["en", "af"] }), bundle } });
  const af = await (await v.page(nav("/x", { Cookie: "fw_flash=saved", "Accept-Language": "af" }), "X", h("p"))).text();
  assert.ok(af.includes("<strong>Gestoor.</strong>"), af);
  const en = await (await v.page(nav("/x", { Cookie: "fw_flash=saved" }), "X", h("p"))).text();
  assert.ok(en.includes("<strong>Saved.</strong>"));
});

test("fragments of markup compose in a page", async () => {
  const res = await views().page(ds("/x"), "X", fragment(h("p", { id: "a" }), h("p", { id: "b" })));
  assert.equal(await res.text(), `event: datastar-patch-elements\ndata: elements <div id="fw-page"><p id="a"></p><p id="b"></p></div>\n\n`);
});
