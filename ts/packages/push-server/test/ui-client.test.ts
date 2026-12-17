import assert from "node:assert/strict";
import { test } from "node:test";
// the browser client of ui/packages/push (@seroni/push), imported from source
import { PushCore, type PushMessage } from "../../../../ui/packages/push/src/core.ts";
import { pushOf } from "../src/index.ts";
import { RULES, bearerAuth, ctxOf, makeRig, must, type Rig } from "./helpers.ts";

function clientFor(rig: Rig, authorization: string) {
  const call = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", authorization);
    return rig.app.handler(new Request(String(input), { ...init, headers }), {});
  };
  return call as typeof fetch;
}

function waitFor<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve: (v: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("@seroni/push (the browser client) subscribes, listens, resumes and handles reset against this server", async () => {
  const rig = await makeRig({ rules: RULES, authenticator: bearerAuth });
  const events: string[] = [];
  const got: PushMessage[] = [];
  const first = waitFor<void>();
  const core = new PushCore(
    {
      baseUrl: "http://push.test",
      topics: ["fulfil:order:1"],
      fetch: clientFor(rig, "Bearer acme:prn_1"),
      streamFetch: clientFor(rig, "Bearer acme:prn_1"),
      lastEventId: "99", // a cursor this server never issued: reset unknown-id, never a silent live start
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
  // the reset arrives right after subscribed and replaces the client's id
  await rig.pushes.catchUp();
  const cx = ctxOf("acme", null);
  const arrived = waitFor<void>();
  core.on("fulfil:order:*", (m) => {
    if (m.id === "2") arrived.resolve();
  });
  rig.pushes.publishMemory(cx, must(pushOf("fulfil:order:1", "order.updated", { v: 1 })));
  rig.pushes.publishMemory(cx, must(pushOf("fulfil:order:1", "order.updated", { v: 2 })));
  await rig.pushes.catchUp();
  await arrived.promise;
  assert.deepEqual(got.map((m) => [m.id, m.topic, m.type, m.data]), [
    ["1", "fulfil:order:1", "order.updated", { v: 1 }],
    ["2", "fulfil:order:1", "order.updated", { v: 2 }],
  ]);
  assert.equal(core.lastEventId, "2");
  assert.ok(events.includes("reset"));

  // revocation: the client sees auth-expired, subscribes again and resumes after id 2
  const reopened = waitFor<void>();
  let subscribedCount = 0;
  const firstOpen = waitFor<void>();
  const core2 = new PushCore(
    { baseUrl: "http://push.test", topics: ["fulfil:order:1"], fetch: clientFor(rig, "Bearer acme:prn_9"), streamFetch: clientFor(rig, "Bearer acme:prn_9"), sleep: async () => {} },
    (type) => {
      if (type !== "subscribed") return;
      subscribedCount++;
      if (subscribedCount === 1) firstOpen.resolve();
      if (subscribedCount === 2) reopened.resolve();
    },
  );
  const ids: string[] = [];
  const third = waitFor<void>();
  core2.onAny((m) => {
    ids.push(m.id);
    if (m.id === "3") third.resolve();
  });
  core2.start();
  await firstOpen.promise;
  must(await rig.pushes.endPrincipal("prn_9"));
  await reopened.promise;
  rig.pushes.publishMemory(cx, must(pushOf("fulfil:order:1", "order.updated", { v: 3 })));
  await rig.pushes.catchUp();
  await third.promise;
  assert.deepEqual(ids, ["3"]);
  core.stop();
  core2.stop();
  await rig.stop();
});
