import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClientId, PrincipalId, createContext, ok, permission, type Context } from "@seroni/core";
import { Str } from "@seroni/schema";
import { TestClient, compileApp, group, resolvePlace, route } from "../src/index.ts";

const read = permission("items:item:read");
const manage = permission("items:item:manage");
const handler = () => new Response("");

describe("group", () => {
  const boxes = group({ prefix: "/api/boxes", tags: ["boxes"], auth: { context: true, permission: read }, module: "boxes" });
  const box = boxes.group({ prefix: "/{id}", params: { id: Str() }, tags: ["box", "boxes"] });

  it("takes its prefix and defaults, and nests", () => {
    assert.equal(box.prefix, "/api/boxes/{id}");
    assert.deepEqual(box.data.tags, ["boxes", "box"]);
    const r = route({ method: "GET", at: box.at("/open"), handler });
    assert.equal(r.path, "/api/boxes/{id}/open");
    assert.equal(r.module, "boxes");
    assert.deepEqual(r.auth, { context: true, permission: read });
  });

  it("keeps an operation's own permission and cannot lift operators-only", () => {
    const own = route({ method: "POST", at: box.at(""), auth: { context: true, permission: manage }, handler });
    assert.deepEqual(own.auth, { context: true, permission: manage });
    const ops = group({ prefix: "/o", auth: { context: true, operatorsOnly: true } });
    assert.equal(ops.data.operatorsOnly, true);
    assert.equal(ops.group({ prefix: "/x", auth: { context: true } }).data.operatorsOnly, true);
  });

  it("a write never takes the group's permission: one that states none is a start-up problem", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      const r = route({ method, at: box.at("/seal"), handler });
      assert.deepEqual(r.auth, { context: true });
      const app = compileApp({ routes: [r] });
      assert.match(app.ok ? "" : JSON.stringify(app.error), new RegExp(`${method} /api/boxes/\\{id\\}/seal is a write in a group with the permission items:item:read`));
    }
    const free = group({ prefix: "/f", auth: { context: true } });
    assert.equal(route({ method: "POST", at: free.at(""), handler }).problems, undefined);
  });

  it("serves a plain route of an operators-only group to platform operators alone", async () => {
    const ops = group({ prefix: "/ops", auth: { context: true, operatorsOnly: true } });
    const resolver = {
      resolve: async (req: Request, correlation: never) =>
        ok({
          ...createContext({
            client: ClientId.of("c1"),
            correlation,
            principal: { id: PrincipalId.of("p"), kind: "user", permissions: [manage] },
          }),
          tier: req.headers.get("x-tier") ?? "CLIENT",
        } as Context),
    };
    const app = compileApp({ routes: [route({ method: "GET", at: ops.at("/raw"), handler })], resolver });
    if (!app.ok) throw new Error(JSON.stringify(app.error));
    const client = new TestClient(app.value.handler);
    assert.equal((await client.send({ method: "GET", path: "/ops/raw" })).status, 403);
    assert.equal((await client.send({ method: "GET", path: "/ops/raw", headers: { "x-tier": "ANCHOR" } })).status, 200);
  });

  it("a nested group is unchanged when its parent is extended later", () => {
    const parent = group({ prefix: "/p" });
    const child = parent.group({ prefix: "/c" });
    parent.group({ prefix: "/later", auth: { context: true, permission: manage } });
    assert.equal(child.data.permission, undefined);
    assert.equal(route({ method: "GET", at: child.at(""), handler }).path, "/p/c");
    assert.throws(() => ((child.data as { prefix: string }).prefix = "x"));
  });

  it("applies the group's middleware outside the route's and its body limit", () => {
    const a = async (s: never, n: (s: never) => Promise<Response>) => n(s);
    const b = async (s: never, n: (s: never) => Promise<Response>) => n(s);
    const g = group({ prefix: "/m", middleware: [a], maxBodyBytes: 9 });
    const r = route({ method: "POST", at: g.at(""), middleware: [b], handler });
    assert.deepEqual(r.middleware, [a, b]);
    assert.equal(r.maxBodyBytes, 9);
  });

  it("mistakes are start-up problems and never throws", () => {
    const bad = group({ prefix: "api/bad/" });
    const r = route({ method: "GET", at: bad.at("x"), handler });
    assert.ok((r.problems ?? []).some((p) => p.includes("must start with /")));
    const res = resolvePlace(group({ prefix: "/a/{b}/:c" }).at(""));
    assert.deepEqual(res.undeclared, ["b", "c"]);
    const app = compileApp({ routes: [r, route({ method: "GET", at: group({ prefix: "/q/{z}" }).at(""), handler })] });
    assert.equal(app.ok, false);
    const text = app.ok ? "" : JSON.stringify(app.error);
    assert.match(text, /must start with/);
    assert.match(text, /\{z\} in the prefix/);
  });

  it("the zero group is a root with no defaults", () => {
    const r = route({ method: "GET", at: group().at("/api/root"), handler });
    assert.equal(r.path, "/api/root");
    assert.equal(r.auth, "public");
  });

  it("route() with a path is unchanged", () => {
    const r = route({ method: "GET", path: "/plain", handler });
    assert.equal(r.path, "/plain");
    assert.equal(r.problems, undefined);
  });
});
