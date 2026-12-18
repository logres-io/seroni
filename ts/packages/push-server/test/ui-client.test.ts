import assert from "node:assert/strict";
import { test } from "node:test";
import { readConformanceJson } from "@seroni/testing";
// the browser client of ui/packages/push (@seroni/push), imported from source
import { PushCore, type PushMessage } from "../../../../ui/packages/push/src/core.ts";
import { ctxOf, makePushes } from "./helpers.ts";

// The gateway owns the streams (push contract section 18). The browser client is tested against a
// small fake of it that writes the frames of conformance/push/wire.json.

const frames = {
  streamStart: (): string => "retry: 3000\n\n",
  heartbeat: (): string => ": ping\n\n",
  push: (i: { id: number; type: string; topic: string; data: string }): string =>
    `id: ${i.id}\nevent: ${i.type}\ndata: {"topic":${JSON.stringify(i.topic)},"data":${i.data}}\n\n`,
  subscribed: (i: { granted: readonly string[]; latest: number }): string =>
    `event: subscribed\ndata: ${JSON.stringify({ granted: i.granted, latest: i.latest })}\n\n`,
  reset: (i: { reason: string; latest: number }): string =>
    `id: ${i.latest}\nevent: reset\ndata: ${JSON.stringify({ reason: i.reason, latest: i.latest })}\n\n`,
  authExpired: (): string => "event: auth-expired\ndata: {}\n\n",
};

interface WireVec {
  streamStart: { bytes: string };
  heartbeat: { bytes: string };
  events: { name: string; input: Record<string, unknown>; bytes: string }[];
}

test("the fake gateway writes every frame of conformance/push/wire.json byte for byte", () => {
  const w = readConformanceJson<WireVec>("push/wire.json");
  assert.equal(frames.streamStart(), w.streamStart.bytes);
  assert.equal(frames.heartbeat(), w.heartbeat.bytes);
  for (const e of w.events) {
    const i = e.input as never;
    const written = e.name.startsWith("push")
      ? frames.push(i)
      : e.name.startsWith("subscribed")
        ? frames.subscribed(i)
        : e.name.startsWith("reset")
          ? frames.reset(i)
          : frames.authExpired();
    assert.equal(written, e.bytes, e.name);
  }
});

interface Entry {
  readonly id: number;
  readonly topic: string;
  readonly type: string;
  readonly data: string;
}

interface OpenStream {
  readonly topics: readonly string[];
  readonly principal: string;
  write(text: string): void;
  close(): void;
}

/** A fake of the Logres push gateway: subscribe, listen with resume, live pushes, auth-expired. */
class FakeGateway {
  readonly log: Entry[] = [];
  readonly subscribes: { principal: string; topics: string[]; tickets: string[] }[] = [];
  readonly lastEventIds: string[] = [];
  readonly #tokens = new Map<string, { principal: string; topics: string[] }>();
  readonly #open = new Set<OpenStream>();

  fetchAs(principal: string): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/push/subscriptions" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { topics: string[]; tickets: string[] };
        this.subscribes.push({ principal, ...body });
        const token = `st-${this.#tokens.size + 1}`;
        this.#tokens.set(token, { principal, topics: body.topics });
        return Response.json({ streamToken: token, expiresAt: "2026-12-18T12:05:00Z", granted: body.topics, denied: [] });
      }
      if (url.pathname === "/api/push/stream") {
        const sub = this.#tokens.get(url.searchParams.get("st") ?? "");
        if (sub === undefined) return new Response("{}", { status: 401 });
        const last = new Headers(init?.headers).get("Last-Event-ID") ?? url.searchParams.get("lastEventId") ?? "";
        this.lastEventIds.push(last);
        return new Response(this.#stream(sub, last, init?.signal ?? undefined), {
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
  }

  #stream(
    sub: { principal: string; topics: string[] },
    last: string,
    signal: AbortSignal | undefined,
  ): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    const open = this.#open;
    const log = this.log;
    return new ReadableStream<Uint8Array>({
      start(ctl) {
        const s: OpenStream = {
          topics: sub.topics,
          principal: sub.principal,
          write: (t) => ctl.enqueue(enc.encode(t)),
          close: () => {
            open.delete(s);
            ctl.close();
          },
        };
        const latest = log.at(-1)?.id ?? 0;
        s.write(frames.streamStart());
        s.write(frames.subscribed({ granted: sub.topics, latest }));
        if (last !== "" && !(/^\d+$/.test(last) && Number(last) <= latest)) {
          s.write(frames.reset({ reason: "unknown-id", latest }));
        } else if (last !== "") {
          for (const e of log) if (e.id > Number(last) && sub.topics.includes(e.topic)) s.write(frames.push(e));
        }
        open.add(s);
        signal?.addEventListener("abort", () => open.delete(s), { once: true });
      },
    });
  }

  publish(topic: string, type: string, data: unknown): void {
    const e = { id: this.log.length + 1, topic, type, data: JSON.stringify(data) };
    this.log.push(e);
    for (const s of this.#open) if (s.topics.includes(topic)) s.write(frames.push(e));
  }

  /** Ends the streams of a revoked principal with auth-expired, as the gateway does on a sign-out. */
  revoke(principal: string): void {
    for (const s of [...this.#open]) {
      if (s.principal !== principal) continue;
      s.write(frames.authExpired());
      s.close();
    }
  }
}

function waitFor<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve: (v: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("@seroni/push (the browser client) subscribes with the service's tickets, listens, resumes and handles reset against the gateway", async () => {
  const { pushes } = await makePushes();
  const gw = new FakeGateway();
  const base = "https://platform.example.test/api";
  const minted: string[] = [];
  const getTickets = async (topics: string[]): Promise<string[]> => {
    const t = pushes.ticket(ctxOf("acme", "prn_1"), topics);
    assert.ok(t.ok);
    minted.push(t.value);
    return [t.value];
  };

  const events: string[] = [];
  const got: PushMessage[] = [];
  const first = waitFor<void>();
  const core = new PushCore(
    {
      baseUrl: base,
      topics: ["fulfil:order:1"],
      fetch: gw.fetchAs("prn_1"),
      streamFetch: gw.fetchAs("prn_1"),
      getTickets,
      lastEventId: "99", // a cursor the gateway never issued: reset unknown-id, never a silent live start
      sleep: async () => {},
    },
    (type, detail) => {
      events.push(type);
      if (type === "reset") assert.deepEqual(detail, { reason: "unknown-id", latest: "0" });
      if (type === "subscribed") first.resolve();
    },
  );
  core.onAny((m) => got.push(m));
  core.start();
  await first.promise;
  assert.deepEqual(events.slice(0, 3), ["state", "state", "subscribed"]);
  assert.deepEqual(gw.subscribes[0], { principal: "prn_1", topics: ["fulfil:order:1"], tickets: minted });

  const arrived = waitFor<void>();
  core.on("fulfil:order:*", (m) => {
    if (m.id === "2") arrived.resolve();
  });
  gw.publish("fulfil:order:1", "order.updated", { v: 1 });
  gw.publish("fulfil:order:1", "order.updated", { v: 2 });
  await arrived.promise;
  assert.deepEqual(got.map((m) => [m.id, m.topic, m.type, m.data]), [
    ["1", "fulfil:order:1", "order.updated", { v: 1 }],
    ["2", "fulfil:order:1", "order.updated", { v: 2 }],
  ]);
  assert.equal(core.lastEventId, "2");
  assert.ok(events.includes("reset"));

  // revocation: the client sees auth-expired, subscribes again and resumes after the last push it saw
  const firstOpen = waitFor<void>();
  const reopened = waitFor<void>();
  let subscribedCount = 0;
  const ids: string[] = [];
  const third = waitFor<void>();
  const fourth = waitFor<void>();
  const core2 = new PushCore(
    { baseUrl: base, topics: ["fulfil:order:1"], fetch: gw.fetchAs("prn_9"), streamFetch: gw.fetchAs("prn_9"), sleep: async () => {} },
    (type) => {
      if (type !== "subscribed") return;
      subscribedCount++;
      if (subscribedCount === 1) firstOpen.resolve();
      if (subscribedCount === 2) reopened.resolve();
    },
  );
  core2.onAny((m) => {
    ids.push(m.id);
    if (m.id === "3") third.resolve();
    if (m.id === "4") fourth.resolve();
  });
  core2.start();
  await firstOpen.promise;
  gw.publish("fulfil:order:1", "order.updated", { v: 3 });
  await third.promise;
  gw.revoke("prn_9");
  await reopened.promise;
  assert.equal(gw.lastEventIds.at(-1), "3", "the second listen resumes after the last push it saw");
  gw.publish("fulfil:order:1", "order.updated", { v: 4 });
  await fourth.promise;
  assert.deepEqual(ids, ["3", "4"]);
  assert.equal(gw.subscribes.filter((s) => s.principal === "prn_9").length, 2, "auth-expired makes the client subscribe again");
  core.stop();
  core2.stop();
});
