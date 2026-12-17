import type { Logger } from "./logger.ts";
import { noopLogger } from "./logger.ts";

export const DEFAULT_TIMER_BUCKETS: readonly number[] = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

const METRIC_NAME_RE = /^[a-z][a-z0-9_]*$/;
const LABEL_NAME_RE = /^[a-z][a-z0-9_]*$/;

export interface CounterSeries {
  /** Adds `amount` (1); one that is negative or not a finite number is ignored, so a recording never throws. */
  inc(amount?: number): void;
}

export interface CounterFamily extends CounterSeries {
  labels(...values: readonly (string | null | undefined)[]): CounterSeries;
}

export interface GaugeSeries {
  set(value: number): void;
  inc(amount?: number): void;
  dec(amount?: number): void;
}

export interface GaugeFamily extends GaugeSeries {
  labels(...values: readonly (string | null | undefined)[]): GaugeSeries;
}

export interface TimerSeries {
  recordSeconds(seconds: number): void;
  recordNanos(nanos: number | bigint): void;
  recordMs(ms: number): void;
}

export interface TimerFamily extends TimerSeries {
  labels(...values: readonly (string | null | undefined)[]): TimerSeries;
}

export type MetricSeriesSnapshot =
  | { readonly kind: "counter"; readonly labels: Readonly<Record<string, string>>; readonly value: number }
  | { readonly kind: "gauge"; readonly labels: Readonly<Record<string, string>>; readonly value: number }
  | {
      readonly kind: "histogram";
      readonly labels: Readonly<Record<string, string>>;
      readonly buckets: readonly { readonly le: number; readonly count: number }[];
      readonly count: number;
      readonly sum: number;
    };

export interface MetricFamilySnapshot {
  readonly name: string;
  readonly help: string;
  readonly type: "counter" | "gauge" | "histogram";
  readonly labelNames: readonly string[];
  readonly series: readonly MetricSeriesSnapshot[];
}

export interface MetricsSnapshot {
  readonly families: readonly MetricFamilySnapshot[];
}

export interface Metrics {
  readonly readable: boolean;
  counter(name: string, help: string, ...labelNames: string[]): CounterFamily;
  gauge(name: string, help: string, ...labelNames: string[]): GaugeFamily;
  callbackGauge(name: string, help: string, fn: () => number): void;
  timer(name: string, help: string, labelNames?: readonly string[], buckets?: readonly number[]): TimerFamily;
  snapshot(): MetricsSnapshot;
}

function validateName(name: string, kind: "counter" | "gauge" | "timer"): void {
  if (!METRIC_NAME_RE.test(name) || name.length > 200) {
    throw new Error(`Invalid metric name '${name}'`);
  }
  if (kind === "counter" && !name.endsWith("_total")) {
    throw new Error(`Counter metric '${name}' must end in '_total'`);
  }
  if (kind === "timer" && !name.endsWith("_seconds")) {
    throw new Error(`Timer metric '${name}' must end in '_seconds'`);
  }
  if (kind === "gauge" && (name.endsWith("_total") || name.endsWith("_seconds"))) {
    throw new Error(`Gauge metric '${name}' must not end in '_total' or '_seconds'`);
  }
}

function validateHelp(help: string): void {
  if (help.trim().length === 0 || help.length > 500) {
    throw new Error("Metric help must not be blank and must be at most 500 characters");
  }
}

function validateLabels(labelNames: readonly string[]): void {
  if (labelNames.length > 10) {
    throw new Error("At most 10 label names are allowed per metric");
  }
  const seen = new Set<string>();
  for (const label of labelNames) {
    if (
      !LABEL_NAME_RE.test(label) ||
      label.startsWith("__") ||
      label === "le" ||
      label === "quantile"
    ) {
      throw new Error(`Invalid label name '${label}'`);
    }
    if (seen.has(label)) {
      throw new Error(`Duplicate label name '${label}'`);
    }
    seen.add(label);
  }
}

function validateBuckets(buckets: readonly number[]): void {
  if (buckets.length === 0 || buckets.length > 50) {
    throw new Error("Timer buckets must have 1 to 50 bounds");
  }
  let prev = 0;
  for (const b of buckets) {
    if (!Number.isFinite(b) || b <= prev) {
      throw new Error("Timer buckets must be strictly increasing, positive, finite numbers");
    }
    prev = b;
  }
}

function normalizeLabelValues(
  expected: readonly string[],
  raw: readonly (string | null | undefined)[],
): readonly string[] {
  if (raw.length !== expected.length) {
    throw new Error(`Expected ${expected.length} label values, got ${raw.length}`);
  }
  return raw.map((v) => {
    if (v === null || v === undefined) return "";
    return cutLabelValue(v);
  });
}

/** Cuts a label value to 200 characters (code points, as Go and Java count them), never inside a surrogate pair. */
function cutLabelValue(v: string): string {
  if (v.length <= 200) return v;
  let n = 0;
  for (let i = 0; i < v.length; ) {
    if (n === 200) return v.slice(0, i);
    const cp = v.codePointAt(i) ?? 0;
    i += cp > 0xffff ? 2 : 1;
    n++;
  }
  return v;
}

function seriesKey(values: readonly string[]): string {
  return JSON.stringify(values);
}

function arraysEqual<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface InternalFamily {
  readonly name: string;
  readonly help: string;
  readonly type: "counter" | "gauge" | "histogram";
  readonly labelNames: readonly string[];
  readonly buckets?: readonly number[];
  readonly callback?: () => number;
  readonly counterValues?: Map<string, { labels: readonly string[]; value: number }>;
  readonly gaugeValues?: Map<string, { labels: readonly string[]; value: number }>;
  readonly histogramValues?: Map<
    string,
    { labels: readonly string[]; bucketCounts: number[]; count: number; sum: number }
  >;
  warnedDropped?: boolean;
  readonly api: unknown;
}

export interface MemoryMetricsOptions {
  readonly maxSeries?: number;
  readonly logger?: Logger;
}

export class MemoryMetrics implements Metrics {
  readonly readable = true;
  readonly #families = new Map<string, InternalFamily>();
  readonly #maxSeries: number;
  readonly #logger: Logger;
  readonly #dropped: CounterFamily;

  constructor(opts?: MemoryMetricsOptions) {
    const maxSeries = opts?.maxSeries ?? 1000;
    if (!Number.isInteger(maxSeries) || maxSeries < 1 || maxSeries > 100_000) {
      throw new Error("maxSeries must be between 1 and 100000");
    }
    this.#maxSeries = maxSeries;
    this.#logger = opts?.logger ?? noopLogger();
    this.#dropped = this.counter(
      "fw_metrics_dropped_series_total",
      "Recordings dropped because a metric reached app.metrics.max-series.",
      "metric",
    );
  }

  #recordDrop(fam: InternalFamily): void {
    if (fam.name === "fw_metrics_dropped_series_total") return;
    if (!fam.warnedDropped) {
      fam.warnedDropped = true;
      this.#logger.warn("metric cardinality limit reached; dropping new series", {
        metric: fam.name,
        max_series: this.#maxSeries,
      });
    }
    this.#dropped.labels(fam.name).inc();
  }

  counter(name: string, help: string, ...labelNames: string[]): CounterFamily {
    validateName(name, "counter");
    validateHelp(help);
    validateLabels(labelNames);

    const existing = this.#families.get(name);
    if (existing) {
      if (
        existing.type !== "counter" ||
        existing.help !== help ||
        !arraysEqual(existing.labelNames, labelNames)
      ) {
        throw new Error(`Metric '${name}' already registered with a different signature`);
      }
      return existing.api as CounterFamily;
    }

    const values = new Map<string, { labels: readonly string[]; value: number }>();
    const fam: InternalFamily = {
      name,
      help,
      type: "counter",
      labelNames: [...labelNames],
      counterValues: values,
      api: undefined,
    };

    const getSeries = (raw: readonly (string | null | undefined)[]): CounterSeries => {
      const norm = normalizeLabelValues(fam.labelNames, raw);
      const key = seriesKey(norm);
      return {
        inc: (amount = 1): void => {
          if (!(amount >= 0 && Number.isFinite(amount))) return;
          let entry = values.get(key);
          if (!entry) {
            if (values.size >= this.#maxSeries) {
              this.#recordDrop(fam);
              return;
            }
            entry = { labels: norm, value: 0 };
            values.set(key, entry);
          }
          entry.value += amount;
        },
      };
    };

    const api: CounterFamily = {
      inc: (amount = 1) => getSeries([]).inc(amount),
      labels: (...vals) => getSeries(vals),
    };
    (fam as { api: unknown }).api = api;
    this.#families.set(name, fam);
    return api;
  }

  gauge(name: string, help: string, ...labelNames: string[]): GaugeFamily {
    validateName(name, "gauge");
    validateHelp(help);
    validateLabels(labelNames);

    const existing = this.#families.get(name);
    if (existing) {
      if (
        existing.type !== "gauge" ||
        existing.callback !== undefined ||
        existing.help !== help ||
        !arraysEqual(existing.labelNames, labelNames)
      ) {
        throw new Error(`Metric '${name}' already registered with a different signature`);
      }
      return existing.api as GaugeFamily;
    }

    const values = new Map<string, { labels: readonly string[]; value: number }>();
    const fam: InternalFamily = {
      name,
      help,
      type: "gauge",
      labelNames: [...labelNames],
      gaugeValues: values,
      api: undefined,
    };

    const getSeries = (raw: readonly (string | null | undefined)[]): GaugeSeries => {
      const norm = normalizeLabelValues(fam.labelNames, raw);
      const key = seriesKey(norm);
      const ensure = (): { labels: readonly string[]; value: number } | undefined => {
        let entry = values.get(key);
        if (!entry) {
          if (values.size >= this.#maxSeries) {
            this.#recordDrop(fam);
            return undefined;
          }
          entry = { labels: norm, value: 0 };
          values.set(key, entry);
        }
        return entry;
      };
      return {
        set(v: number): void {
          const e = ensure();
          if (e) e.value = v;
        },
        inc(d = 1): void {
          const e = ensure();
          if (e) e.value += d;
        },
        dec(d = 1): void {
          const e = ensure();
          if (e) e.value -= d;
        },
      };
    };

    const api: GaugeFamily = {
      set: (v) => getSeries([]).set(v),
      inc: (d = 1) => getSeries([]).inc(d),
      dec: (d = 1) => getSeries([]).dec(d),
      labels: (...vals) => getSeries(vals),
    };
    (fam as { api: unknown }).api = api;
    this.#families.set(name, fam);
    return api;
  }

  callbackGauge(name: string, help: string, fn: () => number): void {
    validateName(name, "gauge");
    validateHelp(help);
    if (this.#families.has(name)) {
      throw new Error(`Gauge '${name}' is already registered`);
    }
    this.#families.set(name, {
      name,
      help,
      type: "gauge",
      labelNames: [],
      callback: fn,
      api: undefined,
    });
  }

  timer(
    name: string,
    help: string,
    labelNames: readonly string[] = [],
    buckets: readonly number[] = DEFAULT_TIMER_BUCKETS,
  ): TimerFamily {
    validateName(name, "timer");
    validateHelp(help);
    validateLabels(labelNames);
    validateBuckets(buckets);

    const existing = this.#families.get(name);
    if (existing) {
      if (
        existing.type !== "histogram" ||
        existing.help !== help ||
        !arraysEqual(existing.labelNames, labelNames) ||
        !arraysEqual(existing.buckets ?? [], buckets)
      ) {
        throw new Error(`Metric '${name}' already registered with a different signature`);
      }
      return existing.api as TimerFamily;
    }

    const values = new Map<
      string,
      { labels: readonly string[]; bucketCounts: number[]; count: number; sum: number }
    >();
    const fam: InternalFamily = {
      name,
      help,
      type: "histogram",
      labelNames: [...labelNames],
      buckets: [...buckets],
      histogramValues: values,
      api: undefined,
    };

    const getSeries = (raw: readonly (string | null | undefined)[]): TimerSeries => {
      const norm = normalizeLabelValues(fam.labelNames, raw);
      const key = seriesKey(norm);
      const recordSeconds = (seconds: number): void => {
        const s = seconds < 0 || !Number.isFinite(seconds) ? 0 : seconds;
        let entry = values.get(key);
        if (!entry) {
          if (values.size >= this.#maxSeries) {
            this.#recordDrop(fam);
            return;
          }
          entry = {
            labels: norm,
            bucketCounts: new Array<number>(buckets.length).fill(0),
            count: 0,
            sum: 0,
          };
          values.set(key, entry);
        }
        entry.count += 1;
        entry.sum += s;
        for (let i = 0; i < buckets.length; i++) {
          if (s <= buckets[i]!) {
            entry.bucketCounts[i] = (entry.bucketCounts[i] ?? 0) + 1;
          }
        }
      };
      return {
        recordSeconds,
        recordNanos: (nanos) => recordSeconds(Number(nanos) / 1_000_000_000),
        recordMs: (ms) => recordSeconds(ms / 1000),
      };
    };

    const api: TimerFamily = {
      recordSeconds: (s) => getSeries([]).recordSeconds(s),
      recordNanos: (ns) => getSeries([]).recordNanos(ns),
      recordMs: (ms) => getSeries([]).recordMs(ms),
      labels: (...vals) => getSeries(vals),
    };
    (fam as { api: unknown }).api = api;
    this.#families.set(name, fam);
    return api;
  }

  snapshot(): MetricsSnapshot {
    const sortedNames = [...this.#families.keys()].sort();
    const families: MetricFamilySnapshot[] = [];

    for (const name of sortedNames) {
      const fam = this.#families.get(name)!;
      const toLabelObj = (vals: readonly string[]): Readonly<Record<string, string>> => {
        const out: Record<string, string> = {};
        for (let i = 0; i < fam.labelNames.length; i++) {
          out[fam.labelNames[i]!] = vals[i] ?? "";
        }
        return out;
      };

      const sortSeriesEntries = <T extends { labels: readonly string[] }>(
        entries: Iterable<T>,
      ): T[] => {
        return [...entries].sort((a, b) => {
          for (let i = 0; i < a.labels.length; i++) {
            const av = a.labels[i] ?? "";
            const bv = b.labels[i] ?? "";
            if (av < bv) return -1;
            if (av > bv) return 1;
          }
          return 0;
        });
      };

      if (fam.type === "counter" && fam.counterValues) {
        const series: MetricSeriesSnapshot[] = sortSeriesEntries(fam.counterValues.values()).map(
          (e) => ({
            kind: "counter",
            labels: toLabelObj(e.labels),
            value: e.value,
          }),
        );
        families.push({
          name: fam.name,
          help: fam.help,
          type: fam.type,
          labelNames: fam.labelNames,
          series,
        });
      } else if (fam.type === "gauge") {
        if (fam.callback) {
          try {
            const v = fam.callback();
            families.push({
              name: fam.name,
              help: fam.help,
              type: "gauge",
              labelNames: [],
              series: [{ kind: "gauge", labels: {}, value: v }],
            });
          } catch {
            // Callback error: omit from snapshot per contract
          }
        } else if (fam.gaugeValues) {
          const series: MetricSeriesSnapshot[] = sortSeriesEntries(fam.gaugeValues.values()).map(
            (e) => ({
              kind: "gauge",
              labels: toLabelObj(e.labels),
              value: e.value,
            }),
          );
          families.push({
            name: fam.name,
            help: fam.help,
            type: "gauge",
            labelNames: fam.labelNames,
            series,
          });
        }
      } else if (fam.type === "histogram" && fam.histogramValues && fam.buckets) {
        const series: MetricSeriesSnapshot[] = sortSeriesEntries(fam.histogramValues.values()).map(
          (e) => ({
            kind: "histogram",
            labels: toLabelObj(e.labels),
            buckets: fam.buckets!.map((le, idx) => ({ le, count: e.bucketCounts[idx] ?? 0 })),
            count: e.count,
            sum: e.sum,
          }),
        );
        families.push({
          name: fam.name,
          help: fam.help,
          type: "histogram",
          labelNames: fam.labelNames,
          series,
        });
      }
    }

    return { families };
  }
}

export class NoopMetrics implements Metrics {
  readonly readable = false;

  counter(name: string, help: string, ...labelNames: string[]): CounterFamily {
    validateName(name, "counter");
    validateHelp(help);
    validateLabels(labelNames);
    const noopSeries: CounterSeries = { inc: () => {} };
    return {
      inc: () => {},
      labels: (...vals) => {
        normalizeLabelValues(labelNames, vals);
        return noopSeries;
      },
    };
  }

  gauge(name: string, help: string, ...labelNames: string[]): GaugeFamily {
    validateName(name, "gauge");
    validateHelp(help);
    validateLabels(labelNames);
    const noopSeries: GaugeSeries = { set: () => {}, inc: () => {}, dec: () => {} };
    return {
      set: () => {},
      inc: () => {},
      dec: () => {},
      labels: (...vals) => {
        normalizeLabelValues(labelNames, vals);
        return noopSeries;
      },
    };
  }

  callbackGauge(name: string, help: string, _fn: () => number): void {
    validateName(name, "gauge");
    validateHelp(help);
  }

  timer(
    name: string,
    help: string,
    labelNames: readonly string[] = [],
    buckets: readonly number[] = DEFAULT_TIMER_BUCKETS,
  ): TimerFamily {
    validateName(name, "timer");
    validateHelp(help);
    validateLabels(labelNames);
    validateBuckets(buckets);
    const noopSeries: TimerSeries = {
      recordSeconds: () => {},
      recordNanos: () => {},
      recordMs: () => {},
    };
    return {
      ...noopSeries,
      labels: (...vals) => {
        normalizeLabelValues(labelNames, vals);
        return noopSeries;
      },
    };
  }

  snapshot(): MetricsSnapshot {
    return { families: [] };
  }
}

function escapeHelp(help: string): string {
  return help.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

function escapeLabelValue(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/** Java's `Double.toString` (JDK 19 and later): the shortest round-trip digits, plain from 1e-3 up to 1e7, else `d.dddE<exp>`. */
export function javaDouble(v: number): string {
  if (Number.isNaN(v)) return "NaN";
  if (v === Number.POSITIVE_INFINITY) return "Infinity";
  if (v === Number.NEGATIVE_INFINITY) return "-Infinity";
  if (v === 0) return Object.is(v, -0) ? "-0.0" : "0.0";
  const a = Math.abs(v);
  const parse = (text: string): RegExpExecArray | null => /^(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  let m = parse(a.toExponential());
  // Java writes at least two digits, and of those the two nearest the value: 4.9E-324, not 5.0E-324.
  if (m !== null && m[2] === undefined) m = parse(a.toExponential(1));
  if (m === null) return String(v);
  const digits = `${m[1]}${(m[2] ?? "").replace(/^0$/, "")}`;
  const exp = Number(m[3]);
  const sign = v < 0 ? "-" : "";
  if (a >= 1e-3 && a < 1e7) {
    if (exp >= 0) {
      const intPart = digits.length > exp + 1 ? digits.slice(0, exp + 1) : digits.padEnd(exp + 1, "0");
      const frac = digits.length > exp + 1 ? digits.slice(exp + 1) : "0";
      return `${sign}${intPart}.${frac}`;
    }
    return `${sign}0.${"0".repeat(-exp - 1)}${digits}`;
  }
  return `${sign}${digits.slice(0, 1)}.${digits.length > 1 ? digits.slice(1) : "0"}E${exp}`;
}

/** A sample value as the exposition writes it: integral values below 1e15 without a fraction, others as Java's `Double.toString`. */
function formatNumber(n: number): string {
  if (Number.isNaN(n)) return "NaN";
  if (n === Number.POSITIVE_INFINITY) return "+Inf";
  if (n === Number.NEGATIVE_INFINITY) return "-Inf";
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return Object.is(n, -0) ? "0" : String(n);
  return javaDouble(n);
}

function formatLabels(
  labelNames: readonly string[],
  labels: Readonly<Record<string, string>>,
  extra?: readonly [string, string],
): string {
  const parts: string[] = [];
  for (const name of labelNames) {
    parts.push(`${name}="${escapeLabelValue(labels[name] ?? "")}"`);
  }
  if (extra) {
    parts.push(`${extra[0]}="${escapeLabelValue(extra[1])}"`);
  }
  return parts.length > 0 ? `{${parts.join(",")}}` : "";
}

/**
 * Renders Prometheus text exposition format 0.0.4.
 */
export const PrometheusText = {
  write(snapshot: MetricsSnapshot): string {
    const lines: string[] = [];
    for (const fam of snapshot.families) {
      lines.push(`# HELP ${fam.name} ${escapeHelp(fam.help)}`);
      lines.push(`# TYPE ${fam.name} ${fam.type}`);
      for (const s of fam.series) {
        if (s.kind === "counter" || s.kind === "gauge") {
          const lbls = formatLabels(fam.labelNames, s.labels);
          lines.push(`${fam.name}${lbls} ${formatNumber(s.value)}`);
        } else {
          for (const b of s.buckets) {
            const lbls = formatLabels(fam.labelNames, s.labels, ["le", formatNumber(b.le)]);
            lines.push(`${fam.name}_bucket${lbls} ${formatNumber(b.count)}`);
          }
          const infLbls = formatLabels(fam.labelNames, s.labels, ["le", "+Inf"]);
          lines.push(`${fam.name}_bucket${infLbls} ${formatNumber(s.count)}`);
          const baseLbls = formatLabels(fam.labelNames, s.labels);
          lines.push(`${fam.name}_sum${baseLbls} ${formatNumber(s.sum)}`);
          lines.push(`${fam.name}_count${baseLbls} ${formatNumber(s.count)}`);
        }
      }
    }
    return lines.length > 0 ? `${lines.join("\n")}\n` : "";
  },
} as const;
