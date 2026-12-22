import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { it } from "node:test";
import { memoryLogger } from "@seroni/core";

// A platform the addon has no binary for. Bun cannot load it at all, so nothing is pretended there.
if (!("Bun" in globalThis)) {
  nodeModule.registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "uWebSockets.js") throw new Error("no binary for this platform");
      return next(specifier, context);
    },
  });
}
const { uwsServer } = await import("../src/index.ts");

it("says so when uWebSockets.js cannot be loaded and node:http serves", async () => {
  const logger = memoryLogger();
  const res = await uwsServer().listen(async () => new Response("ok"), { port: 0, logger });
  assert.ok(res.ok);
  assert.equal(res.value.engine, "node:http");
  await res.value.close(0);
  assert.deepEqual(
    logger.records.map((r) => [r.level, r.msg]),
    [["warn", "http: uWebSockets.js could not be loaded; serving with node:http, which is slower"]],
  );
});
