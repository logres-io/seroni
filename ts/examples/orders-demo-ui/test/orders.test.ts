import assert from "node:assert/strict";
import { test } from "node:test";
import { OPEN_ORDER } from "../src/index.ts";
import { FORM, XSS, attrOf, contains, count, dialogFromStream, first, lacks, listAll, newRig, sel, text, textOf } from "./rig.ts";

// The behaviour of the Go orders-demo-templ's pages (internal/orders/ui_test.go), through the real route table.

test("the list is a full page with toolbar, table and pager", async () => {
  const g = await newRig();
  const r = await g.get("/orders");
  assert.equal(r.status, 200);
  const d = r.doc();
  assert.equal(text(d, "title"), "Orders - Orders demo");
  assert.equal(text(d, "h1.fc-page-title"), "Orders");
  count(d, "form#orders-list input[type=search][name=q]", 1);
  count(d, "tbody#orders-rows tr", 10);
  contains("sorted column", text(d, "th[aria-sort=descending]"), "Placed");
  assert.equal(text(d, "nav.fc-paginator .fc-page-report"), "Showing 1 to 10 of 23 orders");
  count(d, "aside#fc-sidebar", 1);
  count(d, "dialog#new-order", 1);
  count(d, "dialog#cancel-order", 1);
  count(d, "aside#order-drawer[role=complementary]", 1);
});

test("search, status, sort and paging come from the query and survive in every link", async () => {
  const g = await newRig();
  const d = (await g.get("/orders?q=a&status=PAID&sort=total&dir=asc&rows=5")).doc();
  const names = sel(d, "tbody#orders-rows tr td:first-child a");
  assert.ok(names.length > 0, "no rows");
  for (const a of names) contains("customer", textOf(a).toLowerCase(), "a");
  for (const c of sel(d, "tbody#orders-rows tr td:nth-child(2)")) assert.equal(textOf(c), "Paid");
  contains("sorted column", text(d, "th[aria-sort=ascending]"), "Total");
  assert.equal(attrOf(first(d, "select#filter-status option[selected]"), "value"), "PAID");
  assert.equal(attrOf(first(d, "input[name=q]"), "value"), "a");
  const sortLink = attrOf(first(d, "th a"), "href");
  contains("sort link", sortLink, "q=a", "status=PAID", "rows=5");
  contains("clear", text(d, "a.fc-btn-text"), "Clear All");

  const page2 = (await g.get("/orders?rows=5&page=2")).doc();
  assert.equal(text(page2, "nav.fc-paginator [aria-current=page]"), "2");
  count(page2, "tbody#orders-rows tr", 5);
  assert.equal(text((await g.get("/orders?page=999&rows=5")).doc(), "nav.fc-paginator [aria-current=page]"), "5");
});

test("an empty result shows the empty state inside the table", async () => {
  const d = (await (await newRig()).get("/orders?q=nobody-at-all")).doc();
  contains("empty state", text(d, "tbody#orders-rows .fc-empty"), "No orders match.");
  assert.equal(attrOf(first(d, "tbody#orders-rows .fc-empty a"), "href"), "/orders");
});

test("unknown query values fall back to defaults and never break the page", async () => {
  const r = await (await newRig()).get("/orders?sort=%27%3B+DROP&dir=x&status=%3Cb%3E&rows=7&page=abc");
  assert.equal(r.status, 200);
  count(r.doc(), "tbody#orders-rows tr", 10);
});

test("the drawer is loaded by the server as a patch and as a full page without Datastar", async () => {
  const g = await newRig();
  const sse = (await g.datastarGet("/orders/ord-0001")).body;
  contains("drawer stream", sse, "event: datastar-patch-signals", "selOrder", "ord-0001", "data: selector #order-drawer", "data: mode inner", "fc-drawer-title", "Ada Lovelace");

  const full = await g.get("/orders/ord-0001");
  assert.equal(text(full.doc(), "h1.fc-page-title"), "Ada Lovelace");
  assert.equal(text(full.doc(), "nav[aria-label=breadcrumb] [aria-current=page]"), "ord-0001");

  assert.equal((await g.get("/orders/ord-9999")).status, 404);
  contains("missing record stream", (await g.datastarGet("/orders/ord-9999")).body, "fc-flash-error");
});

test("a validation failure answers with the form and its errors, not an error status", async () => {
  const g = await newRig();
  const r = await g.post("/orders", { customer: "A", amount: "-3", status: "PENDING" }, true);
  assert.equal(r.status, 200, r.body);
  // the kit writes the dialog's attributes in its own order, so the dialog is found in the patch, not as text
  contains("stream", r.body, "data: elements <dialog ");
  const d = dialogFromStream(r.body);
  count(d, "dialog#new-order", 1);
  count(d, "#new-order-customer[aria-invalid=true][aria-describedby=new-order-customer-err]", 1);
  contains("customer error", text(d, "#new-order-customer-err[role=alert]"), "at least 2");
  contains("amount error", text(d, "#new-order-amount-err"), "greater than zero");
  count(d, "dialog#new-order[open]", 1);
  assert.equal(attrOf(first(d, "#new-order-customer"), "value"), "A");
  assert.equal(g.store.list({ sort: "created", descending: true, page: 1, rows: 100 }).total, 23);
});

test("a native post with errors renders the page again with status 422", async () => {
  const r = await (await newRig()).post("/orders", { customer: "", amount: "x", status: "PENDING" }, false);
  assert.equal(r.status, 422);
  const d = r.doc();
  count(d, "dialog#new-order[open]", 1);
  assert.notEqual(text(d, "#new-order-customer-err"), "", "no customer error");
  assert.equal(text(d, "h1.fc-page-title"), "Orders");
});

test("a create through Datastar replaces the dialog, reloads the list and flashes", async () => {
  const g = await newRig();
  const sse = (await g.post("/orders", { customer: "Linus Torvalds", amount: "1234.50", status: "PAID" }, true)).body;
  assert.equal(listAll(g.store, "linus").total, 1);
  contains("stream", sse, 'data: elements <div id="orders-region">', "Linus Torvalds", "1,234.50");
  // the dialog is replaced (leaves the top layer), never morphed
  contains("dialog replace", sse, "data: selector #new-order", "data: mode replace");
  contains("flash", sse, "data: selector #flash-stack", "Order created.");
  contains("focus", sse, "document.getElementById(&#39;new-order-open&#39;)?.focus()");
});

test("a native create redirects and the flash travels as a fixed key", async () => {
  const g = await newRig();
  const r = await g.post("/orders", { customer: "Linus Torvalds", amount: "10", status: "PENDING" }, false);
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/orders?flash=created");
  assert.equal(text((await g.get("/orders?flash=created")).doc(), "#flash-stack > .fc-flash .fc-flash-summary"), "Order created.");
  // text from a request is never a flash: an unknown key shows nothing
  count((await g.get(`/orders?flash=${encodeURIComponent(XSS)}`)).doc(), "#flash-stack > .fc-flash", 0);
});

test("cancel asks for confirmation and patches the row only when allowed", async () => {
  const g = await newRig();
  const list = (await g.get("/orders")).doc();
  count(list, "#row-ord-0001-act-menu [data-action$='/orders/ord-0001/cancel']", 1);
  const ok = await g.post("/orders/ord-0001/cancel", {}, true);
  contains("cancel stream", ok.body, 'data: elements <tr id="row-ord-0001"', "Cancelled", "Order cancelled.");
  assert.equal(g.store.find("ord-0001")?.status, "CANCELLED");
  const again = (await g.post("/orders/ord-0001/cancel", {}, true)).body;
  contains("second cancel", again, "fc-flash-error");
  lacks("second cancel", again, "<tr");
  assert.equal((await g.post("/orders/ord-0002/cancel", {}, false)).headers.get("location"), "/orders?flash=cancelled");
  assert.equal((await g.post("/orders/ord-0001/cancel", {}, false)).headers.get("location"), "/orders?flash=not-cancellable");
});

test("a cross-site post is refused", async () => {
  const g = await newRig();
  const body = new URLSearchParams({ customer: "Mallory", amount: "5", status: "PAID" }).toString();
  assert.equal((await g.send("POST", "/orders", body, { ...FORM, "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await g.send("POST", "/orders", body, { ...FORM, Origin: "https://evil.example" })).status, 403);
  assert.equal(listAll(g.store, "mallory").total, 0);
  assert.equal((await g.send("POST", "/orders", body, { ...FORM, "Sec-Fetch-Site": "same-origin" })).status, 303);
  // the demo's own origin passes; a request with neither header passes too, as in the Go and Java demos
  assert.equal((await g.send("POST", "/orders", body, { ...FORM, Origin: "http://127.0.0.1:4711" })).status, 303);
});

test("a customer name from the user is escaped in the list, the drawer and the stream", async () => {
  const g = await newRig();
  const o = g.store.add(XSS, "PENDING", 500, new Date("2026-10-16T12:00:00Z"));
  const list = (await g.get("/orders?q=script")).doc();
  count(list, "tbody#orders-rows script, tbody#orders-rows img", 0);
  assert.equal(text(list, "tbody#orders-rows td:first-child a"), XSS);
  for (const n of sel(list, "[data-action]")) assert.ok(attrOf(n, "data-action").startsWith("/orders/ord-"), `data-action ${attrOf(n, "data-action")}`);
  const drawer = (await g.datastarGet(`/orders/${o.id}`)).body;
  lacks("drawer", drawer, "<script>", "<img src=x");
  assert.equal(text((await g.get(`/orders/${o.id}`)).doc(), "h1"), XSS);
  const created = (await g.post("/orders", { customer: `${XSS} Inc`, amount: "9", status: "PAID" }, true)).body;
  lacks("created stream", created, "<script>", "<img src=x");
  const failed = (await g.post("/orders", { customer: XSS, amount: "0", status: "PAID" }, false)).doc();
  count(failed, "script:not([src]), img", 0);
  assert.equal(attrOf(first(failed, "#new-order-customer"), "value"), XSS);
});

test("the row links use a plain href with the id in a data attribute, not in the expression", async () => {
  const d = (await (await newRig()).get("/orders")).doc();
  const link = first(d, "tbody#orders-rows td:first-child a");
  assert.equal(attrOf(link, "href"), "/orders/ord-0001");
  assert.equal(attrOf(link, "data-id"), "ord-0001");
  const click = attrOf(link, "data-on:click__prevent");
  assert.equal(click, OPEN_ORDER);
  lacks("click handler", click, "ord-0001");
});
