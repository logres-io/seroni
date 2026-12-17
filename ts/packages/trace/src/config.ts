import {
  between,
  err,
  formatNanos,
  ok,
  Setting,
  startupError,
  type Boot,
  type ConfigSnapshot,
  type Declarations,
  type EnvironmentPort,
  type Module,
  type Result,
  type Secret,
  type SettingHandle,
  type SpanRoots,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import {
  DEFAULT_QUEUE_SIZE,
  ExportQueue,
  LogExporter,
  OtlpHttpExporter,
  RESULT_DROPPED_PART_LIMIT,
  RESULT_NOT_KEPT,
  validateOtlpEndpoint,
  type SpanExporter,
} from "./exporter.ts";
import type { IdGenerator } from "./ids.ts";
import { attrStr, attrsFromRecord } from "./span.ts";
import {
  DEFAULT_MAX_PART_AGE_MS,
  DEFAULT_MAX_SPANS,
  DEFAULT_SAMPLE_RATIO,
  DEFAULT_SLOW_THRESHOLD_MS,
  Tracer,
  type CaptureFlagReader,
} from "./tracer.ts";

export const MODULE_ID = "tracing";

const MAX_QUEUE_LIMIT = 1_000_000;
const MAX_SPANS_LIMIT = 100_000;
const ONE_SECOND_NS = 1_000_000_000n;
const ONE_DAY_NS = 86_400n * ONE_SECOND_NS;

export const TRACE_EXPORTER_KINDS = ["none", "otlp", "log"] as const;
export type TraceExporterKind = (typeof TRACE_EXPORTER_KINDS)[number];

const ratioText = (raw: string): string | undefined =>
  parseSampleRatio(raw) === undefined ? `must be a number from 0 to 1, was ${raw}` : undefined;

/** Declared configuration settings for `@seroni/trace` (`docs/contracts/tracing.md` §7–§8). */
export const tracingSettings = {
  EXPORTER: Setting.enum(
    "tracing.exporter",
    TRACE_EXPORTER_KINDS,
    "Where kept spans go: none (nothing is recorded), otlp, or log (local and test only).",
  ).default("none"),

  OTLP_ENDPOINT: Setting.url(
    "tracing.otlp.endpoint",
    "The collector's http or https URL; /v1/traces is used when it has no path. Required by the otlp exporter unless OTEL_EXPORTER_OTLP_TRACES_ENDPOINT or OTEL_EXPORTER_OTLP_ENDPOINT is set.",
  ).optional(),

  OTLP_HEADERS: Setting.secret(
    "tracing.otlp.headers",
    "Headers sent with every export, as Name=value pairs separated by commas.",
  ).optional(),

  SAMPLE_RATIO: Setting.string(
    "tracing.sample-ratio",
    "Share of traces kept whatever happens in them, a number from 0 to 1.",
  )
    .checked(ratioText)
    .default(String(DEFAULT_SAMPLE_RATIO)),

  SLOW_THRESHOLD: Setting.duration(
    "tracing.slow-threshold",
    "A request, delivery or run that lasted at least this long is kept; 0 turns the rule off.",
  )
    .checked(between(0n, ONE_DAY_NS, formatNanos))
    .default(BigInt(DEFAULT_SLOW_THRESHOLD_MS) * 1_000_000n),

  QUEUE_SIZE: Setting.integer(
    "tracing.queue-size",
    "Most kept spans that wait to be exported; more are dropped and counted.",
  )
    .checked(between(1, MAX_QUEUE_LIMIT))
    .default(DEFAULT_QUEUE_SIZE),

  MAX_SPANS: Setting.integer(
    "tracing.max-spans",
    "Most spans recorded for one request, delivery or run; later ones are dropped and counted.",
  )
    .checked(between(1, MAX_SPANS_LIMIT))
    .default(DEFAULT_MAX_SPANS),

  MAX_PART_AGE: Setting.duration(
    "tracing.max-part-age",
    "How long the spans of one run are held before they are decided on what they hold.",
  )
    .checked(between(ONE_SECOND_NS, ONE_DAY_NS, formatNanos))
    .default(BigInt(DEFAULT_MAX_PART_AGE_MS) * 1_000_000n),

  DATABASE: Setting.boolean(
    "tracing.database",
    "Whether each database statement is a span. Statements are timed as metrics either way.",
  ).default(true),
} as const;

export interface TracingHandles {
  readonly exporter: SettingHandle<TraceExporterKind, "present">;
  readonly otlpEndpoint: SettingHandle<string, "optional">;
  readonly otlpHeaders: SettingHandle<Secret, "optional">;
  readonly sampleRatio: SettingHandle<string, "present">;
  readonly slowThreshold: SettingHandle<bigint, "present">;
  readonly queueSize: SettingHandle<number, "present">;
  readonly maxSpans: SettingHandle<number, "present">;
  readonly maxPartAge: SettingHandle<bigint, "present">;
  readonly database: SettingHandle<boolean, "present">;
}

/** Framework module declaring the `tracing.*` settings; any other key under `tracing` fails start-up. */
export const TracingModule: Module<TracingHandles> = {
  id: MODULE_ID,
  declare(d: Declarations): TracingHandles {
    d.claimComponent("tracing");
    return {
      exporter: d.setting(tracingSettings.EXPORTER),
      otlpEndpoint: d.setting(tracingSettings.OTLP_ENDPOINT),
      otlpHeaders: d.setting(tracingSettings.OTLP_HEADERS),
      sampleRatio: d.setting(tracingSettings.SAMPLE_RATIO),
      slowThreshold: d.setting(tracingSettings.SLOW_THRESHOLD),
      queueSize: d.setting(tracingSettings.QUEUE_SIZE),
      maxSpans: d.setting(tracingSettings.MAX_SPANS),
      maxPartAge: d.setting(tracingSettings.MAX_PART_AGE),
      database: d.setting(tracingSettings.DATABASE),
    };
  },
};

export interface TracingConfig {
  readonly exporter: TraceExporterKind;
  readonly otlpEndpoint?: string;
  readonly otlpHeaders: Readonly<Record<string, string>>;
  readonly sampleRatio: number;
  readonly serviceName: string;
  readonly slowThresholdMs: number;
  readonly queueSize: number;
  readonly maxSpans: number;
  readonly maxPartAgeMs: number;
  readonly database: boolean;
}

/** Parses a `tracing.sample-ratio` text value in `0.0..=1.0`. */
export function parseSampleRatio(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const f = Number(trimmed);
  if (!Number.isFinite(f) || f < 0 || f > 1) return undefined;
  return f;
}

/**
 * Parses comma-separated `Name=value` header pairs (`tracing.otlp.headers`).
 * Errors never echo any header value.
 */
export function parseOtlpHeaders(raw: string): Result<Record<string, string>, string> {
  const out: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    if (pair.trim().length === 0) continue;
    const eq = pair.indexOf("=");
    if (eq < 0) {
      return err("must be Name=value pairs separated by commas");
    }
    const name = pair.slice(0, eq).trim();
    const val = pair.slice(eq + 1).trim();
    if (
      name.length === 0 ||
      name.includes(" ") ||
      name.includes("\t") ||
      name.includes(":")
    ) {
      return err("must be Name=value pairs separated by commas");
    }
    out[name] = val;
  }
  return ok(out);
}

function isLocalOrTest(env: string): boolean {
  return env === "local" || env === "test";
}

/** The collector's address: `tracing.otlp.endpoint`, else OpenTelemetry's own environment variables. */
function rawOtlpEndpoint(
  handles: TracingHandles,
  config: ConfigSnapshot,
  env: EnvironmentPort | undefined,
): string | undefined {
  const set = config.get(handles.otlpEndpoint);
  if (set !== undefined) return set;
  for (const name of ["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT"]) {
    const found = env?.get(name)?.trim();
    if (found !== undefined && found !== "") return found;
  }
  return undefined;
}

/**
 * Resolves and validates tracing configuration from `handles` and `config`, collecting every
 * configuration problem into one `StartupError`. `env` is where the `OTEL_EXPORTER_OTLP_*ENDPOINT`
 * fallbacks are read.
 */
export function resolveTracingConfig(
  handles: TracingHandles,
  config: ConfigSnapshot,
  serviceName: string,
  hasCustomExporter = false,
  environment?: EnvironmentPort,
): Result<TracingConfig, StartupError> {
  const problems: StartupProblem[] = [];
  const env = config.appEnv;
  const exporter = config.get(handles.exporter);

  let otlpEndpoint: string | undefined;
  let otlpHeaders: Record<string, string> = {};

  if (!hasCustomExporter) {
    if (exporter === "log") {
      if (!isLocalOrTest(env)) {
        problems.push({
          module: MODULE_ID,
          key: "tracing.exporter",
          message: `log is allowed only when APP_ENV is local or test, and it is ${env}`,
        });
      }
    } else if (exporter === "otlp") {
      const rawEndpoint = rawOtlpEndpoint(handles, config, environment);
      if (rawEndpoint === undefined) {
        problems.push({
          module: MODULE_ID,
          key: "tracing.otlp.endpoint",
          message: "is required by tracing.exporter otlp",
        });
      } else {
        const epRes = validateOtlpEndpoint(rawEndpoint);
        if (epRes.ok) {
          otlpEndpoint = epRes.value;
        } else {
          problems.push({
            module: MODULE_ID,
            key: "tracing.otlp.endpoint",
            message: epRes.error.message.replace(/^trace: the OTLP endpoint /, ""),
          });
        }
      }
      const secretHeaders = config.get(handles.otlpHeaders);
      if (secretHeaders !== undefined) {
        const parsedHeaders = parseOtlpHeaders(secretHeaders.reveal());
        if (parsedHeaders.ok) {
          otlpHeaders = parsedHeaders.value;
        } else {
          problems.push({
            module: MODULE_ID,
            key: "tracing.otlp.headers",
            message: parsedHeaders.error,
          });
        }
      }
    }
  }

  if (problems.length > 0) {
    return err(startupError(problems));
  }

  return ok({
    exporter,
    ...(otlpEndpoint !== undefined ? { otlpEndpoint } : {}),
    otlpHeaders,
    sampleRatio: parseSampleRatio(config.get(handles.sampleRatio)) ?? DEFAULT_SAMPLE_RATIO,
    serviceName,
    slowThresholdMs: Number(config.get(handles.slowThreshold) / 1_000_000n),
    queueSize: config.get(handles.queueSize),
    maxSpans: config.get(handles.maxSpans),
    maxPartAgeMs: Number(config.get(handles.maxPartAge) / 1_000_000n),
    database: config.get(handles.database),
  });
}

export interface BuildTracingOptions {
  /** Custom exporter replacing the configured `tracing.exporter` (for tests or custom SDKs). */
  readonly exporter?: SpanExporter;
  /** Optional feature-flags reader to wire `tracing-capture` and capture gauges. */
  readonly flags?: CaptureFlagReader;
  /** Optional application version reported as `service.version`. */
  readonly serviceVersion?: string;
  /** How often waiting spans are sent when no batch fills (default 5 s). */
  readonly exportIntervalMs?: number;
  /** Optional deterministic ID generator (for tests). */
  readonly ids?: IdGenerator;
}

export interface TracingRuntime {
  readonly tracer: Tracer;
  readonly queue: ExportQueue | undefined;
  readonly config: TracingConfig;
  readonly databaseTracing: boolean;
}

/**
 * Builds the `TracingRuntime`, registering metrics, the informational `tracing` health check,
 * optional `tracing-capture` flag integration, and `boot.onStarted`/`boot.onShutdown` hooks
 * (`docs/contracts/tracing.md` §7–§8).
 */
export function buildTracing(
  boot: Boot,
  handles: TracingHandles,
  opts?: BuildTracingOptions,
): Result<TracingRuntime, StartupError> {
  const cfgRes = resolveTracingConfig(
    handles,
    boot.config,
    boot.appName,
    opts?.exporter !== undefined,
    boot.env,
  );
  if (!cfgRes.ok) return cfgRes;
  const interval = opts?.exportIntervalMs;
  if (interval !== undefined && !(Number.isFinite(interval) && interval > 0)) {
    return err(startupError([{ module: MODULE_ID, message: `${MODULE_ID}: exportIntervalMs must be positive` }]));
  }
  const config = cfgRes.value;

  let exporter: SpanExporter | undefined = opts?.exporter;
  if (exporter === undefined) {
    if (config.exporter === "log") {
      exporter = new LogExporter(boot.logger);
    } else if (config.exporter === "otlp") {
      const resource = [
        attrStr("service.name", config.serviceName),
        attrStr("deployment.environment.name", boot.appEnv),
        attrStr("service.instance.id", boot.ids.generate()),
      ];
      if (opts?.serviceVersion !== undefined && opts.serviceVersion.length > 0) {
        resource.push(attrStr("service.version", opts.serviceVersion));
      }
      const otlpRes = OtlpHttpExporter.create({
        endpoint: config.otlpEndpoint ?? "",
        headers: config.otlpHeaders,
        resource,
      });
      if (!otlpRes.ok) {
        return err(
          startupError([
            {
              module: MODULE_ID,
              key: "tracing.otlp.endpoint",
              message: otlpRes.error.message,
            },
          ]),
        );
      }
      exporter = otlpRes.value;
    }
  }

  let queue: ExportQueue | undefined;
  let sink: ((spans: readonly import("./span.ts").CompletedSpan[]) => void) | undefined;
  let decided: ((d: import("./span.ts").Decision) => void) | undefined;

  if (exporter !== undefined) {
    const spansCounter = boot.metrics.counter(
      "fw_tracing_spans_total",
      "Spans by what became of them.",
      "result",
    );
    const partsCounter = boot.metrics.counter(
      "fw_tracing_parts_total",
      "Requests, deliveries and runs by why their spans were kept.",
      "kept",
    );

    queue = new ExportQueue({
      exporter,
      clock: boot.clock,
      maxQueue: config.queueSize,
      ...(interval !== undefined ? { exportIntervalMs: interval } : {}),
      metrics: boot.metrics,
      logger: boot.logger,
    });

    sink = queue.sink();
    decided = (d) => {
      partsCounter.labels(d.reason).inc();
      if (d.reason === "no" && d.spans > 0) {
        spansCounter.labels(RESULT_NOT_KEPT).inc(d.spans);
      }
      if (d.dropped > 0) {
        spansCounter.labels(RESULT_DROPPED_PART_LIMIT).inc(d.dropped);
      }
    };

    const healthQueue = queue;
    boot.health.add("tracing", "informational", async () => {
      if (healthQueue.isFailing()) {
        return { status: "down", reason: "the last three exports of spans failed" };
      }
      return { status: "up" };
    });

    const startedQueue = queue;
    boot.onStarted("tracing", async () => {
      startedQueue.start();
      return ok(undefined);
    });

    const shutdownQueue = queue;
    boot.onShutdown("tracing", async () => {
      const res = await shutdownQueue.close();
      if (!res.ok) {
        boot.logger.warn("tracing exporter shutdown failed", { error: res.error.message });
      }
    });
  }

  const tracerRes = Tracer.create({
    clock: boot.clock,
    ...(opts?.ids !== undefined ? { ids: opts.ids } : {}),
    ...(sink !== undefined ? { sink } : {}),
    ...(decided !== undefined ? { decided } : {}),
    sampleRatio: config.sampleRatio,
    slowThresholdMs: config.slowThresholdMs,
    maxSpans: config.maxSpans,
    maxPartAgeMs: config.maxPartAgeMs,
    logger: boot.logger,
  });
  if (!tracerRes.ok) return tracerRes;

  const tracer = tracerRes.value;
  if (opts?.flags !== undefined) {
    tracer.attachFlags(opts.flags, boot.metrics);
  }

  // The base packages make their spans through @seroni/core's seam: give it the loop roots and the
  // database setting (contract section 6.4: tracing.database false leaves the metrics).
  const roots: SpanRoots = {
    root: (kind, name, attrs) =>
      tracer.root(kind, name, attrs !== undefined ? { attrs: attrsFromRecord(attrs) } : undefined),
  };
  boot.background.setSpanRoots(roots);
  if (boot.spans !== undefined) {
    boot.spans.roots = roots;
    boot.spans.databaseStatements = config.database;
  }

  return ok({
    tracer,
    queue,
    config,
    databaseTracing: config.database,
  });
}
