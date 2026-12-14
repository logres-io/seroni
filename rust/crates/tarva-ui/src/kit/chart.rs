//! Bar chart, line chart and sparkline, drawn by the server as SVG
//! (`ui-kit/components/chart.md`).

use serde::Deserialize;

use crate::html::{Html, HtmlBuf, RenderCtx, cx, validate_id};
use crate::kit::chartgeom::{ChartPlot, bar_plot, line_plot, spark_plot};

/// One series of a chart: a value per category.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChartSeries {
    /// The series' name in the legend, the tips and the data table.
    #[serde(default)]
    pub label: String,
    /// One number per category; each must be finite and within ±10,000,000,000.
    #[serde(default)]
    pub values: Vec<f64>,
}

/// Props for [`bar_chart`] (`chart.md`): amounts per category, with a legend and the numbers in
/// a table.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BarChartProps {
    /// The caption and the plot's accessible name (required).
    #[serde(default)]
    pub title: String,
    /// Leaves the caption out (the page has a heading for it).
    #[serde(default)]
    pub hide_title: bool,
    /// Root id (id-safe when given).
    #[serde(default)]
    pub id: String,
    /// The labels of the category axis, in order.
    #[serde(default)]
    pub categories: Vec<String>,
    /// At most 8 series, each with a value per category. A series keeps the colour of its
    /// position.
    #[serde(default)]
    pub series: Vec<ChartSeries>,
    /// Stacks the series of a category; negative values are refused.
    #[serde(default)]
    pub stacked: bool,
    /// Width of the drawing's coordinate space (160 to 2000; 0 is the default, 480), not of the
    /// element: the plot scales to its container.
    #[serde(default)]
    pub width: i32,
    /// Height of the drawing's coordinate space (100 to 2000; 0 is the default, 200).
    #[serde(default)]
    pub height: i32,
    /// The summary of the data table (defaults from the catalog).
    #[serde(default)]
    pub data_label: String,
    /// The data table's first column heading (defaults from the catalog).
    #[serde(default)]
    pub category_label: String,
    /// Extra CSS classes on the root.
    #[serde(default)]
    pub class: String,
}

/// Props for [`line_chart`] (`chart.md`): change over an ordered axis.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LineChartProps {
    /// The caption and the plot's accessible name (required).
    #[serde(default)]
    pub title: String,
    /// Leaves the caption out (the page has a heading for it).
    #[serde(default)]
    pub hide_title: bool,
    /// Root id (id-safe when given).
    #[serde(default)]
    pub id: String,
    /// The labels of the category axis, in order.
    #[serde(default)]
    pub categories: Vec<String>,
    /// At most 8 series, each with a value per category.
    #[serde(default)]
    pub series: Vec<ChartSeries>,
    /// Fills between each line and zero.
    #[serde(default)]
    pub area: bool,
    /// Width of the drawing's coordinate space (160 to 2000; 0 is the default, 480).
    #[serde(default)]
    pub width: i32,
    /// Height of the drawing's coordinate space (100 to 2000; 0 is the default, 200).
    #[serde(default)]
    pub height: i32,
    /// The summary of the data table (defaults from the catalog).
    #[serde(default)]
    pub data_label: String,
    /// The data table's first column heading (defaults from the catalog).
    #[serde(default)]
    pub category_label: String,
    /// Extra CSS classes on the root.
    #[serde(default)]
    pub class: String,
}

/// What the two charts share around the plot.
struct ChartShell<'a> {
    title: &'a str,
    id: &'a str,
    class: &'a str,
    hide_title: bool,
    series: &'a [ChartSeries],
    data_label: &'a str,
    category_label: &'a str,
}

#[expect(
    clippy::panic,
    reason = "contract section 3: a chart without a title is a programming error and must panic"
)]
fn chart_title(title: &str) -> &str {
    if title.is_empty() {
        panic!("kit: chart: title is required: it names the plot (chart.md)");
    }
    title
}

fn series_class(base: &str, n: usize) -> String {
    format!("{base} fc-chart-s{n}")
}

fn text_or(ctx: &RenderCtx, value: &str, key: &str) -> String {
    if value.is_empty() {
        ctx.t(key)
    } else {
        value.to_owned()
    }
}

fn svg_title(b: &mut HtmlBuf, tip: &str) {
    b.open("title").gt().text(tip).close("title");
}

/// Writes the plot's frame (ticks and category labels) and its marks.
fn chart_svg(b: &mut HtmlBuf, title: &str, p: &ChartPlot) {
    b.open("svg")
        .attr("class", "fc-chart-plot")
        .attr("viewBox", &format!("0 0 {} {}", p.w, p.h))
        .attr("role", "img")
        .attr("aria-label", title)
        .gt();
    for t in &p.ticks {
        b.open("line")
            .attr(
                "class",
                if t.zero {
                    "fc-chart-axis"
                } else {
                    "fc-chart-grid"
                },
            )
            .attr("x1", &p.x0)
            .attr("x2", &p.x1)
            .attr("y1", &t.y)
            .attr("y2", &t.y)
            .gt()
            .close("line");
        b.open("text")
            .attr("class", "fc-chart-tick")
            .attr("x", "40")
            .attr("y", &t.y)
            .attr("text-anchor", "end")
            .attr("dominant-baseline", "middle")
            .gt()
            .text(&t.label)
            .close("text");
    }
    for l in &p.labels {
        b.open("text")
            .attr("class", "fc-chart-label")
            .attr("x", &l.x)
            .attr("y", &p.label_y)
            .attr("text-anchor", "middle")
            .gt()
            .text(&l.text)
            .close("text");
    }
    for bar in &p.bars {
        let class = series_class("fc-chart-bar", bar.series);
        if bar.d.is_empty() {
            b.open("rect")
                .attr("class", &class)
                .attr("x", &bar.x)
                .attr("y", &bar.y)
                .attr("width", &bar.w)
                .attr("height", &bar.h)
                .gt();
            svg_title(b, &bar.tip);
            b.close("rect");
        } else {
            b.open("path").attr("class", &class).attr("d", &bar.d).gt();
            svg_title(b, &bar.tip);
            b.close("path");
        }
    }
    for l in &p.lines {
        if !l.area.is_empty() {
            b.open("polygon")
                .attr("class", &series_class("fc-chart-area", l.series))
                .attr("points", &l.area)
                .gt()
                .close("polygon");
        }
        b.open("polyline")
            .attr("class", &series_class("fc-chart-line", l.series))
            .attr("points", &l.points)
            .gt()
            .close("polyline");
        for d in &l.dots {
            b.open("g").gt();
            b.open("circle")
                .attr("class", "fc-chart-hit")
                .attr("cx", &d.x)
                .attr("cy", &d.y)
                .attr("r", "10")
                .gt()
                .close("circle");
            b.open("circle")
                .attr("class", &series_class("fc-chart-dot", l.series))
                .attr("cx", &d.x)
                .attr("cy", &d.y)
                .attr("r", "4")
                .gt()
                .close("circle");
            svg_title(b, &d.tip);
            b.close("g");
        }
    }
    b.close("svg");
}

/// Writes the numbers of the chart as a table inside a disclosure.
fn chart_data(b: &mut HtmlBuf, ctx: &RenderCtx, s: &ChartShell<'_>, p: &ChartPlot) {
    b.open("details").attr("class", "fc-chart-data").gt();
    b.open("summary")
        .gt()
        .text(&text_or(ctx, s.data_label, "kit.chart.show_data"))
        .close("summary");
    b.open("table").gt().open("thead").gt().open("tr").gt();
    b.open("th")
        .attr("scope", "col")
        .gt()
        .text(&text_or(ctx, s.category_label, "kit.chart.category"))
        .close("th");
    for se in s.series {
        b.open("th")
            .attr("scope", "col")
            .gt()
            .text(&text_or(ctx, &se.label, "kit.chart.value"))
            .close("th");
    }
    b.close("tr").close("thead").open("tbody").gt();
    for row in &p.rows {
        b.open("tr").gt();
        for (i, cell) in row.iter().enumerate() {
            if i == 0 {
                b.open("th")
                    .attr("scope", "row")
                    .gt()
                    .text(cell)
                    .close("th");
            } else {
                b.open("td").gt().text(cell).close("td");
            }
        }
        b.close("tr");
    }
    b.close("tbody").close("table").close("details");
}

/// Writes the figure around a plot: caption, legend, the SVG and the data table.
fn chart_figure(ctx: &RenderCtx, s: &ChartShell<'_>, p: &ChartPlot) -> Html {
    let title = chart_title(s.title);
    let mut b = HtmlBuf::new();
    b.open("figure").attr("class", &cx(&["fc-chart", s.class]));
    if !s.id.is_empty() {
        b.attr("id", validate_id(s.id));
    }
    b.gt();
    if !s.hide_title {
        b.open("figcaption")
            .attr("class", "fc-chart-title")
            .gt()
            .text(title)
            .close("figcaption");
    }
    if p.empty {
        b.open("p")
            .attr("class", "fc-chart-empty")
            .gt()
            .text(&ctx.t("kit.chart.empty"))
            .close("p");
    } else {
        if s.series.len() > 1 {
            b.open("ul").attr("class", "fc-chart-legend").gt();
            for (j, se) in s.series.iter().enumerate() {
                b.open("li")
                    .gt()
                    .open("span")
                    .attr("class", &series_class("fc-chart-swatch", j + 1))
                    .attr("aria-hidden", "true")
                    .gt()
                    .close("span")
                    .text(&se.label)
                    .close("li");
            }
            b.close("ul");
        }
        chart_svg(&mut b, title, p);
        chart_data(&mut b, ctx, s, p);
    }
    b.close("figure");
    b.finish()
}

/// Renders a bar chart (`chart.md`).
#[must_use]
pub fn bar_chart(ctx: &RenderCtx, p: &BarChartProps) -> Html {
    let plot = bar_plot(&p.categories, &p.series, p.stacked, p.width, p.height);
    chart_figure(
        ctx,
        &ChartShell {
            title: &p.title,
            id: &p.id,
            class: &p.class,
            hide_title: p.hide_title,
            series: &p.series,
            data_label: &p.data_label,
            category_label: &p.category_label,
        },
        &plot,
    )
}

/// Renders a line chart (`chart.md`).
#[must_use]
pub fn line_chart(ctx: &RenderCtx, p: &LineChartProps) -> Html {
    let plot = line_plot(&p.categories, &p.series, p.area, p.width, p.height);
    chart_figure(
        ctx,
        &ChartShell {
            title: &p.title,
            id: &p.id,
            class: &p.class,
            hide_title: p.hide_title,
            series: &p.series,
            data_label: &p.data_label,
            category_label: &p.category_label,
        },
        &plot,
    )
}

/// Props for [`sparkline`] (`chart.md`): the shape of a trend beside a number, with no axes.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SparklineProps {
    /// Drawn in order; with none, nothing is rendered.
    #[serde(default)]
    pub values: Vec<f64>,
    /// The accessible name; without it the sparkline is hidden from assistive technology (the
    /// number beside it says it).
    #[serde(default)]
    pub label: String,
    /// The element's width in CSS pixels (16 to 2000; 0 is the default, 96).
    #[serde(default)]
    pub width: i32,
    /// The element's height in CSS pixels (8 to 2000; 0 is the default, 24).
    #[serde(default)]
    pub height: i32,
    /// Extra CSS classes on the `<svg>`.
    #[serde(default)]
    pub class: String,
}

/// Renders a sparkline (`chart.md`); with no values it renders nothing.
#[must_use]
pub fn sparkline(_ctx: &RenderCtx, p: &SparklineProps) -> Html {
    if p.values.is_empty() {
        return Html::empty();
    }
    let s = spark_plot(&p.values, p.width, p.height);
    let mut b = HtmlBuf::new();
    b.open("svg")
        .attr("class", &cx(&["fc-sparkline", &p.class]))
        .attr("width", &s.w)
        .attr("height", &s.h)
        .attr("viewBox", &s.view_box);
    if p.label.is_empty() {
        b.attr("aria-hidden", "true");
    } else {
        b.attr("role", "img").attr("aria-label", &p.label);
    }
    b.gt();
    b.open("polyline")
        .attr("class", "fc-chart-line fc-chart-s1")
        .attr("points", &s.points)
        .gt()
        .close("polyline");
    b.open("circle")
        .attr("class", "fc-chart-dot fc-chart-s1")
        .attr("cx", &s.last_x)
        .attr("cy", &s.last_y)
        .attr("r", "3")
        .gt()
        .close("circle");
    b.close("svg");
    b.finish()
}

#[cfg(test)]
mod tests {
    use std::panic::catch_unwind;

    use super::*;

    fn ctx() -> RenderCtx {
        RenderCtx::default()
    }

    fn bar(series: Vec<ChartSeries>) -> BarChartProps {
        BarChartProps {
            title: "Orders".to_owned(),
            categories: vec!["Mon".to_owned(), "Tue".to_owned()],
            series,
            ..Default::default()
        }
    }

    fn series(values: &[f64]) -> ChartSeries {
        ChartSeries {
            label: "s".to_owned(),
            values: values.to_vec(),
        }
    }

    #[test]
    #[should_panic(expected = "title is required")]
    fn a_bar_chart_without_a_title_is_refused() {
        let p = BarChartProps {
            title: String::new(),
            ..bar(vec![series(&[1.0, 2.0])])
        };
        let _html = bar_chart(&ctx(), &p);
    }

    #[test]
    #[should_panic(expected = "title is required")]
    fn a_line_chart_without_a_title_is_refused_even_when_hidden_and_empty() {
        let p = LineChartProps {
            hide_title: true,
            ..Default::default()
        };
        let _html = line_chart(&ctx(), &p);
    }

    #[test]
    #[should_panic(expected = "at most 8 series, got 9")]
    fn more_than_eight_series_are_refused() {
        let _html = bar_chart(&ctx(), &bar(vec![series(&[1.0, 2.0]); 9]));
    }

    #[test]
    #[should_panic(expected = "series 0 has 3 values for 2 categories")]
    fn a_series_whose_value_count_differs_is_refused() {
        let _html = bar_chart(&ctx(), &bar(vec![series(&[1.0, 2.0, 3.0])]));
    }

    #[test]
    #[should_panic(expected = "a value must be finite")]
    fn a_non_finite_value_is_refused() {
        let _html = bar_chart(&ctx(), &bar(vec![series(&[1.0, f64::NAN])]));
    }

    #[test]
    #[should_panic(expected = "a value must be finite")]
    fn a_value_beyond_the_limit_is_refused() {
        let p = LineChartProps {
            title: "Orders".to_owned(),
            categories: vec!["Mon".to_owned()],
            series: vec![series(&[1.5e10])],
            ..Default::default()
        };
        let _html = line_chart(&ctx(), &p);
    }

    #[test]
    #[should_panic(expected = "a stacked bar chart takes no negative value")]
    fn a_negative_value_in_a_stacked_bar_chart_is_refused() {
        let p = BarChartProps {
            stacked: true,
            ..bar(vec![series(&[1.0, -2.0])])
        };
        let _html = bar_chart(&ctx(), &p);
    }

    #[test]
    fn a_negative_value_is_drawn_when_the_bars_are_side_by_side() {
        let html = bar_chart(&ctx(), &bar(vec![series(&[1.0, -2.0])]));
        assert!(html.as_str().contains("<title>Tue: -2</title>"));
    }

    #[test]
    fn a_width_or_height_out_of_range_is_refused() {
        for (width, height) in [(159, 0), (2001, 0), (0, 99), (0, 2001)] {
            let r = catch_unwind(|| {
                let p = BarChartProps {
                    width,
                    height,
                    ..bar(vec![series(&[1.0, 2.0])])
                };
                bar_chart(&ctx(), &p)
            });
            assert!(r.is_err(), "bar chart {width} by {height}");
        }
        for (width, height) in [(15, 0), (2001, 0), (0, 7), (0, 2001)] {
            let r = catch_unwind(|| {
                let p = SparklineProps {
                    values: vec![1.0, 2.0],
                    width,
                    height,
                    ..Default::default()
                };
                sparkline(&ctx(), &p)
            });
            assert!(r.is_err(), "sparkline {width} by {height}");
        }
    }

    #[test]
    #[should_panic(expected = "a value must be finite")]
    fn a_sparkline_with_a_non_finite_value_is_refused() {
        let p = SparklineProps {
            values: vec![1.0, f64::INFINITY],
            ..Default::default()
        };
        let _html = sparkline(&ctx(), &p);
    }

    #[test]
    #[should_panic(expected = "invalid element id")]
    fn a_chart_with_an_invalid_id_is_refused() {
        let p = BarChartProps {
            id: "bad id".to_owned(),
            ..bar(vec![series(&[1.0, 2.0])])
        };
        let _html = bar_chart(&ctx(), &p);
    }

    #[test]
    fn a_sparkline_without_values_renders_nothing() {
        assert!(sparkline(&ctx(), &SparklineProps::default()).is_empty());
    }

    #[test]
    fn category_and_series_text_is_escaped() {
        let p = BarChartProps {
            title: "<b>Orders</b>".to_owned(),
            categories: vec!["<i>Mon</i>".to_owned()],
            series: vec![
                ChartSeries {
                    label: "<script>a</script>".to_owned(),
                    values: vec![1.0],
                },
                series(&[2.0]),
            ],
            ..Default::default()
        };
        let html = bar_chart(&ctx(), &p).into_string();
        assert!(!html.contains("<b>"), "{html}");
        assert!(!html.contains("<i>"), "{html}");
        assert!(!html.contains("<script>"), "{html}");
        assert!(html.contains("aria-label=\"&lt;b&gt;Orders&lt;/b&gt;\""));
    }
}
