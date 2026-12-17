import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { memoryLogger, type Logger } from "@seroni/core";
import { compileApp, TestClient } from "@seroni/http";
import { Decision, ProcessRegistry, defineProcess } from "@seroni/process";
import { FakeClock } from "@seroni/testing";
import { acmeSpec, unwrap } from "../../process/test/fixtures.ts";
import { Receivers, computeSignatureHex } from "../src/index.ts";
import { ProcessReceiver, decidePath } from "../src/process/index.ts";

const SECRET = "whsec-test-only";
const ISO = "2026-12-11T10:00:00.000Z";
const CODE = "acme-int:fulfil:acme-qa";

function pickedBody(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    protocolVersion: 1,
    processCode: CODE,
    processVersion: 1,
    instance: {
      id: "pmi_1", clientId: "clt_acme", isNew: false, state: "awaiting_pick", version: 2,
      correlationId: "cor_1", keys: { order_id: "ORD-7" }, flags: [],
      data: { orderId: "ORD-7", totalCents: 250000 },
    },
    trigger: { kind: "EVENT", eventId: "evn_2", eventType: "warehouse:picking:order:picked", data: { orderId: "ORD-7" } },
    ...over,
  });
}

function signed(body: string, ts = ISO, secret = SECRET): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "X-Logres-Timestamp": ts,
    "X-Logres-Signature": computeSignatureHex(secret, ts, body),
  };
}

function setup(opts: { logger?: Logger; ready?: boolean; extra?: (r: ProcessRegistry) => void } = {}) {
  const clock = FakeClock.atIso("2026-12-11T10:00:00Z");
  const registry = new ProcessRegistry();
  assert.equal(registry.register(acmeSpec()).ok, true);
  opts.extra?.(registry);
  const receiver = new ProcessReceiver({
    registry,
    gate: { signingSecret: SECRET, requireSignature: true, clock },
    clock,
    ...(opts.logger ? { logger: opts.logger } : {}),
    ...(opts.ready !== undefined ? { ready: opts.ready } : {}),
  });
  const compiled = unwrap(compileApp({ routes: receiver.routes(), clock }));
  return { receiver, compiled, client: new TestClient(compiled.handler), clock };
}

describe("POST /fc/process/{code}/decide", () => {
  it("answers a signed request with the decision", async () => {
    const { client } = setup();
    const body = pickedBody();
    const r = await client.send({ method: "POST", path: decidePath(CODE), headers: signed(body), body });
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type") ?? "", /application\/json/);
    assert.deepEqual(await r.json(), {
      outcome: "TRANSITION",
      nextState: "qa_hold",
      data: { orderId: "ORD-7", totalCents: 250000 },
      bindKeys: { qa_ticket_id: "QA-ORD-7" },
      dispatchJobs: [{ code: "acme-int:request-qa", messageGroup: "ORD-7", payload: { ticketId: "QA-ORD-7" } }],
    });
  });

  it("finds the process when the colons of the code arrive percent-encoded", async () => {
    const { client } = setup();
    const body = pickedBody();
    const r = await client.send({
      method: "POST",
      path: `/fc/process/${encodeURIComponent(CODE)}/decide`,
      headers: signed(body),
      body,
    });
    assert.equal(r.status, 200);
  });

  it("accepts the legacy X-FlowCatalyst headers, and prefers X-Logres when both are sent", async () => {
    const { client } = setup();
    const body = pickedBody();
    const sig = computeSignatureHex(SECRET, ISO, body);
    const legacy = await client.send({
      method: "POST",
      path: decidePath(CODE),
      headers: { "X-FlowCatalyst-Timestamp": ISO, "X-FlowCatalyst-Signature": sig },
      body,
    });
    assert.equal(legacy.status, 200);
    const both = await client.send({
      method: "POST",
      path: decidePath(CODE),
      headers: { "X-Logres-Timestamp": ISO, "X-Logres-Signature": sig, "X-FlowCatalyst-Signature": "0".repeat(64) },
      body,
    });
    assert.equal(both.status, 200);
  });

  it("refuses a request with no signature", async () => {
    const { client } = setup();
    const r = await client.send({ method: "POST", path: decidePath(CODE), body: pickedBody() });
    assert.equal(r.status, 401);
    assert.deepEqual(await r.json(), {
      error: "UNAUTHENTICATED",
      message: "the delivery could not be authenticated",
      details: { reason: "MISSING_SIGNATURE" },
    });
  });

  it("refuses a request with no timestamp, a wrong signature, a signature over another body, a stale timestamp", async () => {
    const { client } = setup();
    const body = pickedBody();
    const sig = computeSignatureHex(SECRET, ISO, body);
    const reason = async (headers: Record<string, string>, b = body): Promise<unknown> => {
      const r = await client.send({ method: "POST", path: decidePath(CODE), headers, body: b });
      assert.equal(r.status, 401);
      return ((await r.json()) as { details: { reason: string } }).details.reason;
    };
    assert.equal(await reason({ "X-Logres-Signature": sig }), "MISSING_TIMESTAMP");
    assert.equal(await reason({ "X-Logres-Signature": "f".repeat(64), "X-Logres-Timestamp": ISO }), "INVALID_SIGNATURE");
    assert.equal(await reason(signed(body, ISO, "another-secret")), "INVALID_SIGNATURE");
    assert.equal(await reason({ "X-Logres-Signature": sig, "X-Logres-Timestamp": ISO }, body + " "), "INVALID_SIGNATURE");
    assert.equal(await reason({ "X-Logres-Signature": "short", "X-Logres-Timestamp": ISO }), "INVALID_SIGNATURE");
    assert.equal(await reason(signed(body, "2026-12-11T09:50:00Z")), "TIMESTAMP_EXPIRED");
    assert.equal(await reason(signed(body, "2026-12-11T10:05:00Z")), "TIMESTAMP_IN_FUTURE");
    assert.equal(await reason(signed(body, "not a time")), "INVALID_TIMESTAMP");
  });

  it("never runs a handler for an unsigned or wrongly signed request", async () => {
    let calls = 0;
    const { client } = setup({
      extra: (r) => {
        r.register(
          unwrap(
            defineProcess("acme-int:fulfil:counting")
              .name("c")
              .initialState("s")
              .state("s")
              .terminal("t", "COMPLETED")
              .onEvent(
                "a:b:c:d",
                { whenMissing: "START_IF_MISSING", correlate: [{ key: "k", path: "$.k" }], allowedNextStates: ["s", "t"] },
                () => {
                  calls++;
                  return undefined;
                },
              )
              .build(),
          ),
        );
      },
    });
    const body = JSON.stringify({
      protocolVersion: 1, processCode: "acme-int:fulfil:counting", processVersion: 1,
      instance: { id: "p", clientId: "c", isNew: true, state: "s" }, trigger: { kind: "EVENT", eventType: "a:b:c:d" },
    });
    await client.send({ method: "POST", path: decidePath("acme-int:fulfil:counting"), body });
    await client.send({ method: "POST", path: decidePath("acme-int:fulfil:counting"), headers: signed(body, ISO, "wrong"), body });
    assert.equal(calls, 0);
    await client.send({ method: "POST", path: decidePath("acme-int:fulfil:counting"), headers: signed(body), body });
    assert.equal(calls, 1);
  });

  it("answers an unknown process code 404 before looking at the signature", async () => {
    const { client } = setup();
    const r = await client.send({ method: "POST", path: decidePath("acme-int:fulfil:nope"), body: pickedBody() });
    assert.equal(r.status, 404);
    assert.deepEqual(await r.json(), { error: "NOT_FOUND", message: "no route for this path" });
  });

  it("answers 503 until the receiver is ready", async () => {
    const { client, receiver } = setup({ ready: false });
    const body = pickedBody();
    const r = await client.send({ method: "POST", path: decidePath(CODE), headers: signed(body), body });
    assert.equal(r.status, 503);
    receiver.setReady(true);
    const again = await client.send({ method: "POST", path: decidePath(CODE), headers: signed(body), body });
    assert.equal(again.status, 200);
  });

  it("answers 500 INTERNAL when the handler throws, and neither the response nor the log carries its message", async () => {
    const logger = memoryLogger();
    const { client } = setup({
      logger,
      extra: (r) => {
        r.register(
          unwrap(
            defineProcess("acme-int:fulfil:throws")
              .name("t")
              .initialState("s")
              .state("s")
              .terminal("t", "COMPLETED")
              .onEvent(
                "a:b:c:d",
                { whenMissing: "START_IF_MISSING", correlate: [{ key: "k", path: "$.k" }], allowedNextStates: ["s", "t"] },
                () => {
                  throw new Error("password=hunter2");
                },
              )
              .build(),
          ),
        );
      },
    });
    const body = JSON.stringify({
      protocolVersion: 1, processCode: "acme-int:fulfil:throws", processVersion: 1,
      instance: { id: "p", clientId: "c", isNew: true, state: "s" }, trigger: { kind: "EVENT", eventType: "a:b:c:d" },
    });
    const r = await client.send({ method: "POST", path: decidePath("acme-int:fulfil:throws"), headers: signed(body), body });
    assert.equal(r.status, 500);
    const text = await r.text();
    assert.deepEqual(JSON.parse(text), { error: "INTERNAL", message: "the decision could not be produced" });
    assert.ok(!text.includes("hunter2"));
    const logged = JSON.stringify(logger.records);
    assert.ok(!logged.includes("hunter2"));
    assert.ok(logged.includes("HANDLER_FAILED"));
  });

  it("answers 400 for a body that is not JSON, not UTF-8, has a repeated key, or is not a request", async () => {
    const { client } = setup();
    const send = async (body: string | Uint8Array) => {
      const text = typeof body === "string" ? body : "";
      const ts = ISO;
      const sig = computeSignatureHex(SECRET, ts, body);
      return client.send({
        method: "POST",
        path: decidePath(CODE),
        headers: { "X-Logres-Timestamp": ts, "X-Logres-Signature": sig },
        body: typeof body === "string" ? text : (body as unknown as string),
      });
    };
    for (const body of ["{", '{"a":1,"a":2}', "[]", '{"protocolVersion":1}']) {
      const r = await send(body);
      assert.equal(r.status, 400, body);
      assert.equal(((await r.json()) as { error: string }).error, "VALIDATION");
    }
    const bad = await send(new Uint8Array([0x7b, 0xff, 0x7d]));
    assert.equal(bad.status, 400);
  });

  it("answers 400 for another protocol version and for a processCode that is not the path's", async () => {
    const { client } = setup();
    for (const [over, msg] of [
      [{ protocolVersion: 2 }, "unsupported protocolVersion"],
      [{ protocolVersion: undefined }, "unsupported protocolVersion"],
      [{ processCode: "acme-int:fulfil:other" }, "processCode does not match the request path"],
    ] as const) {
      const body = pickedBody(over);
      const r = await client.send({ method: "POST", path: decidePath(CODE), headers: signed(body), body });
      assert.equal(r.status, 400);
      assert.equal(((await r.json()) as { message: string }).message, msg);
    }
  });

  it("answers 400 when the payload cannot be read, 500 when the stored state cannot", async () => {
    const { client } = setup({
      extra: (r) => {
        r.register(
          unwrap(
            defineProcess<{ n: number }>("acme-int:fulfil:strict")
              .name("s")
              .initialState("s")
              .state("s")
              .terminal("t", "COMPLETED")
              .parseState((raw) => (typeof (raw as { n?: unknown }).n === "number" ? { ok: true, value: raw as { n: number } } : { ok: false, error: "n" }))
              .onEvent<{ id: string }>(
                "a:b:c:d",
                {
                  from: ["s"],
                  whenMissing: "IGNORE_IF_MISSING",
                  correlate: [{ key: "k", path: "$.k" }],
                  allowedNextStates: ["t"],
                  parse: (raw) => (typeof (raw as { id?: unknown }).id === "string" ? { ok: true, value: raw as { id: string } } : { ok: false, error: "id" }),
                },
                () => Decision.noOp(),
              )
              .onEvent("a:b:c:start", { whenMissing: "START_IF_MISSING", correlate: [{ key: "k", path: "$.k" }], allowedNextStates: ["s"] }, () => undefined)
              .build(),
          ),
        );
      },
    });
    const code = "acme-int:fulfil:strict";
    const mk = (data: unknown, stored: unknown) =>
      JSON.stringify({
        protocolVersion: 1, processCode: code, processVersion: 1,
        instance: { id: "p", clientId: "c", isNew: false, state: "s", data: stored },
        trigger: { kind: "EVENT", eventType: "a:b:c:d", data },
      });
    const badEvent = mk({ id: 5 }, { n: 1 });
    const r1 = await client.send({ method: "POST", path: decidePath(code), headers: signed(badEvent), body: badEvent });
    assert.equal(r1.status, 400);
    const badState = mk({ id: "x" }, { n: "no" });
    const r2 = await client.send({ method: "POST", path: decidePath(code), headers: signed(badState), body: badState });
    assert.equal(r2.status, 500);
    const fine = mk({ id: "x" }, { n: 1 });
    const r3 = await client.send({ method: "POST", path: decidePath(code), headers: signed(fine), body: fine });
    assert.equal(r3.status, 200);
    assert.deepEqual(await r3.json(), { outcome: "NO_OP" });
  });

  it("a prefix other than /fc moves the route; a bad prefix throws", async () => {
    const registry = new ProcessRegistry();
    registry.register(acmeSpec());
    const clock = FakeClock.atIso("2026-12-11T10:00:00Z");
    const receiver = new ProcessReceiver({ registry, gate: { signingSecret: SECRET, clock }, clock, prefix: "/api/fc" });
    const client = new TestClient(unwrap(compileApp({ routes: receiver.routes(), clock })).handler);
    const body = pickedBody();
    const r = await client.send({ method: "POST", path: decidePath(CODE, "/api/fc"), headers: signed(body), body });
    assert.equal(r.status, 200);
    assert.equal((await client.send({ method: "POST", path: decidePath(CODE), headers: signed(body), body })).status, 404);
    assert.throws(() => new ProcessReceiver({ registry, gate: {}, prefix: "fc" }));
    assert.throws(() => new ProcessReceiver({ registry, gate: {}, prefix: "/fc/" }));
  });

  it("can be mounted next to the dispatch receivers' routes without a path clash", async () => {
    const clock = FakeClock.atIso("2026-12-11T10:00:00Z");
    const registry = new ProcessRegistry();
    registry.register(acmeSpec());
    const process = new ProcessReceiver({ registry, gate: { signingSecret: SECRET, clock }, clock });
    const dispatch = new Receivers({ application: "orders", gate: { signingSecret: SECRET, clock }, clock });
    const compiled = compileApp({ routes: [...dispatch.routes(), ...process.routes()], clock });
    assert.equal(compiled.ok, true);
  });
});

describe("over a real socket", () => {
  let server: http.Server | undefined;
  afterEach(async () => {
    if (server) await new Promise<void>((res) => server!.close(() => res()));
    server = undefined;
  });

  it("answers a signed decision and refuses a missing and a wrong signature", async () => {
    const { compiled } = setup();
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers.set(k, v);
        }
        const request = new Request(`http://127.0.0.1${req.url}`, { method: req.method ?? "POST", headers, body: Buffer.concat(chunks) });
        void compiled.handler(request, { remoteAddress: "127.0.0.1", rawTarget: req.url ?? "/" }).then(async (resp) => {
          res.writeHead(resp.status, Object.fromEntries(resp.headers.entries()));
          res.end(Buffer.from(await resp.arrayBuffer()));
        });
      });
    });
    await new Promise<void>((res) => server!.listen(0, "127.0.0.1", () => res()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const body = pickedBody();
    const url = `${base}${decidePath(CODE)}`;

    const ok = await fetch(url, { method: "POST", headers: signed(body), body });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { nextState: string }).nextState, "qa_hold");

    const missing = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    assert.equal(missing.status, 401);
    assert.equal(((await missing.json()) as { details: { reason: string } }).details.reason, "MISSING_SIGNATURE");

    const wrong = await fetch(url, { method: "POST", headers: signed(body, ISO, "not-the-secret"), body });
    assert.equal(wrong.status, 401);
    assert.equal(((await wrong.json()) as { details: { reason: string } }).details.reason, "INVALID_SIGNATURE");

    const unknown = await fetch(`${base}${decidePath("acme-int:fulfil:nope")}`, { method: "POST", headers: signed(body), body });
    assert.equal(unknown.status, 404);
  });
});
