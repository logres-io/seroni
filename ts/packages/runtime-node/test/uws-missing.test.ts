import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { describe, it } from "node:test";

// A platform the addon has no binary for. Bun cannot load it at all, so nothing is pretended there.
if (!("Bun" in globalThis)) {
  nodeModule.registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "uWebSockets.js") throw new Error("no binary for this platform");
      return next(specifier, context);
    },
  });
}
const { nodeServer, uwsServer } = await import("../src/index.ts");
const app = async (): Promise<Response> => new Response("ok");

describe("without uWebSockets.js", () => {
  it("does not start, and says why and what to do", async () => {
    const res = await uwsServer().listen(app, { port: 0 });
    assert.ok(!res.ok);
    const message = res.error.problems.map((p) => p.message).join("\n");
    assert.match(message, /uWebSockets\.js could not be loaded on Node /);
    assert.match(message, /preferNodeHttp: true/);
    // npm 12 needs the exact version, so the message names the one this package depends on
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { optionalDependencies: Record<string, string> };
    assert.ok(message.includes(`"uWebSockets.js": "${pkg.optionalDependencies["uWebSockets.js"]}"`), message);
    if (!("Bun" in globalThis)) assert.match(message, /no binary for this platform/);
  });

  it("serves with node:http when the application chooses it", async () => {
    const res = await nodeServer().listen(app, { port: 0 });
    assert.ok(res.ok);
    assert.equal(res.value.engine, "node:http");
    await res.value.close(0);
  });

  it("serves with node:http in a program compiled by Perry", async () => {
    Object.defineProperty(process.versions, "perry", { value: "0.5", configurable: true });
    try {
      const server = uwsServer();
      const res = await server.listen(app, { port: 0 });
      assert.ok(res.ok, JSON.stringify(res));
      assert.equal(res.value.engine, "node:http");
      assert.equal(server.engine, "node:http");
      await res.value.close(0);
    } finally {
      delete (process.versions as Record<string, string | undefined>)["perry"];
    }
  });
});
