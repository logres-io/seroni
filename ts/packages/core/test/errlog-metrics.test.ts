import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ErrorKey,
  MemoryMetrics,
  PrometheusText,
  Secret,
  carryOrigin,
  errorFields,
  errorText,
  errorType,
  hereOrigin,
  isReported,
  javaDouble,
  memoryFileSystem,
  memoryLogger,
  originOf,
  serviceError,
} from "../src/index.ts";

class Coded extends Error {
  readonly code: string;
  readonly origin: string;
  constructor(code: string, cause?: unknown) {
    super(`CODED ${code}`, cause === undefined ? undefined : { cause });
    this.code = code;
    this.origin = "orders.AddLine (orders.ts:12)";
  }
  logFields(): Record<string, string> {
    return { [ErrorKey.code]: this.code, [ErrorKey.error]: "a fielder must not replace the text" };
  }
}

describe("error fields on a log line (tracing contract 9, rule 7)", () => {
  it("names the text, the type beneath its context, and the fields the error offers", () => {
    const base = new Coded("ORDER_NOT_OPEN");
    const wrapped = new Error("cancelling", { cause: base });
    assert.deepEqual(errorFields(wrapped), {
      error: "cancelling: CODED ORDER_NOT_OPEN",
      error_type: "Coded",
      error_code: "ORDER_NOT_OPEN",
      error_origin: "orders.AddLine (orders.ts:12)",
    });
  });

  it("looks beneath context for the type, and names a plain error and a non-error", () => {
    assert.equal(errorType(new Error("loading", { cause: new Error("reading", { cause: new RangeError("x") }) })), "RangeError");
    assert.equal(errorType(new TypeError("t")), "TypeError");
    assert.equal(errorType("text"), "string");
    assert.equal(errorType(undefined), "");
    assert.deepEqual(errorFields(new Error("boom")), { error: "boom", error_type: "Error" });
    assert.deepEqual(errorFields(undefined), {});
  });

  it("describes a ServiceError by its code, kind and origin, never its details", () => {
    const e = serviceError(409, "ORDER_CLOSED", "closed", { secret: "detail" }, { kind: "CONFLICT", origin: "a.B (b.ts:1)" });
    const f = errorFields(e);
    assert.equal(f["error"], "CONFLICT ORDER_CLOSED: closed");
    assert.equal(f["error_type"], "UseCaseError");
    assert.equal(f["error_code"], "ORDER_CLOSED");
    assert.equal(f["error_kind"], "CONFLICT");
    assert.equal(f["error_origin"], "a.B (b.ts:1)");
    assert.equal(JSON.stringify(f).includes("detail"), false);
  });

  it("records where serviceError was called, outside the value's own fields, with the cause in its own keys", () => {
    function refuse() {
      return [serviceError(502, "UPSTREAM", "the upstream failed", { a: "b" })] as const;
    }
    const [e] = refuse();
    assert.match(e.origin ?? "", /^refuse \(errlog-metrics\.test\.ts:\d+\)$/);
    // (as `unknown`: an assertion on `e` itself would narrow it to the literal and drop `origin` from its type)
    const asValue: unknown = e;
    assert.deepEqual(asValue, { httpStatus: 502, code: "UPSTREAM", message: "the upstream failed", details: { a: "b" } });
    assert.equal(JSON.stringify(e).includes("errlog"), false);
    // a copy made by spreading has no `origin`: it is not enumerable
    const copy: { origin?: string } = { ...e };
    assert.equal(copy.origin, undefined);
    assert.equal(carryOrigin<{ origin?: string }>({ ...e }, e).origin, e.origin);
    const caused = Object.defineProperty({ ...e, kind: "INTERNAL" }, "cause", { value: new TypeError("no route"), enumerable: false });
    assert.deepEqual(errorFields(new Error("loading", { cause: caused })), {
      error: "loading: INTERNAL UPSTREAM: the upstream failed",
      error_type: "UseCaseError",
      error_code: "UPSTREAM",
      error_kind: "INTERNAL",
      error_cause: "no route",
      error_cause_type: "TypeError",
    });
    assert.equal(errorText(e), "502 UPSTREAM: the upstream failed");
    assert.equal(errorType({ kind: "deadlock", sqlState: "40P01", message: "m" }), "DbError");
  });

  it("never prints a Secret, as the error or as a cause", () => {
    const s = Secret.of("fc_canary_secret_9x7k2m4p");
    assert.equal(errorText(s), "[REDACTED]");
    const wrapped = new Error("signing failed", { cause: s });
    assert.equal(errorText(wrapped), "signing failed: [REDACTED]");
    assert.equal(JSON.stringify(errorFields(wrapped)).includes("canary"), false);
  });

  it("reads origin and reported through context, and an origin from the stack", () => {
    const c = new Coded("X");
    assert.equal(originOf(new Error("ctx", { cause: c })), c.origin);
    assert.equal(originOf(new Error("plain")), "");
    assert.equal(isReported(new Error("ctx", { cause: Object.assign(new Error("x"), { reported: true }) })), true);
    assert.equal(isReported(serviceError(500, "INTERNAL", "m", {}, { logged: true })), true);
    assert.equal(isReported(new Error("x")), false);
    const here = hereOrigin(0);
    assert.ok(here !== undefined && here.file === "errlog-metrics.test.ts" && here.line > 0, JSON.stringify(here));
  });
});

describe("metrics exposition and bounds (as go/metrics)", () => {
  it("renders the exposition bytes Go renders, empty families included", () => {
    const m = new MemoryMetrics();
    const c = m.counter("app_requests_total", "Requests,\nby \\ path.", "route", "status");
    c.labels("/b", "200").inc(2);
    c.labels('/a "quoted"\nline\\', "500").inc();
    m.gauge("app_depth", "Depth.").set(0.25);
    const t = m.timer("app_job_seconds", "Job.", ["job"], [0.5, 1]);
    t.labels("x").recordMs(250);
    t.labels("x").recordMs(2000);
    const want = `# HELP app_depth Depth.
# TYPE app_depth gauge
app_depth 0.25
# HELP app_job_seconds Job.
# TYPE app_job_seconds histogram
app_job_seconds_bucket{job="x",le="0.5"} 1
app_job_seconds_bucket{job="x",le="1"} 1
app_job_seconds_bucket{job="x",le="+Inf"} 2
app_job_seconds_sum{job="x"} 2.25
app_job_seconds_count{job="x"} 2
# HELP app_requests_total Requests,\\nby \\\\ path.
# TYPE app_requests_total counter
app_requests_total{route="/a \\"quoted\\"\\nline\\\\",status="500"} 1
app_requests_total{route="/b",status="200"} 2
# HELP fw_metrics_dropped_series_total Recordings dropped because a metric reached app.metrics.max-series.
# TYPE fw_metrics_dropped_series_total counter
`;
    assert.equal(PrometheusText.write(m.snapshot()), want);
  });

  it("writes numbers as Java's Double.toString", () => {
    const m = new MemoryMetrics();
    const values: Record<string, number> = {
      app_n_int: 3, app_n_neg: -2, app_n_tenth: 0.1, app_n_small: 1e-4, app_n_big: 1e20,
      app_n_pinf: Infinity, app_n_ninf: -Infinity, app_n_nan: NaN,
      app_n_edge: 123456789012345, app_n_edge2: 1e15, app_n_negzero: -0, app_n_mid: 1234567.5,
    };
    for (const [n, v] of Object.entries(values)) m.gauge(n, "N.").set(v);
    const text = PrometheusText.write(m.snapshot());
    const want: Record<string, string> = {
      app_n_int: "3", app_n_neg: "-2", app_n_tenth: "0.1", app_n_small: "1.0E-4", app_n_big: "1.0E20",
      app_n_pinf: "+Inf", app_n_ninf: "-Inf", app_n_nan: "NaN",
      app_n_edge: "123456789012345", app_n_edge2: "1.0E15", app_n_negzero: "0", app_n_mid: "1234567.5",
    };
    for (const [n, w] of Object.entries(want)) assert.ok(text.includes(`\n${n} ${w}\n`), `${n} ${w}\n${text}`);
    const doubles: Record<string, number> = {
      "1.0": 1, "100.0": 100, "1234.5": 1234.5, "0.001": 0.001, "1.0E-4": 0.0001, "9999999.0": 9999999, "1.0E7": 1e7,
      "1.5E10": 1.5e10, "1.23456789E8": 123456789, "1.0E23": 1e23, "0.002": 0.002, "1.7976931348623157E308": Number.MAX_VALUE,
      "0.3333333333333333": 1 / 3, "1.23456789E7": 12345678.9, "0.0": 0, "-0.0": -0,
      "4.9E-324": Number.MIN_VALUE, "9.9E-324": 1e-323, "2.0E-323": 2e-323, "2.0E-4": 2e-4,
    };
    for (const [w, v] of Object.entries(doubles)) assert.equal(javaDouble(v), w);
  });

  it("ignores an amount a counter cannot take, and never throws", () => {
    const m = new MemoryMetrics();
    const c = m.counter("app_z_total", "Z.");
    c.inc(2);
    for (const bad of [-1, NaN, Infinity, -Infinity]) c.inc(bad);
    c.inc(0.5);
    const s = m.snapshot().families.find((f) => f.name === "app_z_total")?.series[0];
    assert.equal(s?.kind === "counter" ? s.value : undefined, 2.5);
  });

  it("bounds the series of a family, counts and logs the drops once, and cuts label values by characters", () => {
    const logs = memoryLogger();
    const m = new MemoryMetrics({ maxSeries: 2, logger: logs });
    const c = m.counter("app_x_total", "X.", "k");
    c.labels("a").inc();
    c.labels("b").inc();
    c.labels("c").inc();
    c.labels("d").inc();
    c.labels("a").inc();
    const fam = m.snapshot().families;
    assert.equal(fam.find((f) => f.name === "app_x_total")?.series.length, 2);
    const dropped = fam.find((f) => f.name === "fw_metrics_dropped_series_total");
    assert.deepEqual(dropped?.series.map((s) => [s.labels, s.kind === "counter" ? s.value : -1]), [[{ metric: "app_x_total" }, 2]]);
    assert.equal(logs.records.filter((r) => r.level === "warn").length, 1);
    const long = "\u{1F600}".repeat(250);
    c.labels(long);
    const m2 = new MemoryMetrics();
    m2.counter("app_y_total", "Y.", "k").labels(long).inc();
    const v = m2.snapshot().families.find((f) => f.name === "app_y_total")?.series[0]?.labels["k"];
    assert.equal([...(v ?? "")].length, 200);
  });
});

describe("the memory file system", () => {
  it("gives a file's text as its bytes say, a byte order mark included", async () => {
    const fs = memoryFileSystem({ "a.json": "\uFEFF{}" });
    assert.deepEqual(await fs.readText("a.json"), { ok: true, value: "\uFEFF{}" });
  });
});
