import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";
import { bunServer } from "../src/index.ts";
import { serverSuite } from "../../runtime-node/test/server-suite.ts";

// Bun.serve exists only on Bun; on Node the whole suite reports as skipped.
const skip = !("Bun" in globalThis);
serverSuite("bunServer", () => bunServer(), { skip, refusesBadTargets: true, streamsChunked: true, refusesMaxConnections: true, dropsPipelinedRequests: true });

describe("bunServer idle timeout", { skip }, () => {
  it("cuts an idle connection, not a slow handler nor a silent event stream", { timeout: 10_000 }, async () => {
    const stream = (): Response =>
      new Response(
        new ReadableStream({
          start: (c) => c.enqueue(new TextEncoder().encode("data: 1\n\n")),
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const res = await bunServer({ idleTimeoutSeconds: 1 }).listen(
      async (req) => {
        const path = new URL(req.url).pathname;
        if (path === "/live") return stream();
        if (path === "/slow") await idleCut;
        return new Response("ok");
      },
      { port: 0 },
    );
    assert.ok(res.ok);
    const open = (path: string): { readonly closed: Promise<void>; readonly state: { text: string; closed: boolean } } => {
      const state = { text: "", closed: false };
      const sock = net.connect(res.value.port, "127.0.0.1", () => sock.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`));
      sock.on("data", (d) => (state.text += d.toString()));
      const closed = new Promise<void>((r) =>
        sock.once("close", () => {
          state.closed = true;
          r();
        }),
      );
      return { closed, state };
    };
    const live = open("/live");
    let cut: () => void = () => {};
    const idleCut = new Promise<void>((r) => (cut = r));
    const slow = open("/slow");
    const idle = open("/");
    // Bun looks every four seconds, at all connections at once
    await idle.closed;
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual([live.state.closed, slow.state.closed], [false, false]);
    cut();
    while (!slow.state.text.endsWith("ok") && !slow.state.closed) await new Promise((r) => setTimeout(r, 5));
    assert.match(slow.state.text, /^HTTP\/1\.1 200 OK/);
    await res.value.close(20);
  });
});
