import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { MemoryMetrics, memoryLogger } from "@seroni/core";
import { FakeClock } from "@seroni/testing";
import {
  ExportQueue,
  LogExporter,
  MemoryExporter,
  OtlpHttpExporter,
  RESULT_DROPPED_QUEUE,
  RESULT_DROPPED_SEND,
  RESULT_EXPORTED,
  SpanKind,
  Tracer,
  attrBool,
  attrFloat,
  attrInt,
  attrStr,
  encodeOtlp,
  parseTraceparent,
  seededIdGenerator,
  validateOtlpEndpoint,
  type CompletedSpan,
  type ExportError,
  type SpanExporter,
} from "../src/index.ts";
import { err, ok, type Result } from "@seroni/core";

describe("OTLP endpoint validation and JSON encoding", () => {
  it("validates endpoints and never leaks raw endpoint in errors", () => {
    const badEndpoints = [
      "",
      "collector:4318",
      "grpc://collector:4317",
      "https://user:secretpw@collector.example",
      "https://@collector.example",
      "https://collector.example/?key=secret123",
      "https://collector.example/?",
      "https://collector.example/#frag",
    ];
    for (const bad of badEndpoints) {
      const res = validateOtlpEndpoint(bad);
      assert.equal(res.ok, false, `expected failure for ${bad}`);
      if (!res.ok && bad.length > 0) {
        assert.equal(res.error.message.includes(bad), false);
        assert.equal(res.error.message.includes("secret"), false);
      }
    }

    const r1 = validateOtlpEndpoint("http://collector:4318");
    assert.ok(r1.ok);
    assert.equal(r1.value, "http://collector:4318/v1/traces");

    const r2 = validateOtlpEndpoint("https://collector.example/");
    assert.ok(r2.ok);
    assert.equal(r2.value, "https://collector.example/v1/traces");

    const r3 = validateOtlpEndpoint("https://collector.example/otlp/v1/traces");
    assert.ok(r3.ok);
    assert.equal(r3.value, "https://collector.example/otlp/v1/traces");
  });

  it("encodes OTLP/HTTP JSON matching contract & Go/Rust layout", () => {
    const clock = FakeClock.atIso("2026-12-03T09:00:00Z");
    const recorder = new MemoryExporter();
    const tracerRes = Tracer.create({
      clock,
      ids: seededIdGenerator(3),
      sink: recorder.sink(),
      sampleRatio: 1.0,
    });
    assert.ok(tracerRes.ok);
    const tracer = tracerRes.value;

    const link = parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")!;
    const root = tracer.root(SpanKind.CONSUMER, `dispatch orders "placed"`, {
      link,
      verified: true,
      attrs: [
        attrStr("fw.client", "acme"),
        attrInt("fw.dispatch.attempt", 2),
        attrBool("fw.data_only", false),
        attrFloat("ratio", 0.5),
        attrFloat("nan_v", Number.NaN),
        attrFloat("inf_v", Number.POSITIVE_INFINITY),
        attrFloat("ninf_v", Number.NEGATIVE_INFINITY),
      ],
    });
    const child = tracer.startChild(root, SpanKind.CLIENT, "db InsertOrder");
    child.addEvent("retry", [attrInt("attempt", 1)]);
    child.failWithType("deadlock detected", "DbError");
    child.end();
    root.end();

    const spans = recorder.spans();
    assert.equal(spans.length, 2);

    const encoded = encodeOtlp([attrStr("service.name", "orders")], spans);
    const parsed = JSON.parse(encoded) as {
      resourceSpans: Array<{
        resource: { attributes: Array<{ key: string; value: Record<string, unknown> }> };
        scopeSpans: Array<{
          scope: { name: string };
          spans: Array<Record<string, unknown>>;
        }>;
      }>;
    };

    const rs = parsed.resourceSpans[0]!;
    assert.equal(rs.resource.attributes[0]?.key, "service.name");
    assert.equal(rs.resource.attributes[0]?.value["stringValue"], "orders");

    const ss = rs.scopeSpans[0]!;
    assert.equal(ss.scope.name, "github.com/flowcatalyst/framework");
    assert.equal(ss.spans.length, 2);

    const outChild = ss.spans[0]!;
    assert.equal(outChild["name"], "db InsertOrder");
    assert.equal(outChild["kind"], 3);
    assert.deepEqual(outChild["status"], { code: 2, message: "deadlock detected" });
    const events = outChild["events"] as Array<{ name: string; attributes: Array<{ value: Record<string, unknown> }> }>;
    assert.equal(events[0]?.name, "retry");
    assert.equal(events[0]?.attributes[0]?.value["intValue"], "1");

    const outRoot = ss.spans[1]!;
    assert.equal(outRoot["name"], `dispatch orders "placed"`);
    assert.equal(outRoot["kind"], 5);
    assert.equal(outRoot["status"], undefined);
    const links = outRoot["links"] as Array<{ traceId: string; spanId: string }>;
    assert.equal(links[0]?.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
    const rootAttrs = outRoot["attributes"] as Array<{ key: string; value: Record<string, unknown> }>;
    assert.equal(rootAttrs.find((a) => a.key === "nan_v")?.value["doubleValue"], "NaN");
    assert.equal(rootAttrs.find((a) => a.key === "inf_v")?.value["doubleValue"], "Infinity");
    assert.equal(rootAttrs.find((a) => a.key === "ninf_v")?.value["doubleValue"], "-Infinity");
  });
});

describe("OtlpHttpExporter and ExportQueue against local node:http server", () => {
  interface ReceivedRequest {
    readonly method: string;
    readonly url: string;
    readonly headers: http.IncomingHttpHeaders;
    readonly body: string;
  }

  let server: http.Server;
  let baseUrl: string;
  let nextStatus = 200;
  let failTimes = 0;
  const received: ReceivedRequest[] = [];

  before(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push({
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        if (failTimes > 0) {
          failTimes--;
          res.statusCode = 503;
          res.end("service unavailable");
          return;
        }
        res.statusCode = nextStatus;
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve())),
    );
  });

  function makeSpans(count: number): CompletedSpan[] {
    const clock = FakeClock.atIso("2026-12-12T08:00:00Z");
    const rec = new MemoryExporter();
    const tracer = Tracer.create({
      clock,
      ids: seededIdGenerator(21),
      sink: rec.sink(),
      sampleRatio: 1.0,
    });
    assert.ok(tracer.ok);
    for (let i = 0; i < count; i++) {
      const s = tracer.value.root(SpanKind.INTERNAL, `op-${i}`);
      clock.advanceMs(5);
      s.end();
    }
    return rec.spans();
  }

  it("batches, sends headers, flushes, and shuts down cleanly against local HTTP server", async () => {
    received.length = 0;
    nextStatus = 200;
    failTimes = 0;

    const otlpRes = OtlpHttpExporter.create({
      endpoint: baseUrl,
      headers: {
        Authorization: "Bearer top-secret-key",
        "X-Collector-Tenant": "acme",
      },
      resource: [attrStr("service.name", "orders")],
    });
    assert.ok(otlpRes.ok);
    assert.equal(otlpRes.value.endpoint, `${baseUrl}/v1/traces`);

    const clock = FakeClock.atIso("2026-12-12T08:00:00Z");
    const metrics = new MemoryMetrics();
    const counts: Record<string, number> = {};
    const queue = new ExportQueue({
      exporter: otlpRes.value,
      clock,
      maxQueue: 10,
      batchSize: 3,
      exportIntervalMs: 60_000,
      backoffMs: 5,
      metrics,
      counted: (result, n) => {
        counts[result] = (counts[result] ?? 0) + n;
      },
    });

    // Enqueue 7 spans -> batchSize=3 triggers flush -> 3 + 3 + 1 = 3 HTTP batches
    queue.keep(makeSpans(7));
    await queue.flush();

    assert.equal(received.length, 3);
    assert.equal(counts[RESULT_EXPORTED], 7);
    assert.equal(queue.queuedLen(), 0);
    assert.equal(queue.isFailing(), false);

    let totalReceivedSpans = 0;
    for (const req of received) {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/v1/traces");
      assert.equal(req.headers["content-type"], "application/json");
      assert.equal(req.headers["authorization"], "Bearer top-secret-key");
      assert.equal(req.headers["x-collector-tenant"], "acme");
      const json = JSON.parse(req.body) as {
        resourceSpans: Array<{ scopeSpans: Array<{ spans: unknown[] }> }>;
      };
      totalReceivedSpans += json.resourceSpans[0]!.scopeSpans[0]!.spans.length;
    }
    assert.equal(totalReceivedSpans, 7);

    // Enqueue 2 more and close() -> drains remaining and drops post-close spans
    queue.keep(makeSpans(2));
    const closeRes = await queue.close();
    assert.ok(closeRes.ok);
    assert.equal(received.length, 4);
    assert.equal(counts[RESULT_EXPORTED], 9);

    queue.keep(makeSpans(1));
    assert.equal(counts[RESULT_DROPPED_QUEUE], 1);
  });

  it("retries failed batches twice and reports isFailing after 3 consecutive failed batches", async () => {
    received.length = 0;
    nextStatus = 200;
    // Fail first 2 attempts, succeed on 3rd (retry #2)
    failTimes = 2;

    const otlpRes = OtlpHttpExporter.create({ endpoint: baseUrl });
    assert.ok(otlpRes.ok);

    const clock = FakeClock.atIso("2026-12-12T08:00:00Z");
    const logger = memoryLogger(clock);
    const counts: Record<string, number> = {};
    const queue = new ExportQueue({
      exporter: otlpRes.value,
      clock,
      maxQueue: 4,
      batchSize: 2,
      backoffMs: 1,
      logger,
      counted: (r, n) => {
        counts[r] = (counts[r] ?? 0) + n;
      },
    });

    queue.keep(makeSpans(1));
    await queue.flush();
    assert.equal(received.length, 3); // 1 initial + 2 retries
    assert.equal(counts[RESULT_EXPORTED], 1);
    assert.equal(queue.isFailing(), false);

    // Now fail permanently (500) across 3 batches
    received.length = 0;
    nextStatus = 500;
    for (let i = 0; i < 3; i++) {
      queue.keep(makeSpans(1));
      await queue.flush();
    }
    assert.equal(counts[RESULT_DROPPED_SEND], 3);
    assert.equal(queue.isFailing(), true);
    assert.equal(logger.records.filter((r) => r.level === "warn").length, 3);
    await queue.close();
  });

  it("drops overflow non-blockingly when bounded queue is full and supports LogExporter", async () => {
    const clock = FakeClock.atIso("2026-12-12T08:00:00Z");
    const metrics = new MemoryMetrics();
    const blocker: SpanExporter = {
      async export(): Promise<Result<void, ExportError>> {
        return ok(undefined);
      },
      async shutdown(): Promise<Result<void, ExportError>> {
        return ok(undefined);
      },
    };
    const queue = new ExportQueue({
      exporter: blocker,
      clock,
      maxQueue: 3,
      batchSize: 10, // won't auto-flush at 3
      metrics,
    });
    queue.keep(makeSpans(5));
    assert.equal(queue.queuedLen(), 3);

    const snap = metrics.snapshot();
    const spans = snap.families.find((f) => f.name === "fw_tracing_spans_total");
    const dropped = spans?.series.find((x) => x.labels["result"] === RESULT_DROPPED_QUEUE);
    assert.equal(dropped?.kind === "counter" && dropped.value, 2);
    assert.deepEqual(
      snap.families.map((f) => f.name).filter((n) => n.startsWith("fw_tracing_")).sort(),
      ["fw_tracing_export_duration_seconds", "fw_tracing_spans_total"], // Go's names, and no others
    );

    // LogExporter logs one debug line per span
    const logger = memoryLogger(clock);
    const logExp = new LogExporter(logger);
    const res = await logExp.export(makeSpans(2));
    assert.ok(res.ok);
    assert.equal(logger.records.length, 2);
    assert.equal(logger.records[0]?.level, "debug");
    assert.equal(logger.records[0]?.msg, "span");
    await queue.close();
  });

  it("returns safe error without leaking URL on HTTP error", async () => {
    nextStatus = 403;
    failTimes = 0;
    const otlpRes = OtlpHttpExporter.create({ endpoint: `${baseUrl}/custom/secret-path` });
    assert.ok(otlpRes.ok);
    const res = await otlpRes.value.export(makeSpans(1));
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.kind, "http-status");
      assert.equal(res.error.message, "trace: the collector answered 403");
      assert.equal(res.error.message.includes("secret-path"), false);
    }

    // Failing custom exporter error
    const failExp: SpanExporter = {
      async export() {
        return err({ kind: "other", message: "trace: custom error" });
      },
      async shutdown() {
        return ok(undefined);
      },
    };
    const r = await failExp.export([]);
    assert.equal(r.ok, false);
  });
});
