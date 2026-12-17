import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { instantFromMillis } from "@seroni/core";
import {
  INVALID_SPAN_CONTEXT,
  LATE_AFTER_MS,
  SpanId,
  TraceFlags,
  TraceId,
  createSpanContext,
  extractHeaders,
  formatTraceparent,
  injectHeaders,
  injectOutgoingHeaders,
  isLateDelivery,
  isValidSpanContext,
  outboxHeaders,
  outboxHeadersAt,
  parseTraceparent,
  randomIdGenerator,
  seededIdGenerator,
  stateWithoutWrittenAt,
  stateWrittenAt,
  validTracestate,
  writtenAt,
} from "../src/index.ts";

const TRACE_HEX = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN_HEX = "00f067aa0ba902b7";

describe("ids", () => {
  it("parses and round-trips valid TraceId and SpanId", () => {
    const tid = TraceId.parseHex(TRACE_HEX);
    assert.equal(tid, TRACE_HEX);
    assert.equal(TraceId.isZero(tid!), false);
    assert.equal(TraceId.fromBytes(TraceId.toBytes(tid!)), TRACE_HEX);

    const sid = SpanId.parseHex(SPAN_HEX);
    assert.equal(sid, SPAN_HEX);
    assert.equal(SpanId.isZero(sid!), false);
    assert.equal(SpanId.fromBytes(SpanId.toBytes(sid!)), SPAN_HEX);

    assert.equal(TraceId.parse(TRACE_HEX).ok, true);
    assert.equal(SpanId.parse(SPAN_HEX).ok, true);
  });

  it("rejects all-zero, uppercase, wrong-length, and non-hex IDs", () => {
    assert.equal(TraceId.parseHex("0".repeat(32)), undefined);
    assert.equal(SpanId.parseHex("0".repeat(16)), undefined);
    assert.equal(TraceId.parseHex(TRACE_HEX.toUpperCase()), undefined);
    assert.equal(SpanId.parseHex(SPAN_HEX.toUpperCase()), undefined);
    assert.equal(TraceId.parseHex("abcd"), undefined);
    assert.equal(SpanId.parseHex("abcd"), undefined);
    assert.equal(TraceId.parse("g".repeat(32)).ok, false);
    assert.equal(SpanId.parse("z".repeat(16)).ok, false);
  });

  it("generates deterministic non-zero IDs when seeded and random non-zero IDs by default", () => {
    const a = seededIdGenerator(42);
    const b = seededIdGenerator(42);
    for (let i = 0; i < 16; i++) {
      const t1 = a.traceId();
      const t2 = b.traceId();
      assert.equal(t1, t2);
      assert.equal(TraceId.isZero(t1), false);
      const s1 = a.spanId();
      const s2 = b.spanId();
      assert.equal(s1, s2);
      assert.equal(SpanId.isZero(s1), false);
    }

    const rnd = randomIdGenerator();
    const seen = new Set<string>();
    for (let i = 0; i < 32; i++) {
      const tid = rnd.traceId();
      assert.equal(tid.length, 32);
      assert.equal(TraceId.isZero(tid), false);
      seen.add(tid);
    }
    assert.equal(seen.size, 32);
  });

  it("formats TraceFlags sampled bit only", () => {
    assert.equal(TraceFlags.isSampled(0x00), false);
    assert.equal(TraceFlags.isSampled(0x01), true);
    assert.equal(TraceFlags.isSampled(0xfe), false);
    assert.equal(TraceFlags.isSampled(0x03), true);
    assert.equal(TraceFlags.format(0xfe), "00");
    assert.equal(TraceFlags.format(0x03), "01");
  });
});

describe("W3C Trace Context wire format", () => {
  it("reads and writes back version 00 traceparent", () => {
    for (const flags of ["00", "01"]) {
      const input = `00-${TRACE_HEX}-${SPAN_HEX}-${flags}`;
      const sc = parseTraceparent(input);
      assert.ok(sc);
      assert.equal(sc.traceId, TRACE_HEX);
      assert.equal(sc.spanId, SPAN_HEX);
      assert.equal(sc.sampled, flags === "01");
      assert.equal(formatTraceparent(sc), input);
    }
  });

  it("reads only the sampled bit of flags and normalizes output to 00/01", () => {
    const unsampled = parseTraceparent(`00-${TRACE_HEX}-${SPAN_HEX}-fe`);
    assert.ok(unsampled);
    assert.equal(unsampled.sampled, false);
    assert.equal(formatTraceparent(unsampled), `00-${TRACE_HEX}-${SPAN_HEX}-00`);

    const sampled = parseTraceparent(`00-${TRACE_HEX}-${SPAN_HEX}-03`);
    assert.ok(sampled);
    assert.equal(sampled.sampled, true);
    assert.equal(formatTraceparent(sampled), `00-${TRACE_HEX}-${SPAN_HEX}-01`);
  });

  it("rejects all invalid traceparent shapes", () => {
    const cases: Record<string, string> = {
      empty: "",
      tooShort: `00-${TRACE_HEX}-${SPAN_HEX}-0`,
      versionFf: `ff-${TRACE_HEX}-${SPAN_HEX}-01`,
      version00WithExtra: `00-${TRACE_HEX}-${SPAN_HEX}-01-extra`,
      laterVersionNoDash: `01-${TRACE_HEX}-${SPAN_HEX}-01extra`,
      upperTraceId: `00-${TRACE_HEX.toUpperCase()}-${SPAN_HEX}-01`,
      upperSpanId: `00-${TRACE_HEX}-${SPAN_HEX.toUpperCase()}-01`,
      zeroTraceId: `00-${"0".repeat(32)}-${SPAN_HEX}-01`,
      zeroSpanId: `00-${TRACE_HEX}-${"0".repeat(16)}-01`,
      nonHexTrace: `00-${"g".repeat(32)}-${SPAN_HEX}-01`,
      nonHexFlags: `00-${TRACE_HEX}-${SPAN_HEX}-zz`,
      wrongSeparators: `00_${TRACE_HEX}_${SPAN_HEX}_01`,
      badVersion: `0x-${TRACE_HEX}-${SPAN_HEX}-01`,
    };
    for (const [name, raw] of Object.entries(cases)) {
      assert.equal(parseTraceparent(raw), undefined, `expected undefined for ${name}: ${raw}`);
    }
  });

  it("reads future versions by their first 55 characters and ignores trailing fields", () => {
    const sc = parseTraceparent(`01-${TRACE_HEX}-${SPAN_HEX}-01-what-comes-later`);
    assert.ok(sc);
    assert.equal(sc.traceId, TRACE_HEX);
    assert.equal(sc.sampled, true);

    const exact55 = parseTraceparent(`cc-${TRACE_HEX}-${SPAN_HEX}-00`);
    assert.ok(exact55);
    assert.equal(exact55.sampled, false);
  });

  it("extracts and injects headers, rejecting duplicate traceparent and invalid tracestate", () => {
    // Tuple iterable (preserving exact multi-value semantics)
    const sc = extractHeaders([
      ["Traceparent", `00-${TRACE_HEX}-${SPAN_HEX}-01`],
      ["tracestate", "vendor=a"],
      ["TraceState", "other=b"],
    ]);
    assert.ok(sc);
    assert.equal(sc.traceState, "vendor=a,other=b");

    const outRecord: Record<string, string> = {};
    injectHeaders(sc, outRecord);
    assert.equal(outRecord["traceparent"], `00-${TRACE_HEX}-${SPAN_HEX}-01`);
    assert.equal(outRecord["tracestate"], "vendor=a,other=b");

    const outHeaders = new Headers();
    injectHeaders(sc, outHeaders);
    assert.equal(outHeaders.get("traceparent"), `00-${TRACE_HEX}-${SPAN_HEX}-01`);
    assert.equal(outHeaders.get("tracestate"), "vendor=a,other=b");

    // Invalid context writes nothing
    const empty: Record<string, string> = {};
    injectHeaders(INVALID_SPAN_CONTEXT, empty);
    assert.deepEqual(empty, {});
    assert.equal(isValidSpanContext(INVALID_SPAN_CONTEXT), false);

    // Duplicate traceparent in Web Headers is rejected
    const dupHeaders = new Headers();
    dupHeaders.append("traceparent", `00-${TRACE_HEX}-${SPAN_HEX}-01`);
    dupHeaders.append("traceparent", `00-${TRACE_HEX}-${SPAN_HEX}-01`);
    assert.equal(extractHeaders(dupHeaders), undefined);

    // Duplicate traceparent in Record<string, string[]> is rejected
    assert.equal(
      extractHeaders({
        traceparent: [`00-${TRACE_HEX}-${SPAN_HEX}-01`, `00-${TRACE_HEX}-${SPAN_HEX}-01`],
      }),
      undefined,
    );

    // Invalid tracestate is dropped while keeping traceparent
    for (const badState of [`k=${"v".repeat(511)}`, "k=a\tb", "k=é"]) {
      const h = new Headers();
      h.set("traceparent", `00-${TRACE_HEX}-${SPAN_HEX}-00`);
      // Skip non-ISO-8859-1 check on Headers by passing record
      const extracted = extractHeaders({
        traceparent: `00-${TRACE_HEX}-${SPAN_HEX}-00`,
        tracestate: badState,
      });
      assert.ok(extracted);
      assert.equal(extracted.traceState, "");
    }
    assert.equal(validTracestate(`k=${"v".repeat(510)}`), true);
  });

  it("handles outbox fw=t timestamp, truncation at 512 bytes, outgoing stripping, and late delivery", () => {
    const writtenMs = Date.UTC(2026, 11, 3, 9, 30, 0, 750);
    const state = stateWrittenAt("vendor=a, fw=t1 ,other=b", writtenMs);
    assert.equal(state, "fw=t1796290200,vendor=a,other=b");

    const parsedAt = writtenAt(state);
    assert.equal(parsedAt, instantFromMillis(1_796_290_200 * 1000));
    assert.equal(stateWrittenAt("", writtenMs), "fw=t1796290200");

    // Truncates trailing members to stay <= 512 bytes
    const longState = `a=${"x".repeat(300)},b=${"y".repeat(300)}`;
    const trimmed = stateWrittenAt(longState, 1_796_290_200_000);
    assert.equal(trimmed, `fw=t1796290200,a=${"x".repeat(300)}`);
    assert.ok(trimmed.length <= 512);

    // Strips fw entry for outgoing HTTP calls
    assert.equal(stateWithoutWrittenAt(""), "");
    assert.equal(stateWithoutWrittenAt("vendor=a"), "vendor=a");
    assert.equal(stateWithoutWrittenAt("fw=t1796290200"), "");
    assert.equal(stateWithoutWrittenAt("fw=t1796290200,vendor=a,other=b"), "vendor=a,other=b");
    assert.equal(stateWithoutWrittenAt("vendor=a, fw=t1 ,other=b"), "vendor=a,other=b");
    assert.equal(stateWithoutWrittenAt("vendorfw=t1"), "vendorfw=t1");

    // Malformed fw entries return undefined
    for (const bad of ["", "vendor=t1796290200", "fw=1796290200", "fw=tsoon", "fw=t-5", "fw=t", "fw=t1234567890123"]) {
      assert.equal(writtenAt(bad), undefined, `expected undefined for ${bad}`);
    }

    // Late delivery check (> 1 hour)
    const atMs = 1_796_290_200_000;
    assert.equal(isLateDelivery("fw=t1796290200", atMs + LATE_AFTER_MS), false);
    assert.equal(isLateDelivery("fw=t1796290200", atMs + LATE_AFTER_MS + 1), true);
    assert.equal(isLateDelivery("vendor=a", atMs + LATE_AFTER_MS + 10_000), false);

    // outboxHeaders / outboxHeadersAt / injectOutgoingHeaders
    const sc = createSpanContext(
      TraceId.parseHex(TRACE_HEX)!,
      SpanId.parseHex(SPAN_HEX)!,
      true,
      "vendor=a, fw=t1 ,other=b",
    );
    assert.equal(outboxHeaders(INVALID_SPAN_CONTEXT), null);
    assert.equal(outboxHeadersAt(INVALID_SPAN_CONTEXT, atMs), null);
    assert.deepEqual(outboxHeadersAt(sc, atMs), {
      traceparent: `00-${TRACE_HEX}-${SPAN_HEX}-01`,
      tracestate: "fw=t1796290200,vendor=a,other=b",
    });

    const outgoing = new Headers();
    injectOutgoingHeaders(sc, outgoing);
    assert.equal(outgoing.get("traceparent"), `00-${TRACE_HEX}-${SPAN_HEX}-01`);
    assert.equal(outgoing.get("tracestate"), "vendor=a,other=b");
  });
});
