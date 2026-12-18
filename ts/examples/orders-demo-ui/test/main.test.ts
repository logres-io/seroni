import assert from "node:assert/strict";
import { test } from "node:test";
import { parseServe } from "../src/index.ts";
import { contains, count, newRig, sel, text, textOf } from "./rig.ts";

// Go's main_test.go: the command line and the admin pages that are mounted.

test("parseServe needs an explicit port and refuses the development ports", () => {
  const cases: readonly { readonly args: readonly string[]; readonly port: number; readonly ok: boolean }[] = [
    { args: ["serve", "--port", "4711"], port: 4711, ok: true },
    { args: ["serve", "--port=4711"], port: 4711, ok: true },
    { args: ["serve"], port: 0, ok: false },
    { args: [], port: 0, ok: false },
    { args: ["serve", "--port", "x"], port: 0, ok: false },
    { args: ["serve", "--port", "0"], port: 0, ok: false },
    { args: ["serve", "--port", "8080"], port: 0, ok: false },
    { args: ["serve", "--port", "15432"], port: 0, ok: false },
    { args: ["run", "--port", "4711"], port: 0, ok: false },
  ];
  for (const c of cases) {
    const got = parseServe(c.args);
    assert.equal(got.ok, c.ok, `parseServe(${JSON.stringify(c.args)})`);
    assert.equal(got.ok ? got.port : 0, c.port, `parseServe(${JSON.stringify(c.args)})`);
  }
  const refused = parseServe(["serve", "--port", "8080"]);
  assert.ok(!refused.ok && refused.error.startsWith("port 8080 is refused: it belongs to a running fcdev\n"));
  const bad = parseServe(["serve", "--port", "x"]);
  assert.ok(!bad.ok && bad.error.startsWith('--port "x" is not a port number\n'));
});

// The admin pages are mounted: the index goes to the first section, about and configuration render in the admin
// shell, and the demo's own section is listed beside them.
test("the admin pages are mounted", async () => {
  const g = await newRig();
  const index = await g.get("/admin");
  assert.equal(index.status, 303);
  assert.equal(index.headers.get("location"), "/admin/about");
  const pages: Readonly<Record<string, string>> = {
    "/admin/about": 'id="admin-about"',
    "/admin/config": "app.health.timeout",
    "/admin/orders": 'id="orders-admin-counts"',
  };
  for (const [target, want] of Object.entries(pages)) {
    const r = await g.get(target);
    assert.equal(r.status, 200, `GET ${target}: ${r.body}`);
    contains(`GET ${target}`, r.body, want, 'href="/admin/orders"', 'href="/orders"');
  }
  const orders = await g.get("/orders");
  assert.equal(orders.status, 200);
  contains("the orders page", orders.body, 'href="/admin"');
});

test("the orders section counts the orders by status", async () => {
  const g = await newRig();
  const d = (await g.get("/admin/orders")).doc();
  count(d, "ul#orders-admin-counts li", 4);
  assert.equal(text(d, "ul#orders-admin-counts li:first-child"), "PENDING: 7");
  const counts = (doc: typeof d): string[] => sel(doc, "ul#orders-admin-counts li").map((li) => textOf(li));
  assert.deepEqual(counts(d), ["PENDING: 7", "PAID: 8", "SHIPPED: 4", "CANCELLED: 4"]);
  g.store.cancel("ord-0001");
  assert.deepEqual(counts((await g.get("/admin/orders")).doc()), ["PENDING: 6", "PAID: 8", "SHIPPED: 4", "CANCELLED: 5"]);
});
