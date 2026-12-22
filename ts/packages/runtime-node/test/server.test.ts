import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { nodeServer, tryLoadUws, uwsServer } from "../src/index.ts";
import { serverSuite } from "./server-suite.ts";

serverSuite("nodeServer", nodeServer, { refusesUnknownMethods: true });

// The addon is for Node only; a platform it has no binary for uses node:http, which the suite above covers.
// In CI that would hide a broken addon, so there the suite runs, and fails on the engine it finds.
const uws = !("Bun" in globalThis) && (process.env["CI"] === "true" || (await tryLoadUws()) !== undefined);
serverSuite("uwsServer", uwsServer, { skip: !uws, idleClosesLast: true, refusesAbsoluteTargets: true, dropsPipelinedRequests: true, keepsConnectionAfterStream: true });

describe("uwsServer", { skip: !uws }, () => {
  it("is the engine it says it is", async () => {
    const res = await uwsServer().listen(async () => new Response("ok"), { port: 0 });
    assert.ok(res.ok);
    assert.equal(res.value.engine, "uWebSockets.js");
    await res.value.close(0);
  });
});
