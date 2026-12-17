import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ClientId,
  CorrelationId,
  MemoryMetrics,
  createContext,
  memoryLogger,
  permission,
  PrincipalId,
} from "@seroni/core";
import { FakeClock } from "@seroni/testing";
import {
  ATTR_QUERY_TEXT,
  ATTR_TRUNCATED,
  KeepReason,
  MAX_ATTRS,
  MAX_ATTR_VALUE_BYTES,
  MAX_EVENTS,
  MAX_QUERY_TEXT_BYTES,
  MemoryExporter,
  Span,
  SpanKind,
  SpanStatus,
  TRACING_CAPTURE_KEY,
  Tracer,
  applyTraceKeep,
  attrInt,
  attrStr,
  current,
  currentSpan,
  findSpanAttr,
  parseTraceparent,
  rootOptionsFromIncoming,
  seededIdGenerator,
  startSpan,
  traced,
  tracedSync,
  type CaptureFlagReader,
  type Decision,
} from "../src/index.ts";

describe("AsyncLocalStorage span propagation", () => {
  it("propagates nested spans across async boundaries and isolates concurrent traces", async () => {
    const clock = FakeClock.atIso("2026-12-12T07:00:00Z");
    const recorder = new MemoryExporter();
    const tracerRes = Tracer.create({
      clock,
      ids: seededIdGenerator(1),
      sink: recorder.sink(),
      sampleRatio: 1.0,
    });
    assert.ok(tracerRes.ok);
    const tracer = tracerRes.value;

    // Outside any trace: no active span, startSpan returns noop
    assert.equal(current(), undefined);
    assert.equal(currentSpan(), undefined);
    const orphan = startSpan("orphan");
    assert.equal(orphan.isRecording(), false);
    orphan.end();

    const runTrace = async (label: string, delayMs: number): Promise<string> =>
      tracer.inRoot(SpanKind.SERVER, `GET /${label}`, undefined, async (root) => {
        const rootCtx = current();
        assert.ok(rootCtx);
        assert.equal(rootCtx.traceId, root.context().traceId);

        await traced(
          `child-${label}`,
          async (child) => {
            await new Promise((r) => setTimeout(r, delayMs));
            const insideChild = current();
            assert.ok(insideChild);
            assert.equal(insideChild.traceId, rootCtx.traceId);
            assert.equal(insideChild.spanId, child.context().spanId);

            tracedSync(`leaf-${label}`, (leaf) => {
              assert.equal(current()?.spanId, leaf.context().spanId);
              leaf.setOk();
            });
          },
          { kind: SpanKind.INTERNAL, attrs: [attrStr("label", label)] },
        );

        // Restored back to root after traced()
        assert.equal(current()?.spanId, root.context().spanId);
        return rootCtx.traceId;
      });

    const [traceA, traceB] = await Promise.all([runTrace("alpha", 15), runTrace("beta", 5)]);
    assert.notEqual(traceA, traceB);

    // Back outside trace
    assert.equal(current(), undefined);

    const spans = recorder.spans();
    assert.equal(spans.length, 6);

    const rootA = recorder.find("GET /alpha")!;
    const childA = recorder.find("child-alpha")!;
    const leafA = recorder.find("leaf-alpha")!;
    assert.equal(childA.traceId, rootA.traceId);
    assert.equal(childA.parentSpanId, rootA.spanId);
    assert.equal(leafA.traceId, rootA.traceId);
    assert.equal(leafA.parentSpanId, childA.spanId);
    assert.equal(leafA.status, SpanStatus.OK);

    const rootB = recorder.find("GET /beta")!;
    const childB = recorder.find("child-beta")!;
    const leafB = recorder.find("leaf-beta")!;
    assert.equal(childB.traceId, rootB.traceId);
    assert.equal(childB.parentSpanId, rootB.spanId);
    assert.equal(leafB.traceId, rootB.traceId);
    assert.equal(leafB.parentSpanId, childB.spanId);
  });
});

describe("Tracer keep rules, bounds, and TRACING_CAPTURE_KEY", () => {
  it("applies all 6 keep rules accurately", () => {
    const clock = FakeClock.atIso("2026-12-12T07:00:00Z");
    const decisions: Decision[] = [];
    const recorder = new MemoryExporter();

    const tracerRes = Tracer.create({
      clock,
      ids: seededIdGenerator(7),
      sink: recorder.sink(),
      decided: (d) => decisions.push(d),
      sampleRatio: 0.0,
      slowThresholdMs: 2_000,
    });
    assert.ok(tracerRes.ok);
    const tracer = tracerRes.value;

    // 0. Fast successful trace at ratio=0 -> NOT kept
    const fast = tracer.root(SpanKind.SERVER, "fast");
    clock.advanceMs(50);
    fast.end();
    assert.equal(decisions.at(-1)?.reason, KeepReason.NO);
    assert.equal(recorder.spans().length, 0);

    // 1. Error -> kept with reason ERROR
    const errored = tracer.root(SpanKind.SERVER, "errored");
    const child = tracer.startChild(errored, SpanKind.INTERNAL, "failing-step");
    child.fail("boom");
    child.end();
    errored.end();
    assert.equal(decisions.at(-1)?.reason, KeepReason.ERROR);
    assert.equal(recorder.spans().length, 2);

    // 2. Slow -> kept with reason SLOW; stream is exempt
    const slow = tracer.root(SpanKind.SERVER, "slow");
    clock.advanceMs(2_000);
    slow.end();
    assert.equal(decisions.at(-1)?.reason, KeepReason.SLOW);

    const stream = tracer.root(SpanKind.SERVER, "sse-stream");
    stream.markStream();
    clock.advanceMs(10_000);
    stream.end();
    assert.equal(decisions.at(-1)?.reason, KeepReason.NO);

    // 4. Operator capture flag (TRACING_CAPTURE_KEY) + gauges
    const metrics = new MemoryMetrics();
    const capturedClients = new Set<string>(["acme"]);
    const flags: CaptureFlagReader = {
      isEnabled(key, cx) {
        return key === TRACING_CAPTURE_KEY && capturedClients.has(cx.client);
      },
      tracingCaptureStats() {
        return { clients: capturedClients.size, all: false };
      },
    };
    tracer.attachFlags(flags, metrics);

    const acmeCtx = createContext({
      client: ClientId.of("acme"),
      correlation: CorrelationId.of("corr-1"),
    });
    const otherCtx = createContext({
      client: ClientId.of("other"),
      correlation: CorrelationId.of("corr-2"),
    });

    const capSpan = tracer.root(SpanKind.SERVER, "captured");
    tracer.applyContext(capSpan, acmeCtx);
    assert.equal(capSpan.context().sampled, true);
    capSpan.end();
    assert.equal(decisions.at(-1)?.reason, KeepReason.CAPTURE);

    const nonCapSpan = tracer.root(SpanKind.SERVER, "not-captured");
    tracer.applyContext(nonCapSpan, otherCtx);
    assert.equal(nonCapSpan.context().sampled, false);
    nonCapSpan.end();
    assert.equal(decisions.at(-1)?.reason, KeepReason.NO);

    const snap = metrics.snapshot();
    const clientsGauge = snap.families.find((f) => f.name === "fw_tracing_capture_clients");
    const allGauge = snap.families.find((f) => f.name === "fw_tracing_capture_all");
    assert.equal(clientsGauge?.series[0]?.kind === "gauge" && clientsGauge.series[0].value, 1);
    assert.equal(allGauge?.series[0]?.kind === "gauge" && allGauge.series[0].value, 0);

    // 5. X-Trace-Keep: 1 with vs without permission
    const permittedCtx = createContext({
      client: ClientId.of("other"),
      correlation: CorrelationId.of("corr-3"),
      principal: {
        id: PrincipalId.of("usr_1"),
        kind: "user",
        permissions: [permission("orders:admin:tracing:capture")],
      },
    });
    const unpermittedCtx = createContext({
      client: ClientId.of("other"),
      correlation: CorrelationId.of("corr-4"),
      principal: {
        id: PrincipalId.of("usr_2"),
        kind: "user",
        permissions: [permission("orders:read:items")],
      },
    });

    const askedOk = tracer.root(SpanKind.SERVER, "asked-ok");
    applyTraceKeep(askedOk, { "X-Trace-Keep": "1" }, permittedCtx, "orders");
    assert.equal(askedOk.context().sampled, true);
    askedOk.end();
    assert.equal(decisions.at(-1)?.reason, KeepReason.ASKED);

    const askedDenied = tracer.root(SpanKind.SERVER, "asked-denied");
    applyTraceKeep(askedDenied, { "X-Trace-Keep": "1" }, unpermittedCtx, "orders");
    assert.equal(askedDenied.context().sampled, false);
    askedDenied.end();
    assert.equal(decisions.at(-1)?.reason, KeepReason.NO);

    // 6. Verified vs unverified caller sampled flag
    const caller = parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")!;
    const unverifiedSpan = tracer.root(SpanKind.SERVER, "unverified", {
      parent: caller,
      verified: false,
    });
    assert.equal(unverifiedSpan.context().traceId, caller.traceId);
    assert.equal(unverifiedSpan.context().sampled, false);
    unverifiedSpan.end();
    assert.equal(decisions.at(-1)?.reason, KeepReason.NO);

    const verifiedSpan = tracer.root(SpanKind.SERVER, "verified", {
      parent: caller,
      verified: true,
    });
    assert.equal(verifiedSpan.context().sampled, true);
    verifiedSpan.end();
    assert.equal(decisions.at(-1)?.reason, KeepReason.CALLER);
  });

  it("links late outbox deliveries (>1h) to producer in a fresh trace", () => {
    const clock = FakeClock.atIso("2026-12-12T10:00:00Z");
    const recorder = new MemoryExporter();
    const tracer = Tracer.create({
      clock,
      ids: seededIdGenerator(9),
      sink: recorder.sink(),
      sampleRatio: 1.0,
    });
    assert.ok(tracer.ok);

    const producer = parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")!;
    const twoHoursAgoSec = Math.floor(Number(clock.now()) / 1000) - 7200;
    const lateIncoming = { ...producer, traceState: `fw=t${twoHoursAgoSec}` };

    const opts = rootOptionsFromIncoming(lateIncoming, true, clock.now());
    const root = tracer.value.root(SpanKind.CONSUMER, "dispatch late", opts);
    root.end();

    const span = recorder.find("dispatch late")!;
    assert.notEqual(span.traceId, producer.traceId);
    assert.equal(span.parentSpanId, undefined);
    assert.deepEqual(span.links, [{ traceId: producer.traceId, spanId: producer.spanId }]);
  });

  it("enforces MAX_ATTRS, MAX_EVENTS, byte truncation, maxSpans, unclosed warning, and maxPartAge", () => {
    const clock = FakeClock.atIso("2026-12-12T07:00:00Z");
    const logger = memoryLogger(clock);
    const recorder = new MemoryExporter();
    const tracerRes = Tracer.create({
      clock,
      ids: seededIdGenerator(11),
      sink: recorder.sink(),
      sampleRatio: 1.0,
      maxSpans: 3,
      maxPartAgeMs: 60_000,
      logger,
    });
    assert.ok(tracerRes.ok);
    const tracer = tracerRes.value;

    // Attributes, events, UTF-8 byte limits, and maxSpans truncation
    const root = tracer.root(SpanKind.INTERNAL, "bounded-root");
    for (let i = 0; i < MAX_ATTRS + 5; i++) {
      root.setAttr(attrStr(`k${i}`, "v"));
    }
    // Overwriting an existing key does not drop
    root.setAttr(attrStr("k0", "😀".repeat(80))); // 320 UTF-8 bytes -> cut to <= 200 without splitting emoji
    root.setAttr(attrStr("k1", "x"));
    for (let i = 0; i < MAX_EVENTS + 4; i++) {
      root.addEvent(`ev-${i}`, [attrInt("i", i)]);
    }

    // DB query text allows up to 4000 bytes
    const dbSpan = tracer.startChild(root, SpanKind.CLIENT, "db SELECT", [
      attrStr(ATTR_QUERY_TEXT, "a".repeat(5000)),
    ]);
    dbSpan.end();

    // Exceed maxSpans (3) + leave one child unclosed twice to verify warn-once
    for (let i = 0; i < 4; i++) {
      const c = tracer.startChild(root, SpanKind.INTERNAL, `child-${i}`);
      c.end();
    }
    const leaked1 = tracer.startChild(root, SpanKind.INTERNAL, "forgot-to-end");
    assert.equal(leaked1.isRecording(), true);
    root.end();
    assert.equal(leaked1.isRecording(), false);

    // Second unclosed span with same name should not warn again
    const root2 = tracer.root(SpanKind.INTERNAL, "second-root");
    tracer.startChild(root2, SpanKind.INTERNAL, "forgot-to-end");
    root2.end();

    const warnings = logger.records.filter((r) => r.level === "warn");
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]?.fields["span"], "forgot-to-end");

    const finishedRoot = recorder.find("bounded-root")!;
    assert.equal(finishedRoot.attrs.length, MAX_ATTRS);
    assert.equal(finishedRoot.droppedAttrs, 5);
    assert.equal(finishedRoot.events.length, MAX_EVENTS);
    assert.equal(finishedRoot.droppedEvents, 4);
    const k0Val = findSpanAttr(finishedRoot, "k0");
    assert.equal(k0Val?.kind, "string");
    if (k0Val?.kind === "string") {
      assert.ok(Buffer.byteLength(k0Val.value, "utf8") <= MAX_ATTR_VALUE_BYTES);
      assert.equal(Buffer.byteLength(k0Val.value, "utf8") % 4, 0);
    }
    const finishedDb = recorder.find("db SELECT")!;
    const qVal = findSpanAttr(finishedDb, ATTR_QUERY_TEXT);
    assert.equal(qVal?.kind, "string");
    if (qVal?.kind === "string") {
      assert.equal(Buffer.byteLength(qVal.value, "utf8"), MAX_QUERY_TEXT_BYTES);
    }
    // Root was truncated (note: ATTR_TRUNCATED might have been dropped since root had 32 attrs already; test separately with space)
    recorder.clear();

    const rTrunc = tracer.root(SpanKind.INTERNAL, "trunc-root");
    for (let i = 0; i < 5; i++) {
      tracer.startChild(rTrunc, SpanKind.INTERNAL, `s-${i}`).end();
    }
    rTrunc.end();
    const tRoot = recorder.find("trunc-root")!;
    assert.deepEqual(findSpanAttr(tRoot, ATTR_TRUNCATED), { kind: "bool", value: true });

    // maxPartAgeMs flushes long-running parts in groups before root ends
    recorder.clear();
    const longRoot = tracer.root(SpanKind.INTERNAL, "long-job");
    const step1 = tracer.startChild(longRoot, SpanKind.INTERNAL, "step-1");
    clock.advanceMs(65_000);
    step1.setOk();
    step1.end();
    assert.equal(recorder.batches().length, 1);
    assert.equal(recorder.spans()[0]?.name, "step-1");

    longRoot.setName("long-job-done");
    longRoot.end();
    assert.equal(recorder.batches().length, 2);
    assert.equal(recorder.spans()[1]?.name, "long-job-done");
  });

  it("propagates IDs on noop tracer without recording spans", () => {
    const clock = FakeClock.atIso("2026-12-12T07:00:00Z");
    const tracer = Tracer.noop(clock, seededIdGenerator(5));
    assert.equal(tracer.isRecording(), false);

    const root = tracer.root(SpanKind.SERVER, "GET /ping");
    assert.equal(root.isRecording(), false);
    assert.equal(root.context().traceId.length, 32);

    const child = tracer.startChild(root, SpanKind.INTERNAL, "work");
    assert.equal(child.context().traceId, root.context().traceId);
    assert.notEqual(child.context().spanId, root.context().spanId);
    child.end();
    root.end();

    // Span.noop() is safe for all mutations
    const noop = Span.noop();
    noop.setName("x");
    noop.setAttr(attrStr("a", "b"));
    noop.addEvent("e");
    noop.fail("err");
    noop.end();
  });
});
