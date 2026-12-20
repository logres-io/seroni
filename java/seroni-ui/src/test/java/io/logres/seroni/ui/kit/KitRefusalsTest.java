package io.logres.seroni.ui.kit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import gg.jte.Content;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.function.Function;
import org.junit.jupiter.api.Test;

/**
 * What the components added on 2026-12-03 refuse (an unknown option, a month that is not a month, a
 * chart chart.md does not draw), the month check a handler runs on a request's value, the tag
 * input's server-side rule, and the integer steps of the chart geometry.
 */
class KitRefusalsTest {

  private static String html(Content c) {
    return Markup.render(c);
  }

  /** Rendering is refused with an {@link IllegalArgumentException} whose message contains the text. */
  private static void refused(Content c, String message) {
    Throwable root = catchThrowable(() -> html(c));
    assertThat(root).as("rendering must be refused").isNotNull();
    while (root.getCause() != null) {
      root = root.getCause();
    }
    assertThat(root).isInstanceOf(IllegalArgumentException.class).hasMessageContaining(message);
  }

  // ---- stepper, timeline, tag input, ids and signals

  private static Props.Stepper stepper(String orientation) {
    return new Props.Stepper("Checkout", List.of(new Props.Step("cart", "Cart", null, null)), "cart", false, orientation, null);
  }

  @Test
  void aStepperRefusesAnUnknownOrientation() {
    refused(Kit.stepper(stepper("diagonal")), "unknown orientation");
    assertThat(html(Kit.stepper(stepper("vertical")))).contains("class=\"fc-stepper fc-stepper-vertical\"");
    assertThat(html(Kit.stepper(stepper(null)))).contains("class=\"fc-stepper\"");
  }

  private static Props.LongRun longRun(String id, String state, long done, String cancel, String live) {
    return new Props.LongRun(id, "Orders export", state, done, 10, false, false, null, null, null, cancel, live, null, null, null, null, false, null);
  }

  @Test
  void aLongRunRefusesAnUnknownStateANegativeCountAnInvalidIdAndPathsThatAreNotPlain() {
    refused(Kit.longRun(longRun("long-run-r1", "PAUSED", 0, null, null)), "unknown long-run state");
    refused(Kit.longRun(longRun("long-run-r1", "RUNNING", -1, null, null)), "must not be negative");
    refused(Kit.longRun(longRun("1run", "RUNNING", 0, null, null)), "invalid element id");
    refused(Kit.longRun(longRun("long-run-r1", "RUNNING", 0, "//evil.example/cancel", null)), "invalid path");
    refused(Kit.longRun(longRun("long-run-r1", "RUNNING", 0, null, "/ui/x');alert(1);('")), "invalid path");
    // a final run renders neither path, so nothing is checked or shown
    assertThat(html(Kit.longRun(longRun("long-run-r1", "SUCCEEDED", 10, "/ui/c", "/ui/l"))))
        .doesNotContain("data-live-url")
        .doesNotContain("data-action");
  }

  private static Props.Timeline timeline(String tone) {
    return new Props.Timeline(null, List.of(new Props.TimelineItem(null, "Created", null, false, null, null, null, tone)), null);
  }

  @Test
  void aTimelineRefusesAnUnknownTone() {
    refused(Kit.timeline(timeline("purple"), Map.of()), "unknown tone");
    assertThat(html(Kit.timeline(timeline("warn"), Map.of()))).contains("data-tone=\"warn\"");
    assertThat(html(Kit.timeline(timeline("default"), Map.of()))).doesNotContain("data-tone");
  }

  @Test
  void aTagInputWithoutANameIsRefused() {
    refused(Kit.tagInput(new Props.TagInput("labels", "", List.of("a"), null, 0, 0, false, false, null, null, null)), "name is required");
    refused(Kit.tagInput(new Props.TagInput("labels", null, null, null, 0, 0, false, false, null, null, null)), "name is required");
  }

  @Test
  void idsAndSignalNamesThatEnterMarkupOrExpressionsAreValidated() {
    String bad = "x');alert(1)//";
    refused(Kit.numberInput(new Props.NumberInput(bad, null, null, null, null, null, null, false, false, false, null, null, null)), "invalid element id");
    refused(Kit.tagInput(new Props.TagInput(bad, "labels", null, null, 0, 0, false, false, null, null, null)), "invalid element id");
    refused(Kit.fileUpload(new Props.FileUpload(bad, null, null, null, null, false, false, false, false, null, 0, null, null)), "invalid element id");
    refused(Kit.tree(new Props.Tree(bad, null, null, null)), "invalid element id");
    refused(
        Kit.treeItems(List.of(new Props.TreeNode("Beverages", null, null, false, false, null, true, bad, null))),
        "invalid element id");
    refused(Kit.contextMenu(new Props.ContextMenu(bad, null, null)), "invalid element id");
    refused(Kit.contextRegion(new Props.ContextRegion(bad, null, null), Markup.text("x")), "invalid element id");
    refused(Kit.commandPalette(new Props.CommandPalette(bad, "cmdQuery", null, null, null, null, false, null)), "invalid element id");
    refused(Kit.commandPalette(new Props.CommandPalette("cmd", "cmd-query", null, null, null, null, false, null)), "invalid signal name");
    refused(Kit.commandPaletteList(new Props.CommandPalette("cmd", bad, null, null, List.of(), null, false, null)), "invalid signal name");
    refused(Kit.barChart(new Props.BarChart("T", false, bad, null, null, false, 0, 0, null, null, null)), "invalid element id");
    assertThat(catchThrowable(() -> Markup.openContextMenu(bad))).isInstanceOf(IllegalArgumentException.class);
  }

  @Test
  void theContextMenuHelperIsTheOneAttributeOfARegion() {
    Map<String, Object> attrs = Markup.openContextMenu("order-7-ctx");
    assertThat(attrs).containsOnlyKeys("data-on:contextmenu__prevent");
    String region = html(Kit.contextRegion(new Props.ContextRegion("order-7-ctx", null, null), Markup.text("Order 7")));
    assertThat(region).isEqualToIgnoringWhitespace("<div" + Markup.attrs(attrs) + ">Order 7</div>");
  }

  @Test
  void aTreeLevelAndAPaletteListRenderAlone() {
    String items = html(Kit.treeItems(List.of(new Props.TreeNode("Snacks", "/categories/9", null, false, false, null, false, null, null))));
    assertThat(items.strip()).startsWith("<li>").endsWith("</li>").doesNotContain("<ul");
    Props.CommandPalette p =
        new Props.CommandPalette(
            "cmd",
            "cmdQuery",
            null,
            null,
            List.of(new Props.CommandGroup(null, List.of(new Props.CommandItem("Orders", "/orders", null, null, "Sales", null)))),
            null,
            false,
            null);
    String list = html(Kit.commandPaletteList(p));
    assertThat(list.strip()).startsWith("<div id=\"cmd-list\"").doesNotContain("<dialog").contains("data-filter-text=\"orders sales\"");
  }

  // ---- calendar

  private static Props.Calendar calendar(String month, String weekStart, String name, Function<String, String> href) {
    return new Props.Calendar("cal", month, null, null, null, null, null, null, weekStart, name, href, null, null, null, null, false, false, null);
  }

  @Test
  void validMonthAcceptsOnlyYearMonthFromYear1To9999() {
    for (String ok : List.of("2026-12", "0001-01", "9999-12", "2028-02", "1900-10")) {
      assertThat(Kit.validMonth(ok)).as(ok).isTrue();
    }
    for (String bad :
        Arrays.asList(
            null, "", "2026", "2026-00", "2026-13", "2026-1", "26-01", "0000-01", "2026-12-01", "2026/12", " 2026-12", "2026-12 ", "2026-12\n",
            "-026-12", "+2026-12", "٢٠٢٦-١٢", "2026-1a", "\"><script>")) {
      assertThat(Kit.validMonth(bad)).as(String.valueOf(bad)).isFalse();
    }
  }

  @Test
  void shiftMonthMovesAcrossYearsAndStopsAtTheRange() {
    assertThat(Kit.shiftMonth("2026-12", 1)).isEqualTo("2027-01");
    assertThat(Kit.shiftMonth("2026-01", -1)).isEqualTo("2025-12");
    assertThat(Kit.shiftMonth("2026-06", 0)).isEqualTo("2026-06");
    assertThat(Kit.shiftMonth("2026-06", -30)).isEqualTo("2023-12");
    assertThat(Kit.shiftMonth("0001-01", -1)).isNull();
    assertThat(Kit.shiftMonth("9999-12", 1)).isNull();
    assertThat(Kit.shiftMonth("2026-13", 1)).isNull();
    assertThat(Kit.shiftMonth(null, 1)).isNull();
  }

  @Test
  void aCalendarRefusesAMonthThatIsNotAMonth() {
    for (String bad : Arrays.asList(null, "", "2026-13", "0000-01", "2026-1", "2026-12-01", "\"><script>alert(1)</script>")) {
      refused(Kit.calendar(calendar(bad, null, "day", null)), "invalid month");
    }
    // the refusal names the value escaped: it may be request data
    Throwable t = catchThrowable(() -> calendar("<b>", null, "day", null).model());
    assertThat(t).isInstanceOf(IllegalArgumentException.class).hasMessageContaining("&lt;b&gt;").hasMessageNotContaining("<b>");
  }

  @Test
  void aCalendarRefusesAnUnknownWeekStart() {
    refused(Kit.calendar(calendar("2026-12", "tuesday", "day", null)), "unknown week start");
    for (String ok : Arrays.asList(null, "monday", "sunday", "saturday")) {
      assertThat(html(Kit.calendar(calendar("2026-12", ok, "day", null)))).contains("December 2026");
    }
  }

  @Test
  void aCalendarInLinkModeNeedsTheHrefFunction() {
    refused(Kit.calendar(calendar("2026-12", null, null, null)), "href is required in link mode");
    refused(Kit.calendar(calendar("2026-12", null, "", null)), "href is required in link mode");
    String links = html(Kit.calendar(calendar("2026-12", null, null, d -> "/day/" + d)));
    assertThat(links).contains("href=\"/day/2026-12-31\"").doesNotContain("type=\"radio\"");
    String form = html(Kit.calendar(calendar("2026-12", null, "day", null)));
    assertThat(form).contains("name=\"day\" value=\"2026-12-31\"").doesNotContain("<a ");
  }

  @Test
  void aCalendarLaysOutTheWeeksOfTheMonth() {
    // February 2027 starts on a Monday and has 28 days: exactly four full weeks
    Props.Calendar.Model feb = calendar("2027-02", null, "day", null).model();
    assertThat(feb.weeks()).hasSize(4);
    assertThat(feb.weeks().get(0).get(0).day()).isEqualTo(1);
    assertThat(feb.weeks().get(3).get(6).day()).isEqualTo(28);
    // August 2026 starts on a Saturday: six weeks from Monday, five from Saturday
    assertThat(calendar("2026-08", null, "day", null).model().weeks()).hasSize(6);
    Props.Calendar.Model aug = calendar("2026-08", "saturday", "day", null).model();
    assertThat(aug.weeks()).hasSize(5);
    assertThat(aug.heads().get(0).longName()).isEqualTo("Saturday");
    assertThat(aug.weeks().get(0).get(0).name()).isEqualTo("Saturday 1 August 2026");
    assertThat(calendar("2028-02", null, "day", null).model().weeks().stream().flatMap(List::stream).filter(d -> d.day() != 0)).hasSize(29);
  }

  // ---- tag input: what the server does with the posted values

  @Test
  void tagValuesSplitsTrimsAndDropsEmptyPartsAndRepeats() {
    assertThat(Kit.tagValues(List.of("urgent", "fragile", "cold, urgent ,  heavy load", "", " , ")))
        .containsExactly("urgent", "fragile", "cold", "heavy load");
    assertThat(Kit.tagValues(null)).isEmpty();
    assertThat(Kit.tagValues(List.of())).isEmpty();
    // white space is the Unicode White_Space property, as in Go and Rust: a no-break space, a
    // narrow no-break space and an ideographic space are trimmed, U+001C (which String.strip()
    // removes) is not
    assertThat(Kit.tagValues(List.of("\u00a0cold\u202f,\u3000heavy\u2007", "\u001cx\u001c")))
        .containsExactly("cold", "heavy", "\u001cx\u001c");
    // exact match: case and inner spaces are kept
    assertThat(Kit.tagValues(List.of("A,a", " x y ,x  y"))).containsExactly("A", "a", "x y", "x  y");
    List<String> out = Kit.tagValues(new ArrayList<>(List.of("a")));
    assertThat(catchThrowable(() -> out.add("b"))).isInstanceOf(UnsupportedOperationException.class);
  }

  // ---- charts

  private static Props.ChartSeries series(String label, Double... values) {
    return new Props.ChartSeries(label, Arrays.asList(values));
  }

  private static Props.BarChart bar(List<String> categories, List<Props.ChartSeries> series, boolean stacked, int width, int height) {
    return new Props.BarChart("Orders", false, null, categories, series, stacked, width, height, null, null, null);
  }

  private static Props.LineChart line(List<String> categories, List<Props.ChartSeries> series, int width, int height) {
    return new Props.LineChart("Orders", false, null, categories, series, false, width, height, null, null, null);
  }

  @Test
  void aChartRefusesMoreThanEightSeries() {
    List<Props.ChartSeries> nine = new ArrayList<>();
    for (int j = 0; j < 9; j++) {
      nine.add(series("s" + j, 1.0));
    }
    refused(Kit.barChart(bar(List.of("a"), nine, false, 0, 0)), "at most 8 series");
    refused(Kit.lineChart(line(List.of("a"), nine, 0, 0)), "at most 8 series");
    assertThat(html(Kit.barChart(bar(List.of("a"), nine.subList(0, 8), false, 0, 0)))).contains("fc-chart-s8").doesNotContain("fc-chart-s9");
  }

  @Test
  void aChartRefusesASeriesWhoseValuesDoNotMatchTheCategories() {
    refused(Kit.barChart(bar(List.of("a", "b"), List.of(series("s", 1.0)), false, 0, 0)), "has 1 values for 2 categories");
    refused(Kit.lineChart(line(List.of("a"), List.of(series("s", 1.0, 2.0)), 0, 0)), "has 2 values for 1 categories");
    refused(Kit.barChart(bar(null, List.of(series("s", 1.0)), false, 0, 0)), "has 1 values for 0 categories");
    refused(Kit.lineChart(line(List.of("a"), List.of(new Props.ChartSeries("s", null)), 0, 0)), "has 0 values for 1 categories");
  }

  @Test
  void aChartRefusesAValueThatIsNotFiniteOrIsBeyondTheLimit() {
    for (Double bad : Arrays.asList(Double.NaN, Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY, 1.0000001e10, -1.0000001e10, null)) {
      refused(Kit.barChart(bar(List.of("a"), List.of(series("s", bad)), false, 0, 0)), "must be finite");
      refused(Kit.lineChart(line(List.of("a"), List.of(series("s", bad)), 0, 0)), "must be finite");
      refused(Kit.sparkline(new Props.Sparkline(Arrays.asList(1.0, bad), null, 0, 0, null)), "must be finite");
    }
    assertThat(html(Kit.barChart(bar(List.of("a", "b"), List.of(series("s", 1e10, -1e10)), false, 0, 0)))).contains("10000000000", "-10000000000");
  }

  @Test
  void aStackedBarChartRefusesANegativeValue() {
    refused(Kit.barChart(bar(List.of("a"), List.of(series("s", 2.0), series("t", -0.5)), true, 0, 0)), "no negative value, got -0.5");
    assertThat(html(Kit.barChart(bar(List.of("a"), List.of(series("s", 2.0), series("t", -0.5)), false, 0, 0)))).contains("t, a: -0.5");
    // -0.0004 is 0 in thousandths: not negative, and it draws nothing
    assertThat(html(Kit.barChart(bar(List.of("a"), List.of(series("s", 2.0), series("t", -0.0004)), true, 0, 0)))).contains("<td>0</td>");
  }

  @Test
  void aChartRefusesASizeOutsideItsRange() {
    List<String> cats = List.of("a");
    List<Props.ChartSeries> one = List.of(series("s", 1.0));
    for (int[] bad : new int[][] {{159, 200}, {2001, 200}, {480, 99}, {480, 2001}, {-1, 200}, {480, -1}}) {
      refused(Kit.barChart(bar(cats, one, false, bad[0], bad[1])), "width must be 160 to 2000 and height 100 to 2000");
      refused(Kit.lineChart(line(cats, one, bad[0], bad[1])), "width must be 160 to 2000 and height 100 to 2000");
    }
    // an empty chart is checked too
    refused(Kit.barChart(bar(null, null, false, 100, 0)), "width must be 160 to 2000");
    for (int[] ok : new int[][] {{160, 100}, {2000, 2000}, {0, 0}}) {
      assertThat(html(Kit.barChart(bar(cats, one, false, ok[0], ok[1])))).contains("<svg");
      assertThat(html(Kit.lineChart(line(cats, one, ok[0], ok[1])))).contains("<svg");
    }
    assertThat(html(Kit.lineChart(line(cats, one, 0, 0)))).contains("viewBox=\"0 0 480 200\"");
  }

  @Test
  void aSparklineRefusesASizeOutsideItsRange() {
    List<Double> values = List.of(1.0, 2.0);
    for (int[] bad : new int[][] {{15, 24}, {2001, 24}, {96, 7}, {96, 2001}, {-1, 24}}) {
      refused(Kit.sparkline(new Props.Sparkline(values, null, bad[0], bad[1], null)), "width must be 16 to 2000 and height 8 to 2000");
    }
    for (int[] ok : new int[][] {{16, 8}, {2000, 2000}, {0, 0}}) {
      assertThat(html(Kit.sparkline(new Props.Sparkline(values, null, ok[0], ok[1], null)))).contains("<svg");
    }
    // with no values nothing is rendered, whatever the size
    assertThat(html(Kit.sparkline(new Props.Sparkline(null, "Trend", 1, 1, null))).strip()).isEmpty();
    assertThat(html(Kit.sparkline(new Props.Sparkline(List.of(), "Trend", 0, 0, null))).strip()).isEmpty();
  }

  @Test
  void aChartWithoutATitleIsRefused() {
    for (String none : Arrays.asList(null, "")) {
      refused(Kit.barChart(new Props.BarChart(none, false, null, List.of("a"), List.of(series("s", 1.0)), false, 0, 0, null, null, null)), "title is required");
      refused(Kit.lineChart(new Props.LineChart(none, false, null, List.of("a"), List.of(series("s", 1.0)), false, 0, 0, null, null, null)), "title is required");
      // also when nothing would show it: hidden, and no data
      refused(Kit.barChart(new Props.BarChart(none, true, null, null, null, false, 0, 0, null, null, null)), "title is required");
    }
  }

  @Test
  void theGeometryIsWholeNumbersAfterTheThousandths() {
    assertThat(ChartGeometry.milli(505.5)).isEqualTo(505500);
    assertThat(ChartGeometry.milli(0.0005)).isEqualTo(1);
    assertThat(ChartGeometry.milli(0.0004)).isEqualTo(0);
    assertThat(ChartGeometry.milli(-0.0005)).isEqualTo(0);
    assertThat(ChartGeometry.milli(-0.0006)).isEqualTo(-1);
    assertThat(ChartGeometry.milli(1e10)).isEqualTo(10_000_000_000_000L);
    assertThat(ChartGeometry.roundDiv(1, 2)).isEqualTo(1);
    assertThat(ChartGeometry.roundDiv(-1, 2)).isEqualTo(0);
    assertThat(ChartGeometry.roundDiv(-3, 2)).isEqualTo(-1);
    assertThat(ChartGeometry.roundDiv(7, 3)).isEqualTo(2);
    assertThat(ChartGeometry.tenths(1720)).isEqualTo("172");
    assertThat(ChartGeometry.tenths(1005)).isEqualTo("100.5");
    assertThat(ChartGeometry.tenths(0)).isEqualTo("0");
    assertThat(ChartGeometry.valueText(1_250_000)).isEqualTo("1250");
    assertThat(ChartGeometry.valueText(505_500)).isEqualTo("505.5");
    assertThat(ChartGeometry.valueText(4)).isEqualTo("0.004");
    assertThat(ChartGeometry.valueText(-45_500)).isEqualTo("-45.5");
    assertThat(ChartGeometry.decimalText(1_500_000_000L, 1_000_000_000L)).isEqualTo("1.5");
    // the largest values chart.md allows stay inside a long
    ChartGeometry.Plot big = ChartGeometry.barPlot(List.of("a"), List.of(series("s", 1e10), series("t", 1e10), series("u", -1e10)), false, 2000, 2000);
    assertThat(big.ticks()).extracting(ChartGeometry.Tick::label).containsExactly("-10B", "-5B", "0", "5B", "10B");
  }
}
