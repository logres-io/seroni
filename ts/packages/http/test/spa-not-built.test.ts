import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TestClient, compileApp, createSpaFromMemory, route, json } from "../src/index.ts";

const noIndex = (): ReturnType<typeof createSpaFromMemory> => createSpaFromMemory({ "assets/app.js": "x" }, { prefix: "/" });
const api = [route({ method: "GET", path: "/api/x", handler: () => json(200, {}) })];

describe("a SPA whose build has no index.html", () => {
  it("is a start-up problem outside local and test", () => {
    for (const appEnv of [undefined, "prod", "staging"]) {
      const r = compileApp({ routes: api, spa: noIndex(), ...(appEnv !== undefined ? { appEnv } : {}) });
      assert.equal(r.ok, false, String(appEnv));
      if (!r.ok) assert.ok(r.error.problems[0]?.message.includes("no index.html"));
    }
  });

  it("is a WARN and a plain-text 404 in local and test", async () => {
    for (const appEnv of ["local", "test"]) {
      const warns: string[] = [];
      const logger = { debug() {}, info() {}, error() {}, with: () => logger, warn: (m: string) => void warns.push(m) } as never;
      const r = compileApp({ routes: api, spa: noIndex(), appEnv, logger });
      assert.equal(r.ok, true);
      if (!r.ok) return;
      assert.deepEqual(warns, ["SPA not built: run the web build; serving 404"]);
      const res = await new TestClient(r.value).send({ method: "GET", path: "/" });
      assert.equal(res.status, 404);
      assert.equal(res.headers.get("Content-Type"), "text/plain; charset=utf-8");
      assert.equal(res.headers.get("Cache-Control"), "no-store");
      assert.equal(await res.text(), "Frontend not built into this application. Run the web build (pnpm --dir web build) and rebuild.\n");
    }
  });
});
