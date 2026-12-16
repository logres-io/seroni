import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";
import { RedisConnections } from "../src/index.ts";

describe("@seroni/redis — RedisConnections.connect()", () => {
  it("returns StartupError on malformed URL instead of throwing", async () => {
    const res = await RedisConnections.connect([
      { name: "main", options: { url: "not a valid url" } },
    ]);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.kind, "startup-error");
      assert.equal(res.error.problems.length, 1);
      assert.ok(res.error.problems[0]!.message.includes("main"));
    }
  });

  it("closes already-connected clients when a later instance has a malformed URL", async () => {
    let closedSockets = 0;
    let acceptedSockets = 0;
    const server = net.createServer((socket) => {
      acceptedSockets++;
      socket.on("data", (chunk) => {
        if (chunk.toString("utf8").includes("PING")) {
          socket.write("+PONG\r\n");
        }
      });
      socket.on("close", () => {
        closedSockets++;
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    try {
      const res = await RedisConnections.connect([
        { name: "good", options: { url: `redis://127.0.0.1:${addr.port}`, timeoutMs: 2000 } },
        { name: "bad", options: { url: "://broken-url" } },
      ]);
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.error.kind, "startup-error");
        assert.equal(res.error.problems.length, 1);
        assert.ok(res.error.problems[0]!.message.includes("bad"));
      }
      // Give the local loopback socket a moment to observe FIN
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(acceptedSockets, 1);
      assert.equal(closedSockets, 1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
