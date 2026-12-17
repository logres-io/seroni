import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Ids, PrincipalId, err, type LockKey, memoryLogger, ok, serviceError, type MemoryLogger, type Principal } from "@seroni/core";
import { TestClient, compileApp } from "@seroni/http";
import { memoryLockStore, type Lease, type LockStore } from "@seroni/locks";
import { FakeClock } from "@seroni/testing";
import {
  JobResults,
  PlatformSecretStore,
  Receivers,
  computeSignatureHex,
  servicePrincipalOf,
  verifyReceiverGate,
  type DispatchHandler,
  type PlatformClient,
  type ReceiversOptions,
  type ScheduledJobHandler,
} from "../src/index.ts";

const NOW = "2026-10-09T12:00:00Z";
const TS = "2026-10-09T12:00:00.000Z";
const SECRET = "whsec-test-only";
const EVENT = "orders:billing:invoice:created";
const PRINCIPAL: Principal = { id: PrincipalId.of("prn_orders"), kind: "service", permissions: [] };

interface Rig {
  readonly receivers: Receivers;
  readonly log: MemoryLogger;
  dispatch(body?: string | Uint8Array, type?: string): Promise<Response>;
  fire(envelope?: Record<string, unknown>): Promise<Response>;
}

function rig(opts: Partial<ReceiversOptions> = {}): Rig {
  const clock = FakeClock.atIso(NOW);
  const log = memoryLogger(clock);
  const receivers = new Receivers({
    application: "orders",
    gate: { signingSecret: SECRET, requireSignature: true, clock },
    servicePrincipal: PRINCIPAL,
    clock,
    ids: new Ids(clock),
    logger: log,
    ...opts,
  });
  const signed = (body: Uint8Array): [string, string][] => [
    ["X-Logres-Signature", computeSignatureHex(SECRET, TS, body)],
    ["X-Logres-Timestamp", TS],
  ];
  const bytes = (b: string | Uint8Array): Uint8Array => (typeof b === "string" ? new TextEncoder().encode(b) : b);
  return {
    receivers,
    log,
    dispatch(body = '{"n":1}', type = EVENT) {
      const raw = bytes(body);
      return receivers.handleDispatch([["X-Dispatch-Job-Id", "dj_1"], ["X-Event-Type", type], ...signed(raw)], raw);
    },
    async fire(envelope = {}) {
      const raw = bytes(
        JSON.stringify({
          jobId: "job_1", jobCode: "nightly", instanceId: "ins_1", firedAt: NOW, triggerKind: "CRON", tracksCompletion: false,
          concurrent: true, ...envelope,
        }),
      );
      const res = await receivers.handleScheduledJob(signed(raw), raw);
      await receivers.drainBackground();
      return res;
    },
  };
}

const errors = (log: MemoryLogger): readonly Record<string, unknown>[] =>
  log.records.filter((r) => r.level === "error").map((r) => ({ msg: r.msg, ...r.fields }));

describe("what a receiver logs", () => {
  it("a dispatch handler that threw: one line with the job, the error's text, type and origin", async () => {
    const r = rig();
    const handler: DispatchHandler = () => {
      throw Object.assign(new Error("the ledger is closed"), { cause: serviceError(409, "PERIOD_CLOSED", "the period is closed") });
    };
    r.receivers.onDispatch(EVENT, handler);
    assert.equal((await r.dispatch()).status, 503);
    const [line, ...more] = errors(r.log);
    assert.deepEqual(more, []);
    assert.equal(line?.["job_id"], "dj_1");
    assert.equal(line?.["event_type"], EVENT);
    assert.match(String(line?.["error"]), /the ledger is closed/);
    assert.equal(line?.["error_code"], "PERIOD_CLOSED");
    assert.match(String(line?.["error_origin"]), /receivers-log\.test\.ts:\d+/);
    assert.ok(line?.["error_type"]);
  });

  it("a job without a service principal is answered 503, not run, and says why", async () => {
    let ran = 0;
    const r = rig({ servicePrincipal: undefined, tokenProvider: async () => ok("opaque-token") } as Partial<ReceiversOptions>);
    r.receivers.onDispatch(EVENT, () => (ran++, { kind: "ack" }) as never);
    r.receivers.onScheduledJob("nightly", () => (ran++, JobResults.success()));
    assert.equal((await r.dispatch()).status, 503);
    assert.equal((await r.fire()).status, 503);
    assert.equal(ran, 0);
    const lines = errors(r.log);
    assert.equal(lines.length, 2);
    for (const l of lines) assert.match(String(l["error"]), /names no service principal/);
    assert.doesNotMatch(JSON.stringify(r.log.records), /opaque-token/);
  });

  it("a platform that gives no token is named as the reason", async () => {
    const r = rig({ servicePrincipal: undefined, tokenProvider: async () => err(serviceError(502, "PLATFORM_DOWN", "no answer")) } as never);
    r.receivers.onDispatch(EVENT, () => ({ kind: "ack" }) as never);
    assert.equal((await r.dispatch()).status, 503);
    assert.match(String(errors(r.log)[0]?.["error"]), /no platform access token: .*no answer/);
  });

  it("a scheduled job that failed, returned nothing, or could not take its lock", async () => {
    const one = async (handler: ScheduledJobHandler, envelope: Record<string, unknown> = {}, opts: Partial<ReceiversOptions> = {}) => {
      const r = rig(opts);
      r.receivers.onScheduledJob("nightly", handler);
      assert.equal((await r.fire(envelope)).status, 202);
      const lines = errors(r.log);
      assert.equal(lines.length, 1, JSON.stringify(lines));
      assert.equal(lines[0]?.["job_code"], "nightly");
      assert.equal(lines[0]?.["instance_id"], "ins_1");
      return lines[0] ?? {};
    };
    const thrown = await one(() => {
      throw new TypeError("no rates for today");
    });
    assert.equal(thrown["msg"], "scheduled job failed");
    assert.equal(thrown["error"], "no rates for today");
    assert.equal(thrown["error_type"], "TypeError");
    assert.equal((await one(() => undefined as never))["msg"], "scheduled job handler returned no result");

    const broken = { ...memoryLockStore(), tryAcquire: async () => err({ kind: "unavailable", message: "connection refused" }) };
    const refused = await one(() => JobResults.success(), { concurrent: false }, { lockStore: broken as unknown as LockStore });
    assert.match(String(refused["msg"]), /the overlap lock could not be taken/);
    assert.match(String(refused["error"]), /connection refused/);
  });

  it("a run whose lock could not be given back: a warning with its key and the reason, and the run completes", async () => {
    const { store } = memoryLockStore(FakeClock.atIso(NOW));
    const stuck = {
      tryAcquire: (key: LockKey, leaseMs: number) => store.tryAcquire(key, leaseMs),
      refresh: (lease: Lease, leaseMs: number) => store.refresh(lease, leaseMs),
      release: async () => err({ kind: "unavailable", message: "connection reset" }),
    };
    const r = rig({ lockStore: stuck as unknown as LockStore });
    let ran = 0;
    r.receivers.onScheduledJob("nightly", () => {
      ran++;
      return JobResults.success();
    });
    assert.equal((await r.fire({ concurrent: false })).status, 202);
    assert.equal(ran, 1);
    assert.deepEqual(errors(r.log), []);
    const warned = r.log.records.filter((w) => w.level === "warn");
    assert.equal(warned.length, 1, JSON.stringify(warned));
    assert.equal(warned[0]?.msg, "could not release lock");
    assert.equal(warned[0]?.fields["job_code"], "nightly");
    assert.match(String(warned[0]?.fields["key"]), /nightly/);
    assert.match(String(warned[0]?.fields["error"]), /connection reset/);
    // the line carries the run's context, as the other lines of a run
    assert.equal(warned[0]?.fields["causation_id"], "ins_1");
  });
});

describe("bytes that are not the JSON they look like", () => {
  it("a byte order mark or invalid UTF-8 makes a body data-only, never a repaired envelope", async () => {
    const envelope = JSON.stringify({ id: "dj_1", type: EVENT, attemptNumber: 1, data: { n: 1 } });
    const notUtf8 = new TextEncoder().encode(envelope.replace('"n":1', '"n":"?"'));
    notUtf8[notUtf8.indexOf(0x3f)] = 0xff;
    const seen: { dataOnly: unknown; hasData: boolean }[] = [];
    const r = rig();
    r.receivers.onDispatch(EVENT, (_ctx, delivery) => {
      seen.push({ dataOnly: delivery.dataOnly, hasData: delivery.data !== undefined && delivery.data !== null });
      return { kind: "ack" } as never;
    });
    for (const body of [envelope, `\uFEFF${envelope}`, notUtf8]) assert.equal((await r.dispatch(body)).status, 200);
    assert.deepEqual(seen.map((s) => s.dataOnly), [false, true, true]);
    assert.deepEqual(seen.map((s) => s.hasData), [true, false, false]);
  });

  it("a scheduled-job envelope with one is 400", async () => {
    const r = rig();
    r.receivers.onScheduledJob("nightly", () => JobResults.success());
    const raw = new TextEncoder().encode("\uFEFF{}");
    const res = await r.receivers.handleScheduledJob(
      [["X-Logres-Signature", computeSignatureHex(SECRET, TS, raw)], ["X-Logres-Timestamp", TS]],
      raw,
    );
    assert.equal(res.status, 400);
  });

  it("token claims with one name no principal", () => {
    const part = (v: string): string => Buffer.from(v).toString("base64url");
    const claims = JSON.stringify({ sub: "prn_orders", type: "SERVICE" });
    assert.equal(servicePrincipalOf(`${part("{}")}.${part(claims)}.c2ln`).ok, true);
    assert.equal(servicePrincipalOf(`${part("{}")}.${part(`\uFEFF${claims}`)}.c2ln`).ok, false);
  });
});

describe("the two names of a signature header", () => {
  it("one X-Logres-Signature settles it, however many X-FlowCatalyst-Signature there are; two of the family read are refused", async () => {
    const clock = FakeClock.atIso(NOW);
    const good: [string, string][] = [["X-Logres-Signature", computeSignatureHex(SECRET, TS, "{}")], ["X-Logres-Timestamp", TS]];
    const legacy: [string, string] = ["X-FlowCatalyst-Signature", "00"];
    const gate = (headers: [string, string][]) => verifyReceiverGate({ signingSecret: SECRET, clock }, headers, "{}");
    assert.equal(gate([...good, legacy, legacy]).ok, true);
    const twice = gate([...good, good[0]!]);
    assert.equal(twice.ok ? "" : twice.error.reason, "DUPLICATE_HEADER");
  });
});

describe("the receivers' routes", () => {
  it("answer 413 for a body without a length that is over the limit", async () => {
    const r = rig();
    r.receivers.onDispatch(EVENT, () => ({ kind: "ack" }) as never);
    const app = compileApp({ routes: r.receivers.routes(), maxBodyBytes: 10 });
    assert.ok(app.ok);
    const body = new ReadableStream<Uint8Array>({
      pull: (c) => c.enqueue(new Uint8Array(8)),
    });
    const res = await new TestClient(app.value).send({ method: "POST", path: "/fc/dispatch", body });
    assert.equal(res.status, 413);
  });
});

describe("PlatformSecretStore", () => {
  it("says it keeps its own cache, so the secrets module puts none over it", () => {
    assert.equal(new PlatformSecretStore({ platform: { enabled: true } as PlatformClient }).caches, true);
  });
});
