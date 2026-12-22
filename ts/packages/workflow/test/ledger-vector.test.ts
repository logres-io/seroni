// conformance/workflows/ledger.json: the observable record of fourteen small workflow runs (the
// run's row, its ledger rows, the wake jobs, the workflow.changed pushes, the run:ended event, the
// delivery answers and the external state's key per attempt), which every language must leave.
// The kinds are defined here, the same as in go/workflow/ledger_vector_test.go.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { acquireTestPostgres, readConformanceJson } from "@seroni/testing";
import { defineKind, fatal } from "../src/index.ts";
import { HOUR, approval, init, record, type Data, type In, type Json, type KindDef, type Out } from "./run-vector.ts";

interface LedgerVector {
  readonly kinds: Readonly<Record<string, string>>;
  readonly steps: Readonly<Record<string, string>>;
  readonly runs: Readonly<Record<string, { readonly kind: string; readonly steps: readonly string[]; readonly expect: unknown }>>;
}

const vec = readConformanceJson<LedgerVector>("workflows/ledger.json");

// ---- the kinds ----------------------------------------------------------------------------------

function pTx(): KindDef {
  const kind = defineKind<In, Data, Out>("p-tx", {
    initialState: "a",
    stages: [
      { key: "prep", label: "Preparing" },
      { key: "done", label: "Done" },
    ],
  });
  return () => ({
    kind,
    builder: kind
      .define(init)
      .txState("a", { transitionsTo: ["b"], stage: "prep" }, (s) => s.goto("b", { n: s.data.n + 1 }))
      .txState("b", { terminal: true, stage: "done" }, (s) => s.complete({ ok: true }, { n: s.data.n + 1 })),
  });
}

function pExternal(name: string, retries: number, withTarget: boolean, attempt: (n: number) => void): KindDef {
  const kind = defineKind<In, Data, Out>(name, { initialState: "call" });
  return (rec) => {
    const builder = kind
      .define(init)
      .externalState(
        "call",
        { transitionsTo: ["done"], retries, backoffMs: [10_000], ...(withTarget ? { onPermanentFailure: "refund" } : {}) },
        (s) => {
          rec.keys.push(`${s.attempt}:${s.idempotencyKey}`);
          attempt(s.attempt);
          return s.goto("done", { n: s.data.n + 1 });
        },
      )
      .txState("done", { terminal: true }, (s) => s.complete({ ok: true }, s.data));
    return {
      kind,
      builder: withTarget ? builder.txState("refund", { terminal: true }, (s) => s.complete({ ok: false }, s.data)) : builder,
    };
  };
}

function pSleep(name: string, sleepMs: number, defaultTimeoutMs?: number): KindDef {
  const kind = defineKind<In, Data, Out>(name, {
    initialState: "a",
    ...(defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs }),
  });
  return () => ({
    kind,
    builder: kind
      .define(init)
      .txState("a", { transitionsTo: ["b"] }, (s) => s.sleep(sleepMs, "b", { n: s.data.n + 1 }))
      .txState("b", { terminal: true }, (s) => s.complete({ ok: true }, { n: s.data.n + 1 })),
  });
}

function pWait(): KindDef {
  const kind = defineKind<In, Data, Out>("p-wait", { initialState: "a" });
  return () => ({
    kind,
    builder: kind
      .define(init)
      .txState("a", { transitionsTo: ["w"] }, (s) => s.goto("w", { n: s.data.n + 1 }))
      .waitState("w", { timeoutTo: "late", terminal: true }, (_run, _data, w) =>
        w.onSignal(approval.for("k1"), (s, p) => s.complete({ ok: p.approved }, { n: s.data.n + 1 })).timeout(HOUR, "late"),
      )
      .txState("late", { terminal: true }, (s) => s.complete({ ok: false, late: true }, { n: s.data.n + 1 })),
  });
}

function pLoop(): KindDef {
  const kind = defineKind<In, Data, Out>("p-loop", { initialState: "a", maxTransitions: 3 });
  return () => ({
    kind,
    builder: kind
      .define(init)
      .txState("a", { transitionsTo: ["b"] }, (s) => s.goto("b", { n: s.data.n + 1 }))
      .txState("b", { transitionsTo: ["a"] }, (s) => s.goto("a", { n: s.data.n + 1 })),
  });
}

const failsFirst = (n: number): void => {
  if (n === 1) throw new Error("flaky");
};
const fails = (): void => {
  throw new Error("boom");
};
const declined = (): void => {
  throw fatal("card_declined", new Error("declined"));
};

const KINDS: Readonly<Record<string, KindDef>> = {
  "p-tx": pTx(),
  "p-ext-once": pExternal("p-ext-once", 3, false, failsFirst),
  "p-exhausted": pExternal("p-exhausted", 2, false, fails),
  "p-exhausted-target": pExternal("p-exhausted-target", 2, true, fails),
  "p-fatal": pExternal("p-fatal", 3, false, declined),
  "p-fatal-target": pExternal("p-fatal-target", 3, true, declined),
  "p-sleep": pSleep("p-sleep", HOUR),
  "p-deadline": pSleep("p-deadline", 2 * HOUR, HOUR),
  "p-wait": pWait(),
  "p-loop": pLoop(),
};

function kindOf(name: string): KindDef {
  const def = KINDS[name];
  if (def === undefined) throw new Error(`ledger.json: kind '${name}' is not defined here`);
  return def;
}

// ---- the tests ------------------------------------------------------------------------------------

describe("conformance/workflows/ledger.json", () => {
  let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
  before(async () => {
    pg = await acquireTestPostgres();
  });
  after(() => {
    pg.release();
  });

  it("defines every kind the vector names, and reads every step it names", () => {
    assert.deepEqual(Object.keys(KINDS).sort(), Object.keys(vec.kinds).sort());
    const known = ["run", "advance:<duration>", "resume", "cancel", "ghost", "deliver"];
    assert.deepEqual(Object.keys(vec.steps).sort(), [...known].sort());
  });

  it("a wake that finds the run past its deadline ends it as the deadline job does (not a vector run)", async () => {
    const got = (await record(pg.baseUrl, kindOf("p-deadline"), ["run", "lose-deadline-job", "advance:2h", "run"])) as {
      run: Record<string, Json>;
      transitions: Record<string, Json>[];
    };
    const deadline = vec.runs["past-its-deadline"]?.expect as { run: Record<string, Json>; transitions: Record<string, Json>[] };
    assert.equal(got.run["state"], "FAILED");
    assert.equal(got.run["error_code"], "TIMED_OUT");
    assert.equal(got.run["error_step"], null);
    assert.equal(got.run["transitions"], "2");
    assert.equal(got.run["finished_at"], "+7200s");
    // the same ledger as the vector's run, but ended at the wake's time
    assert.deepEqual(
      got.transitions,
      deadline.transitions.map((t) => (t["state_kind"] === "SYSTEM" ? { ...t, started_at: "+7200s", finished_at: "+7200s" } : t)),
    );
  });

  for (const [name, run] of Object.entries(vec.runs)) {
    it(name, async () => {
      assert.deepEqual(await record(pg.baseUrl, kindOf(run.kind), run.steps), run.expect);
    });
  }
});
