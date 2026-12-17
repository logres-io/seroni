import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Decision, defineProcess, type ProcessBuilder } from "../src/index.ts";
import { golden } from "./fixtures.ts";

const noop = (): undefined => undefined;
const corr = [{ key: "id", path: "$.id" }];

function problems(b: ProcessBuilder<unknown>): string[] {
  const r = b.build();
  assert.equal(r.ok, false, "expected the build to fail");
  return r.ok ? [] : r.error.problems.map((p) => p.message);
}

/** A spec that passes everything; each case below breaks one thing. */
function good(code = "a:b:c"): ProcessBuilder<unknown> {
  return defineProcess(code)
    .name("Good")
    .initialState("s")
    .state("s")
    .terminal("t", "COMPLETED")
    .onEvent(
      "a:b:c:go",
      { whenMissing: "START_IF_MISSING", correlate: corr, allowedNextStates: ["s", "t"] },
      noop,
    );
}

describe("validation reports every problem at once, with Go's wording", () => {
  it("the spec Go rejects gets Go's list, then the rules Go does not have", () => {
    const b = defineProcess("one:two")
      .name("  ")
      .initialState("nope")
      .state("a", { timeout: { afterMs: 3600_000, to: "ghost" } })
      .onEvent("x:y:z:w", { from: ["zz"], correlate: [], allowedNextStates: ["q"] }, noop)
      .barrier("a", [], "gone");
    const got = problems(b);
    const goErrors = golden("invalid-spec.errors.txt").replace("invalid process spec: ", "").split("; ");
    // Everything Go reports, in Go's order; only the empty-flag-list barrier rule is ours on top.
    assert.deepEqual(
      got.filter((m) => m !== 'barrier on "a" needs at least one named flag'),
      goErrors,
    );
    assert.ok(got.includes('barrier on "a" needs at least one named flag'));
  });

  it("code needs three segments", () => {
    assert.deepEqual(problems(good("a:b")), ["code must have 3 colon-separated segments"]);
    assert.deepEqual(problems(good("a:b:c:d")), ["code must have 3 colon-separated segments"]);
    assert.equal(good("a:b:c").build().ok, true);
  });

  it("name is required (a name of only Unicode spaces counts as empty, as in Go)", () => {
    assert.deepEqual(problems(good().name("\u3000\u0085 ")), ["name is required"]);
  });

  it("initial state must be declared and not terminal", () => {
    assert.deepEqual(problems(good().initialState("zz")), ['initialState "zz" not declared']);
    assert.deepEqual(problems(good().initialState("t")), ['initialState "t" cannot be terminal']);
  });

  it("a timeout must point at a declared state, and be positive", () => {
    const b = defineProcess("a:b:c")
      .name("n")
      .initialState("s")
      .state("s", { timeout: { afterMs: 1000, to: "nowhere" } })
      .terminal("t", "COMPLETED")
      .onEvent("a:b:c:go", { whenMissing: "START_IF_MISSING", correlate: corr, allowedNextStates: ["s", "t"] }, noop);
    assert.deepEqual(problems(b), ['timeout target "nowhere" not found']);
    const zero = defineProcess("a:b:c")
      .name("n")
      .initialState("s")
      .state("s", { timeout: { afterMs: 0, to: "t" } })
      .terminal("t", "COMPLETED")
      .onEvent("a:b:c:go", { whenMissing: "START_IF_MISSING", correlate: corr, allowedNextStates: ["s"] }, noop);
    assert.deepEqual(problems(zero), ['state "s": the timeout must be positive']);
  });

  it("needs a terminal state and a starting trigger", () => {
    const noTerminal = defineProcess("a:b:c")
      .name("n")
      .initialState("s")
      .state("s")
      .onEvent("a:b:c:go", { whenMissing: "START_IF_MISSING", correlate: corr, allowedNextStates: ["s"] }, noop);
    assert.deepEqual(problems(noTerminal), ["at least one terminal state is required"]);
    const noStarter = defineProcess("a:b:c")
      .name("n")
      .initialState("s")
      .state("s")
      .terminal("t", "COMPLETED")
      .onEvent("a:b:c:go", { from: ["s"], correlate: corr, allowedNextStates: ["t"] }, noop);
    assert.deepEqual(problems(noStarter), ["at least one trigger must use StartIfMissing"]);
  });

  it("each trigger needs correlation, known from states and known next states", () => {
    const b = defineProcess("a:b:c")
      .name("n")
      .initialState("s")
      .state("s")
      .terminal("t", "COMPLETED")
      .onEvent("a:b:c:go", { whenMissing: "START_IF_MISSING", correlate: corr, allowedNextStates: ["s", "t"] }, noop)
      .onEvent("a:b:c:no-key", { from: ["s"], correlate: [], allowedNextStates: ["t"] }, noop)
      .onEvent("a:b:c:bad-from", { from: ["ghost"], correlate: corr, allowedNextStates: ["t"] }, noop)
      .onEvent("a:b:c:bad-next", { from: ["s"], correlate: corr, allowedNextStates: ["ghost2"] }, noop);
    assert.deepEqual(problems(b), [
      "trigger a:b:c:no-key requires correlation extractors",
      'unknown from state "ghost"',
      'unknown nextState "ghost2"',
    ]);
  });

  it("barriers need both states to exist", () => {
    assert.deepEqual(problems(good().barrier("nope", ["x"], "t")), ['barrier state "nope" not found']);
    assert.deepEqual(problems(good().barrier("s", ["x"], "nope")), ['barrier target "nope" not found']);
    assert.deepEqual(problems(good().barrier("nope", ["x"], "nope2")), [
      'barrier state "nope" not found',
      'barrier target "nope2" not found',
    ]);
  });

  it("every state must be reachable; barriers and timeouts count as edges; the list is sorted", () => {
    const b = good().state("zz").state("aa").state("viaTimeout").state("viaBarrier");
    assert.deepEqual(problems(b), ["unreachable states: aa, viaBarrier, viaTimeout, zz"]);
    const ok = good()
      .state("viaTimeout")
      .state("viaBarrier")
      .state("k", { timeout: { afterMs: 1000, to: "viaTimeout" } })
      .barrier("s", ["f"], "viaBarrier")
      .barrier("s", ["g"], "k");
    assert.equal(ok.build().ok, true);
  });

  it("reachability is not reported while other problems stand (the edges would be incomplete)", () => {
    assert.deepEqual(problems(good().state("orphan").name("")), ["name is required"]);
  });

  it("an ANY_ACTIVE source reaches from every state that is not terminal", () => {
    const b = defineProcess("a:b:c")
      .name("n")
      .initialState("s")
      .state("s")
      .state("mid")
      .terminal("t", "COMPLETED")
      .terminal("c", "CANCELLED")
      .onEvent("a:b:c:go", { whenMissing: "START_IF_MISSING", correlate: corr, allowedNextStates: ["s"] }, noop)
      .onEvent("a:b:c:next", { from: ["s"], correlate: corr, allowedNextStates: ["mid"] }, noop)
      .onEvent("a:b:c:end", { from: ["mid"], correlate: corr, allowedNextStates: ["t"] }, noop)
      .onEvent("a:b:c:cancel", { from: ["ANY_ACTIVE"], correlate: corr, allowedNextStates: ["c"] }, noop);
    assert.equal(b.build().ok, true);
  });

  it("the problems carry the module and the process code", () => {
    const r = good("a:b").build();
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.error.kind, "startup-error");
      assert.deepEqual(r.error.problems[0], {
        message: "code must have 3 colon-separated segments",
        module: "process",
        key: "a:b",
      });
    }
  });
});

describe("rules beyond Go (contract and database limits)", () => {
  it("a state declared twice is reported", () => {
    assert.deepEqual(problems(good().state("s")), ['state "s" is declared twice']);
  });

  it("deferMaxWait must be above zero and at most one hour (contract section 4.1)", () => {
    const withWait = (ms: number) =>
      good().onEvent(
        "a:b:c:later",
        { from: ["s"], whenMissing: "DEFER_IF_MISSING", deferMaxWaitMs: ms, correlate: corr, allowedNextStates: ["t"] },
        noop,
      );
    assert.equal(withWait(3_600_000).build().ok, true);
    assert.deepEqual(problems(withWait(3_600_001)), [
      "trigger a:b:c:later: deferMaxWait must be above zero and at most 1h",
    ]);
    assert.deepEqual(problems(withWait(-1)), ["trigger a:b:c:later: deferMaxWait must be above zero and at most 1h"]);
    assert.deepEqual(problems(withWait(Number.NaN)), [
      "trigger a:b:c:later: deferMaxWait must be above zero and at most 1h",
    ]);
  });

  it("a trigger needs at least one from state, a client-scoped process a client code", () => {
    assert.deepEqual(
      problems(good().onEvent("a:b:c:nowhere", { correlate: corr, allowedNextStates: ["t"] }, noop)),
      ["trigger a:b:c:nowhere needs at least one from state"],
    );
    assert.deepEqual(problems(good().clientScoped()), ["a client-scoped process needs at least one client code"]);
    assert.deepEqual(problems(good().clientScoped("acme", " ")), ["a client code must not be blank"]);
  });

  it("a correlation extractor needs a key and a path; a barrier needs flags", () => {
    assert.deepEqual(
      problems(
        good().onEvent(
          "a:b:c:blank",
          { from: ["s"], correlate: [{ key: "", path: "$.x" }], allowedNextStates: ["t"] },
          noop,
        ),
      ),
      ["trigger a:b:c:blank: a correlation extractor needs a key and a path"],
    );
    assert.deepEqual(problems(good().barrier("s", [" "], "t")), ['barrier on "s" needs at least one named flag']);
  });

  it("a builder is not consumed by build: it can be built again after a fix", () => {
    const b = good("a:b");
    assert.equal(b.build().ok, false);
    assert.equal(b.build().ok, false);
  });
});

describe("a handler declared with parse functions", () => {
  it("never throws from build, whatever the arguments", () => {
    const r = defineProcess("a:b:c")
      .name("n")
      .initialState("s")
      .state("s")
      .terminal("t", "COMPLETED")
      .onEvent("a:b:c:go", { whenMissing: "START_IF_MISSING", correlate: corr, allowedNextStates: ["t", "s"] }, () =>
        Decision.noOp(),
      )
      .build();
    assert.equal(r.ok, true);
  });
});
