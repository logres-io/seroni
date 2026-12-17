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
        const client = createRedisClient({ url: `redis://s%40crit@${address}/3`, poolMax: 1 });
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
        // One connection, so the second command would read what the first left behind.
        const client = createRedisClient({ url: `redis://${address}`, poolMax: 1 });
        const [exec, get] = await Promise.all([client.command("EXEC"), client.command("GET", "a")]);
        await client.close();
        assert.deepEqual(exec, { ok: false, error: { kind: "command", message: "ERR broken" } });
        assert.ok(get.ok);
        assert.equal(get.value, "z");
      },
    );
  });
});

describe("@seroni/redis — pool", () => {
  interface Seen {
    connections: number;
    peak: number;
    drop(): void;
  }

  /** A server that answers each command with its first argument after `delayMs`; -1 is never. */
  async function slowServer(
    delayMs: (connection: number) => number,
    run: (url: string, seen: Seen) => Promise<void>,
  ): Promise<void> {
    const sockets: net.Socket[] = [];
    let busy = 0;
    const seen: Seen = {
      connections: 0,
      peak: 0,
      drop() {
        for (const s of sockets) s.destroy();
      },
    };
    const server = net.createServer((socket) => {
      const delay = delayMs(seen.connections++);
      sockets.push(socket);
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        // A connection carries one command at a time, so a chunk is one command.
        const arg = chunk.toString("utf8").split("\r\n")[4] ?? "";
        busy++;
        seen.peak = Math.max(seen.peak, busy);
        if (delay < 0) return;
        setTimeout(() => {
          busy--;
          if (!socket.destroyed) socket.write(`$${arg.length}\r\n${arg}\r\n`);
        }, delay);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    try {
      await run(`redis://127.0.0.1:${addr.port}`, seen);
    } finally {
      seen.drop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("uses up to poolMax connections at the same time, never more, and keeps them", async () => {
    await slowServer(
      () => 20,
      async (url, seen) => {
        const client = createRedisClient({ url, poolMax: 3 });
        const got = await Promise.all(Array.from({ length: 12 }, (_, i) => client.get(`k${i}`)));
        assert.deepEqual(got, Array.from({ length: 12 }, (_, i) => ({ ok: true, value: `k${i}` })));
        await client.get("a");
        await client.get("b");
        assert.equal(seen.connections, 3);
        assert.equal(seen.peak, 3);
        await client.close();
      },
    );
  });

  it("fails the running and the waiting commands when it is closed", async () => {
    await slowServer(
      () => -1,
      async (url) => {
        const client = createRedisClient({ url, poolMax: 1, timeoutMs: 30_000 });
        const held = client.get("a");
        const waiting = client.get("b");
        await new Promise((r) => setTimeout(r, 20));
        await client.close();
        for (const res of [await held, await waiting, await client.get("c")]) {
          assert.equal(!res.ok && res.error.kind, "connection");
        }
      },
    );
  });

  it("gives a waiting command a new connection after a timeout ended the only one", async () => {
    await slowServer(
      (connection) => (connection === 0 ? -1 : 0),
      async (url, seen) => {
        const client = createRedisClient({ url, poolMax: 1, timeoutMs: 60 });
        const [first, second] = await Promise.all([client.get("a"), client.get("b")]);
        await client.close();
        assert.equal(!first.ok && first.error.kind, "timeout");
        assert.deepEqual(second, { ok: true, value: "b" });
        assert.equal(seen.connections, 2);
      },
    );
  });

  it("replaces the connections that the server ended", async () => {
    await slowServer(
      () => 1,
      async (url, seen) => {
        const client = createRedisClient({ url, poolMax: 2 });
        await Promise.all([client.get("a"), client.get("b")]);
        seen.drop();
        await new Promise((r) => setTimeout(r, 30));
        const got = await Promise.all([client.get("c"), client.get("d"), client.get("e")]);
        assert.ok(got.every((r) => r.ok));
        assert.equal(seen.connections, 4);
        await client.close();
      },
    );
  });
});
