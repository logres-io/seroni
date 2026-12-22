import { fragment, h, id, refuse, withContext, type Child, type Html, type RenderContext } from "@seroni/views";
import { cls } from "./kit.ts";

// The charts' geometry (chart.md, Geometry) is whole numbers after `milli`, in bigint like Go's int64: coordinates
// are tenths of a unit, values thousandths, so every implementation draws the same picture to the last digit.

const MAX_SERIES = 8;
const MAX_VALUE = 1e10;
const X0 = 48n;
const PAD_RIGHT = 12n;
const Y_TOP = 12n;
const PAD_BOTTOM = 28n;

/** A value in thousandths, rounded half up; one that is not finite or is beyond ±10,000,000,000 is refused. */
function milli(v: number): bigint {
  if (!Number.isFinite(v) || Math.abs(v) > MAX_VALUE) refuse(`kit: chart: a value must be finite and within ±10,000,000,000, got ${v} (chart.md)`);
  return BigInt(Math.floor(v * 1000 + 0.5));
}

const min = (...v: bigint[]): bigint => v.reduce((a, b) => (b < a ? b : a));
const max = (...v: bigint[]): bigint => v.reduce((a, b) => (b > a ? b : a));
const abs = (a: bigint): bigint => (a < 0n ? -a : a);

function floorDiv(a: bigint, b: bigint): bigint {
  let q = a / b;
  if (a % b !== 0n && a < 0n !== b < 0n) q--;
  return q;
}
const ceilDiv = (a: bigint, b: bigint): bigint => -floorDiv(-a, b);
const roundDiv = (a: bigint, b: bigint): bigint => floorDiv(2n * a + b, 2n * b);

/** A coordinate held in tenths: "172", "100.5". */
function tenths(t: bigint): string {
  const q = floorDiv(t, 10n);
  const r = t - q * 10n;
  return r !== 0n ? `${q}.${r}` : `${q}`;
}

/** t/div (div a power of ten) plainly: no grouping, no trailing zeros. */
function decimalText(t: bigint, div: bigint): string {
  let sign = "";
  if (t < 0n) {
    sign = "-";
    t = -t;
  }
  const q = t / div;
  const r = t % div;
  if (r === 0n) return `${sign}${q}`;
  const width = String(div).length - 1;
  const frac = String(r).padStart(width, "0").replace(/0+$/, "");
  return `${sign}${q}.${frac}`;
}

const valueText = (m: bigint): string => decimalText(m, 1000n);

interface Axis {
  readonly w: bigint;
  readonly h: bigint;
  readonly x0: bigint;
  readonly x1: bigint;
  readonly yBas: bigint;
  readonly plotW: bigint;
  readonly plotH: bigint;
  readonly step: bigint;
  readonly aMin: bigint;
  readonly aMax: bigint;
  readonly div: bigint;
  readonly suffix: string;
}

function newAxis(lo: bigint, hi: bigint, width: number, height: number): Axis {
  const w = BigInt(width);
  const hh = BigInt(height);
  const x1 = w - PAD_RIGHT;
  const yBas = hh - PAD_BOTTOM;
  lo = min(0n, lo);
  hi = max(0n, hi);
  if (lo === hi) hi = 1000n;
  let step = 0n;
  search: for (let k = 1n; ; k *= 10n) {
    for (const base of [1n, 2n, 5n]) {
      const s = base * k;
      if (ceilDiv(hi, s) - floorDiv(lo, s) <= 5n) {
        step = s;
        break search;
      }
    }
  }
  const aMin = floorDiv(lo, step) * step;
  const aMax = ceilDiv(hi, step) * step;
  const m = max(-aMin, aMax);
  let div = 1000n;
  let suffix = "";
  if (m >= 10n ** 12n) [div, suffix] = [10n ** 12n, "B"];
  else if (m >= 10n ** 9n) [div, suffix] = [10n ** 9n, "M"];
  else if (m >= 10n ** 7n) [div, suffix] = [10n ** 6n, "K"];
  return { w, h: hh, x0: X0, x1, yBas, plotW: x1 - X0, plotH: yBas - Y_TOP, step, aMin, aMax, div, suffix };
}

/** The position of value t (thousandths), in tenths. */
const axisY = (a: Axis, t: bigint): bigint => a.yBas * 10n - roundDiv((t - a.aMin) * a.plotH * 10n, a.aMax - a.aMin);

/** The middle of category i of n, in tenths. */
const center = (a: Axis, i: number, n: number): bigint => a.x0 * 10n + floorDiv(BigInt(2 * i + 1) * a.plotW * 10n, BigInt(2 * n));

function tickLabel(a: Axis, t: bigint): string {
  return t === 0n ? "0" : decimalText(t, a.div) + a.suffix;
}

interface Tick {
  readonly y: string;
  readonly label: string;
  readonly zero: boolean;
}
interface Bar {
  readonly series: number;
  readonly d?: string;
  readonly x?: string;
  readonly y?: string;
  readonly w?: string;
  readonly h?: string;
  readonly tip: string;
}
interface Dot {
  readonly x: string;
  readonly y: string;
  readonly tip: string;
}
interface Line {
  readonly series: number;
  readonly area: string;
  readonly points: string;
  readonly dots: Dot[];
}
interface Plot {
  readonly w: number;
  readonly h: number;
  readonly x0: string;
  readonly x1: string;
  readonly labelY: string;
  readonly ticks: Tick[];
  readonly labels: { x: string; text: string }[];
  readonly bars: Bar[];
  readonly lines: Line[];
  readonly rows: { category: string; values: string[] }[];
  readonly empty: boolean;
}

const EMPTY_PLOT: Plot = { w: 0, h: 0, x0: "", x1: "", labelY: "", ticks: [], labels: [], bars: [], lines: [], rows: [], empty: true };

/** One series of a chart: a value per category (chart.md). */
export interface ChartSeries {
  readonly label?: string;
  readonly values?: readonly number[];
}

function chartSize(width: number | undefined, height: number | undefined): [number, number] {
  const w = width || 480;
  const hh = height || 200;
  if (w < 160 || w > 2000 || hh < 100 || hh > 2000) refuse(`kit: chart: width must be 160 to 2000 and height 100 to 2000, got ${w} by ${hh} (chart.md)`);
  return [w, hh];
}

function chartValues(categories: readonly string[], series: readonly ChartSeries[]): bigint[][] {
  if (series.length > MAX_SERIES) refuse(`kit: chart: at most ${MAX_SERIES} series, got ${series.length} (chart.md)`);
  return series.map((s, j) => {
    const values = s.values ?? [];
    if (values.length !== categories.length) refuse(`kit: chart: series ${j} has ${values.length} values for ${categories.length} categories (chart.md)`);
    return values.map(milli);
  });
}

function chartTip(categories: readonly string[], series: readonly ChartSeries[], j: number, i: number, v: bigint): string {
  if (series.length === 1) return `${categories[i]}: ${valueText(v)}`;
  return `${series[j]?.label ?? ""}, ${categories[i]}: ${valueText(v)}`;
}

function frame(a: Axis, categories: readonly string[], vals: bigint[][]): Plot {
  const ticks: Tick[] = [];
  for (let t = a.aMin; t <= a.aMax; t += a.step) ticks.push({ y: tenths(axisY(a, t)), label: tickLabel(a, t), zero: t === 0n });
  const n = categories.length;
  const every = Number(ceilDiv(BigInt(n), max(2n, a.plotW / 48n)));
  const labels: { x: string; text: string }[] = [];
  categories.forEach((c, i) => {
    if (i % every === 0) labels.push({ x: tenths(center(a, i, n)), text: c });
  });
  const rows = categories.map((c, i) => ({ category: c, values: vals.map((v) => valueText(v[i]!)) }));
  return { w: Number(a.w), h: Number(a.h), x0: String(a.x0), x1: String(a.x1), labelY: String(a.h - 8n), ticks, labels, bars: [], lines: [], rows, empty: false };
}

function barPlot(categories: readonly string[], series: readonly ChartSeries[], stacked: boolean, width?: number, height?: number): Plot {
  const [wd, ht] = chartSize(width, height);
  const vals = chartValues(categories, series);
  const n = categories.length;
  const s = series.length;
  if (n === 0 || s === 0) return EMPTY_PLOT;
  let lo = 0n;
  let hi = 0n;
  for (let i = 0; i < n; i++) {
    let sum = 0n;
    for (let j = 0; j < s; j++) {
      const v = vals[j]![i]!;
      if (stacked && v < 0n) refuse(`kit: chart: a stacked bar chart takes no negative value, got ${valueText(v)} (chart.md)`);
      sum += v;
      if (!stacked) {
        lo = min(lo, v);
        hi = max(hi, v);
      }
    }
    if (stacked) hi = max(hi, sum);
  }
  const a = newAxis(lo, hi, wd, ht);
  const p = frame(a, categories, vals);
  const bars: Bar[] = p.bars;
  const avail = floorDiv(floorDiv(a.plotW * 10n, BigInt(n)) * 7n, 10n);
  const sn = BigInt(s);
  for (let i = 0; i < n; i++) {
    const c = center(a, i, n);
    if (stacked) {
      const bw = min(240n, avail);
      const x = c - floorDiv(bw, 2n);
      let base = 0n;
      for (let j = 0; j < s; j++) {
        const v = vals[j]![i]!;
        if (v === 0n) continue;
        const yb = axisY(a, base);
        const yt = axisY(a, base + v);
        let hgt = yb - yt;
        if (base > 0n && hgt > 20n) hgt -= 20n;
        base += v;
        if (hgt <= 0n) continue;
        bars.push({ series: j + 1, x: tenths(x), y: tenths(yt), w: tenths(bw), h: tenths(hgt), tip: chartTip(categories, series, j, i, v) });
      }
      continue;
    }
    const bw = max(10n, min(240n, floorDiv(avail - 20n * (sn - 1n), sn)));
    const gx = c - floorDiv(bw * sn + 20n * (sn - 1n), 2n);
    const y0 = axisY(a, 0n);
    for (let j = 0; j < s; j++) {
      const v = vals[j]![i]!;
      if (v === 0n) continue;
      const x = gx + BigInt(j) * (bw + 20n);
      let yv = axisY(a, v);
      yv = v > 0n ? min(yv, y0 - 10n) : max(yv, y0 + 10n);
      const r = min(40n, floorDiv(bw, 2n), max(y0 - yv, yv - y0));
      const inner = v < 0n ? yv - r : yv + r;
      const d =
        `M${tenths(x)},${tenths(y0)}V${tenths(inner)}Q${tenths(x)},${tenths(yv)} ${tenths(x + r)},${tenths(yv)}` +
        `H${tenths(x + bw - r)}Q${tenths(x + bw)},${tenths(yv)} ${tenths(x + bw)},${tenths(inner)}V${tenths(y0)}Z`;
      bars.push({ series: j + 1, d, tip: chartTip(categories, series, j, i, v) });
    }
  }
  return p;
}

function linePlot(categories: readonly string[], series: readonly ChartSeries[], area: boolean, width?: number, height?: number): Plot {
  const [wd, ht] = chartSize(width, height);
  const vals = chartValues(categories, series);
  const n = categories.length;
  if (n === 0 || series.length === 0) return EMPTY_PLOT;
  let lo = 0n;
  let hi = 0n;
  for (const vs of vals) {
    for (const v of vs) {
      lo = min(lo, v);
      hi = max(hi, v);
    }
  }
  const a = newAxis(lo, hi, wd, ht);
  const p = frame(a, categories, vals);
  const y0 = tenths(axisY(a, 0n));
  vals.forEach((vs, j) => {
    const xs = vs.map((_, i) => tenths(center(a, i, n)));
    const ys = vs.map((v) => tenths(axisY(a, v)));
    const points = xs.map((x, i) => `${x},${ys[i]}`).join(" ");
    const areaPoints = area ? `${xs[0]},${y0} ${points} ${xs[n - 1]},${y0}` : "";
    const dots: Dot[] = n <= 24 ? vs.map((v, i) => ({ x: xs[i]!, y: ys[i]!, tip: chartTip(categories, series, j, i, v) })) : [];
    p.lines.push({ series: j + 1, area: areaPoints, points, dots });
  });
  return p;
}

const seriesClass = (base: string, n: number): string => `${base} fc-chart-s${n}`;

/** The text `v`, or the catalog message `key` when `v` is empty. */
function textOr(cx: RenderContext, v: string | undefined, key: string): string {
  return v !== undefined && v !== "" ? v : cx.messages.t(key);
}

interface Shell {
  readonly title?: string | undefined;
  readonly id?: string | undefined;
  readonly class?: string | undefined;
  readonly hideTitle?: boolean | undefined;
  readonly series: readonly ChartSeries[];
  readonly dataLabel?: string | undefined;
  readonly categoryLabel?: string | undefined;
}

function figure(s: Shell, p: Plot): Html {
  if (s.title === undefined || s.title === "") refuse("kit: chart: Title (title) is required: it names the plot (chart.md)");
  const title = s.title;
  return withContext((cx) => {
    const kids: Child[] = [];
    if (s.hideTitle !== true) kids.push(h("figcaption", { class: "fc-chart-title" }, title));
    if (p.empty) {
      kids.push(h("p", { class: "fc-chart-empty" }, cx.messages.t("kit.chart.empty")));
      return h("figure", { class: cls("fc-chart", s.class), id: s.id ? id(s.id) : undefined }, ...kids);
    }
    if (s.series.length > 1) {
      kids.push(
        h(
          "ul",
          { class: "fc-chart-legend" },
          ...s.series.map((se, j) => h("li", null, h("span", { class: seriesClass("fc-chart-swatch", j + 1), "aria-hidden": "true" }), se.label)),
        ),
      );
    }
    const marks: Child[] = [];
    for (const t of p.ticks) {
      marks.push(h("line", { class: t.zero ? "fc-chart-axis" : "fc-chart-grid", x1: p.x0, x2: p.x1, y1: t.y, y2: t.y }));
      marks.push(h("text", { class: "fc-chart-tick", x: "40", y: t.y, "text-anchor": "end", "dominant-baseline": "middle" }, t.label));
    }
    for (const l of p.labels) marks.push(h("text", { class: "fc-chart-label", x: l.x, y: p.labelY, "text-anchor": "middle" }, l.text));
    for (const b of p.bars) {
      const cl = seriesClass("fc-chart-bar", b.series);
      marks.push(
        b.d !== undefined
          ? h("path", { class: cl, d: b.d }, h("title", null, b.tip))
          : h("rect", { class: cl, x: b.x, y: b.y, width: b.w, height: b.h }, h("title", null, b.tip)),
      );
    }
    for (const l of p.lines) {
      if (l.area !== "") marks.push(h("polygon", { class: seriesClass("fc-chart-area", l.series), points: l.area }));
      marks.push(h("polyline", { class: seriesClass("fc-chart-line", l.series), points: l.points }));
      for (const d of l.dots) {
        marks.push(
          h(
            "g",
            null,
            h("circle", { class: "fc-chart-hit", cx: d.x, cy: d.y, r: "10" }),
            h("circle", { class: seriesClass("fc-chart-dot", l.series), cx: d.x, cy: d.y, r: "4" }),
            h("title", null, d.tip),
          ),
        );
      }
    }
    kids.push(h("svg", { class: "fc-chart-plot", viewBox: `0 0 ${p.w} ${p.h}`, role: "img", "aria-label": title }, ...marks));
    kids.push(
      h(
        "details",
        { class: "fc-chart-data" },
        h("summary", null, textOr(cx, s.dataLabel, "kit.chart.show_data")),
        h(
          "table",
          null,
          h(
            "thead",
            null,
            h(
              "tr",
              null,
              h("th", { scope: "col" }, textOr(cx, s.categoryLabel, "kit.chart.category")),
              ...s.series.map((se) => h("th", { scope: "col" }, textOr(cx, se.label, "kit.chart.value"))),
            ),
          ),
          h("tbody", null, ...p.rows.map((row) => h("tr", null, h("th", { scope: "row" }, row.category), ...row.values.map((v) => h("td", null, v))))),
        ),
      ),
    );
    return h("figure", { class: cls("fc-chart", s.class), id: s.id ? id(s.id) : undefined }, ...kids);
  });
}

/** chart.md's props of a bar chart. */
export interface BarChartProps {
  /** Required: the caption and the plot's accessible name. */
  readonly title?: string;
  readonly hideTitle?: boolean;
  readonly id?: string;
  readonly categories?: readonly string[];
  /** At most 8, each with a value per category. */
  readonly series?: readonly ChartSeries[];
  /** Stacks the series of a category; negative values are refused. */
  readonly stacked?: boolean;
  /** The drawing's coordinate space (defaults 480 and 200). */
  readonly width?: number;
  readonly height?: number;
  readonly dataLabel?: string;
  readonly categoryLabel?: string;
  readonly class?: string;
}

/** chart.md's props of a line chart. */
export interface LineChartProps {
  readonly title?: string;
  readonly hideTitle?: boolean;
  readonly id?: string;
  readonly categories?: readonly string[];
  readonly series?: readonly ChartSeries[];
  /** Fills between each line and zero. */
  readonly area?: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly dataLabel?: string;
  readonly categoryLabel?: string;
  readonly class?: string;
}

/** chart.md's bar chart. */
export function BarChart(p: BarChartProps): Html {
  const series = p.series ?? [];
  const plot = barPlot(p.categories ?? [], series, p.stacked === true, p.width, p.height);
  return figure({ title: p.title, id: p.id, class: p.class, hideTitle: p.hideTitle, series, dataLabel: p.dataLabel, categoryLabel: p.categoryLabel }, plot);
}

/** chart.md's line chart. */
export function LineChart(p: LineChartProps): Html {
  const series = p.series ?? [];
  const plot = linePlot(p.categories ?? [], series, p.area === true, p.width, p.height);
  return figure({ title: p.title, id: p.id, class: p.class, hideTitle: p.hideTitle, series, dataLabel: p.dataLabel, categoryLabel: p.categoryLabel }, plot);
}

/** chart.md's props of a sparkline. */
export interface SparklineProps {
  /** Drawn in order; with none, nothing is rendered. */
  readonly values?: readonly number[];
  /** The accessible name; without it the sparkline is hidden from assistive technology. */
  readonly label?: string;
  /** The element's size in CSS pixels (defaults 96 and 24). */
  readonly width?: number;
  readonly height?: number;
  readonly class?: string;
}

/** chart.md's sparkline. */
export function Sparkline(p: SparklineProps): Html {
  const values = p.values ?? [];
  if (values.length === 0) return fragment();
  const width = p.width || 96;
  const height = p.height || 24;
  if (width < 16 || width > 2000 || height < 8 || height > 2000) refuse(`kit: sparkline: width must be 16 to 2000 and height 8 to 2000, got ${width} by ${height} (chart.md)`);
  const w = BigInt(width);
  const hh = BigInt(height);
  const n = values.length;
  const vals = values.map(milli);
  const lo = min(...vals);
  const hi = max(...vals);
  let lastX = "";
  let lastY = "";
  const pts = vals.map((v, i) => {
    let x = w * 5n;
    let y = hh * 5n;
    if (n > 1) x = 30n + floorDiv(BigInt(i) * (w - 6n) * 10n, BigInt(n - 1));
    if (lo !== hi) y = (hh - 3n) * 10n - roundDiv((v - lo) * (hh - 6n) * 10n, hi - lo);
    lastX = tenths(x);
    lastY = tenths(y);
    return `${lastX},${lastY}`;
  });
  const labelled = p.label !== undefined && p.label !== "";
  return h(
    "svg",
    {
      class: cls("fc-sparkline", p.class),
      width: String(width),
      height: String(height),
      viewBox: `0 0 ${width} ${height}`,
      role: labelled ? "img" : undefined,
      "aria-label": labelled ? p.label : undefined,
      "aria-hidden": labelled ? undefined : "true",
    },
    h("polyline", { class: "fc-chart-line fc-chart-s1", points: pts.join(" ") }),
    h("circle", { class: "fc-chart-dot fc-chart-s1", cx: lastX, cy: lastY, r: "3" }),
  );
}
