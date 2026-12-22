// conformance/workflows/failures.json: what a run leaves when something goes wrong or arrives twice
// (workflows contract section 7a). The record and its masking are ledger.json's (run-vector.ts), with
// `effects`, the rows the handlers committed. The kinds are the same as in
// go/workflow/failures_vector_test.go.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Tx } from "@seroni/db";
import { acquireTestPostgres, readConformanceJson } from "@seroni/testing";
import { defineKind, fatal, type SignalContext } from "../src/index.ts";
import { HOUR, approval, init, record, rows, type Data, type In, type KindDef, type Out, type VectorExtras } from "./run-vector.ts";

interface FailuresVector {
  readonly kinds: Readonly<Record<string, string>>;
  readonly steps: Readonly<Record<string, string>>;
  readonly runs: Readonly<Record<string, { readonly kind: string; readonly steps: readonly string[]; readonly expect: unknown }>>;
}

const vec = readConformanceJson<FailuresVector>("workflows/failures.json");

// ---- the kinds ----------------------------------------------------------------------------------

const RETRY = { backoffMs: [10_000] } as const;

async function effect(s: { readonly id: string; readonly tx: Tx }, label: string): Promise<void> {
  const r = await s.tx.execute("INSERT INTO wf_effects (run_id, label) VALUES ($1, $2)", [s.id, label]);
  if (!r.ok) throw new Error(r.error.message);
}

const flaky = (): void => {
  throw new Error("flaky");
};

function txKind(name: string, retries: number, work: (s: { readonly id: string; readonly tx: Tx }, call: number) => Promise<void>): KindDef {
  const kind = defineKind<In, Data, Out>(name, { initialState: "a" });
  return () => {
    let calls = 0;
    return {
      kind,
      builder: kind
        .define(init)
        .txState("a", { transitionsTo: ["done"], retries, ...RETRY }, async (s) => {
          await effect(s, "a");
          await work(s, ++calls);
          return s.goto("done", { n: s.data.n + 1 });
        })
        .txState("done", { terminal: true }, (s) => s.complete({ ok: true }, s.data)),
    };
  };
}

type Signalled = SignalContext<Data, never, Out>;

function waitKind(name: string, opts: { readonly retries?: number; readonly broken?: boolean; readonly first?: (s: Signalled) => Promise<void> }): KindDef {
  const kind = defineKind<In, Data, Out>(name, { initialState: "a" });
  return () => {
    let calls = 0;
    return {
      kind,
      builder: kind
        .define(init)
        .txState("a", { transitionsTo: ["w"] }, (s) => s.goto("w", { n: s.data.n + 1 }))
        .waitState("w", { terminal: true, ...(opts.retries === undefined ? {} : { retries: opts.retries, ...RETRY }) }, (_run, _data, w) => {
          if (opts.broken === true) throw new Error("wait function");
          return w.onSignal(approval.for("k1"), async (s, p) => {
            if (opts.first !== undefined) {
              await effect(s, "w");
              if (++calls === 1) await opts.first(s);
            }
            return s.complete({ ok: p.approved }, { n: s.data.n + 1 });
          });
        }),
    };
  };
}

/** `charge` is delivered again before its first call returns: the second succeeds, the first ends with `late`. */
function overlapKind(name: string, late: "fails" | "succeeds", shipSleeps = false): KindDef {
  const kind = defineKind<In, Data, Out>(name, { initialState: "charge" });
  return (rec) => {
    let calls = 0;
    return {
      kind,
      builder: kind
        .define(init)
        .externalState("charge", { transitionsTo: ["ship"], retries: 3, ...RETRY, onPermanentFailure: "refund" }, async (s) => {
          rec.keys.push(`${s.attempt}:${s.idempotencyKey}`);
          const next = s.goto("ship", { n: s.data.n + 1 });
          if (++calls > 1) return next;
          // no lock is held while an external handler runs, so this delivery is not turned away
          const nested = await rec.wf.deliver(s.ctx, { run: s.id, seq: 1 }, s.signal);
          if (!nested.ok) throw new Error(`nested delivery: ${nested.error.message}`);
          if (late === "fails") throw fatal("duplicate", new Error("already charging"));
          return next;
        })
        .txState("ship", { transitionsTo: ["done"] }, async (s) => {
          await effect(s, "ship");
          return shipSleeps ? s.sleep(HOUR, "done", s.data) : s.goto("done", s.data);
        })
        .txState("done", { terminal: true }, (s) => s.complete({ ok: true }, s.data))
        .txState("refund", { terminal: true }, (s) => s.complete({ ok: false }, s.data)),
    };
  };
}

function stepTimeoutKind(): KindDef {
  const kind = defineKind<In, Data, Out>("f-step-timeout", { initialState: "call" });
  return (rec) => ({
    kind,
    builder: kind
      .define(init)
      .externalState("call", { transitionsTo: ["done"], stepTimeoutMs: 100, retries: 1 }, async (s) => {
        rec.keys.push(`${s.attempt}:${s.idempotencyKey}`);
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 10_000);
          s.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(s.signal.reason);
          });
        });
        return s.goto("done", s.data);
      })
      .txState("done", { terminal: true }, (s) => s.complete({ ok: true }, s.data)),
  });
}

const KINDS: Readonly<Record<string, KindDef>> = {
  "f-tx-flaky": txKind("f-tx-flaky", 3, async (_s, call) => {
    if (call === 1) flaky();
  }),
  "f-tx-sql-error": txKind("f-tx-sql-error", 2, async (s) => {
    const r = await s.tx.query("SELECT 1/0");
    if (!r.ok) throw new Error(r.error.message);
  }),
  "f-wait": waitKind("f-wait", {}),
  "f-signal-flaky": waitKind("f-signal-flaky", { retries: 2, first: async () => flaky() }),
  "f-signal-panic": waitKind("f-signal-panic", {
    retries: 2,
    first: async (s) => {
      (s as unknown as { missing(): void }).missing();
    },
  }),
  "f-wait-panic": waitKind("f-wait-panic", { broken: true }),
  "f-late-failure": overlapKind("f-late-failure", "fails"),
  "f-late-success": overlapKind("f-late-success", "succeeds"),
  "f-late-failure-active": overlapKind("f-late-failure-active", "fails", true),
  "f-step-timeout": stepTimeoutKind(),
};

// ---- the vector's own steps -----------------------------------------------------------------------

const occupier = defineKind<In, Data, Out>("occupier", { initialState: "w" });

const extras: VectorExtras = {
  async prepare(db, wf) {
    await rows(db, "CREATE TABLE wf_effects (run_id text NOT NULL, label text NOT NULL, n serial)");
    const other = wf.register(
      occupier.define(init).waitState("w", { terminal: true }, (_run, _data, w) => w.onSignal(approval.for("k1"), (s, p) => s.complete({ ok: p.approved }, s.data))),
    );
    assert.ok(other.ok, JSON.stringify(other));
  },
  async more(db, runId) {
    return { effects: (await rows(db, "SELECT label FROM wf_effects WHERE run_id = $1 ORDER BY n", [runId])).map((r) => String(r["label"])) };
  },
  steps: {
    async occupy(p) {
      const started = p.wf.start(p.cx, occupier, {});
      assert.ok(started.ok, JSON.stringify(started));
      p.leaveOut(started.value.id);
      assert.equal(await p.inUseCase((plan) => started.value.addTo(plan)), undefined);
      for (const job of await p.platform.jobs()) {
        if (job.run !== started.value.id) continue;
        await p.deliver(job);
        p.platform.dropJob(job.id);
      }
    },
    async redeliver(p) {
      const pending = new Set((await p.platform.jobs()).map((j) => j.id));
      // a fresh stand-in has acknowledged nothing, so it lists them all
      const job = (await p.everyJob()).findLast((j) => !pending.has(j.id));
      assert.ok(job !== undefined, "an acknowledged wake job");
      await p.deliver(job);
    },
  },
};

// ---- the tests ------------------------------------------------------------------------------------

describe("conformance/workflows/failures.json", () => {
  let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
  before(async () => {
    pg = await acquireTestPostgres();
  });
  after(() => {
    pg.release();
  });

  it("defines every kind the vector names, and reads every step it names", () => {
    assert.deepEqual(Object.keys(KINDS).sort(), Object.keys(vec.kinds).sort());
    assert.deepEqual(Object.keys(vec.steps).sort(), ["advance:<duration>", "occupy", "redeliver", "resume", "run"]);
  });

  for (const [name, run] of Object.entries(vec.runs)) {
    it(name, async () => {
      const def = KINDS[run.kind];
      assert.ok(def !== undefined, `failures.json: kind '${run.kind}' is not defined here`);
      assert.deepEqual(await record(pg.baseUrl, def, run.steps, extras), run.expect);
    });
  }
});
