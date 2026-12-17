package io.logres.seroni.ui.kit;

import java.util.ArrayList;
import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * The charts' geometry (chart.md, Geometry). Everything after {@link #milli} is whole numbers, so
 * every implementation of the kit draws the same picture to the last digit: coordinates are tenths
 * of a unit, values thousandths. The results are the drawings the chart templates write out.
 */
public final class ChartGeometry {

  private ChartGeometry() {}

  static final int MAX_SERIES = 8;
  static final double MAX_VALUE = 1e10;
  private static final long X0 = 48;
  private static final long PAD_RIGHT = 12;
  private static final long Y_TOP = 12;
  private static final long PAD_BOTTOM = 28;

  /**
   * One tick of the value axis.
   *
   * @param y the position of its line and text
   * @param label the text
   * @param zero true for the zero line
   */
  public record Tick(String y, String label, boolean zero) {}

  /**
   * One label of the category axis.
   *
   * @param x the centre
   * @param text the category
   */
  public record Label(String x, String text) {}

  /**
   * A bar: side by side it is a path ({@code d}), stacked a rectangle.
   *
   * @param series the series number, from 1
   * @param d the path of a side-by-side bar, null for a stacked segment
   * @param x the rectangle's x
   * @param y the rectangle's y
   * @param w the rectangle's width
   * @param h the rectangle's height
   * @param tip the title text
   */
  public record Bar(int series, @Nullable String d, String x, String y, String w, String h, String tip) {}

  /**
   * One point of a line.
   *
   * @param x the centre
   * @param y the centre
   * @param tip the title text
   */
  public record Dot(String x, String y, String tip) {}

  /**
   * One series of a line chart.
   *
   * @param series the series number, from 1
   * @param area the polygon's points, null without the area
   * @param points the polyline's points
   * @param dots the points, empty with more than 24 categories
   */
  public record Line(int series, @Nullable String area, String points, List<Dot> dots) {}

  /**
   * The drawing of a bar or line chart.
   *
   * @param w the width of the coordinate space
   * @param h the height
   * @param x0 the left of the plot
   * @param x1 the right of the plot
   * @param labelY the baseline of the category labels
   * @param ticks the ticks, from the lowest
   * @param labels the category labels drawn
   * @param bars the bars, category by category and within one by series
   * @param lines the lines, series by series
   * @param rows the data table: the category, then a value per series
   * @param empty no categories or no series: nothing but the title is drawn
   */
  public record Plot(
      int w,
      int h,
      String x0,
      String x1,
      String labelY,
      List<Tick> ticks,
      List<Label> labels,
      List<Bar> bars,
      List<Line> lines,
      List<List<String>> rows,
      boolean empty) {

    static Plot none() {
      return new Plot(0, 0, "", "", "", List.of(), List.of(), List.of(), List.of(), List.of(), true);
    }
  }

  /**
   * A sparkline's drawing.
   *
   * @param w the width
   * @param h the height
   * @param viewBox the view box
   * @param points the line's points
   * @param lastX the last point's x
   * @param lastY the last point's y
   */
  public record Spark(String w, String h, String viewBox, String points, String lastX, String lastY) {}

  /**
   * A value in thousandths, rounded half up: the one floating-point step.
   *
   * @param v the value
   * @return the thousandths
   * @throws IllegalArgumentException for a value that is not finite or is beyond the limit
   */
  static long milli(@Nullable Double v) {
    if (v == null || v.isNaN() || v.isInfinite() || Math.abs(v) > MAX_VALUE) {
      throw new IllegalArgumentException("kit: chart: a value must be finite and within +/-10,000,000,000, got " + v + " (chart.md)");
    }
    return (long) Math.floor(v * 1000 + 0.5);
  }

  /** a/b rounded half up. */
  static long roundDiv(long a, long b) {
    return Math.floorDiv(2 * a + b, 2 * b);
  }

  /** A coordinate held in tenths, as text: {@code 172}, {@code 100.5}. */
  static String tenths(long t) {
    long q = Math.floorDiv(t, 10);
    long r = t - q * 10;
    return r != 0 ? q + "." + r : Long.toString(q);
  }

  /** t/div (div a power of ten) printed plainly: no grouping, no trailing zeros. */
  static String decimalText(long t, long div) {
    String sign = "";
    if (t < 0) {
      sign = "-";
      t = -t;
    }
    long q = t / div;
    long r = t % div;
    if (r == 0) {
      return sign + q;
    }
    int width = Long.toString(div).length() - 1;
    String frac = Long.toString(r);
    frac = "0".repeat(width - frac.length()) + frac;
    int end = frac.length();
    while (end > 0 && frac.charAt(end - 1) == '0') {
      end--;
    }
    return sign + q + "." + frac.substring(0, end);
  }

  /** A value in thousandths as text, for tips and the data table. */
  static String valueText(long m) {
    return decimalText(m, 1000);
  }

  /** The frame and the value axis of a bar or line chart. */
  private record Axis(
      long w, long h, long x0, long x1, long yTop, long yBase, long plotW, long plotH, long step, long aMin, long aMax, long div, String suffix) {

    static Axis of(long lo, long hi, int width, int height) {
      long w = width;
      long h = height;
      long x1 = w - PAD_RIGHT;
      long yBase = h - PAD_BOTTOM;
      lo = Math.min(0, lo);
      hi = Math.max(0, hi);
      if (lo == hi) {
        hi = 1000;
      }
      long step = 0;
      for (long k = 1; step == 0; k *= 10) {
        for (long base : new long[] {1, 2, 5}) {
          long s = base * k;
          if (Math.ceilDiv(hi, s) - Math.floorDiv(lo, s) <= 5) {
            step = s;
            break;
          }
        }
      }
      long aMin = Math.floorDiv(lo, step) * step;
      long aMax = Math.ceilDiv(hi, step) * step;
      long m = Math.max(-aMin, aMax);
      long div = 1000;
      String suffix = "";
      if (m >= 1_000_000_000_000L) {
        div = 1_000_000_000_000L;
        suffix = "B";
      } else if (m >= 1_000_000_000L) {
        div = 1_000_000_000L;
        suffix = "M";
      } else if (m >= 10_000_000L) {
        div = 1_000_000L;
        suffix = "K";
      }
      return new Axis(w, h, X0, x1, Y_TOP, yBase, x1 - X0, yBase - Y_TOP, step, aMin, aMax, div, suffix);
    }

    /** The position of value t (thousandths), in tenths. */
    long y(long t) {
      return yBase * 10 - roundDiv((t - aMin) * plotH * 10, aMax - aMin);
    }

    /** The middle of category i of n, in tenths. */
    long center(int i, int n) {
      return x0 * 10 + Math.floorDiv((2L * i + 1) * plotW * 10, 2L * n);
    }

    String tickLabel(long t) {
      return t == 0 ? "0" : decimalText(t, div) + suffix;
    }

    List<Tick> ticks() {
      List<Tick> ticks = new ArrayList<>();
      for (long t = aMin; t <= aMax; t += step) {
        ticks.add(new Tick(tenths(y(t)), tickLabel(t), t == 0));
      }
      return ticks;
    }

    List<Label> labels(List<String> categories) {
      int n = categories.size();
      int every = (int) Math.ceilDiv((long) n, Math.max(2, plotW / 48));
      List<Label> labels = new ArrayList<>();
      for (int i = 0; i < n; i++) {
        if (i % every == 0) {
          labels.add(new Label(tenths(center(i, n)), categories.get(i)));
        }
      }
      return labels;
    }

    Plot plot(List<String> categories, long[][] vals, List<Bar> bars, List<Line> lines) {
      return new Plot(
          (int) w,
          (int) h,
          Long.toString(x0),
          Long.toString(x1),
          Long.toString(h - 8),
          List.copyOf(ticks()),
          List.copyOf(labels(categories)),
          List.copyOf(bars),
          List.copyOf(lines),
          rows(categories, vals),
          false);
    }
  }

  /** The drawing's size, defaults applied, refused outside its range. */
  private static int[] chartSize(int width, int height) {
    int w = width == 0 ? 480 : width;
    int h = height == 0 ? 200 : height;
    if (w < 160 || w > 2000 || h < 100 || h > 2000) {
      throw new IllegalArgumentException("kit: chart: width must be 160 to 2000 and height 100 to 2000, got " + w + " by " + h + " (chart.md)");
    }
    return new int[] {w, h};
  }

  /** Checks the series against the categories and returns their values in thousandths. */
  private static long[][] chartValues(List<String> categories, List<Props.ChartSeries> series) {
    if (series.size() > MAX_SERIES) {
      throw new IllegalArgumentException("kit: chart: at most " + MAX_SERIES + " series, got " + series.size() + " (chart.md)");
    }
    long[][] vals = new long[series.size()][];
    for (int j = 0; j < series.size(); j++) {
      List<Double> values = series.get(j).valueList();
      if (values.size() != categories.size()) {
        throw new IllegalArgumentException(
            "kit: chart: series " + j + " has " + values.size() + " values for " + categories.size() + " categories (chart.md)");
      }
      vals[j] = new long[values.size()];
      for (int i = 0; i < values.size(); i++) {
        vals[j][i] = milli(values.get(i));
      }
    }
    return vals;
  }

  private static String tip(List<String> categories, List<Props.ChartSeries> series, int j, int i, long v) {
    if (series.size() == 1) {
      return categories.get(i) + ": " + valueText(v);
    }
    return Markup.or(series.get(j).label(), "") + ", " + categories.get(i) + ": " + valueText(v);
  }

  private static List<List<String>> rows(List<String> categories, long[][] vals) {
    List<List<String>> rows = new ArrayList<>();
    for (int i = 0; i < categories.size(); i++) {
      List<String> row = new ArrayList<>();
      row.add(categories.get(i));
      for (long[] val : vals) {
        row.add(valueText(val[i]));
      }
      rows.add(List.copyOf(row));
    }
    return List.copyOf(rows);
  }

  private static <T> List<T> orEmpty(@Nullable List<T> list) {
    return list == null ? List.of() : list;
  }

  /**
   * Lays out a bar chart.
   *
   * @param categories the category labels, or null for none
   * @param series the series, or null for none
   * @param stacked whether the series of a category are stacked
   * @param width the width of the coordinate space, 0 for 480
   * @param height the height, 0 for 200
   * @return the drawing
   * @throws IllegalArgumentException for what chart.md refuses
   */
  public static Plot barPlot(
      @Nullable List<String> categories, @Nullable List<Props.ChartSeries> series, boolean stacked, int width, int height) {
    int[] size = chartSize(width, height);
    List<String> cats = orEmpty(categories);
    List<Props.ChartSeries> all = orEmpty(series);
    long[][] vals = chartValues(cats, all);
    int n = cats.size();
    int s = all.size();
    if (n == 0 || s == 0) {
      return Plot.none();
    }
    long lo = 0;
    long hi = 0;
    for (int i = 0; i < n; i++) {
      long sum = 0;
      for (int j = 0; j < s; j++) {
        long v = vals[j][i];
        if (stacked && v < 0) {
          throw new IllegalArgumentException("kit: chart: a stacked bar chart takes no negative value, got " + valueText(v) + " (chart.md)");
        }
        sum += v;
        if (!stacked) {
          lo = Math.min(lo, v);
          hi = Math.max(hi, v);
        }
      }
      if (stacked) {
        hi = Math.max(hi, sum);
      }
    }
    Axis a = Axis.of(lo, hi, size[0], size[1]);
    List<Bar> bars = new ArrayList<>();
    long avail = Math.floorDiv(Math.floorDiv(a.plotW() * 10, (long) n) * 7, 10L);
    for (int i = 0; i < n; i++) {
      long c = a.center(i, n);
      if (stacked) {
        long bw = Math.min(240, avail);
        long x = c - Math.floorDiv(bw, 2L);
        long base = 0;
        for (int j = 0; j < s; j++) {
          long v = vals[j][i];
          if (v == 0) {
            continue;
          }
          long yb = a.y(base);
          long yt = a.y(base + v);
          long h = yb - yt;
          if (base > 0 && h > 20) {
            h -= 20;
          }
          base += v;
          if (h <= 0) {
            continue;
          }
          bars.add(new Bar(j + 1, null, tenths(x), tenths(yt), tenths(bw), tenths(h), tip(cats, all, j, i, v)));
        }
        continue;
      }
      long bw = Math.max(10, Math.min(240, Math.floorDiv(avail - 20L * (s - 1), (long) s)));
      long gx = c - Math.floorDiv(bw * s + 20L * (s - 1), 2L);
      long y0 = a.y(0);
      for (int j = 0; j < s; j++) {
        long v = vals[j][i];
        if (v == 0) {
          continue;
        }
        long x = gx + j * (bw + 20);
        long yv = a.y(v);
        yv = v > 0 ? Math.min(yv, y0 - 10) : Math.max(yv, y0 + 10);
        long r = Math.min(40, Math.min(Math.floorDiv(bw, 2L), Math.max(y0 - yv, yv - y0)));
        long inner = v < 0 ? yv - r : yv + r;
        String d =
            "M" + tenths(x) + "," + tenths(y0) + "V" + tenths(inner) + "Q" + tenths(x) + "," + tenths(yv) + " " + tenths(x + r) + "," + tenths(yv)
                + "H" + tenths(x + bw - r) + "Q" + tenths(x + bw) + "," + tenths(yv) + " " + tenths(x + bw) + "," + tenths(inner) + "V" + tenths(y0) + "Z";
        bars.add(new Bar(j + 1, d, "", "", "", "", tip(cats, all, j, i, v)));
      }
    }
    return a.plot(cats, vals, bars, List.of());
  }

  /**
   * Lays out a line chart.
   *
   * @param categories the category labels, or null for none
   * @param series the series, or null for none
   * @param area whether the area between each line and zero is filled
   * @param width the width of the coordinate space, 0 for 480
   * @param height the height, 0 for 200
   * @return the drawing
   * @throws IllegalArgumentException for what chart.md refuses
   */
  public static Plot linePlot(
      @Nullable List<String> categories, @Nullable List<Props.ChartSeries> series, boolean area, int width, int height) {
    int[] size = chartSize(width, height);
    List<String> cats = orEmpty(categories);
    List<Props.ChartSeries> all = orEmpty(series);
    long[][] vals = chartValues(cats, all);
    int n = cats.size();
    if (n == 0 || all.isEmpty()) {
      return Plot.none();
    }
    long lo = 0;
    long hi = 0;
    for (long[] vs : vals) {
      for (long v : vs) {
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
    }
    Axis a = Axis.of(lo, hi, size[0], size[1]);
    String y0 = tenths(a.y(0));
    List<Line> lines = new ArrayList<>();
    for (int j = 0; j < vals.length; j++) {
      long[] vs = vals[j];
      String[] xs = new String[n];
      String[] ys = new String[n];
      String[] pts = new String[n];
      for (int i = 0; i < n; i++) {
        xs[i] = tenths(a.center(i, n));
        ys[i] = tenths(a.y(vs[i]));
        pts[i] = xs[i] + "," + ys[i];
      }
      String points = String.join(" ", pts);
      String polygon = area ? xs[0] + "," + y0 + " " + points + " " + xs[n - 1] + "," + y0 : null;
      List<Dot> dots = new ArrayList<>();
      if (n <= 24) {
        for (int i = 0; i < n; i++) {
          dots.add(new Dot(xs[i], ys[i], tip(cats, all, j, i, vs[i])));
        }
      }
      lines.add(new Line(j + 1, polygon, points, List.copyOf(dots)));
    }
    return a.plot(cats, vals, List.of(), lines);
  }

  /**
   * Lays out a sparkline.
   *
   * @param values the values, in order; at least one
   * @param width the element's width, 0 for 96
   * @param height the element's height, 0 for 24
   * @return the drawing
   * @throws IllegalArgumentException for a size outside its range or a value chart.md refuses
   */
  public static Spark sparkline(List<Double> values, int width, int height) {
    int wi = width == 0 ? 96 : width;
    int hi0 = height == 0 ? 24 : height;
    if (wi < 16 || wi > 2000 || hi0 < 8 || hi0 > 2000) {
      throw new IllegalArgumentException("kit: sparkline: width must be 16 to 2000 and height 8 to 2000, got " + wi + " by " + hi0 + " (chart.md)");
    }
    long w = wi;
    long h = hi0;
    int n = values.size();
    long[] vals = new long[n];
    long lo = Long.MAX_VALUE;
    long hi = Long.MIN_VALUE;
    for (int i = 0; i < n; i++) {
      vals[i] = milli(values.get(i));
      lo = Math.min(lo, vals[i]);
      hi = Math.max(hi, vals[i]);
    }
    String[] pts = new String[n];
    String lastX = "";
    String lastY = "";
    for (int i = 0; i < n; i++) {
      long x = w * 5;
      long y = h * 5;
      if (n > 1) {
        x = 30 + Math.floorDiv(i * (w - 6) * 10, (long) (n - 1));
      }
      if (lo != hi) {
        y = (h - 3) * 10 - roundDiv((vals[i] - lo) * (h - 6) * 10, hi - lo);
      }
      lastX = tenths(x);
      lastY = tenths(y);
      pts[i] = lastX + "," + lastY;
    }
    return new Spark(Integer.toString(wi), Integer.toString(hi0), "0 0 " + wi + " " + hi0, String.join(" ", pts), lastX, lastY);
  }
}
