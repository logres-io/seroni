import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";
import { RedisConnections, createRedisClient } from "../src/index.ts";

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

describe("@seroni/redis — wire protocol", () => {
  /** A server that answers each command with `reply(args)` and records what it got. */
  async function withServer(
    reply: (args: string[]) => string,
    run: (address: string, received: string[][]) => Promise<void>,
  ): Promise<void> {
    const received: string[][] = [];
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      let text = "";
      socket.on("data", (chunk) => {
        text += chunk.toString("utf8");
        for (;;) {
          const head = /^\*(\d+)\r\n/.exec(text);
          if (head === null) return;
          const lines = text.split("\r\n");
          const count = Number(head[1]);
          if (lines.length < 2 * count + 2) return;
          const args = Array.from({ length: count }, (_, i) => lines[2 * i + 2]!);
          text = lines.slice(2 * count + 1).join("\r\n");
          received.push(args);
          // A slow server: a second command has time to arrive during the handshake.
          setTimeout(() => socket.write(reply(args)), args[0] === "AUTH" ? 30 : 0);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    try {
      await run(`127.0.0.1:${addr.port}`, received);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("takes a lone word before the @ as the password and sends no command before SELECT", async () => {
    await withServer(
      () => "+OK\r\n",
      async (address, received) => {
        const client = createRedisClient({ url: `redis://s%40crit@${address}/3` });
        const first = client.command("GET", "a");
        await new Promise((r) => setTimeout(r, 15));
        await Promise.all([first, client.command("GET", "b")]);
        await client.close();
        assert.deepEqual(received, [["AUTH", "s@crit"], ["SELECT", "3"], ["GET", "a"], ["GET", "b"]]);
      },
    );
  });

  it("keeps the replies in step after an array that holds an error", async () => {
    await withServer(
      (args) => (args[0] === "EXEC" ? "*3\r\n:1\r\n-ERR broken\r\n$2\r\nxy\r\n" : "$1\r\nz\r\n"),
      async (address) => {
        const client = createRedisClient({ url: `redis://${address}` });
        const [exec, get] = await Promise.all([client.command("EXEC"), client.command("GET", "a")]);
        await client.close();
        assert.deepEqual(exec, { ok: false, error: { kind: "command", message: "ERR broken" } });
        assert.ok(get.ok);
        assert.equal(get.value, "z");
      },
    );
  });
});
