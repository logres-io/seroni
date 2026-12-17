import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TestClient, compileApp, createSpaFromMemory, json, route } from "@seroni/http";

const files = { "index.html": "<!doctype html><title>x</title>", "assets/app.js": "1", "favicon.ico": "x" };
const ok = (path: string, method: "GET" | "POST" = "GET") =>
  route({ method, path, handler: () => json(200, { path }) });

function problems(routes: ReturnType<typeof ok>[], spaOpts: Parameters<typeof createSpaFromMemory>[1] = {}): string[] {
  const res = compileApp({ routes, spa: createSpaFromMemory(files, spaOpts) });
  return res.ok ? [] : res.error.problems.map((p) => p.message);
}

describe("@seroni/http SPA mount rules (contract section 2 and 5)", () => {
  it("a route elsewhere does not reserve the same segment under the SPA prefix", async () => {
    const res = compileApp({ routes: [ok("/orders/{id}")], spa: createSpaFromMemory(files, { prefix: "/app" }) });
    assert.ok(res.ok, JSON.stringify(res));
    const client = new TestClient(res.value);
    const page = await client.send({ method: "GET", path: "/app/orders/42" });
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    assert.equal((await client.send({ method: "GET", path: "/app/orders" })).status, 200);
    // the route itself is untouched
    assert.equal((await client.send({ method: "GET", path: "/orders/42" })).status, 200);
  });

  it("a route under the prefix still makes its segment an API prefix", async () => {
    const res = compileApp({ routes: [ok("/app/orders/{id}")], spa: createSpaFromMemory(files, { prefix: "/app" }) });
    assert.ok(res.ok);
    const client = new TestClient(res.value);
    const miss = await client.send({ method: "GET", path: "/app/orders" });
    assert.equal(miss.status, 404);
    assert.equal(((await miss.json()) as { error?: string }).error ?? "NOT_FOUND", "NOT_FOUND");
  });

  it("refuses a route that shadows index.html, for any method and with a trailing slash", () => {
    assert.match(problems([ok("/")]).join("\n"), /shadows the SPA's index\.html at \//);
    assert.match(problems([ok("/", "POST")]).join("\n"), /shadows/);
    assert.match(problems([ok("/app")], { prefix: "/app" }).join("\n"), /shadows the SPA's index\.html at \/app/);
    assert.match(problems([ok("/app/")], { prefix: "/app" }).join("\n"), /shadows/);
  });

  it("refuses a parameter as the first segment under the SPA prefix", () => {
    assert.match(problems([ok("/:tenant/x")]).join("\n"), /parameter as its first segment under the SPA's prefix \//);
    assert.match(problems([ok("/{tenant}/x")]).join("\n"), /parameter as its first segment/);
    assert.match(problems([ok("/app/{tenant}/x")], { prefix: "/app" }).join("\n"), /parameter as its first segment/);
    // a parameter in the prefix position still reaches the SPA: the segment after it is the one that counts
    assert.deepEqual(problems([ok("/{any}/x")], { prefix: "/app" }), []);
    assert.match(problems([ok("/{any}/{id}")], { prefix: "/app" }).join("\n"), /parameter as its first segment/);
    // a different literal first segment cannot reach the SPA
    assert.deepEqual(problems([ok("/other/{tenant}/x")], { prefix: "/app" }), []);
  });

  it("refuses an API prefix that is the first segment of an indexed file", () => {
    const p = problems([ok("/assets/x")]).join("\n");
    assert.match(p, /API prefix 'assets' \(route GET \/assets\/x \(module/);
    assert.match(problems([ok("/favicon.ico/x")]).join("\n"), /API prefix 'favicon\.ico'/);
    assert.match(problems([], { apiPrefixes: ["assets"] }).join("\n"), /API prefix 'assets' \(SpaOptions\.apiPrefixes\)/);
  });

  it("reports every problem at once, and malformed prefixes, API prefixes and assets directory", () => {
    const all = problems([ok("/"), ok("/:t/x"), ok("/assets/x")]);
    assert.equal(all.length, 3, all.join("\n"));
    const bad = problems([], { prefix: "/a b", apiPrefixes: [".hidden", "x/y"], assetsDirectory: "" });
    assert.equal(bad.length, 4, bad.join("\n"));
    assert.match(problems([], { prefix: "app" }).join("\n"), /starts with '\/'/);
  });
});
