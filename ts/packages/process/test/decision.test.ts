import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { instantFromMillis, err, ok } from "@seroni/core";
import { Decision, defineProcess, parseDecisionRequest, type DecisionResponse } from "../src/index.ts";
import { advance, decisionRequest } from "../src/testkit.ts";
import { unwrap } from "./fixtures.ts";

describe("Decision constructors and wire JSON (field order and omissions as Go's struct)", () => {
  it("goTo carries the state, keys, flags, attributes, jobs, events and a timeout", () => {
    const resp = unwrap(
      Decision.goTo("done", { n: 1 })
        .bindKey("k", "v")
        .setFlag("f")
        .attribute("a", "b")
        .dispatch("a:c", { z: 1, a: "<x>" }, { messageGroup: "grp", idempotencyKeySuffix: "qa-1" })
        .emitEvent("a:b:c:d", { x: 1 }, "subj")
        .timeout(90_000, "lbl")
        .toResponse(),
    );
    assert.equal(
      JSON.stringify(resp),
      '{"outcome":"TRANSITION","nextState":"done","data":{"n":1},"bindKeys":{"k":"v"},"setFlags":["f"],' +
        '"attributes":{"a":"b"},"dispatchJobs":[{"code":"a:c","messageGroup":"grp","idempotencyKeySuffix":"qa-1",' +
        '"payload":{"z":1,"a":"<x>"}}],"events":[{"eventType":"a:b:c:d","subject":"subj","data":{"x":1}}],' +
        '"timeout":{"after":"90s","label":"lbl"}}',
    );
  });

  it("noOp, defer and fail match Go's output for the same calls", () => {
    assert.equal(JSON.stringify(unwrap(Decision.noOp().toResponse())), '{"outcome":"NO_OP"}');
    // go: process.Defer[S](1500*time.Millisecond, "why") -> delaySeconds 1
    assert.equal(
      JSON.stringify(unwrap(Decision.defer(1500, "why").toResponse())),
      '{"outcome":"DEFER","delaySeconds":1,"reason":"why"}',
    );
    assert.equal(
      JSON.stringify(unwrap(Decision.fail("E1", "bad").toResponse())),
      '{"outcome":"FAIL","errorCode":"E1","message":"bad"}',
    );
  });

  it("defer waits whole seconds, at least one; an empty reason and message are left out", () => {
    assert.equal(unwrap(Decision.defer(0).toResponse()).delaySeconds, 1);
    assert.equal(unwrap(Decision.defer(-50).toResponse()).delaySeconds, 1);
    assert.equal(unwrap(Decision.defer(30_999).toResponse()).delaySeconds, 30);
    assert.equal(unwrap(Decision.defer(Number.NaN).toResponse()).delaySeconds, 1);
    assert.equal("reason" in unwrap(Decision.defer(5000).toResponse()), false);
    assert.equal("message" in unwrap(Decision.fail("E").toResponse()), false);
  });

  it("goTo without data leaves data out, so the stored state is not replaced", () => {
    assert.equal("data" in unwrap(Decision.goTo("x").toResponse()), false);
    assert.deepEqual(unwrap(Decision.goTo("x", null).toResponse()).data, null);
  });

  it("is immutable: a method returns a new decision and leaves the old one as it was", () => {
    const base = Decision.goTo("x");
    const more = base.setFlag("f").bindKey("k", "v");
    assert.equal(unwrap(base.toResponse()).setFlags, undefined);
    assert.deepEqual(unwrap(more.toResponse()).setFlags, ["f"]);
  });

  it("binding the same key or attribute again replaces the value, flags keep their order", () => {
    const r = unwrap(
      Decision.goTo("x").bindKey("k", "1").bindKey("k", "2").attribute("a", "1").attribute("a", "2").setFlag("b").setFlag("a").toResponse(),
    );
    assert.deepEqual(r.bindKeys, { k: "2" });
    assert.deepEqual(r.attributes, { a: "2" });
    assert.deepEqual(r.setFlags, ["b", "a"]);
  });

  it("a job's scheduledFor is RFC 3339 UTC; an absent payload is left out, a null one is kept", () => {
    const at = instantFromMillis(Date.UTC(2026, 11, 11, 10, 42, 0));
    const r = unwrap(
      Decision.goTo("x").dispatch("a:b", undefined, { scheduledFor: at }).dispatch("a:c", null).toResponse(),
    );
    assert.deepEqual(r.dispatchJobs, [
      { code: "a:b", scheduledFor: "2026-12-11T10:42:00Z" },
      { code: "a:c", payload: null },
    ]);
  });

  it("a timeout override writes whole hours, minutes or seconds", () => {
    assert.equal(unwrap(Decision.goTo("x").timeout(2 * 3600_000).toResponse()).timeout?.after, "2h");
    assert.deepEqual(unwrap(Decision.goTo("x").timeout(120_000, "").toResponse()).timeout, { after: "2m" });
  });
});

describe("Decision validation reports every problem", () => {
  it("a transition without a next state, a blank code, a job whose payload is not JSON", () => {
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    const r = Decision.goTo("  ", 1n)
      .bindKey("", "")
      .bindKey("k", "x".repeat(256))
      .setFlag(" ")
      .attribute("", "v")
      .dispatch("", circular)
      .emitEvent(" ", () => 1)
      .timeout(0)
      .toResponse();
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.error.code, "INVALID_DECISION");
      assert.equal(
        r.error.message,
        "invalid decision: a transition needs a next state; bound key names must be 1 to 63 characters; " +
          "bound key values must be 1 to 255 characters; bound key values must be 1 to 255 characters; " +
          "a flag name must not be blank; an attribute name must not be blank; " +
          "dispatch job 0: the code must not be blank; dispatch job 0: the payload is not JSON; " +
          "event 0: the event type must not be blank; event 0: the data is not JSON; the state data is not JSON; a timeout override must be positive",
      );
    }
  });

  it("a failure needs a code of at most 100 characters; a key value counts code points, not UTF-16 units", () => {
    const noCode = Decision.fail(" ", "m").toResponse();
    assert.equal(noCode.ok, false);
    if (!noCode.ok) assert.equal(noCode.error.message, "invalid decision: a failure needs an error code");
    const long = Decision.fail("x".repeat(101)).toResponse();
    assert.equal(long.ok, false);
    assert.equal(Decision.fail("x".repeat(100)).toResponse().ok, true);
    // 255 emoji are 510 UTF-16 units but 255 characters.
    assert.equal(Decision.goTo("x").bindKey("k", "\u{1F600}".repeat(255)).toResponse().ok, true);
    assert.equal(Decision.goTo("x").bindKey("k", "\u{1F600}".repeat(256)).toResponse().ok, false);
  });

  it("the message of an invalid decision never repeats a value", () => {
    const r = Decision.goTo("x").bindKey("secret-key-name", "").toResponse();
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok(!r.error.message.includes("secret-key-name"));
  });
});

describe("parseDecisionRequest", () => {
  const minimal = {
    protocolVersion: 1,
    processCode: "a:b:c",
    processVersion: 2,
    instance: { id: "pmi_1", clientId: "clt_1", state: "s" },
    trigger: { kind: "EVENT" },
  };

  it("takes the zero value for what is absent, like Go's decoder", () => {
    const r = unwrap(parseDecisionRequest(minimal));
    assert.equal(r.instance.isNew, false);
    assert.deepEqual(r.instance.keys, {});
    assert.deepEqual(r.instance.flags, []);
    assert.equal(r.instance.version, 0);
    assert.equal(r.instance.correlationId, "");
    assert.equal(r.trigger.eventType, undefined);
    assert.equal(r.scenarioCode, undefined);
  });

  it("reads the full request of contract section 5.2", () => {
    const r = unwrap(
      parseDecisionRequest({
        protocolVersion: 1,
        processCode: "acme-int:fulfil:acme-qa-fulfilment",
        processVersion: 2,
        scenarioCode: "fulfil:orders:fulfilment-lifecycle",
        instance: {
          id: "pmi_0H8XYZ1234567", clientId: "clt_0H8ACME000001", clientCode: "acme", isNew: false,
          state: "awaiting_pick", version: 3, correlationId: "cor_0H8ORD0000999",
          keys: { order_id: "ORD-999" }, flags: ["picked"], data: { orderValueCents: 250000 },
          createdAt: "2026-12-11T10:00:00Z",
        },
        trigger: {
          kind: "EVENT", eventId: "evt_0H8EVT0000444", eventType: "warehouse:picking:order:picked",
          occurredAt: "2026-12-11T10:42:00Z", data: { orderId: "ORD-999", pickedItems: 12 },
        },
      }),
    );
    assert.equal(r.instance.clientCode, "acme");
    assert.deepEqual(r.instance.flags, ["picked"]);
    assert.deepEqual(r.instance.data, { orderValueCents: 250000 });
    assert.equal(r.trigger.occurredAt, "2026-12-11T10:42:00Z");
  });

  it("a key named __proto__ stays a key", () => {
    const r = unwrap(
      parseDecisionRequest({ ...minimal, instance: { ...minimal.instance, keys: JSON.parse('{"__proto__":"x"}') } }),
    );
    assert.equal(Object.hasOwn(r.instance.keys, "__proto__"), true);
  });

  it("reports every wrong type together", () => {
    const r = parseDecisionRequest({
      protocolVersion: "1",
      processCode: 7,
      processVersion: -1,
      instance: { id: 1, keys: { a: 2 }, flags: [3], isNew: "yes", createdAt: "yesterday" },
      trigger: { kind: 4, occurredAt: "soon" },
    });
    assert.deepEqual(r, {
      ok: false,
      error: [
        "protocolVersion must be a non-negative integer",
        "processVersion must be a non-negative integer",
        "processCode must be a string",
        "instance.keys values must be strings",
        "instance.flags entries must be strings",
        "instance.isNew must be a boolean",
        "instance.createdAt must be an RFC 3339 time",
        "instance.id must be a string",
        "trigger.occurredAt must be an RFC 3339 time",
        "trigger.kind must be a string",
      ],
    });
  });

  it("refuses a body that is not an object, a missing instance or trigger", () => {
    assert.deepEqual(parseDecisionRequest([]), err(["the request must be a JSON object"]));
    assert.deepEqual(parseDecisionRequest("x"), err(["the request must be a JSON object"]));
    assert.deepEqual(parseDecisionRequest({ protocolVersion: 1 }), err(["instance must be an object", "trigger must be an object"]));
  });
});

describe("handleDecision: which trigger answers", () => {
  const seen: string[] = [];
  const spec = unwrap(
    defineProcess<{ n: number }>("a:b:c")
      .name("n")
      .initialState("s")
      .state("s")
      .state("m")
      .terminal("t", "COMPLETED")
      .terminal("c", "CANCELLED")
      .onEvent(
        "a:b:c:start",
        { whenMissing: "START_IF_MISSING", correlate: [{ key: "id", path: "$.id" }], allowedNextStates: ["s"] },
        () => {
          seen.push("start");
          return Decision.goTo("s", { n: 1 });
        },
      )
      .onEvent(
        "a:b:c:move",
        { from: ["s"], correlate: [{ key: "id", path: "$.id" }], allowedNextStates: ["m"] },
        () => {
          seen.push("move-from-s");
          return Decision.goTo("m");
        },
      )
      .onEvent(
        "a:b:c:move",
        { from: ["m"], correlate: [{ key: "id", path: "$.id" }], allowedNextStates: ["t"] },
        () => {
          seen.push("move-from-m");
          return Decision.goTo("t");
        },
      )
      .onEvent(
        "a:b:c:end",
        { from: ["ANY_ACTIVE"], correlate: [{ key: "id", path: "$.id" }], allowedNextStates: ["c"] },
        () => {
          seen.push("any");
          return Decision.goTo("c");
        },
      )
      .onEvent(
        "a:b:c:end",
        { from: ["m"], correlate: [{ key: "id", path: "$.id" }], allowedNextStates: ["t"] },
        () => {
          seen.push("end-from-m");
          return Decision.goTo("t");
        },
      )
      .onEvent(
        "a:b:c:quiet",
        { from: ["s"], correlate: [{ key: "id", path: "$.id" }], allowedNextStates: ["s"] },
        () => undefined,
      )
      .build(),
  );
  const ask = async (state: string, eventType: string | undefined, isNew = false) =>
    unwrap(
      await spec.handleDecision(
        decisionRequest({
          processCode: "a:b:c",
          instance: { state, isNew },
          trigger: eventType === undefined ? { kind: "TIMEOUT", timeoutLabel: "sla" } as never : { eventType },
        }),
      ),
    );

  it("a new instance takes a trigger that starts, an existing one the trigger for its state", async () => {
    seen.length = 0;
    assert.equal((await ask("s", "a:b:c:start", true)).nextState, "s");
    assert.equal((await ask("s", "a:b:c:move")).nextState, "m");
    assert.equal((await ask("m", "a:b:c:move")).nextState, "t");
    assert.deepEqual(seen, ["start", "move-from-s", "move-from-m"]);
  });

  it("a trigger for the instance's state wins over ANY_ACTIVE, whichever is declared first", async () => {
    seen.length = 0;
    assert.equal((await ask("m", "a:b:c:end")).nextState, "t");
    assert.equal((await ask("s", "a:b:c:end")).nextState, "c");
    assert.deepEqual(seen, ["end-from-m", "any"]);
  });

  it("an event nobody listens to, a state nobody handles, a request without an event type: NO_OP", async () => {
    seen.length = 0;
    assert.deepEqual(await ask("s", "a:b:c:unknown"), { outcome: "NO_OP" });
    assert.deepEqual(await ask("t", "a:b:c:move"), { outcome: "NO_OP" });
    assert.deepEqual(await ask("s", undefined), { outcome: "NO_OP" });
    assert.deepEqual(seen, []);
  });

  it("a handler that returns nothing is a NO_OP", async () => {
    assert.deepEqual(await ask("s", "a:b:c:quiet"), { outcome: "NO_OP" });
  });

  it("a new instance does not match a trigger for a state it is not in, unless that is its state", async () => {
    assert.deepEqual(await ask("m", "a:b:c:start", true), { outcome: "TRANSITION", nextState: "s", data: { n: 1 } });
    assert.deepEqual(await ask("m", "a:b:c:start", false), { outcome: "NO_OP" });
  });
});

describe("handleDecision: reading state and event data, and failing", () => {
  const build = (
    parseState: ((raw: unknown) => ReturnType<typeof ok<{ n: number }>> | ReturnType<typeof err<string>>) | undefined,
    parse: ((raw: unknown) => ReturnType<typeof ok<{ id: string }>> | ReturnType<typeof err<string>>) | undefined,
    handler: (n: number | undefined, id: string | undefined) => Decision<{ n: number }> | Promise<Decision<{ n: number }>>,
  ) => {
    const b = defineProcess<{ n: number }>("a:b:c")
      .name("n")
      .initialState("s")
      .state("s")
      .terminal("t", "COMPLETED");
    if (parseState) b.parseState(parseState);
    return unwrap(
      b
        .onEvent<{ id: string }>(
          "a:b:c:go",
          {
            whenMissing: "START_IF_MISSING",
            correlate: [{ key: "id", path: "$.id" }],
            allowedNextStates: ["s", "t"],
            ...(parse ? { parse } : {}),
          },
          (inst, ev) => handler(inst.data?.n, ev.id),
        )
        .build(),
    );
  };
  const req = (data: unknown, instData: unknown) =>
    decisionRequest({
      processCode: "a:b:c",
      instance: { state: "s", isNew: true, ...(instData !== undefined ? { data: instData } : {}) },
      trigger: { eventType: "a:b:c:go", ...(data !== undefined ? { data } : {}) },
    });

  it("passes stored state and event payload to an async handler", async () => {
    const spec = build(undefined, undefined, async (n, id) => Decision.goTo("t", { n: (n ?? 0) + 1 }).setFlag(id ?? "-"));
    const r = unwrap(await spec.handleDecision(req({ id: "X" }, { n: 41 })));
    assert.deepEqual(r, { outcome: "TRANSITION", nextState: "t", data: { n: 42 }, setFlags: ["X"] });
  });

  it("an absent or null payload is {}; absent stored state is undefined", async () => {
    const spec = build(undefined, undefined, (n, id) => Decision.goTo("t", { n: n === undefined && id === undefined ? 7 : 0 }));
    assert.equal(unwrap(await spec.handleDecision(req(undefined, undefined))).data !== undefined, true);
    assert.deepEqual(unwrap(await spec.handleDecision(req(undefined, undefined))).data, { n: 7 });
    assert.deepEqual(unwrap(await spec.handleDecision(req(null, null))).data, { n: 7 });
  });

  it("a payload the parse function refuses is DECODE_EVENT; the message holds no data", async () => {
    const spec = build(undefined, (raw) => (typeof (raw as { id?: unknown }).id === "string" ? ok({ id: "x" }) : err("id missing")), () => Decision.noOp());
    const r = await spec.handleDecision(req({ id: 5, secret: "s3cret" }, undefined));
    assert.deepEqual(r, { ok: false, error: { code: "DECODE_EVENT", message: "the a:b:c:go payload could not be read" } });
    // An absent payload is {} and goes through parse too, as in Rust.
    const none = await spec.handleDecision(req(undefined, undefined));
    assert.equal(none.ok, false);
  });

  it("a stored state the parse function refuses is DECODE_STATE", async () => {
    const spec = build((raw) => (typeof (raw as { n?: unknown }).n === "number" ? ok({ n: 1 }) : err("n")), undefined, () => Decision.noOp());
    const r = await spec.handleDecision(req({ id: "x" }, { n: "no" }));
    assert.deepEqual(r, { ok: false, error: { code: "DECODE_STATE", message: "the stored process state could not be read" } });
  });

  it("a handler that throws, sync or async, is HANDLER_FAILED with the cause kept apart", async () => {
    const boom = new Error("db password is hunter2");
    const spec = build(undefined, undefined, () => {
      throw boom;
    });
    const r = await spec.handleDecision(req({ id: "x" }, undefined));
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.error.code, "HANDLER_FAILED");
      assert.equal(r.error.message, "the a:b:c:go handler failed");
      assert.equal(r.error.cause, boom);
    }
    const spec2 = build(undefined, undefined, async () => {
      throw new Error("x");
    });
    const r2 = await spec2.handleDecision(req({ id: "x" }, undefined));
    assert.equal(r2.ok === false && r2.error.code, "HANDLER_FAILED");
  });

  it("an invalid decision from a handler is INVALID_DECISION", async () => {
    const spec = build(undefined, undefined, () => Decision.goTo<{ n: number }>(""));
    const r = await spec.handleDecision(req({ id: "x" }, undefined));
    assert.equal(r.ok === false && r.error.code, "INVALID_DECISION");
  });

  it("handleDecisionJson refuses text that is not JSON, has a repeated key, or is not a request", async () => {
    const spec = build(undefined, undefined, () => Decision.noOp());
    for (const body of ["{", '{"a":1,"a":2}', "[]", '{"protocolVersion":1}']) {
      const r = await spec.handleDecisionJson(body);
      assert.equal(r.ok === false && r.error.code, "MALFORMED_REQUEST", body);
    }
  });
});

describe("testkit", () => {
  it("advance applies state, data, bound keys and flags of a transition, and nothing else", () => {
    const inst = decisionRequest({ processCode: "a:b:c", instance: { state: "s", keys: { a: "1" }, flags: ["x"] }, trigger: { eventType: "a:b:c:d" } }).instance;
    const resp: DecisionResponse = { outcome: "TRANSITION", nextState: "m", data: { n: 2 }, bindKeys: { b: "2" }, setFlags: ["x", "y"] };
    const next = advance(inst, resp);
    assert.deepEqual(
      { state: next.state, keys: next.keys, flags: next.flags, data: next.data, version: next.version, isNew: next.isNew },
      { state: "m", keys: { a: "1", b: "2" }, flags: ["x", "y"], data: { n: 2 }, version: 2, isNew: false },
    );
    assert.equal(advance(inst, { outcome: "NO_OP" }), inst);
  });
});
