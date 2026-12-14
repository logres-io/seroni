//! The charts' geometry (`ui-kit/components/chart.md`, "Geometry").
//!
//! Everything after [`milli`] is whole numbers, so every implementation of the kit draws the same
//! picture to the last digit: coordinates are tenths of a unit, values thousandths.

use crate::kit::chart::ChartSeries;

const MAX_SERIES: usize = 8;
const MAX_VALUE: f64 = 1e10;
const X0: i64 = 48;
const PAD_RIGHT: i64 = 12;
const Y_TOP: i64 = 12;
const PAD_BOTTOM: i64 = 28;

/// Returns `v` in thousandths, rounded half up: the one floating-point step. A value that is not
/// finite or is beyond the limit is refused.
#[expect(
    clippy::panic,
    reason = "contract section 3: a chart value that is not finite or is out of range is a programming error and must panic"
)]
pub(crate) fn milli(v: f64) -> i64 {
    if !v.is_finite() || v.abs() > MAX_VALUE {
        panic!("kit: chart: a value must be finite and within ±10,000,000,000, got {v} (chart.md)");
    }
    (v * 1000.0 + 0.5).floor() as i64
}

/// Returns `a / b` rounded toward negative infinity.
pub(crate) const fn floor_div(a: i64, b: i64) -> i64 {
    let q = a / b;
    if a % b != 0 && ((a < 0) != (b < 0)) {
        q - 1
    } else {
        q
    }
}

/// Returns `a / b` rounded toward positive infinity.
pub(crate) const fn ceil_div(a: i64, b: i64) -> i64 {
    -floor_div(-a, b)
}

/// Returns `a / b` rounded half up.
pub(crate) const fn round_div(a: i64, b: i64) -> i64 {
    floor_div(2 * a + b, 2 * b)
}

/// Prints a coordinate held in tenths: `"172"`, `"100.5"`.
pub(crate) fn tenths(t: i64) -> String {
    let q = floor_div(t, 10);
    let r = t - q * 10;
    if r == 0 {
        q.to_string()
    } else {
        format!("{q}.{r}")
    }
}

/// Prints `t / div` (`div` a power of ten) plainly: no grouping, no trailing zeros.
pub(crate) fn decimal_text(t: i64, div: i64) -> String {
    let sign = if t < 0 { "-" } else { "" };
    let t = t.abs();
    let (q, r) = (t / div, t % div);
    if r == 0 {
        return format!("{sign}{q}");
    }
    let width = div.to_string().len() - 1;
    let frac = format!("{r:0width$}");
    format!("{sign}{q}.{}", frac.trim_end_matches('0'))
}

/// Prints a value in thousandths as text, for tips and the data table.
pub(crate) fn value_text(m: i64) -> String {
    decimal_text(m, 1000)
}

/// The frame and the value axis of a bar or line chart.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ChartAxis {
    pub(crate) w: i64,
    pub(crate) h: i64,
    pub(crate) x0: i64,
    pub(crate) x1: i64,
    pub(crate) y_top: i64,
    pub(crate) y_base: i64,
    pub(crate) plot_w: i64,
    pub(crate) plot_h: i64,
    pub(crate) step: i64,
    pub(crate) a_min: i64,
    pub(crate) a_max: i64,
    pub(crate) div: i64,
    pub(crate) suffix: &'static str,
}

impl ChartAxis {
    /// Lays out the frame of a `width` by `height` drawing and the value axis that holds `lo`
    /// and `hi` (thousandths) and zero.
    pub(crate) fn new(lo: i64, hi: i64, width: i64, height: i64) -> Self {
        let (x0, x1, y_top, y_base) = (X0, width - PAD_RIGHT, Y_TOP, height - PAD_BOTTOM);
        let lo = lo.min(0);
        let mut hi = hi.max(0);
        if lo == hi {
            hi = 1000;
        }
        let mut k: i64 = 1;
        let step = 'search: loop {
            for base in [1, 2, 5] {
                let s = base * k;
                if ceil_div(hi, s) - floor_div(lo, s) <= 5 {
                    break 'search s;
                }
            }
            k *= 10;
        };
        let a_min = floor_div(lo, step) * step;
        let a_max = ceil_div(hi, step) * step;
        let m = (-a_min).max(a_max);
        let (div, suffix) = if m >= 1_000_000_000_000 {
            (1_000_000_000_000, "B")
        } else if m >= 1_000_000_000 {
            (1_000_000_000, "M")
        } else if m >= 10_000_000 {
            (1_000_000, "K")
        } else {
            (1000, "")
        };
        Self {
            w: width,
            h: height,
            x0,
            x1,
            y_top,
            y_base,
            plot_w: x1 - x0,
            plot_h: y_base - y_top,
            step,
            a_min,
            a_max,
            div,
            suffix,
        }
    }

    /// Returns the position of value `t` (thousandths), in tenths.
    pub(crate) const fn y(&self, t: i64) -> i64 {
        self.y_base * 10 - round_div((t - self.a_min) * self.plot_h * 10, self.a_max - self.a_min)
    }

    /// Returns the middle of category `i` of `n`, in tenths.
    pub(crate) const fn center(&self, i: usize, n: usize) -> i64 {
        self.x0 * 10 + floor_div((2 * i as i64 + 1) * self.plot_w * 10, 2 * n as i64)
    }

    /// Returns the text of the tick at `t` (thousandths).
    pub(crate) fn tick_label(&self, t: i64) -> String {
        if t == 0 {
            "0".to_owned()
        } else {
            format!("{}{}", decimal_text(t, self.div), self.suffix)
        }
    }

    /// Fills in the ticks, the category labels and the data table.
    fn frame(&self, categories: &[String], vals: &[Vec<i64>]) -> ChartPlot {
        let mut p = ChartPlot {
            w: self.w,
            h: self.h,
            x0: self.x0.to_string(),
            x1: self.x1.to_string(),
            label_y: (self.h - 8).to_string(),
            ..ChartPlot::default()
        };
        let mut t = self.a_min;
        while t <= self.a_max {
            p.ticks.push(ChartTick {
                y: tenths(self.y(t)),
                label: self.tick_label(t),
                zero: t == 0,
            });
            t += self.step;
        }
        let n = categories.len();
        let every = ceil_div(n as i64, (self.plot_w / 48).max(2)).max(1) as usize;
        for (i, c) in categories.iter().enumerate() {
            if i % every == 0 {
                p.labels.push(ChartLabel {
                    x: tenths(self.center(i, n)),
                    text: c.clone(),
                });
            }
        }
        p.rows = chart_rows(categories, vals);
        p
    }
}

/// One tick of the value axis: its line's `y`, its text, and whether it is the zero line.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ChartTick {
    pub(crate) y: String,
    pub(crate) label: String,
    pub(crate) zero: bool,
}

/// One category label.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ChartLabel {
    pub(crate) x: String,
    pub(crate) text: String,
}

/// A side-by-side bar (`d`, a path) or a stacked segment (a rect; `d` is empty).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ChartBar {
    pub(crate) series: usize,
    pub(crate) d: String,
    pub(crate) x: String,
    pub(crate) y: String,
    pub(crate) w: String,
    pub(crate) h: String,
    pub(crate) tip: String,
}

/// One point of a line, with its tip.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ChartDot {
    pub(crate) x: String,
    pub(crate) y: String,
    pub(crate) tip: String,
}

/// One series of a line chart; `area` is the polygon's points, or empty without the area.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ChartLine {
    pub(crate) series: usize,
    pub(crate) area: String,
    pub(crate) points: String,
    pub(crate) dots: Vec<ChartDot>,
}

/// The drawing a chart renderer writes out.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ChartPlot {
    pub(crate) w: i64,
    pub(crate) h: i64,
    pub(crate) x0: String,
    pub(crate) x1: String,
    pub(crate) label_y: String,
    pub(crate) ticks: Vec<ChartTick>,
    pub(crate) labels: Vec<ChartLabel>,
    pub(crate) bars: Vec<ChartBar>,
    pub(crate) lines: Vec<ChartLine>,
    /// The data table: the category, then a value per series.
    pub(crate) rows: Vec<Vec<String>>,
    /// No categories or no series: nothing but the title is drawn.
    pub(crate) empty: bool,
}

/// Returns the drawing's size, defaults applied; refused outside its range.
#[expect(
    clippy::panic,
    reason = "contract section 3: a chart size out of range is a programming error and must panic"
)]
fn chart_size(width: i32, height: i32) -> (i64, i64) {
    let width = if width == 0 { 480 } else { width };
    let height = if height == 0 { 200 } else { height };
    if !(160..=2000).contains(&width) || !(100..=2000).contains(&height) {
        panic!(
            "kit: chart: width must be 160 to 2000 and height 100 to 2000, got {width} by {height} (chart.md)"
        );
    }
    (i64::from(width), i64::from(height))
}

/// Checks the series against the categories and returns their values in thousandths.
#[expect(
    clippy::panic,
    reason = "contract section 3: too many series or a series of the wrong length is a programming error and must panic"
)]
fn chart_values(categories: &[String], series: &[ChartSeries]) -> Vec<Vec<i64>> {
    if series.len() > MAX_SERIES {
        panic!(
            "kit: chart: at most {MAX_SERIES} series, got {} (chart.md)",
            series.len()
        );
    }
    let mut vals = Vec::with_capacity(series.len());
    for (j, s) in series.iter().enumerate() {
        if s.values.len() != categories.len() {
            panic!(
                "kit: chart: series {j} has {} values for {} categories (chart.md)",
                s.values.len(),
                categories.len()
            );
        }
        vals.push(s.values.iter().map(|&v| milli(v)).collect());
    }
    vals
}

fn chart_tip(categories: &[String], series: &[ChartSeries], j: usize, i: usize, v: i64) -> String {
    if series.len() == 1 {
        format!("{}: {}", categories[i], value_text(v))
    } else {
        format!("{}, {}: {}", series[j].label, categories[i], value_text(v))
    }
}

fn chart_rows(categories: &[String], vals: &[Vec<i64>]) -> Vec<Vec<String>> {
    categories
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let mut row = Vec::with_capacity(vals.len() + 1);
            row.push(c.clone());
            row.extend(vals.iter().map(|vs| value_text(vs[i])));
            row
        })
        .collect()
}

/// Lays out a bar chart.
#[expect(
    clippy::panic,
    reason = "contract section 3: a negative value in a stacked bar chart is a programming error and must panic"
)]
pub(crate) fn bar_plot(
    categories: &[String],
    series: &[ChartSeries],
    stacked: bool,
    width: i32,
    height: i32,
) -> ChartPlot {
    let (width, height) = chart_size(width, height);
    let vals = chart_values(categories, series);
    let (n, s) = (categories.len(), series.len());
    if n == 0 || s == 0 {
        return ChartPlot {
            empty: true,
            ..ChartPlot::default()
        };
    }
    let (mut lo, mut hi) = (0_i64, 0_i64);
    for i in 0..n {
        let mut sum = 0_i64;
        for vs in &vals {
            let v = vs[i];
            if stacked && v < 0 {
                panic!(
                    "kit: chart: a stacked bar chart takes no negative value, got {} (chart.md)",
                    value_text(v)
                );
            }
            sum += v;
            if !stacked {
                lo = lo.min(v);
                hi = hi.max(v);
            }
        }
        if stacked {
            hi = hi.max(sum);
        }
    }
    let a = ChartAxis::new(lo, hi, width, height);
    let mut p = a.frame(categories, &vals);
    let s_count = s as i64;
    let avail = floor_div(floor_div(a.plot_w * 10, n as i64) * 7, 10);
    for i in 0..n {
        let c = a.center(i, n);
        if stacked {
            let bw = avail.min(240);
            let x = c - floor_div(bw, 2);
            let mut base = 0_i64;
            for (j, vs) in vals.iter().enumerate() {
                let v = vs[i];
                if v == 0 {
                    continue;
                }
                let (yb, yt) = (a.y(base), a.y(base + v));
                let mut h = yb - yt;
                if base > 0 && h > 20 {
                    h -= 20;
                }
                base += v;
                if h <= 0 {
                    continue;
                }
                p.bars.push(ChartBar {
                    series: j + 1,
                    d: String::new(),
                    x: tenths(x),
                    y: tenths(yt),
                    w: tenths(bw),
                    h: tenths(h),
                    tip: chart_tip(categories, series, j, i, v),
                });
            }
            continue;
        }
        let bw = floor_div(avail - 20 * (s_count - 1), s_count).clamp(10, 240);
        let gx = c - floor_div(bw * s_count + 20 * (s_count - 1), 2);
        let y0 = a.y(0);
        for (j, vs) in vals.iter().enumerate() {
            let v = vs[i];
            if v == 0 {
                continue;
            }
            let x = gx + j as i64 * (bw + 20);
            let yv = if v > 0 {
                a.y(v).min(y0 - 10)
            } else {
                a.y(v).max(y0 + 10)
            };
            let r = 40.min(floor_div(bw, 2)).min((y0 - yv).abs());
            let inner = if v < 0 { yv - r } else { yv + r };
            let d = format!(
                "M{x},{y0}V{inner}Q{x},{yv} {xr},{yv}H{xe}Q{xw},{yv} {xw},{inner}V{y0}Z",
                x = tenths(x),
                y0 = tenths(y0),
                inner = tenths(inner),
                yv = tenths(yv),
                xr = tenths(x + r),
                xe = tenths(x + bw - r),
                xw = tenths(x + bw),
            );
            p.bars.push(ChartBar {
                series: j + 1,
                d,
                tip: chart_tip(categories, series, j, i, v),
                ..ChartBar::default()
            });
        }
    }
    p
}

/// Lays out a line chart.
pub(crate) fn line_plot(
    categories: &[String],
    series: &[ChartSeries],
    area: bool,
    width: i32,
    height: i32,
) -> ChartPlot {
    let (width, height) = chart_size(width, height);
    let vals = chart_values(categories, series);
    let n = categories.len();
    if n == 0 || series.is_empty() {
        return ChartPlot {
            empty: true,
            ..ChartPlot::default()
        };
    }
    let (mut lo, mut hi) = (0_i64, 0_i64);
    for &v in vals.iter().flatten() {
        lo = lo.min(v);
        hi = hi.max(v);
    }
    let a = ChartAxis::new(lo, hi, width, height);
    let mut p = a.frame(categories, &vals);
    let y0 = tenths(a.y(0));
    for (j, vs) in vals.iter().enumerate() {
        let xs: Vec<String> = (0..n).map(|i| tenths(a.center(i, n))).collect();
        let ys: Vec<String> = vs.iter().map(|&v| tenths(a.y(v))).collect();
        let points = xs
            .iter()
            .zip(&ys)
            .map(|(x, y)| format!("{x},{y}"))
            .collect::<Vec<_>>()
            .join(" ");
        let area_points = if area {
            format!("{},{y0} {points} {},{y0}", xs[0], xs[n - 1])
        } else {
            String::new()
        };
        let mut dots = Vec::new();
        if n <= 24 {
            for (i, &v) in vs.iter().enumerate() {
                dots.push(ChartDot {
                    x: xs[i].clone(),
                    y: ys[i].clone(),
                    tip: chart_tip(categories, series, j, i, v),
                });
            }
        }
        p.lines.push(ChartLine {
            series: j + 1,
            area: area_points,
            points,
            dots,
        });
    }
    p
}

/// A sparkline's drawing: the line's points and the last point.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct SparkPlot {
    pub(crate) w: String,
    pub(crate) h: String,
    pub(crate) view_box: String,
    pub(crate) points: String,
    pub(crate) last_x: String,
    pub(crate) last_y: String,
}

/// Lays out a sparkline: the values scaled between their smallest and largest, 3 units inside
/// the box.
#[expect(
    clippy::panic,
    reason = "contract section 3: a sparkline size out of range is a programming error and must panic"
)]
pub(crate) fn spark_plot(values: &[f64], width: i32, height: i32) -> SparkPlot {
    let width = if width == 0 { 96 } else { width };
    let height = if height == 0 { 24 } else { height };
    if !(16..=2000).contains(&width) || !(8..=2000).contains(&height) {
        panic!(
            "kit: sparkline: width must be 16 to 2000 and height 8 to 2000, got {width} by {height} (chart.md)"
        );
    }
    let (w, h, n) = (i64::from(width), i64::from(height), values.len());
    let vals: Vec<i64> = values.iter().map(|&v| milli(v)).collect();
    let lo = vals.iter().copied().min().unwrap_or(0);
    let hi = vals.iter().copied().max().unwrap_or(0);
    let mut s = SparkPlot {
        w: width.to_string(),
        h: height.to_string(),
        view_box: format!("0 0 {width} {height}"),
        ..SparkPlot::default()
    };
    let mut pts = Vec::with_capacity(n);
    for (i, &v) in vals.iter().enumerate() {
        let x = if n > 1 {
            30 + floor_div(i as i64 * (w - 6) * 10, n as i64 - 1)
        } else {
            w * 5
        };
        let y = if lo == hi {
            h * 5
        } else {
            (h - 3) * 10 - round_div((v - lo) * (h - 6) * 10, hi - lo)
        };
        s.last_x = tenths(x);
        s.last_y = tenths(y);
        pts.push(format!("{},{}", s.last_x, s.last_y));
    }
    s.points = pts.join(" ");
    s
}

#[cfg(test)]
mod tests {
    use std::panic::catch_unwind;

    use super::*;

    fn cats(names: &[&str]) -> Vec<String> {
        names.iter().map(|s| (*s).to_owned()).collect()
    }

    fn one(label: &str, values: &[f64]) -> ChartSeries {
        ChartSeries {
            label: label.to_owned(),
            values: values.to_vec(),
        }
    }

    #[test]
    fn milli_rounds_half_up_to_thousandths() {
        assert_eq!(milli(0.0), 0);
        assert_eq!(milli(1.0), 1000);
        assert_eq!(milli(1.25), 1250);
        assert_eq!(milli(0.004), 4);
        assert_eq!(milli(0.0005), 1);
        assert_eq!(milli(0.0004), 0);
        assert_eq!(milli(-0.0005), 0);
        assert_eq!(milli(-0.0006), -1);
        assert_eq!(milli(-2.5), -2500);
        assert_eq!(milli(1e10), 10_000_000_000_000);
        assert_eq!(milli(-1e10), -10_000_000_000_000);
    }

    #[test]
    #[should_panic(expected = "a value must be finite")]
    fn milli_refuses_nan() {
        let _m = milli(f64::NAN);
    }

    #[test]
    #[should_panic(expected = "a value must be finite")]
    fn milli_refuses_infinity() {
        let _m = milli(f64::NEG_INFINITY);
    }

    #[test]
    #[should_panic(expected = "within ±10,000,000,000")]
    fn milli_refuses_a_value_beyond_the_limit() {
        let _m = milli(1.000_000_1e10);
    }

    #[test]
    fn division_rounds_as_the_spec_says() {
        assert_eq!(floor_div(7, 2), 3);
        assert_eq!(floor_div(-7, 2), -4);
        assert_eq!(floor_div(-8, 2), -4);
        assert_eq!(floor_div(0, 5), 0);
        assert_eq!(ceil_div(7, 2), 4);
        assert_eq!(ceil_div(-7, 2), -3);
        assert_eq!(ceil_div(8, 2), 4);
        assert_eq!(round_div(5, 2), 3);
        assert_eq!(round_div(4, 3), 1);
        assert_eq!(round_div(5, 3), 2);
        assert_eq!(round_div(-5, 2), -2);
        assert_eq!(round_div(-7, 2), -3);
        for a in -50..=50_i64 {
            for b in 1..=7_i64 {
                assert_eq!(floor_div(a, b), a.div_euclid(b), "floor_div({a}, {b})");
            }
        }
    }

    #[test]
    fn coordinates_print_as_an_integer_or_with_one_decimal() {
        assert_eq!(tenths(1720), "172");
        assert_eq!(tenths(1005), "100.5");
        assert_eq!(tenths(0), "0");
        assert_eq!(tenths(7), "0.7");
    }

    #[test]
    fn numbers_print_plainly() {
        assert_eq!(value_text(1_250_000), "1250");
        assert_eq!(value_text(505_500), "505.5");
        assert_eq!(value_text(4), "0.004");
        assert_eq!(value_text(-200_000), "-200");
        assert_eq!(value_text(-250), "-0.25");
        assert_eq!(value_text(0), "0");
        assert_eq!(decimal_text(1_500_000_000, 1_000_000_000), "1.5");
        assert_eq!(decimal_text(20_000_000, 1_000_000), "20");
    }

    #[test]
    fn the_axis_takes_the_first_step_that_gives_five_intervals_or_fewer() {
        let a = ChartAxis::new(0, 31_000, 480, 200);
        assert_eq!((a.x0, a.x1, a.y_top, a.y_base), (48, 468, 12, 172));
        assert_eq!((a.plot_w, a.plot_h), (420, 160));
        assert_eq!((a.step, a.a_min, a.a_max), (10_000, 0, 40_000));
        assert_eq!(a.y(0), 1720);
        assert_eq!(a.y(40_000), 120);
        assert_eq!(a.y(31_000), 480);
        assert_eq!(tenths(a.center(0, 4)), "100.5");
        assert_eq!(tenths(a.center(3, 4)), "415.5");
        assert_eq!(a.tick_label(0), "0");
        assert_eq!(a.tick_label(10_000), "10");

        let b = ChartAxis::new(-150_000, 450_000, 480, 200);
        assert_eq!((b.step, b.a_min, b.a_max), (200_000, -200_000, 600_000));
        assert_eq!(b.tick_label(-200_000), "-200");

        let zero = ChartAxis::new(0, 0, 480, 200);
        assert_eq!((zero.step, zero.a_min, zero.a_max), (200, 0, 1000));
        assert_eq!(zero.tick_label(200), "0.2");
    }

    #[test]
    fn tick_labels_take_a_unit_from_the_largest_tick() {
        let k = ChartAxis::new(0, 25_000_000, 480, 200);
        assert_eq!((k.step, k.div, k.suffix), (5_000_000, 1_000_000, "K"));
        assert_eq!(k.tick_label(k.step), "5K");
        assert_eq!(k.tick_label(k.a_max), "25K");
        let below_k = ChartAxis::new(0, 8_000_000, 480, 200);
        assert_eq!((below_k.div, below_k.suffix), (1000, ""));
        assert_eq!(below_k.tick_label(below_k.a_max), "8000");
        // The unit follows the end of the axis, not the data: 9000 gives an axis to 10000.
        let at_k = ChartAxis::new(0, 9_000_000, 480, 200);
        assert_eq!((at_k.a_max, at_k.suffix), (10_000_000, "K"));
        assert_eq!(at_k.tick_label(at_k.a_max), "10K");
        let m = ChartAxis::new(0, 1_500_000_000, 480, 200);
        assert_eq!((m.step, m.suffix), (500_000_000, "M"));
        assert_eq!(m.tick_label(1_500_000_000), "1.5M");
        let b = ChartAxis::new(-3_000_000_000_000, 0, 480, 200);
        assert_eq!(b.suffix, "B");
        assert_eq!(b.tick_label(-3_000_000_000_000), "-3B");
    }

    #[test]
    fn a_bar_is_a_path_rounded_away_from_zero() {
        let p = bar_plot(&cats(&["a", "b"]), &[one("", &[4.0, -2.0])], false, 0, 0);
        assert_eq!((p.w, p.h), (480, 200));
        assert_eq!(p.ticks.len(), 4);
        assert_eq!(p.ticks[0].label, "-2");
        assert!(p.ticks[1].zero);
        assert_eq!(p.bars.len(), 2);
        // plotW 420, band 2100, avail 1470, bw 240; C(0) = 480 + 1050 = 1530, x = 1410;
        // C(1) = 480 + 3150 = 3630, x = 3510.
        // Axis -2000..4000 over plotH 160: Y(0) = 1720 - 533 = 1187, Y(4000) = 120.
        assert_eq!(
            p.bars[0].d,
            "M141,118.7V16Q141,12 145,12H161Q165,12 165,16V118.7Z"
        );
        assert_eq!(p.bars[0].tip, "a: 4");
        assert_eq!(
            p.bars[1].d,
            "M351,118.7V168Q351,172 355,172H371Q375,172 375,168V118.7Z"
        );
        assert_eq!(p.rows, vec![cats(&["a", "4"]), cats(&["b", "-2"])]);
    }

    #[test]
    fn stacked_segments_are_separated_by_two_units() {
        let series = [one("x", &[1.0]), one("y", &[0.0]), one("z", &[3.0])];
        let p = bar_plot(&cats(&["a"]), &series, true, 0, 0);
        assert_eq!(p.bars.len(), 2);
        // Axis 0..4000: Y(0) = 172, Y(1000) = 132, Y(4000) = 12.
        assert_eq!(
            (p.bars[0].series, p.bars[0].y.as_str(), p.bars[0].h.as_str()),
            (1, "132", "40")
        );
        assert_eq!(
            (p.bars[1].series, p.bars[1].y.as_str(), p.bars[1].h.as_str()),
            (3, "12", "118")
        );
        assert_eq!(p.bars[1].w, "24");
        assert_eq!(p.bars[1].tip, "z, a: 3");
    }

    #[test]
    fn a_line_has_points_an_area_and_dots() {
        let p = line_plot(&cats(&["a", "b"]), &[one("", &[0.0, 4.0])], true, 0, 0);
        let line = &p.lines[0];
        assert_eq!(line.points, "153,172 363,12");
        assert_eq!(line.area, "153,172 153,172 363,12 363,172");
        assert_eq!(line.dots.len(), 2);
        assert_eq!(line.dots[1].tip, "b: 4");

        let many: Vec<String> = (0..25).map(|i| i.to_string()).collect();
        let dense = line_plot(&many, &[one("", &[1.0; 25])], false, 0, 0);
        assert!(dense.lines[0].dots.is_empty());
        assert!(dense.lines[0].area.is_empty());
        // plotW 420: every ceil(25 / 8) = 4th category is labelled.
        assert_eq!(dense.labels.len(), 7);
    }

    #[test]
    fn an_empty_chart_draws_nothing() {
        assert!(bar_plot(&[], &[one("", &[])], false, 0, 0).empty);
        assert!(line_plot(&cats(&["a"]), &[], false, 0, 0).empty);
    }

    #[test]
    fn a_sparkline_is_scaled_between_its_smallest_and_largest_value() {
        let s = spark_plot(&[1.0, 3.0, 2.0], 0, 0);
        assert_eq!((s.w.as_str(), s.h.as_str()), ("96", "24"));
        assert_eq!(s.view_box, "0 0 96 24");
        assert_eq!(s.points, "3,21 48,3 93,12");
        assert_eq!((s.last_x.as_str(), s.last_y.as_str()), ("93", "12"));
        assert_eq!(spark_plot(&[42.0], 48, 16).points, "24,8");
        assert_eq!(
            spark_plot(&[5.0, 5.0, 5.0], 0, 0).points,
            "3,12 48,12 93,12"
        );
    }

    #[test]
    #[should_panic(expected = "at most 8 series, got 9")]
    fn more_than_eight_series_are_refused() {
        let series: Vec<ChartSeries> = (0..9).map(|_| one("s", &[1.0])).collect();
        let _p = bar_plot(&cats(&["a"]), &series, false, 0, 0);
    }

    #[test]
    #[should_panic(expected = "series 1 has 1 values for 2 categories")]
    fn a_series_of_the_wrong_length_is_refused() {
        let series = [one("x", &[1.0, 2.0]), one("y", &[1.0])];
        let _p = line_plot(&cats(&["a", "b"]), &series, false, 0, 0);
    }

    #[test]
    #[should_panic(expected = "a value must be finite")]
    fn a_non_finite_value_is_refused() {
        let _p = line_plot(&cats(&["a"]), &[one("x", &[f64::INFINITY])], false, 0, 0);
    }

    #[test]
    #[should_panic(expected = "a value must be finite")]
    fn a_value_beyond_the_limit_is_refused() {
        let _p = bar_plot(&cats(&["a"]), &[one("x", &[-1.1e10])], false, 0, 0);
    }

    #[test]
    #[should_panic(expected = "a stacked bar chart takes no negative value, got -0.5")]
    fn a_negative_value_in_a_stacked_bar_chart_is_refused() {
        let _p = bar_plot(&cats(&["a"]), &[one("x", &[-0.5])], true, 0, 0);
    }

    #[test]
    fn a_chart_size_out_of_range_is_refused() {
        for (w, h) in [(159, 200), (2001, 200), (480, 99), (480, 2001), (-1, 200)] {
            let bar = catch_unwind(|| bar_plot(&[], &[], false, w, h));
            assert!(bar.is_err(), "bar chart {w} by {h}");
            let line = catch_unwind(|| line_plot(&[], &[], false, w, h));
            assert!(line.is_err(), "line chart {w} by {h}");
        }
        for (w, h) in [(160, 100), (2000, 2000)] {
            assert!(bar_plot(&[], &[], false, w, h).empty);
        }
    }

    #[test]
    fn a_sparkline_size_out_of_range_is_refused() {
        for (w, h) in [(15, 24), (2001, 24), (96, 7), (96, 2001)] {
            let r = catch_unwind(|| spark_plot(&[1.0], w, h));
            assert!(r.is_err(), "sparkline {w} by {h}");
        }
        assert_eq!(spark_plot(&[1.0], 16, 8).points, "8,4");
        assert_eq!(spark_plot(&[1.0], 2000, 2000).points, "1000,1000");
    }
}
