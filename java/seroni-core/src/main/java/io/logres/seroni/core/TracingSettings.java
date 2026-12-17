package io.logres.seroni.core;

import io.logres.seroni.config.Secret;
import io.logres.seroni.config.Setting;
import io.logres.seroni.trace.ExportQueue;
import io.logres.seroni.trace.Tracer;
import java.net.URI;
import java.time.Duration;
import java.util.List;

/**
 * The {@code tracing.*} settings (tracing contract, sections 6.4, 7 and 8; service settings). The
 * core module declares them and claims the {@code tracing} component; other modules read the ones
 * that concern them, such as {@link #DATABASE}.
 */
public final class TracingSettings {

  /** Where kept spans go. */
  public enum ExporterKind {
    /** Ids are made, propagated and logged; no span is recorded. */
    NONE,
    /** Kept spans are sent to {@link #OTLP_ENDPOINT} as OTLP over HTTP with JSON. */
    OTLP,
    /** Each kept span is one DEBUG line. Refused unless {@code APP_ENV} is local or test. */
    LOG
  }

  /** {@code tracing.exporter}: {@code none} (default), {@code otlp} or {@code log}. */
  public static final Setting<ExporterKind> EXPORTER =
      Setting.enumOf("tracing.exporter", List.of(ExporterKind.values()))
          .withDefault(ExporterKind.NONE)
          .describedAs(
              "Where kept spans go: none (nothing is recorded), otlp, or log (local and test only).");

  /** {@code tracing.otlp.endpoint}: the collector's URL. */
  public static final Setting<URI> OTLP_ENDPOINT =
      Setting.uri("tracing.otlp.endpoint")
          .describedAs(
              "The collector's http or https URL; /v1/traces is used when it has no path. Required by the otlp exporter.");

  /** {@code tracing.otlp.headers}: headers sent with every export, a secret. */
  public static final Setting<Secret> OTLP_HEADERS =
      Setting.secret("tracing.otlp.headers")
          .describedAs("Headers sent with every export, as Name=value pairs separated by commas.");

  /** {@code tracing.sample-ratio}: text holding a number from 0 to 1 (there is no fractional kind). */
  public static final Setting<String> SAMPLE_RATIO =
      Setting.string("tracing.sample-ratio")
          .withDefault("0.1")
          .describedAs("Share of traces kept whatever happens in them, a number from 0 to 1.");

  /** {@code tracing.slow-threshold}: 0 to a day; 0 turns the rule off. */
  public static final Setting<Duration> SLOW_THRESHOLD =
      Setting.duration("tracing.slow-threshold")
          .withDefault(Duration.ofSeconds(2))
          .describedAs(
              "A request, delivery or run that lasted at least this long is kept; 0s turns the rule off.");

  /** {@code tracing.queue-size}: 1 to 1 000 000. */
  public static final Setting<Integer> QUEUE_SIZE =
      Setting.integer("tracing.queue-size")
          .withDefault(ExportQueue.DEFAULT_SIZE)
          .describedAs("Most kept spans that wait to be exported; more are dropped and counted.");

  /** {@code tracing.max-spans}: 1 to 100 000. */
  public static final Setting<Integer> MAX_SPANS =
      Setting.integer("tracing.max-spans")
          .withDefault(Tracer.DEFAULT_MAX_SPANS)
          .describedAs(
              "Most spans recorded for one request, delivery or run; later ones are dropped and counted.");

  /** {@code tracing.max-part-age}: one second to a day. */
  public static final Setting<Duration> MAX_PART_AGE =
      Setting.duration("tracing.max-part-age")
          .withDefault(Tracer.DEFAULT_MAX_PART_AGE)
          .describedAs(
              "How long the spans of one run are held before they are decided on what they hold.");

  /** {@code tracing.database}: whether each database statement is a span. */
  public static final Setting<Boolean> DATABASE =
      Setting.bool("tracing.database")
          .withDefault(true)
          .describedAs(
              "Whether each database statement is a span. Statements are timed as metrics either way.");

  private TracingSettings() {}

  static void declare(Declarer app) {
    app.claimComponent("tracing");
    app.declare(EXPORTER);
    app.declare(OTLP_ENDPOINT);
    app.declare(OTLP_HEADERS);
    app.declare(SAMPLE_RATIO);
    app.declare(SLOW_THRESHOLD);
    app.declare(QUEUE_SIZE);
    app.declare(MAX_SPANS);
    app.declare(MAX_PART_AGE);
    app.declare(DATABASE);
  }
}
