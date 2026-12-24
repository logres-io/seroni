import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  App,
  ApplicationCode,
  CausationId,
  ClientId,
  CorrelationId,
  ExecutionId,
  PrincipalId,
  createContext,
  err,
  formatStartupError,
  memoryFileSystem,
  memoryLogger,
  permission,
  type EnvironmentPort,
  type FileSystemPort,
} from "@seroni/core";
import { compileApp, json, route } from "@seroni/http";
import { FakeClock } from "@seroni/testing";
import {
  HEADER_TRACEPARENT,
  MemoryExporter,
  SpanKind,
  SpanStatus,
  Tracer,
  TracingModule,
  buildTracing,
  current,
  findSpanAttr,
  logFields,
  parseOtlpHeaders,
  parseSampleRatio,
  parseTraceparent,
  resolveTracingConfig,
  seededIdGenerator,
  startSpan,
  traceMiddleware,
  tracingLogger,
} from "../src/index.ts";

function memoryFs(): FileSystemPort {
  return {
    async readText() {
      return err("not-found" as const);
    },
    async readBytes() {
      return err("not-found" as const);
    },
    async listFiles() {
      return err("not-found" as const);
    },
    async exists() {
      return false;
    },
  };
}

function mapEnv(entries: Record<string, string>): EnvironmentPort {
  return {
    get(name) {
      return entries[name];
    },
  };
}

describe("logFields and tracingLogger", () => {
  it("populates trace_id, span_id, and Context fields without secrets or permissions", async () => {
    const clock = FakeClock.atIso("2026-12-12T07:00:00Z");
    const tracer = buildTestTracer(clock);

    const cx = createContext({
      client: ClientId.of("acme"),
      correlation: CorrelationId.of("corr-42"),
      principal: {
        id: PrincipalId.of("usr_123"),
        kind: "user",
        permissions: [permission("orders:admin:tracing:capture")],
      },
      application: ApplicationCode.of("orders"),
      causation: CausationId.of("evt-1"),
      execution: ExecutionId.of("exec-1"),
    });

    // Outside a trace: no trace_id / span_id, context fields present
    const outside = logFields(cx);
    assert.equal(outside["trace_id"], undefined);
    assert.equal(outside["span_id"], undefined);
    assert.equal(outside["client"], "acme");
    assert.equal(outside["correlation_id"], "corr-42");
    assert.equal(outside["principal"], "usr_123");
    assert.equal(outside["principal_kind"], "USER");
    assert.equal(outside["application"], "orders");
    assert.equal(outside["causation_id"], "evt-1");
    assert.equal(outside["execution_id"], "exec-1");
    assert.equal(outside["permissions"], undefined);

    // Inside a trace: trace_id and span_id included
    const mem = memoryLogger(clock);
    const log = tracingLogger(mem);

    await tracer.inRoot(SpanKind.SERVER, "GET /orders", undefined, async () => {
      const sc = current()!;
      const inside = logFields(cx);
      assert.equal(inside["trace_id"], sc.traceId);
      assert.equal(inside["span_id"], sc.spanId);
      assert.equal(inside["client"], "acme");

      log.info("order loaded", { order_id: "ord_1" }, cx);
      assert.equal(mem.records.length, 1);
      assert.equal(mem.records[0]?.fields["trace_id"], sc.traceId);
      assert.equal(mem.records[0]?.fields["span_id"], sc.spanId);
      assert.equal(mem.records[0]?.fields["order_id"], "ord_1");
    });
  });
});

describe("TracingModule config parsing and buildTracing", () => {
  it("parses sample ratios and OTLP headers safely without echoing secrets", () => {
    assert.equal(parseSampleRatio("0"), 0);
    assert.equal(parseSampleRatio("0.1"), 0.1);
    assert.equal(parseSampleRatio("1"), 1);
    assert.equal(parseSampleRatio("-0.01"), undefined);
    assert.equal(parseSampleRatio("1.01"), undefined);
    assert.equal(parseSampleRatio("NaN"), undefined);
    assert.equal(parseSampleRatio("abc"), undefined);
    assert.equal(parseSampleRatio(""), undefined);

    const okHeaders = parseOtlpHeaders("Authorization=Bearer tok, X-Key = abc , ");
    assert.ok(okHeaders.ok);
    assert.deepEqual(okHeaders.value, { Authorization: "Bearer tok", "X-Key": "abc" });

    for (const bad of ["noequals", "=secret_tok_99", "bad name=secret_tok_99", "bad:name=secret_tok_99"]) {
      const res = parseOtlpHeaders(bad);
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.error.includes("secret_tok_99"), false);
      }
    }
  });

  it("reads Go's keys only, with OpenTelemetry's variables as the endpoint's fallback", async () => {
    const resolve = async (env: Record<string, string>, dotenv = "") => {
      const app = App.declare({
        name: "orders",
        fs: memoryFileSystem(dotenv === "" ? {} : { ".env": dotenv }),
        env: mapEnv({ APP_ENV: "test", ...env }),
      });
      const handles = app.module(TracingModule);
      const cfg = await app.configure();
      return cfg.ok ? resolveTracingConfig(handles, cfg.value.config, "orders", false, cfg.value.boot.env) : cfg;
    };
    const otlp = { TRACING_EXPORTER: "otlp" };
    const general = { OTEL_EXPORTER_OTLP_ENDPOINT: " http://general.example.com:4318 " };
    const traces = { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://traces.example.com/own" };
    const endpoint = async (env: Record<string, string>): Promise<string | undefined> => {
      const r = await resolve(env);
      if (!r.ok) return assert.fail(formatStartupError(r.error));
      assert.equal(r.value.serviceName, "orders");
      return r.value.otlpEndpoint;
    };
    assert.equal(await endpoint({ ...otlp, ...general }), "http://general.example.com:4318/v1/traces");
    assert.equal(await endpoint({ ...otlp, ...general, ...traces }), "http://traces.example.com/own");
    assert.equal(
      await endpoint({ ...otlp, ...general, ...traces, TRACING_OTLP_ENDPOINT: "https://own.example.com" }),
      "https://own.example.com/v1/traces",
    );
    assert.equal(await endpoint(general), undefined); // an endpoint alone turns nothing on

    const none = await resolve({ ...otlp, OTEL_EXPORTER_OTLP_ENDPOINT: "  " });
    assert.ok(!none.ok);
    assert.equal(
      formatStartupError(none.error),
      "module 'tracing': key 'tracing.otlp.endpoint': is required by tracing.exporter otlp",
    );

    for (const old of ["enabled", "endpoint", "export-interval", "max-queue", "sample-rate", "service-name"]) {
      const r = await resolve({}, `TRACING_${old.toUpperCase().replace(/-/g, "_")}=1\n`);
      assert.ok(!r.ok, old);
      assert.match(formatStartupError(r.error), new RegExp(`TRACING_${old.toUpperCase().replace(/-/g, "_")}: unknown setting`));
    }
    for (const [env, text] of [
      ["TRACING_SAMPLE_RATIO", /must be a number from 0 to 1, was x/],
      ["TRACING_QUEUE_SIZE", /expected an integer/],
    ] as const) {
      const r = await resolve({ [env]: "x" });
      assert.ok(!r.ok);
      assert.match(formatStartupError(r.error), text);
    }
  });

  it("refuses log exporter in prod and validates otlp endpoint, and wires health + lifecycle hooks", async () => {
    const clock = FakeClock.atIso("2026-12-12T07:00:00Z");

    // Prod with log exporter -> StartupError
    const appProd = App.declare({
      name: "orders",
      fs: memoryFs(),
      env: mapEnv({ APP_ENV: "prod", TRACING_EXPORTER: "log" }),
      clock,
    });
    const hProd = appProd.module(TracingModule);
    const cfgProd = await appProd.configure();
    assert.ok(cfgProd.ok);
    const resolvedProd = resolveTracingConfig(hProd, cfgProd.value.config, "orders");
    assert.equal(resolvedProd.ok, false);

    // Custom exporter wired through buildTracing
    const recorder = new MemoryExporter();
    const appTest = App.declare({
      name: "orders",
      fs: memoryFs(),
      env: mapEnv({ APP_ENV: "test", TRACING_SAMPLE_RATIO: "1" }),
      clock,
    });
    const hTest = appTest.module(TracingModule);
    const cfgTest = await appTest.configure();
    assert.ok(cfgTest.ok);

    const rtRes = buildTracing(cfgTest.value.boot, hTest, {
      exporter: recorder,
      ids: seededIdGenerator(12),
    });
    assert.ok(rtRes.ok);
    const rt = rtRes.value;
    assert.equal(rt.databaseTracing, true);
    assert.ok(rt.queue);

    // Start hook runs, health check reports UP (informational)
    for (const hook of cfgTest.value.startHooks) {
      const r = await hook.fn();
      assert.ok(r.ok);
    }
    const health = await cfgTest.value.boot.health.check();
    assert.equal(health.checks["tracing"]?.status, "UP");
    assert.equal(health.checks["tracing"]?.informational, true);

    await rt.tracer.inRoot(SpanKind.SERVER, "GET /health", undefined, async () => {
      startSpan("db SELECT", SpanKind.CLIENT).end();
    });

    // Shutdown hook flushes and shuts down exporter
    for (const hook of cfgTest.value.shutdownHooks) {
      await hook.fn();
    }
    assert.equal(recorder.isShutdown(), true);
    assert.equal(recorder.spans().length, 2);
  });
});

describe("traceMiddleware with @seroni/http", () => {
  it("extracts traceparent, propagates via AsyncLocalStorage, and writes traceparent on every response", async () => {
    const clock = FakeClock.atIso("2026-12-12T07:00:00Z");
    const recorder = new MemoryExporter();
    const tracerRes = buildTestTracerWithRecorder(clock, recorder, 1.0);
    const incomingTp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

    let handlerTraceId: string | undefined;
    const appRes = compileApp({
      clock,
      globalMiddleware: [traceMiddleware(tracerRes, { application: "orders" })],
      routes: [
        route({
          method: "GET",
          path: "/orders/:id",
          handler(_req, c) {
            const active = current();
            handlerTraceId = active?.traceId;
            startSpan("db GetOrder", SpanKind.CLIENT).end();
            return json(200, { id: c.params.id, traceId: active?.traceId });
          },
        }),
        route({
          method: "GET",
          path: "/boom",
          handler() {
            return new Response("secret internal failure details", { status: 503 });
          },
        }),
      ],
    });
    assert.ok(appRes.ok);
    const { handler } = appRes.value;

    // 1. 200 OK continues incoming trace and injects traceparent on response
    const res200 = await handler(
      new Request("http://localhost/orders/42", {
        headers: { traceparent: incomingTp },
      }),
      {},
    );
    assert.equal(res200.status, 200);
    assert.equal(handlerTraceId, "4bf92f3577b34da6a3ce929d0e0e4736");
    const outTp = res200.headers.get(HEADER_TRACEPARENT);
    assert.ok(outTp);
    const parsedOut = parseTraceparent(outTp);
    assert.ok(parsedOut);
    assert.equal(parsedOut.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
    assert.notEqual(parsedOut.spanId, "00f067aa0ba902b7");

    const dbSpan = recorder.find("db GetOrder");
    assert.ok(dbSpan);
    assert.equal(dbSpan.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
    assert.equal(dbSpan.parentSpanId, parsedOut.spanId);

    const serverSpan = recorder.find("GET /orders/:id");
    assert.ok(serverSpan);
    assert.equal(serverSpan.status, SpanStatus.UNSET);
    assert.deepEqual(findSpanAttr(serverSpan, "http.response.status_code"), {
      kind: "int",
      value: 200,
    });

    // 2. 404 Not Found still gets traceparent response header and stays UNSET
    const res404 = await handler(new Request("http://localhost/missing"), {});
    assert.equal(res404.status, 404);
    assert.ok(parseTraceparent(res404.headers.get(HEADER_TRACEPARENT) ?? ""));
    const unmatchedSpan = recorder.find("GET <unmatched>");
    assert.ok(unmatchedSpan);
    assert.equal(unmatchedSpan.status, SpanStatus.UNSET);

    // 3. 503 marks span ERROR with fixed framework message (never raw response body)
    const res503 = await handler(new Request("http://localhost/boom"), {});
    assert.equal(res503.status, 503);
    assert.ok(parseTraceparent(res503.headers.get(HEADER_TRACEPARENT) ?? ""));
    // a streamed body: its span ends with the answer, when the body has been sent
    assert.equal(recorder.find("GET /boom"), undefined);
    assert.equal(await res503.text(), "secret internal failure details");
    const boomSpan = recorder.find("GET /boom");
    assert.ok(boomSpan);
    assert.equal(boomSpan.status, SpanStatus.ERROR);
    assert.equal(boomSpan.statusMessage, "answered 503");
  });
});

function buildTestTracer(clock: FakeClock): Tracer {
  return buildTestTracerWithRecorder(clock, new MemoryExporter(), 1.0);
}

function buildTestTracerWithRecorder(
  clock: FakeClock,
  recorder: MemoryExporter,
  sampleRatio: number,
): Tracer {
  const res = Tracer.create({
    clock,
    ids: seededIdGenerator(77),
    sink: recorder.sink(),
    sampleRatio,
  });
  assert.ok(res.ok);
  return res.value;
}
