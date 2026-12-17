// The platform integration is not in this file's import graph: logres/test/dependency-direction.test.ts checks it.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { acquireTestPostgres } from "@seroni/testing";
import { OutboxWorker } from "@seroni/usecase";
import { acmeAnn, buildRig, setAdminUrl } from "./rig.ts";

describe("long runs without the platform", () => {
  let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
  before(async () => {
    pg = await acquireTestPostgres();
    setAdminUrl(pg.baseUrl);
  });
  after(() => pg.release());

  it("the standalone outbox worker drives a run from its start to its end event", async () => {
    const rig = await buildRig({ skipTarget: true });
    try {
      const worker = new OutboxWorker(rig.db, { clock: rig.clock, logger: rig.boot.logger, application: "orders" });
      const served = worker.serve(rig.runs);
      assert.ok(served.ok, served.ok ? "" : JSON.stringify(served.error.problems));
      const ended: string[] = [];
      worker.onEvent("orders:long-run:*", async (ctx, e) => {
        ended.push(`${ctx.client} ${ctx.application} ${e.type}`);
      });

      const id = await rig.startExport(acmeAnn(), 3);
      assert.ok(id.ok, id.ok ? "" : JSON.stringify(id.error));
      const drain = async (): Promise<void> => {
        for (let i = 0; i < 20 && (await worker.processBatch()) > 0; i++);
      };
      const waiting = "SELECT count(*)::int AS n FROM outbox_messages WHERE status <> 1";
      await drain();

      const run = await rig.run(acmeAnn(), id.value);
      assert.equal(run.state, "SUCCEEDED");
      assert.deepEqual(run.result, { rows: 300 });
      assert.deepEqual(ended, ["acme orders orders:long-run:run:ended"]);
      assert.equal(await rig.count(waiting), 1, "the deadline's job is not due yet");

      rig.clock.advanceMs(3_600_000);
      await drain();
      assert.equal(await rig.count(waiting), 0);
      assert.equal((await rig.run(acmeAnn(), id.value)).state, "SUCCEEDED", "the deadline of an ended run changes nothing");
      assert.equal(ended.length, 1);
    } finally {
      await rig.close();
    }
  });

  it("refuses a module that delivers its own jobs, and a second worker endpoint of the same name", async () => {
    const local = await buildRig({ local: true });
    const rig = await buildRig({ skipTarget: true });
    try {
      const worker = new OutboxWorker(rig.db, { clock: rig.clock, application: "orders" });
      const refused = worker.serve(local.runs);
      assert.ok(!refused.ok);
      assert.match(refused.error.problems[0]!.message, /longrun was built with localDelivery/);
      assert.ok(worker.serve(rig.runs).ok);
      const again = worker.serve(rig.runs);
      assert.ok(!again.ok);
      assert.match(again.error.problems[0]!.message, /"long-runs" is already registered/);
      const unnamed = new OutboxWorker(rig.db, { clock: rig.clock }).serve(rig.runs);
      assert.ok(!unnamed.ok);
      assert.match(unnamed.error.problems[0]!.message, /application code/);
    } finally {
      await rig.close();
      await local.close();
    }
  });
});
