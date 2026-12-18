import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { PrincipalId } from "@seroni/core";
import { compileApp, TestClient } from "@seroni/http";
import { Receivers, computeSignatureHex } from "@seroni/logres";
import { serveLongRuns } from "@seroni/logres/longrun";
import { acquireTestPostgres } from "@seroni/testing";
import {
  acmeAnn,
  acmeBob,
  buildRig,
  globexAnn,
  httpClient,
  setAdminUrl,
  T0_ISO,
  type Rig,
} from "./rig.ts";

// The suites build the module from `../src`; `@seroni/logres/*` is compiled against the package's `dist`, whose classes with
// `#private` fields are a different type to the checker. The same code runs; the cast only bridges the two declarations.
const distRuns = (runs: unknown): Parameters<typeof serveLongRuns>[1] => runs as Parameters<typeof serveLongRuns>[1];


let release: () => void = () => {};
const open: Rig[] = [];

async function rigOf(...a: Parameters<typeof buildRig>): Promise<Rig> {
  const r = await buildRig(...a);
  open.push(r);
  return r;
}

const as = (user: string, client = "acme", perms = ""): Record<string, string> => ({
  "x-test-user": user,
  "x-test-client": client,
  "x-test-perms": perms,
});
const READ = "orders:long-runs:read-all";
const CANCEL = "orders:long-runs:cancel-all";

async function json(res: Response): Promise<any> {
  return JSON.parse(await res.text());
}

describe("long runs: HTTP routes", () => {
  before(async () => {
    const pg = await acquireTestPostgres();
    setAdminUrl(pg.baseUrl);
    release = pg.release;
  });
  after(() => release());
  afterEach(async () => {
    while (open.length > 0) await open.pop()!.close();
  });

  it("reads a run: its view has the contract's shape and never the params or checkpoint", async () => {
    const rig = await rigOf({ pushes: true });
    const http = httpClient(rig);
    const id = await rig.startExport(acmeAnn(), 3);
    assert.ok(id.ok);
    let res = await http.send({ method: "GET", path: `/api/long-runs/${id.value}`, headers: as("usr_ann") });
    assert.equal(res.status, 200);
    let body = await json(res);
    assert.deepEqual(Object.keys(body), [
      "id",
      "kind",
      "state",
      "createdAt",
      "updatedAt",
      "cancelRequested",
      "canCancel",
      "steps",
      "progress",
      "topic",
    ]);
    assert.equal(body.state, "QUEUED");
    assert.equal(body.canCancel, true);
    assert.equal(body.topic, `orders:long-run:usr_ann:${id.value}`);
    assert.deepEqual(body.progress, { done: 0, total: 0 });
    await rig.platform.run();
    res = await http.send({ method: "GET", path: `/api/long-runs/${id.value}`, headers: as("usr_ann") });
    body = await json(res);
    assert.equal(body.state, "SUCCEEDED");
    assert.deepEqual(body.result, { rows: 300 });
    assert.equal(body.canCancel, false);
    assert.equal(body.progress.done, 3);
    assert.equal(body.finishedAt !== undefined && body.startedAt !== undefined, true);
    const text = JSON.stringify(body);
    assert.ok(!text.includes("params") && !text.includes("checkpoint"));
  });

  it("another client, another user, and no such run all look the same: 404", async () => {
    const rig = await rigOf();
    const http = httpClient(rig);
    const id = await rig.startExport(acmeAnn(), 3);
    assert.ok(id.ok);
    const path = `/api/long-runs/${id.value}`;
    const missing = await http.send({ method: "GET", path: "/api/long-runs/run_0000000000000", headers: as("usr_ann") });
    assert.equal(missing.status, 404);
    const missingBody = await missing.text();
    for (const who of [as("usr_ann", "globex"), as("usr_bob"), as("usr_admin", "globex", READ)]) {
      const r = await http.send({ method: "GET", path, headers: who });
      assert.equal(r.status, 404, JSON.stringify(who));
      assert.equal(await r.text(), missingBody);
      const c = await http.send({ method: "POST", path: `${path}/cancel`, headers: who });
      assert.equal(c.status, 404);
    }
    // nothing was cancelled by those
    assert.equal((await rig.run(acmeAnn(), id.value)).cancelRequested, false);
    // a holder of the read-all permission in the same client reads it, but may not cancel without cancel-all
    const adminRead = await http.send({ method: "GET", path, headers: as("usr_admin", "acme", READ) });
    assert.equal(adminRead.status, 200);
    assert.equal((await json(adminRead)).canCancel, false);
    const adminCancel = await http.send({ method: "POST", path: `${path}/cancel`, headers: as("usr_admin", "acme", READ) });
    assert.equal(adminCancel.status, 403);
    assert.equal((await rig.run(acmeAnn(), id.value)).cancelRequested, false);
    const ok = await http.send({ method: "POST", path: `${path}/cancel`, headers: as("usr_admin", "acme", `${READ},${CANCEL}`) });
    assert.equal(ok.status, 200);
    assert.equal((await json(ok)).cancelRequested, true);
  });

  it("the starter cancels its own run", async () => {
    const rig = await rigOf();
    const http = httpClient(rig);
    const id = await rig.startExport(acmeAnn(), 3);
    assert.ok(id.ok);
    const r = await http.send({ method: "POST", path: `/api/long-runs/${id.value}/cancel`, headers: as("usr_ann") });
    assert.equal(r.status, 200);
    const body = await json(r);
    assert.equal(body.cancelRequested, true);
    assert.equal(body.canCancel, false);
    await rig.platform.run();
    assert.equal((await rig.run(acmeAnn(), id.value)).state, "CANCELLED");
  });

  it("lists the caller's own runs newest first, with filters and a cursor", async () => {
    const rig = await rigOf({ kind: undefined });
    const http = httpClient(rig);
    const ann: string[] = [];
    for (let i = 0; i < 2; i++) {
      const r = await rig.startExport(acmeAnn(), 1);
      assert.ok(r.ok);
      ann.push(r.value);
      await rig.platform.run();
    }
    const bob = await rig.startExport(acmeBob(), 1);
    assert.ok(bob.ok);
    await rig.platform.run();
    const other = await rig.startExport(globexAnn(), 1);
    assert.ok(other.ok);
    const list = async (q: string, who = as("usr_ann")): Promise<any> => {
      const r = await http.send({ method: "GET", path: `/api/long-runs${q}`, headers: who });
      return { status: r.status, body: await json(r) };
    };
    const all = await list("");
    assert.equal(all.status, 200);
    assert.deepEqual(all.body.items.map((i: any) => i.id), [...ann].reverse());
    assert.equal(all.body.nextCursor, undefined);
    const p1 = await list("?limit=1");
    assert.equal(p1.body.items.length, 1);
    assert.equal(p1.body.nextCursor, ann[1]);
    const p2 = await list(`?limit=1&after=${p1.body.nextCursor}`);
    assert.deepEqual(p2.body.items.map((i: any) => i.id), [ann[0]]);
    assert.equal(p2.body.nextCursor, undefined);
    assert.equal((await list("?state=FAILED")).body.items.length, 0);
    assert.equal((await list("?kind=orders-export&state=SUCCEEDED")).body.items.length, 2);
    assert.equal((await list("?kind=other")).body.items.length, 0);
    // all=true needs the read-all permission, and covers the client and no other
    assert.equal((await list("?all=true")).status, 403);
    const everyone = await list("?all=true", as("usr_admin", "acme", READ));
    assert.equal(everyone.status, 200);
    assert.equal(everyone.body.items.length, 3);
    for (const bad of ["?limit=0", "?limit=101", "?limit=x", "?all=maybe", "?state=NOPE"]) {
      assert.equal((await list(bad)).status, 400, bad);
    }
  });

  it("accepted() answers 202 with Location and the view", async () => {
    const rig = await rigOf();
    const id = await rig.startExport(acmeAnn(), 3);
    assert.ok(id.ok);
    const res = await rig.runs.accepted(acmeAnn(), id.value);
    assert.ok(res.ok);
    assert.equal(res.value.status, 202);
    assert.equal(res.value.headers.get("Location"), `/api/long-runs/${id.value}`);
    assert.equal((await json(res.value)).id, id.value);
    assert.equal(rig.runs.path(id.value), `/api/long-runs/${id.value}`);
  });

  it("jobs signed by the platform are delivered through the real receivers", async () => {
    const rig = await rigOf({ skipTarget: true });
    const secret = "whsec-longrun-test";
    const receivers = new Receivers({
      application: "orders",
      prefix: "/fc",
      subscriptionTargetBaseUrl: "https://orders.example.test",
      gate: { signingSecret: secret, requireSignature: true, clock: rig.clock },
      servicePrincipal: { id: PrincipalId.of("prn_svc_orders"), kind: "service", permissions: [] },
      clock: rig.clock,
    });
    const served = serveLongRuns(receivers, distRuns(rig.runs));
    assert.ok(served.ok, JSON.stringify(served));
    assert.equal(served.value.eventTypes[0]?.code, "orders:long-run:run:ended");
    const compiled = compileApp({ routes: receivers.routes(), clock: rig.clock });
    assert.ok(compiled.ok);
    const tc = new TestClient(compiled.value.handler);

    const id = await rig.startExport(acmeAnn(), 2);
    assert.ok(id.ok);
    const [job] = await rig.platform.jobs();
    assert.ok(job);
    assert.equal(job.targetUrl, "https://orders.example.test/fc/dispatch/long-runs");
    const send = async (client: string, body: string, sign = true): Promise<Response> => {
      const ts = new Date(rig.clock.now()).toISOString();
      assert.equal(ts, T0_ISO);
      return tc.send({
        method: "POST",
        path: "/fc/dispatch/long-runs",
        headers: {
          "Content-Type": "application/json",
          "X-Dispatch-Job-Id": job.id,
          "X-Event-Type": job.code,
          "X-Logres-Client": client,
          ...(sign
            ? { "X-Logres-Signature": computeSignatureHex(secret, ts, body), "X-Logres-Timestamp": ts }
            : {}),
        },
        body,
      });
    };
    assert.equal((await send("clt_0:acme", job.payload, false)).status, 401);
    // the platform names another client: the run is not that client's, nothing happens
    const stranger = await send("clt_1:globex", job.payload);
    assert.equal(stranger.status, 200);
    assert.equal((await rig.run(acmeAnn(), id.value)).state, "QUEUED");
    const junk = await send("clt_0:acme", "{not json");
    assert.equal(junk.status, 422, await junk.text());
    const noRun = await send("clt_0:acme", "{\"seq\":1}");
    assert.equal(noRun.status, 422, await noRun.text());
    const good = await send("clt_0:acme", job.payload);
    assert.equal(good.status, 200, await good.text());
    const run = await rig.run(acmeAnn(), id.value);
    assert.equal(run.state, "SUCCEEDED");
    assert.equal(run.steps, 2);
    const ended = await rig.endEvents(id.value);
    assert.equal(ended.length, 1);
    // the delivery's principal is the receivers' service principal, the run's correlation is the starter's
    const row = await rig.rows("SELECT payload::text AS p FROM outbox_messages WHERE type = 'EVENT' ORDER BY id");
    const ev = row.map((r) => JSON.parse(String(r["p"]))).find((p) => String(p.type).endsWith("ended"));
    assert.equal(ev.correlationId, "corr-1");
    // a put-off job answers ack=false with the delay
    const early = (await rig.platform.jobs()).find((j) => JSON.parse(j.payload).deadline === true);
    assert.ok(early);
    const ts = new Date(rig.clock.now()).toISOString();
    const body = early.payload;
    const t = await tc.send({
      method: "POST",
      path: "/fc/dispatch/long-runs",
      headers: {
        "Content-Type": "application/json",
        "X-Dispatch-Job-Id": early.id,
        "X-Event-Type": early.code,
        "X-Logres-Client": "clt_0:acme",
        "X-Logres-Signature": computeSignatureHex(secret, ts, body),
        "X-Logres-Timestamp": ts,
      },
      body,
    });
    assert.equal(t.status, 200);
    // the run has ended, so the timer is acknowledged
    assert.deepEqual(await json(t), { ack: true });
  });
});
