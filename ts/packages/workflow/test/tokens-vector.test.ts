// conformance/workflows/tokens.json: how long a run holds a wait token, and what a signal for that
// token does at each moment. By default a token belongs to its wait and is released, with the other
// signals stored for it, when the wait ends; a wait declared with `keepTokens()` holds its tokens until
// the run ends. The kinds are defined here as the file says, the same in every language.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ok } from "@seroni/core";
import { acquireTestPostgres, readConformanceJson } from "@seroni/testing";
import { emit } from "@seroni/usecase";
import { defineKind, defineToken, type WorkflowBuilder, type WorkflowKind } from "../src/index.ts";
import { HOUR, buildRig, makeCtx, type Rig } from "./rig.ts";

type Step =
  | { readonly resume: string; readonly data: Readonly<Record<string, unknown>>; readonly outcome: "stored" | "not_found" }
  | { readonly deliver: true }
  | { readonly advance: string };

interface TokensVector {
  readonly kinds: Readonly<Record<string, string>>;
  readonly cases: readonly {
    readonly name: string;
    readonly kind: string;
    readonly claim?: readonly string[];
    readonly steps: readonly Step[];
    readonly expect: { readonly status: string; readonly got: readonly number[]; readonly state?: string };
  }[];
}

const vec = readConformanceJson<TokensVector>("workflows/tokens.json");

// ---- the kinds ----------------------------------------------------------------------------------

type In = Record<string, never>;
interface Data {
  readonly got: readonly number[];
}
interface Out {
  readonly ok: boolean;
}

const decision = defineToken<{ readonly v: number }>("decision");
const goOn = defineToken<Record<string, never>>("go-on");
const next = defineToken<Record<string, never>>("next");

function tokensKind(name: string, keep: boolean): { kind: WorkflowKind<In, Data, Out>; builder: WorkflowBuilder<In, Data, Out> } {
  const kind = defineKind<In, Data, Out>(name, { initialState: "ask" });
  const builder = kind
    .define(() => ({ got: [] }))
    .waitState("ask", { transitionsTo: ["hold"], timeoutTo: "hold", terminal: true }, (_run, _data, w) => {
      const ask = w
        .onSignal(decision.for("k1"), (s, p) => {
          const got = [...s.data.got, p.v];
          return got.length === 2 ? s.complete({ ok: true }, { got }) : s.goto("hold", { got });
        })
        .timeout(HOUR, "hold");
      return keep ? ask.keepTokens() : ask;
    })
    .waitState("hold", { transitionsTo: ["ask"] }, (_run, _data, w) => w.onSignal(goOn.for("k1"), (s) => s.goto("ask", s.data)));
  return { kind, builder };
}

const KINDS = { "t-release": tokensKind("t-release", false), "t-keep": tokensKind("t-keep", true) } as const;

const UNITS: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000, h: HOUR };

function durationMs(text: string): number {
  const m = /^(\d+)(ms|s|m|h)$/.exec(text);
  const unit = m?.[2] === undefined ? undefined : UNITS[m[2]];
  if (m?.[1] === undefined || unit === undefined) throw new Error(`tokens.json: a duration '${text}' this runner does not read`);
  return Number(m[1]) * unit;
}

// ---- the tests ------------------------------------------------------------------------------------

describe("conformance/workflows/tokens.json", () => {
  let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
  before(async () => {
    pg = await acquireTestPostgres();
  });
  after(() => {
    pg.release();
  });

  it("defines every kind the file names", () => {
    assert.deepEqual(Object.keys(KINDS).sort(), Object.keys(vec.kinds).sort());
  });

  // not a case of the file: a wait on two signals releases (or keeps) both tokens whichever branch won
  for (const keep of [false, true]) {
    it(`a two-branch wait ${keep ? "keeps" : "releases"} both tokens when one branch wins (not a vector case)`, async () => {
      const kind = defineKind<In, Data, Out>(keep ? "t-branches-keep" : "t-branches", { initialState: "ask" });
      const builder = kind
        .define(() => ({ got: [] }))
        .waitState("ask", { transitionsTo: ["hold"] }, (_run, _data, w) => {
          const ask = w
            .onSignal(decision.for("k1"), (s, p) => s.goto("hold", { got: [...s.data.got, p.v] }))
            .onSignal(goOn.for("k1"), (s) => s.goto("hold", { got: [...s.data.got, 0] }));
          return keep ? ask.keepTokens() : ask;
        })
        .waitState("hold", { transitionsTo: ["ask"] }, (_run, _data, w) => w.onSignal(next.for("k1"), (s) => s.goto("ask", s.data)));
      const built = await buildRig(pg.baseUrl, {
        register: (w) => {
          const r = w.register(builder);
          if (!r.ok) throw new Error(JSON.stringify(r.error));
        },
      });
      assert.ok(built.ok, JSON.stringify(built));
      const rig = built.value;
      try {
        const cx = makeCtx("acme", "usr_1");
        const started = await rig.runPlan(cx, (_cx, ev) => {
          const s = rig.workflows.start(cx, kind, {});
          return s.ok ? ok(s.value.addTo(emit(ev))) : s;
        });
        assert.ok(started.ok, JSON.stringify(started));
        const resume = (token: string, data: Readonly<Record<string, unknown>>) =>
          rig.runPlan(cx, (_cx, ev) => {
            const r = rig.workflows.resume(cx, token, data, { requireActive: true });
            return r.ok ? ok(r.value.addTo(emit(ev))) : r;
          });
        assert.ok((await rig.platform.run()).ok);
        assert.ok((await resume("decision:k1", { v: 1 })).ok);
        assert.ok((await resume("go-on:k1", {})).ok);
        assert.ok((await rig.platform.run()).ok);
        const tokens = (await rig.rowsOf("SELECT token FROM fw_workflow_waits ORDER BY token")).map((r) => r["token"]);
        const pending = await rig.count("SELECT count(*)::int AS n FROM fw_workflow_resumes WHERE consumed_at IS NULL");
        const late = await resume("go-on:k1", {});
        if (keep) {
          assert.deepEqual(tokens, ["decision:k1", "go-on:k1", "next:k1"]);
          assert.equal(pending, 1);
          assert.ok(late.ok, JSON.stringify(late));
        } else {
          assert.deepEqual(tokens, ["next:k1"]);
          assert.equal(pending, 0);
          assert.ok(!late.ok && late.error.code === "WORKFLOW_WAIT_NOT_FOUND", JSON.stringify(late));
        }
        assert.ok((await resume("next:k1", {})).ok);
        assert.ok((await rig.platform.run()).ok);
        const [run] = await rig.rowsOf("SELECT state, current_state, data::text AS data FROM fw_workflow_runs");
        // kept: the stored go-on signals are taken on the next visit; released: the run waits again
        assert.equal(run?.["state"], "WAITING");
        assert.equal(run?.["current_state"], keep ? "hold" : "ask");
        assert.deepEqual((JSON.parse(String(run?.["data"])) as Data).got, keep ? [1, 0] : [1]);
      } finally {
        await rig.close();
      }
    });
  }

  for (const c of vec.cases) {
    it(c.name, async () => {
      const def = KINDS[c.kind as keyof typeof KINDS];
      assert.ok(def !== undefined, `tokens.json: kind '${c.kind}' is not defined here`);
      const built = await buildRig(pg.baseUrl, {
        register: (w) => {
          const r = w.register(def.builder);
          if (!r.ok) throw new Error(JSON.stringify(r.error));
        },
      });
      assert.ok(built.ok, JSON.stringify(built));
      const rig: Rig = built.value;
      try {
        const cx = makeCtx("acme", "usr_1");
        let id = "";
        const startedRun = await rig.runPlan(cx, (_cx, ev) => {
          const s = rig.workflows.start(cx, def.kind, {}, c.claim === undefined ? {} : { claim: c.claim });
          if (!s.ok) return s;
          id = s.value.id;
          return ok(s.value.addTo(emit(ev)));
        });
        assert.ok(startedRun.ok, JSON.stringify(startedRun));

        for (const [i, step] of c.steps.entries()) {
          if ("resume" in step) {
            const r = await rig.runPlan(cx, (_cx, ev) => {
              const res = rig.workflows.resume(cx, step.resume, step.data, { requireActive: true });
              return res.ok ? ok(res.value.addTo(emit(ev))) : res;
            });
            if (step.outcome === "stored") {
              assert.ok(r.ok, `step ${i}: resume ${step.resume} ${JSON.stringify(step.data)}: ${JSON.stringify(r)}`);
            } else {
              assert.ok(!r.ok, `step ${i}: resume ${step.resume} ${JSON.stringify(step.data)} was accepted`);
              assert.equal(r.error.kind, "NOT_FOUND", `step ${i}`);
              assert.equal(r.error.code, "WORKFLOW_WAIT_NOT_FOUND", `step ${i}`);
            }
          } else if ("deliver" in step) {
            const ran = await rig.platform.run();
            assert.ok(ran.ok, `step ${i}: ${JSON.stringify(ran)}`);
          } else {
            rig.clock.advanceMs(durationMs(step.advance));
          }
        }

        const [run] = await rig.rowsOf("SELECT state, current_state, data::text AS data FROM fw_workflow_runs WHERE id = $1", [id]);
        assert.ok(run !== undefined);
        const got = (JSON.parse(String(run["data"])) as Data).got;
        assert.deepEqual(
          { status: run["state"], got, ...(c.expect.state === undefined ? {} : { state: run["current_state"] }) },
          c.expect,
        );
      } finally {
        await rig.close();
      }
    });
  }
});
