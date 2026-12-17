import assert from "node:assert/strict";
import { test } from "node:test";
import { compileApp } from "@seroni/http";
import { pushOf, streamingNodeServer } from "../src/index.ts";
import { RULES, bearerAuth, ctxOf, makeRig, must } from "./helpers.ts";

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

async function adapter() {
  if (isBun) {
    const mod = await import("@seroni/runtime-bun");
    return mod.bunServer();
  }
  return streamingNodeServer();
}

/** Reads SSE frames from a fetch response body. */
class Frames {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #buf = "";
  constructor(res: Response) {
    this.#reader = (res.body as ReadableStream<Uint8Array>).getReader();
  }
  async next(): Promise<string | undefined> {
    for (;;) {
      const i = this.#buf.indexOf("\n\n");
      if (i >= 0) {
        const f = this.#buf.slice(0, i + 2);
        this.#buf = this.#buf.slice(i + 2);
        return f;
      }
      const { done, value } = await this.#reader.read();
      if (done) return undefined;
      this.#buf += new TextDecoder().decode(value, { stream: true });
    }
  }
}

test(`end to end over a real HTTP server (${isBun ? "Bun.serve" : "node:http streaming"}): connect, receive, drop, reconnect with the last id; nothing lost or twice`, async () => {
  const rig = await makeRig({ rules: RULES, authenticator: bearerAuth });
  const compiled = compileApp({ routes: rig.pushes.routes(), clock: rig.clock });
  assert.ok(compiled.ok);
  const listening = await (await adapter()).listen(compiled.value.handler, { host: "127.0.0.1", port: 0 });
  assert.ok(listening.ok, JSON.stringify(listening));
  const base = listening.value.url;
  const cx = ctxOf("acme", "prn_1");
  const ended: string[] = [];
  let endedResolve: () => void = () => {};
  rig.pushes.onStreamEnded((reason) => {
    ended.push(reason);
    endedResolve();
  });
  try {
    const subscribe = async (): Promise<string> => {
      const res = await fetch(`${base}/push/subscriptions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer acme:prn_1" },
        body: JSON.stringify({ topics: ["fulfil:order:1"] }),
      });
      assert.equal(res.status, 200);
      return ((await res.json()) as { streamToken: string }).streamToken;
    };

    const token = await subscribe();
    const abort1 = new AbortController();
    const res1 = await fetch(`${base}/push/stream?st=${token}`, { signal: abort1.signal });
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get("content-type"), "text/event-stream");
    const s1 = new Frames(res1);
    assert.equal(await s1.next(), "retry: 3000\n\n");
    assert.match((await s1.next()) as string, /^event: subscribed\n/);
    for (let i = 1; i <= 3; i++) rig.pushes.publishMemory(cx, must(pushOf("fulfil:order:1", "order.updated", { v: i })));
    await rig.pushes.catchUp();
    const seen: number[] = [];
    for (let i = 0; i < 3; i++) seen.push(Number(/^id: (\d+)/.exec((await s1.next()) as string)?.[1]));
    assert.deepEqual(seen, [1, 2, 3]);

    // the client drops; the server notices and ends the stream
    const dropped = new Promise<void>((resolve) => {
      endedResolve = resolve;
    });
    abort1.abort();
    await dropped;
    assert.deepEqual(ended, ["client"]);
    assert.equal(rig.pushes.openStreams, 0);

    // pushes while it was away
    for (let i = 4; i <= 6; i++) rig.pushes.publishMemory(cx, must(pushOf("fulfil:order:1", "order.updated", { v: i })));
    await rig.pushes.catchUp();

    // reconnect with the last id seen
    const res2 = await fetch(`${base}/push/stream?st=${await subscribe()}`, { headers: { "Last-Event-ID": "3" } });
    const s2 = new Frames(res2);
    await s2.next();
    await s2.next();
    rig.pushes.publishMemory(cx, must(pushOf("fulfil:order:1", "order.updated", { v: 7 })));
    await rig.pushes.catchUp();
    const again: number[] = [];
    for (let i = 0; i < 4; i++) again.push(Number(/^id: (\d+)/.exec((await s2.next()) as string)?.[1]));
    assert.deepEqual(again, [4, 5, 6, 7]);

    // the drain ends the open stream and refuses the next
    rig.pushes.drain();
    assert.equal(await s2.next(), undefined);
    const refused = await fetch(`${base}/push/subscriptions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer acme:prn_1" },
      body: JSON.stringify({ topics: ["fulfil:order:1"] }),
    });
    assert.equal(refused.status, 503);
  } finally {
    await listening.value.close();
    await rig.stop();
  }
});
