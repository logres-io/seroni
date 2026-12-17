// The platform integration is not in this file's import graph: logres/test/dependency-direction.test.ts checks it.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ok } from "@seroni/core";
import { acquireTestPostgres } from "@seroni/testing";
import { OutboxWorker, emit } from "@seroni/usecase";
import { defineKind } from "../src/index.ts";
import { buildRig, makeCtx } from "./rig.ts";

const MINUTE = 60_000;
const kind = defineKind<{ order: string }, { order: string; steps: number }, { steps: number }>("prepare-order", {
  initialState: "prepare",
});

describe("workflows without the platform", () => {
  let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
  before(async () => {
    pg = await acquireTestPostgres();
  });
  after(() => pg.release());

  it("the standalone outbox worker drives a run through a sleep to its end event", async () => {
    const built = await buildRig(pg.baseUrl, {
      skipDeliverTo: true,
      register: (w) => {
        const r = w.register(
          kind
            .define((i) => ({ order: i.order, steps: 0 }))
            .txState("prepare", { transitionsTo: ["finish"] }, (s) =>
              s.sleep(5 * MINUTE, "finish", { ...s.data, steps: s.data.steps + 1 }),
            )
            .txState("finish", { terminal: true }, (s) =>
              s.complete({ steps: s.data.steps + 1 }, { ...s.data, steps: s.data.steps + 1 }),
            ),
        );
        assert.ok(r.ok, JSON.stringify(r));
      },
    });
    assert.ok(built.ok, JSON.stringify(built));
    const rig = built.value;
    try {
      const worker = new OutboxWorker(rig.db, { clock: rig.clock, logger: rig.boot.logger, application: "orders" });
      const served = worker.serve(rig.workflows);
      assert.ok(served.ok, served.ok ? "" : JSON.stringify(served.error.problems));
      const ended: string[] = [];
      worker.onEvent("orders:workflow:*", async (ctx, e) => {
        ended.push(`${ctx.client} ${e.type}`);
      });
      const drain = async () => {
        for (let i = 0; i < 20 && (await worker.processBatch()) > 0; i++);
      };

      const ctx = makeCtx("acme");
      let id = "";
      const started = await rig.runPlan(ctx, (cx, ev) => {
        const s = rig.workflows.start(cx, kind, { order: "ord_9" });
        if (!s.ok) return s;
        id = s.value.id;
        return ok(s.value.addTo(emit(ev)));
      });
      assert.ok(started.ok, JSON.stringify(started));

      await drain();
      const asleep = await rig.workflows.view(ctx, id);
      assert.ok(asleep.ok && asleep.value);
      assert.notEqual(asleep.value.state, "COMPLETED");
      assert.deepEqual(ended, []);

      rig.clock.advanceMs(5 * MINUTE);
      await drain();
      const done = await rig.workflows.view(ctx, id);
      assert.ok(done.ok && done.value);
      assert.equal(done.value.state, "COMPLETED");
      assert.equal(ended.length, 1);
      assert.match(ended[0]!, /^acme orders:workflow:run:ended$/);
    } finally {
      await rig.close();
    }
  });
});
