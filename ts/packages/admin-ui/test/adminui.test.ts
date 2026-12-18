/**
 * The admin pages of Go's `adminui_test.go` that need only about, config, event types and roles. The operations
 * are the real ones of `@seroni/admin` (the registry's `about` and `config`, and `eventTypesAdmin` and `rolesAdmin`
 * of `@seroni/admin/platform`) bound to a stand-in platform port, served over the real HTTP stack with the real
 * kit, so the pages are tested against the wire the sections produce. Failures the stand-in platform cannot make
 * (a 5xx with a message, a malformed answer) replace one operation's in-process call.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ApplicationCode } from "@seroni/core";
import { declareAdmin, adminSection } from "@seroni/admin";
import { kitCatalogs } from "@seroni/i18n";
import { platformError } from "@seroni/logres";
import { serveOperations } from "@seroni/openapi";
import { h, render } from "@seroni/views";
import { AdminPages, STANDARD_IDS, sectionPath } from "../src/index.ts";
import { pathEscape } from "../src/lists.ts";
import { sinceParam, upperWord } from "../src/sections/activity.ts";
import { APP, contextOf, declareSections, everything, must, newRig, perm, type Answer } from "./helpers.ts";

function expect(a: Answer, status: number, ...wants: string[]): void {
  assert.equal(a.status, status, a.body.slice(0, 600));
  for (const w of wants) assert.ok(a.body.includes(w), `the answer lacks ${JSON.stringify(w)}\n${a.body.slice(0, 3000)}`);
}

function expectNot(a: Answer, ...unwanted: string[]): void {
  for (const u of unwanted) assert.ok(!a.body.includes(u), `the answer has ${JSON.stringify(u)}`);
}

const INLINE_SCRIPT = /<script(?:\s[^>]*)?>[^<]+<\/script>/;
const ON_ATTRIBUTE = /\son[a-z]+=/;

/** An answer to an operation, as `BoundOperation.call` gives it. */
const answer = (status: number, body: unknown, tooLarge = false) => ({
  status,
  headers: new Headers(),
  body: typeof body === "string" ? body : JSON.stringify(body),
  tooLarge,
});

/**
 * Every page, as a document and as a patch: the target and what the document holds. A later part (users, activity,
 * workflows) adds its pages to this table and to nothing else here.
 */
const PAGES: readonly { readonly target: string; readonly wants: readonly string[] }[] = [
  { target: "/admin/about", wants: ["Application", "Health", 'id="admin-about"'] },
  { target: "/admin/config", wants: ["app.greeting", "hello", "Environment test"] },
  { target: "/admin/event-types", wants: ["orders:sales:order:placed", "Order placed", "CURRENT"] },
  { target: "/admin/event-types/et1", wants: ["orders:sales:order:placed", "1.0", "Subdomain", "&#34;type&#34;"] },
  { target: "/admin/roles", wants: ["orders:clerk", "Administrator"] },
  { target: "/admin/roles/orders:clerk", wants: ["orders:orders:order:view"] },
  { target: "/admin/users", wants: ["Ann Smith", "bob@example.com", "PENDING", "clerk"] },
  { target: "/admin/users?show=PENDING", wants: ["Ann Smith"] },
  { target: "/admin/users/u2", wants: ["Bob Jones", "Company directory"] },
  { target: "/admin/event-types?status=BOGUS", wants: ["Order placed"] },
  { target: "/admin/config?state=BOGUS", wants: ["app.greeting"] },
  { target: "/admin/activity", wants: ["orders:sales:order:placed", "order/1"] },
  { target: "/admin/activity?view=jobs", wants: ["FAILED", 'aria-current="page"'] },
  { target: "/admin/activity/events/e1", wants: ["orderId", "tenant", "Dispatch jobs"] },
  { target: "/admin/activity/jobs/j1", wants: ["https://sub.example/hook", "Delivery target", "busy", "subscriber unavailable"] },
  { target: "/admin/activity?since=2026-12-01T08:00", wants: ["order/1"] },
  { target: "/admin/workflows", wants: ["approve-expense (wfr_01TEST)", "FAILED", 'id="admin-workflows"'] },
  { target: "/admin/workflows/wfr_01TEST", wants: ["approve-expense", "<fc-diagram", "stateDiagram-v2", "bank down"] },
];

describe("each page renders as a document and as a patch", () => {
  for (const page of PAGES) {
    test(page.target, async () => {
      const rig = await newRig();
      const doc = await rig.get(page.target);
      expect(doc, 200, "<!DOCTYPE html>", 'aria-label="breadcrumb"');
      for (const w of page.wants) assert.ok(doc.body.includes(w), `the document lacks ${w}`);
      assert.ok(!INLINE_SCRIPT.test(doc.body) && !ON_ATTRIBUTE.test(doc.body), "an inline script or an on* attribute");
      assert.ok((doc.headers.get("Content-Security-Policy") ?? "").includes("default-src 'self'"));
      const patch = await rig.call({ target: page.target, caller: everything, datastar: true });
      expect(patch, 200, "event: datastar-patch-elements");
      assert.ok((patch.headers.get("Content-Type") ?? "").startsWith("text/event-stream"));
    });
  }
});

describe("the shell and the navigation", () => {
  test("the shell is the application's, with the admin navigation", async () => {
    const rig = await newRig();
    const a = await rig.get("/admin/event-types");
    expect(a, 200, "Ann Smith", 'href="/admin/about"', 'href="/admin/roles"', 'href="/admin/orders"', "Back to the application", 'href="/orders"', "Sign Out");
    expectNot(a, "All orders"); // the application's own navigation is replaced on admin pages
    assert.ok(a.body.includes('aria-current="page"'), "no current navigation item");
    const at = (s: string): number => a.body.indexOf(s);
    // registration order: the framework's about and config, the platform's, the application's; the back link last
    assert.ok(at('href="/admin/about"') < at('href="/admin/event-types"'));
    assert.ok(at('href="/admin/event-types"') < at('href="/admin/orders"'));
    assert.ok(at('href="/admin/orders"') < at("Back to the application"));
    // one navigation section whose button carries the settings icon
    assert.match(a.body, /class="fc-nav-section-btn".{0,700}?#i-settings"><\/use><\/svg><span class="fc-nav-label">Admin<\/span>/s);
    // the icon of a section the sprite lacks is layout-grid; the operators-only section is listed for an operator
    const op = await rig.call({ target: "/admin/event-types", caller: { ...everything, tier: "ANCHOR" } });
    expect(op, 200, 'href="/admin/ops"', "#i-layout-grid");
  });

  test("only the current section is marked", async () => {
    const rig = await newRig();
    const a = await rig.get("/admin/roles/orders:clerk");
    const marked = new Set([...a.body.matchAll(/<a href="([^"]*)"[^>]*aria-current="page"/g)].map((m) => m[1]));
    assert.deepEqual([...marked], ["/admin/roles"]);
  });

  test("the navigation lists only what the viewer may use", async () => {
    const rig = await newRig();
    const a = await rig.get("/admin/event-types", { permissions: [perm("console", "view"), perm("event-types", "view")] });
    expect(a, 200, 'href="/admin/about"', 'href="/admin/event-types"');
    expectNot(a, 'href="/admin/roles"', 'href="/admin/config"', 'href="/admin/orders"', 'href="/admin/ops"');
    // the operators-only section, with every permission, is not listed for a client's administrator
    expectNot(await rig.get("/admin/event-types"), 'href="/admin/ops"');
  });

  test("navigation(req, ctx) is the group of sections and the group with the way back", async () => {
    const rig = await newRig();
    const req = new Request("http://localhost/admin/roles/orders:clerk");
    const nav = rig.pages.navigation(req, contextOf(everything));
    assert.equal(nav.length, 2);
    assert.equal(nav[0]?.label, "Admin");
    assert.equal(nav[0]?.icon, "settings");
    assert.deepEqual(
      nav[0]?.items?.map((i) => [i.href, i.current === true]),
      [
        ["/admin/about", false],
        ["/admin/config", false],
        ["/admin/event-types", false],
        ["/admin/roles", true],
        ["/admin/users", false],
        ["/admin/activity", false],
        ["/admin/workflows", false],
        ["/admin/orders", false],
      ],
    );
    assert.deepEqual(nav[1]?.items, [{ label: "Back to the application", href: "/orders", icon: "arrow-left" }]);
  });

  test("without the application's shell the pages render in the document as it is", async () => {
    const rig = await newRig({ noShell: true });
    const a = await rig.get("/admin/roles");
    expect(a, 200, "orders:clerk");
    expectNot(a, "fc-sidebar", "Back to the application");
  });

  test("Afrikaans readers get the Afrikaans catalog", async () => {
    const rig = await newRig();
    const a = await rig.call({ target: "/admin/roles", caller: everything, lang: "af" });
    expect(a, 200, 'lang="af"', "Rolle", "Terug na die toepassing");
  });
});

describe("the index", () => {
  test("sends the viewer to the first section they may use, about first", async () => {
    const rig = await newRig();
    let a = await rig.get("/admin");
    assert.equal(a.status, 303);
    assert.equal(a.headers.get("Location"), "/admin/about");
    a = await rig.get("/admin", { permissions: [perm("roles", "view")] });
    assert.equal(a.status, 303);
    assert.equal(a.headers.get("Location"), "/admin/roles");
    expect(await rig.get("/admin", { permissions: ["orders:orders:order:view"] }), 403, "Not allowed.");
    assert.equal((await rig.call({ target: "/admin" })).status, 401);
  });

  test("a Datastar request is redirected by a patch", async () => {
    const rig = await newRig();
    const a = await rig.call({ target: "/admin", caller: everything, datastar: true });
    expect(a, 200, "/admin/about");
  });
});

describe("permissions hide and refuse", () => {
  test("a page refuses a viewer without the section and calls nothing", async () => {
    const rig = await newRig();
    const a = await rig.get("/admin/roles", { permissions: [perm("console", "view"), perm("event-types", "view")] });
    expect(a, 403, "Not allowed.", 'href="/admin/event-types"');
    assert.equal(rig.platform.count("GET /api/roles"), 0);
    const d = await rig.call({ target: "/admin/roles/orders:clerk", caller: { permissions: [perm("event-types", "view")] }, datastar: true });
    expect(d, 200, "datastar-patch-elements", "Not allowed.");
    assert.equal(rig.platform.count("GET /api/roles/{name}"), 0);
    // a page nobody serves is not found, and the operators-only own section has none here
    assert.equal((await rig.get("/admin/ops")).status, 404);
  });

  test("a record of a section the viewer may not use is refused too", async () => {
    const rig = await newRig();
    expect(await rig.get("/admin/event-types/et1", { permissions: [perm("roles", "view")] }), 403, "Not allowed.");
    assert.equal(rig.platform.count("GET /api/event-types/{id}"), 0);
  });

  test("an operation the viewer lacks the permission of is not offered (can)", async () => {
    const rig = await newRig();
    const reader = contextOf({ permissions: [perm("roles", "view")] });
    assert.equal(rig.pages.can(reader, "listAdminRoles"), true);
    assert.equal(rig.pages.can(reader, "listAdminEventTypes"), false);
    assert.equal(rig.pages.can(reader, "noSuchOperation"), false);
  });
});

describe("records", () => {
  test("a record is a drawer patch and a page of its own", async () => {
    const rig = await newRig();
    const patch = await rig.call({ target: "/admin/event-types/et1", caller: everything, datastar: true });
    expect(patch, 200, "datastar-patch-elements", "selector #admin-drawer", "mode inner", "Order placed", "datastar-patch-signals", '"adminSel":"et1"');
    expectNot(patch, "<!DOCTYPE html>");
    assert.equal(patch.body.split("event: datastar-patch-elements").length - 1, 1, "want one element patch");
    const page = await rig.get("/admin/event-types/et1");
    expect(page, 200, "<!DOCTYPE html>", "Order placed", '<span aria-current="page" class="font-medium text-foreground">orders:sales:order:placed</span>');
    // a list row opens the drawer by its id, which never enters the expression
    expect(
      await rig.get("/admin/event-types"),
      200,
      'data-id="et1"',
      'href="/admin/event-types/et1"',
      "$adminSel = el.dataset.id; @get(el.href)",
    );
  });

  test("a record id is one encoded path segment", async () => {
    const rig = await newRig();
    const list = await rig.get("/admin/roles");
    // Go's url.PathEscape keeps ':' (the same bytes in every language)
    expect(list, 200, 'data-id="orders:clerk"', 'href="/admin/roles/orders:clerk"', 'id="row-orders-clerk"');
    assert.equal((await rig.get("/admin/roles/orders%3Aclerk")).status, 200);
    const patch = await rig.call({ target: "/admin/roles/orders%3Aclerk", caller: everything, datastar: true });
    expect(patch, 200, '"adminSel":"orders:clerk"');
  });

  test("the schema is a JSON block, and a text that is no JSON a code block", async () => {
    const rig = await newRig({
      replace: {
        getAdminEventType: () =>
          answer(200, {
            eventType: { id: "et1", code: "c", name: "n", status: "CURRENT" },
            versions: [
              { version: "1.0", status: "CURRENT", schema: '{"type":"object"}' },
              { version: "2.0", status: "CURRENT", schema: '{"type": "obj' },
              { version: "3.0", status: "ARCHIVED" },
            ],
          }),
      },
    });
    const a = await rig.get("/admin/event-types/et1");
    expect(a, 200, 'class="fc-json"', "fc-code-block", "{&#34;type&#34;: &#34;obj", 'data-version="3.0"');
  });
});

describe("failures", () => {
  test("a platform failure shows its message, any other 5xx a generic sentence", async () => {
    const rig = await newRig();
    rig.platform.fail.set("GET /api/roles", platformError("forbidden", 403, "FORBIDDEN", "role:view missing", "forbidden"));
    expect(await rig.get("/admin/roles"), 200, "That could not be done.", "needs the platform&#39;s view permission");
    const other = await newRig({
      replace: { listAdminEventTypes: () => answer(500, { error: "INTERNAL", message: "db at 10.0.0.1 refused" }) },
    });
    const a = await other.get("/admin/event-types");
    expect(a, 200, "The request could not be completed.");
    expectNot(a, "10.0.0.1");
  });

  test("a platform code of a 5xx is shown with its message", async () => {
    const rig = await newRig({
      replace: { listAdminRoles: () => answer(503, { error: "PLATFORM_NOT_CONFIGURED", message: "the application has no platform connection" }) },
    });
    expect(await rig.get("/admin/roles"), 200, "the application has no platform connection");
  });

  test("a 4xx is shown with its message", async () => {
    const rig = await newRig({ replace: { listAdminRoles: () => answer(400, { error: "INVALID_CURSOR", message: "the cursor is not one this server gave" }) } });
    expect(await rig.get("/admin/roles?after=x"), 200, "the cursor is not one this server gave");
  });

  test("an answer that is malformed, too large or of the wrong type is a failure and never a crash", async () => {
    for (const bad of [answer(200, "not json"), answer(200, "[1]"), answer(200, { items: "nope" }), answer(200, { items: [1] }), answer(200, "", true)]) {
      const rig = await newRig({ replace: { listAdminRoles: () => bad } });
      const a = await rig.get("/admin/roles");
      expect(a, 200, "The request could not be completed.");
    }
    const rig = await newRig({ replace: { getAdminRole: () => answer(200, { role: { permissionCount: "many" } }) } });
    assert.equal((await rig.get("/admin/roles/orders:clerk")).status, 500);
  });

  test("an unknown field is ignored and an absent optional one is absent", async () => {
    const rig = await newRig({ replace: { listAdminRoles: () => answer(200, { items: [{ name: "orders:x", future: { a: 1 } }], more: true }) } });
    expect(await rig.get("/admin/roles"), 200, "orders:x");
  });

  test("a record that is not found is a flash in the drawer and a 404 page", async () => {
    const rig = await newRig();
    expect(
      await rig.call({ target: "/admin/event-types/nobody", caller: everything, datastar: true }),
      200,
      "there is no such event type",
      '"adminSel":""',
    );
    const page = await rig.get("/admin/event-types/nobody");
    expect(page, 404, "there is no such event type");
    expectNot(page, "selector #admin-drawer");
    assert.equal((await rig.get("/admin/roles/nobody")).status, 404);
  });

  test("a failed list keeps the toolbar and replaces the table with the alert", async () => {
    const rig = await newRig();
    rig.platform.fail.set("GET /api/event-types", platformError("other", 500, "", "", "boom"));
    const a = await rig.get("/admin/event-types?q=zz");
    expect(a, 200, 'id="admin-failure"', 'id="admin-filters"', 'value="zz"');
    expectNot(a, "boom", 'id="admin-event-types"');
  });

  test("the guard: an operation the pages were not given is an error naming it, which the framework answers with 500", async () => {
    const rig = await newRig();
    const viewer = { req: new Request("http://localhost/admin/roles"), ctx: contextOf(everything), t: (k: string) => k } as never;
    await assert.rejects(rig.pages.call(viewer, "noSuchOperation", () => 0), /noSuchOperation is not bound/);
  });
});

describe("start-up", () => {
  test("a server whose platform operations are not bound does not start", async () => {
    const { admin } = declareSections();
    const rig = await newRig({ unbound: false });
    const served = serveOperations(admin.operations, rig.operations.filter((o) => o.operation.id !== "listAdminEventTypes"));
    assert.ok(!served.ok);
    assert.ok(JSON.stringify(served.error).includes("listAdminEventTypes is declared but not bound"));
  });

  test("the pages refuse a section whose operation is not bound, naming it", async () => {
    await assert.rejects(newRig({ unbound: true }), /listAdminEventTypes is declared but not bound/);
  });

  test("create refuses what cannot work", async () => {
    const rig = await newRig();
    const text = (r: { readonly ok: boolean; readonly error?: string }): string => (r.ok ? "" : (r.error ?? ""));
    assert.match(text(AdminPages.create(rig.ui, rig.admin, { operations: rig.operations, without: ["nope"] })), /not a standard section/);
    assert.ok(!AdminPages.create(rig.ui, rig.admin, { operations: rig.operations, backTo: "https://elsewhere.example" }).ok);
    assert.ok(!AdminPages.create(rig.ui, rig.admin, { operations: rig.operations, backTo: "//elsewhere.example" }).ok);
    assert.ok(!AdminPages.create(undefined, rig.admin, { operations: rig.operations }).ok);
    assert.ok(!AdminPages.create(rig.ui, undefined, { operations: rig.operations }).ok);
    // a section under a standard id that is not the framework's: wrong path, missing operations
    const code = must(ApplicationCode.parse(APP));
    const odd = declareAdmin({
      application: code,
      sections: [adminSection({ id: "event-types", title: "Event types", path: "/admin/people", permission: perm("event-types", "view") })],
    });
    const refused = text(AdminPages.create(rig.ui, odd, { operations: rig.operations }));
    assert.match(refused, /does not serve listAdminEventTypes/);
    assert.match(refused, /its page is at \/admin\/event-types/);
    // the same section is fine when the application serves its page itself
    assert.ok(AdminPages.create(rig.ui, odd, { operations: rig.operations, without: ["event-types"] }).ok);
  });

  test("the sections that have a page, and no others, are served", async () => {
    const rig = await newRig();
    for (const id of ["about", "config", "event-types", "roles", "users", "activity", "workflows"]) assert.equal(rig.pages.serves(id), true, id);
    // sections the application registered itself, and one nobody registered
    for (const id of ["orders", "ops", "nope"]) assert.equal(rig.pages.serves(id), false, id);
  });
});

describe("the application's own section", () => {
  test("renders in the admin shell with its breadcrumbs", async () => {
    const rig = await newRig();
    const a = await rig.get("/admin/orders");
    expect(a, 200, 'id="own-orders"', 'aria-label="breadcrumb"', 'href="/admin"', "Back to the application");
    expect(await rig.get("/admin/orders", { permissions: [perm("event-types", "view")] }), 403, "Not allowed.");
  });

  test("a section id the registry does not have is refused", async () => {
    const rig = await newRig();
    const res = await rig.pages.page(new Request("http://localhost/x"), contextOf(everything), "nope", "T", h("p", null, "x"));
    assert.equal(res.status, 403);
  });
});

describe("options", () => {
  test("without leaves a page to the application", async () => {
    const rig = await newRig({ pages: { without: ["roles"] } });
    assert.equal(rig.pages.serves("roles"), false);
    assert.equal(rig.pages.serves("event-types"), true);
    assert.equal((await rig.get("/admin/roles")).status, 404);
    expect(await rig.get("/admin/event-types"), 200, 'href="/admin/roles"'); // still in the navigation
  });

  test("the page size is the limit of the list operations, clamped to 1 to 200", async () => {
    const limits: unknown[] = [];
    const seen = (input: { readonly query?: Readonly<Record<string, unknown>> }) => {
      limits.push(input.query?.["limit"]);
      return answer(200, { items: [] });
    };
    for (const [size, want] of [[undefined, "25"], [7, "7"], [5000, "200"], [0, "1"], [-3, "1"]] as const) {
      limits.length = 0;
      const rig = await newRig({ pages: size === undefined ? {} : { pageSize: size }, replace: { listAdminRoles: seen } });
      await rig.get("/admin/roles");
      assert.deepEqual(limits, [want], `page size ${String(size)}`);
    }
  });

  test("the back link is the option's", async () => {
    const rig = await newRig({ pages: { backTo: "/home" } });
    expect(await rig.get("/admin/roles"), 200, 'href="/home"');
  });
});

describe("lists", () => {
  test("filters and the cursor go to the operation, and the pager links keep the filters", async () => {
    const queries: Record<string, unknown>[] = [];
    const rig = await newRig({
      replace: {
        listAdminEventTypes: (input) => {
          queries.push({ ...input.query });
          return answer(200, { items: [{ id: "et9", code: "c9", name: "n", status: "ARCHIVED" }], nextCursor: "c9" });
        },
      },
    });
    const a = await rig.get("/admin/event-types?status=ARCHIVED&q=%20ord%20&after=c1&junk=1");
    assert.deepEqual(queries, [{ limit: "25", after: "c1", status: "ARCHIVED", q: "ord" }]);
    expect(a, 200, 'href="/admin/event-types?q=ord&amp;status=ARCHIVED"', 'href="/admin/event-types?after=c9&amp;q=ord&amp;status=ARCHIVED"', "1 row on this page");
    expectNot(a, "junk");
    // the clear link is the page without filters; a page without filters has none
    expect(a, 200, 'href="/admin/event-types"');
    expectNot(await rig.get("/admin/event-types"), "Clear All");
  });

  test("a Datastar list request patches the page and sets the address bar without Datastar's parameter", async () => {
    const rig = await newRig();
    const a = await rig.call({ target: "/admin/event-types?q=ord&datastar=%7B%7D", caller: everything, datastar: true });
    expect(a, 200, 'id="fw-page"', "history.replaceState(history.state, &#39;&#39;, &quot;/admin/event-types?q=ord&quot;)");
    expectNot(a, "datastar=");
  });

  test("the config filters are the state and the search", async () => {
    const rig = await newRig();
    expect(await rig.get("/admin/config?state=DEFAULT&q=greet"), 200, "app.greeting", 'value="greet"');
    const none = await rig.get("/admin/config?q=zzz");
    expect(none, 200, "No settings match.");
  });
});

describe("text is data", () => {
  test("hostile names are escaped in the table, the drawer and the links", async () => {
    const hostile = '"><script>alert(1)</script>';
    const rig = await newRig({
      replace: {
        listAdminRoles: () => answer(200, { items: [{ name: hostile, displayName: hostile, source: hostile }] }),
        getAdminRole: () => answer(200, { role: { name: hostile, displayName: hostile }, permissions: [hostile] }),
      },
    });
    for (const a of [
      await rig.get("/admin/roles"),
      await rig.get("/admin/roles/x"),
      await rig.call({ target: "/admin/roles/x", caller: everything, datastar: true }),
    ]) {
      expect(a, 200);
      expectNot(a, "<script>alert", '"><script>');
    }
    const list = await rig.get("/admin/roles");
    expect(list, 200, `href="/admin/roles/${pathEscape(hostile)}"`);
  });
});

describe("words and styles", () => {
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  const files: { readonly name: string; readonly text: string }[] = [];
  for (const dir of [src, `${src}sections/`]) {
    for (const f of readdirSync(dir)) if (f.endsWith(".ts")) files.push({ name: f, text: readFileSync(`${dir}${f}`, "utf8") });
  }

  test("every admin. key the pages name is in English and in Afrikaans", () => {
    const keys = /["'`](admin\.[A-Za-z0-9_.-]+)["'`]/g;
    const catalogs = kitCatalogs();
    let seen = 0;
    for (const f of files) {
      for (const m of f.text.matchAll(keys)) {
        const key = m[1] as string;
        if (key.endsWith(".")) continue; // a prefix completed at run time; its keys are listed below
        seen++;
        for (const lang of ["en", "af"]) assert.ok(catalogs.get(lang)?.has(key), `${f.name}: ${key} is not in the ${lang} catalog`);
      }
    }
    for (const id of STANDARD_IDS) {
      for (const lang of ["en", "af"]) assert.ok(catalogs.get(lang)?.has(`admin.section.${id}.title`), `admin.section.${id}.title (${lang})`);
    }
    for (const state of ["SET", "DEFAULT", "UNSET"]) {
      for (const lang of ["en", "af"]) assert.ok(catalogs.get(lang)?.has(`admin.config.state.${state}`));
    }
    assert.ok(seen >= 40, `only ${seen} keys found: the scan is broken`);
  });

  test("every class the pages write is in the kit's stylesheet", () => {
    const css = readFileSync(fileURLToPath(new URL("../../views/src/assets/kit.css", import.meta.url)), "utf8");
    const attr = /\bclass:\s*"([^"]*)"/g;
    let seen = 0;
    for (const f of files) {
      for (const m of f.text.matchAll(attr)) {
        for (const c of (m[1] as string).split(/\s+/).filter((x) => x !== "")) {
          seen++;
          const escaped = c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          assert.ok(new RegExp(`\\.${escaped}[^\\w-]`).test(css), `${f.name}: the class ${c} is not in the kit's stylesheet`);
        }
      }
    }
    assert.ok(seen >= 20, `read ${seen} classes: the pattern no longer finds the pages' classes`);
  });

  test("the pages build no raw markup", () => {
    for (const f of files) assert.ok(!/\braw\(/.test(f.text), `${f.name} calls raw()`);
  });

  test("a section path is the admin base and its id", () => {
    assert.equal(sectionPath("roles"), "/admin/roles");
  });
});


describe("activity", () => {
  const queries = async (target: string, op: string): Promise<Record<string, unknown>[]> => {
    const seen: Record<string, unknown>[] = [];
    const rig = await newRig({
      replace: {
        [op]: (input) => {
          seen.push({ ...input.query });
          return answer(200, { items: [], nextCursor: "n1" });
        },
      },
    });
    expect(await rig.get(target), 200);
    return seen;
  };

  test("the switch marks the view that is shown and links the other", async () => {
    const rig = await newRig();
    const events = await rig.get("/admin/activity");
    expect(events, 200, 'id="admin-activity-switch"', 'href="/admin/activity?view=jobs"', 'id="admin-events"');
    const nav = (a: Answer): string => a.body.slice(a.body.indexOf('id="admin-activity-switch"')).split("</nav>")[0] ?? "";
    assert.equal(nav(events).split('aria-current="page"').length, 2);
    assert.ok(nav(events).indexOf('aria-current="page"') < nav(events).indexOf("view=jobs"), "the events link is the current one");
    const jobs = await rig.get("/admin/activity?view=jobs");
    expect(jobs, 200, 'id="admin-jobs"', 'name="view"', 'value="jobs"');
    assert.ok(nav(jobs).indexOf('aria-current="page"') > nav(jobs).indexOf("<a"), "the jobs link is the current one");
    assert.ok(nav(jobs).indexOf('aria-current="page"') > nav(jobs).indexOf('href="/admin/activity"'));
    expectNot(jobs, 'id="admin-events"');
  });

  test("the event filters, the since value as RFC 3339 and the cursor go to the operation", async () => {
    const seen = await queries("/admin/activity?type=orders:x&correlationId=c1&since=2026-12-01T08:00&after=a1&status=FAILED", "listAdminEvents");
    // status is a job filter: not read for events
    assert.deepEqual(seen, [{ limit: "25", after: "a1", type: "orders:x", correlationId: "c1", since: "2026-12-01T08:00:00Z" }]);
  });

  test("the job filters go to the operation; a status that is not an upper-case word and a since that is no time are dropped", async () => {
    const jobs = await queries("/admin/activity?view=jobs&status=FAILED&code=orders:x&since=2026-12-01T08:00:30", "listAdminDispatchJobs");
    assert.deepEqual(jobs, [{ limit: "25", status: "FAILED", code: "orders:x", since: "2026-12-01T08:00:30Z" }]);
    const bad = await queries("/admin/activity?view=jobs&status=failed&since=yesterday", "listAdminDispatchJobs");
    assert.deepEqual(bad, [{ limit: "25" }]);
    const rig = await newRig();
    const page = await rig.get("/admin/activity?view=jobs&status=failed&since=yesterday");
    expectNot(page, 'value="failed"', 'value="yesterday"');
  });

  test("the pager keeps the view and the filters", async () => {
    const rig = await newRig({ replace: { listAdminDispatchJobs: () => answer(200, { items: [], nextCursor: "n1" }) } });
    const a = await rig.get("/admin/activity?view=jobs&status=FAILED");
    expect(a, 200, 'href="/admin/activity?after=n1&amp;status=FAILED&amp;view=jobs"');
  });

  test("a record id is one encoded path segment, and an event links its jobs and a job its event", async () => {
    const rig = await newRig({
      replace: {
        listAdminEvents: () => answer(200, { items: [{ id: "a/b c", type: "orders:x", time: "2026-12-04T08:00:00Z" }] }),
        getAdminEvent: () => answer(200, { event: { id: "e1", type: "orders:x" }, dispatchJobs: [{ id: "j/1", code: "orders:y", status: "QUEUED" }] }),
      },
    });
    expect(await rig.get("/admin/activity"), 200, 'href="/admin/activity/events/a%2Fb%20c"');
    expect(await rig.get("/admin/activity/events/e1"), 200, 'href="/admin/activity/jobs/j%2F1"', "orders:y", "QUEUED");
    const job = await rig.get("/admin/activity/jobs/j1");
    expect(job, 200, 'href="/admin/activity/events/e1"', "Attempt 1", 'data-attempt="1"', "503");
  });

  test("an event with no payload says so, a cut payload says so, and a text that is no JSON is a code block", async () => {
    const detail = (extra: Record<string, unknown>) => () => answer(200, { event: { id: "e1", type: "orders:x" }, ...extra });
    const none = await (await newRig({ replace: { getAdminEvent: detail({}) } })).get("/admin/activity/events/e1");
    expect(none, 200, "The event has no payload.");
    expectNot(none, 'id="admin-payload-cut"');
    const cut = await (await newRig({ replace: { getAdminEvent: detail({ data: '{"a":', dataTruncated: true }) } })).get("/admin/activity/events/e1");
    expect(cut, 200, 'id="admin-payload-cut"', '{&#34;a&#34;:');
  });

  test("a job's attempt shows the status, the code, the duration and the response, cut or not; absent numbers are absent", async () => {
    const job = { id: "j1", code: "orders:x", status: "COMPLETED", targetUrl: "https://s.example/h" };
    const rig = await newRig({
      replace: {
        getAdminDispatchJob: () =>
          answer(200, {
            job,
            timeoutSeconds: 30,
            attempts: [
              { attemptNumber: 2, success: true, responseCode: 200, durationMillis: 41, responseBody: "ok", responseBodyTruncated: true },
              { attemptNumber: 3, success: false, errorType: "TIMEOUT", errorMessage: "slow" },
            ],
          }),
      },
    });
    const a = await rig.get("/admin/activity/jobs/j1");
    expect(a, 200, 'data-attempt="2"', "41 ms", "Succeeded", "Failed", "TIMEOUT slow", ">30<", 'id="admin-job-target"');
    assert.equal(a.body.split("<code").length > 1 || a.body.includes("ok"), true);
  });

  test("a record that is not found is a flash in the drawer and a 404 page", async () => {
    const rig = await newRig();
    const page = await rig.get("/admin/activity/events/nope");
    expect(page, 404);
    const patch = await rig.call({ target: "/admin/activity/jobs/nope", caller: everything, datastar: true });
    expect(patch, 200, "datastar-patch");
  });

  test("a failed list keeps the toolbar and shows the alert; a malformed answer is a failure", async () => {
    const rig = await newRig({ replace: { listAdminEvents: () => answer(200, "{not json") } });
    expect(await rig.get("/admin/activity"), 200, 'id="admin-failure"', 'id="admin-filters"');
    expectNot(await rig.get("/admin/activity"), 'id="admin-events"');
  });

  test("a viewer without the activity permission is refused and nothing is called", async () => {
    const rig = await newRig();
    const a = await rig.get("/admin/activity/events/e1", { permissions: [perm("roles", "view")] });
    expect(a, 403, "Not allowed.");
    assert.equal(rig.platform.count("GET /api/events/{id}"), 0);
  });

  test("hostile text is escaped", async () => {
    const evil = '<img src=x onerror="alert(1)">';
    const rig = await newRig({
      replace: {
        listAdminEvents: () => answer(200, { items: [{ id: evil, type: "orders:" + evil, subject: evil, clientId: evil, time: "x" }] }),
      },
    });
    const a = await rig.get("/admin/activity");
    expect(a, 200);
    expectNot(a, "<img src=x");
  });

  test("sinceParam reads Go's three layouts as UTC and nothing else", () => {
    assert.equal(sinceParam("2026-12-01T08:00"), "2026-12-01T08:00:00Z");
    assert.equal(sinceParam("2026-12-01T08:00:09"), "2026-12-01T08:00:09Z");
    assert.equal(sinceParam("2026-12-01T08:00:09.5"), "2026-12-01T08:00:09Z");
    assert.equal(sinceParam("2026-12-01T08:00:09+02:00"), "2026-12-01T06:00:09Z");
    assert.equal(sinceParam("2026-12-01T08:00:09Z"), "2026-12-01T08:00:09Z");
    for (const bad of ["", "yesterday", "2026-12-01", "2026-02-30T08:00", "2026-12-01T24:00", "2026-12-01T08:00Z", "2026-12-01T08:00:09+25:00", " 2026-12-01T08:00"]) {
      assert.equal(sinceParam(bad), "", JSON.stringify(bad));
    }
    // what Go's time.Parse answered for these (go/ui/fwui/adminui sinceParam, run 2026-12-18)
    const go: readonly (readonly [string, string])[] = [
      ["2026-12-01T08:00:30.123", "2026-12-01T08:00:30Z"],
      ["2026-12-01T08:00:30.5+02:00", "2026-12-01T06:00:30Z"],
      ["2026-12-01t08:00", ""],
      ["2026-12-01 08:00", ""],
      ["2026-12-01T08:00:60", ""],
      ["2026-12-01T8:00", "2026-12-01T08:00:00Z"],
      ["2026-12-01T08:00:30z", ""],
      ["2026-12-01T08:00:30.123456789Z", "2026-12-01T08:00:30Z"],
      ["2026-12-01T08:00:30,5Z", "2026-12-01T08:00:30Z"],
      ["2026-12-01T08:00:30-00:30", "2026-12-01T08:30:30Z"],
    ];
    for (const [input, want] of go) assert.equal(sinceParam(input), want, JSON.stringify(input));
    // known differences, quirks of Go's parser a datetime input never sends: Go takes a +24:00 offset and writes
    // year -1; this refuses both
  });

  test("upperWord is A-Z and underscore, not empty", () => {
    for (const ok of ["FAILED", "IN_PROGRESS", "_"]) assert.equal(upperWord(ok), true, ok);
    for (const bad of ["", "failed", "FAILED1", "A B", "FAILED\n"]) assert.equal(upperWord(bad), false, JSON.stringify(bad));
  });
});

test("pathEscape writes what Go's url.PathEscape writes", () => {
  // what Go answered (net/url PathEscape, run 2026-12-18)
  const go: readonly (readonly [string, string])[] = [
    ["", ""],
    ["!*'()", "%21%2A%27%28%29"],
    ["#frag", "%23frag"],
    ["$&+:=@-_.~", "$&+:=@-_.~"],
    ["100%", "100%25"],
    ["<x>\"'`", "%3Cx%3E%22%27%60"],
    ["a b/c?d;e,f", "a%20b%2Fc%3Fd%3Be%2Cf"],
    ["a+b=c&d", "a+b=c&d"],
    ["orders:clerk", "orders:clerk"],
    ["u2", "u2"],
    ["wfr_01TEST", "wfr_01TEST"],
    ["\u00fcn\u00efc\u00f6d\u00e9", "%C3%BCn%C3%AFc%C3%B6d%C3%A9"],
    ["\u{1F600}", "%F0%9F%98%80"],
  ];
  for (const [input, want] of go) assert.equal(pathEscape(input), want, JSON.stringify(input));
});
