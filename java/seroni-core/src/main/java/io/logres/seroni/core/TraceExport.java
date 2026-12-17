package io.logres.seroni.core;

import io.logres.seroni.config.Config;
import io.logres.seroni.config.Secret;
import io.logres.seroni.core.TracingSettings.ExporterKind;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.Timer;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.ExportQueue;
import io.logres.seroni.trace.Exporter;
import io.logres.seroni.trace.KeepReason;
import io.logres.seroni.trace.Otlp;
import io.logres.seroni.trace.Tracer;
import java.net.URI;
import java.time.Duration;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * The application's tracer and, with an exporter, the queue in front of it, its metrics and its
 * health check (tracing contract, sections 7 and 8). The queue sends while the application runs
 * and sends what is left when the application closes its services, after every module's shutdown
 * hook, so after the server stopped accepting requests.
 */
final class TraceExport implements AutoCloseable {

  private static final Duration DAY = Duration.ofDays(1);
  private static final Pattern NUMBER = Pattern.compile("[0-9.eE+-]+");

  private final Tracer tracer;
  private final @Nullable ExportQueue queue;
  private final Duration drain;

  private TraceExport(Tracer tracer, @Nullable ExportQueue queue, Duration drain) {
    this.tracer = tracer;
    this.queue = queue;
    this.drain = drain;
  }

  Tracer tracer() {
    return tracer;
  }

  /** Starts sending; called once every module started. */
  void start() {
    ExportQueue q = queue;
    if (q != null) {
      q.start();
    }
  }

  @Override
  public void close() {
    ExportQueue q = queue;
    if (q != null) {
      // a little less than the step is given, so a slow collector is not logged as an overrun
      q.close(drain.multipliedBy(9).dividedBy(10));
    }
  }

  /**
   * Builds the tracer from the {@code tracing.*} settings.
   *
   * @param name the application's name, or null: {@code service.name}
   * @param version the application's version, or null: {@code service.version}
   * @param given an exporter given in code, which replaces the setting; or null
   * @throws StartupException listing every setting that is wrong
   */
  static TraceExport build(
      Config config,
      Metrics metrics,
      InstantSource clock,
      MonotonicClock monotonicClock,
      Health health,
      Ids ids,
      @Nullable String name,
      @Nullable String version,
      @Nullable Exporter given) {
    List<Problem> problems = new ArrayList<>();
    double ratio = ratio(config.get(TracingSettings.SAMPLE_RATIO), problems);
    Duration slow = config.get(TracingSettings.SLOW_THRESHOLD);
    if (slow.compareTo(DAY) > 0) {
      problems.add(problem(TracingSettings.SLOW_THRESHOLD.key(), "must be 0s to 1d"));
    }
    int queueSize = config.get(TracingSettings.QUEUE_SIZE);
    if (queueSize < 1 || queueSize > 1_000_000) {
      problems.add(problem(TracingSettings.QUEUE_SIZE.key(), "must be 1 to 1000000"));
    }
    int maxSpans = config.get(TracingSettings.MAX_SPANS);
    if (maxSpans < 1 || maxSpans > 100_000) {
      problems.add(problem(TracingSettings.MAX_SPANS.key(), "must be 1 to 100000"));
    }
    Duration maxPartAge = config.get(TracingSettings.MAX_PART_AGE);
    if (maxPartAge.compareTo(Duration.ofSeconds(1)) < 0 || maxPartAge.compareTo(DAY) > 0) {
      problems.add(problem(TracingSettings.MAX_PART_AGE.key(), "must be 1s to 1d"));
    }
    Exporter exporter = given != null ? given : exporter(config, ids, name, version, problems);
    if (!problems.isEmpty()) {
      throw new StartupException(problems);
    }
    Tracer.Builder tracer =
        Tracer.builder(clock)
            .ratio(ratio)
            .slowThreshold(slow)
            .maxSpans(maxSpans)
            .maxPartAge(maxPartAge);
    if (exporter == null) {
      return new TraceExport(tracer.build(), null, Duration.ZERO);
    }
    Counter spans =
        metrics.counter("fw_tracing_spans_total", "Spans by what became of them.", "result");
    Counter parts =
        metrics.counter(
            "fw_tracing_parts_total",
            "Requests, deliveries and runs by why their spans were kept.",
            "kept");
    Timer took =
        metrics.timer("fw_tracing_export_duration_seconds", "Time one export of spans took.");
    ExportQueue queue =
        ExportQueue.builder(exporter)
            .clock(monotonicClock)
            .size(queueSize)
            .counted((result, n) -> spans.labels(result).inc(n))
            .timed(took::record)
            .build();
    tracer
        .sink(queue::keep)
        .decided(
            d -> {
              parts.labels(d.reason().label()).inc();
              if (d.reason() == KeepReason.NO) {
                spans.labels("not_kept").inc(d.spans());
              }
              if (d.dropped() > 0) {
                spans.labels("dropped_part_limit").inc(d.dropped());
              }
            });
    health.add(
        "tracing",
        () -> {
          if (queue.failing()) {
            throw new IllegalStateException("the last three exports of spans failed");
          }
        },
        Criticality.INFORMATIONAL);
    return new TraceExport(tracer.build(), queue, config.get(App.SHUTDOWN_DRAIN));
  }

  /** The exporter the setting names, or null for none; what is wrong goes to {@code problems}. */
  private static @Nullable Exporter exporter(
      Config config,
      Ids ids,
      @Nullable String name,
      @Nullable String version,
      List<Problem> problems) {
    String env = config.environment();
    switch (config.get(TracingSettings.EXPORTER)) {
      case NONE -> {
        return null;
      }
      case LOG -> {
        if (!(env.equals("local") || env.equals("test"))) {
          problems.add(
              problem(
                  TracingSettings.EXPORTER.key(),
                  "log is allowed only when APP_ENV is local or test, and it is " + env));
          return null;
        }
        return new LogExporter();
      }
      case OTLP -> {
        int before = problems.size();
        if (name == null) {
          problems.add(
              problem(
                  TracingSettings.EXPORTER.key(),
                  "otlp needs the application's name, sent as service.name: App.builder().name(...)"));
        }
        Optional<URI> endpoint = config.find(TracingSettings.OTLP_ENDPOINT);
        if (endpoint.isEmpty()) {
          Optional<String> otel =
              config
                  .env("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT")
                  .or(() -> config.env("OTEL_EXPORTER_OTLP_ENDPOINT"));
          if (otel.isPresent()) {
            try {
              endpoint = Optional.of(URI.create(otel.get().strip()));
            } catch (IllegalArgumentException e) {
              problems.add(
                  problem(
                      TracingSettings.OTLP_ENDPOINT.key(),
                      "OTEL_EXPORTER_OTLP endpoint is not a valid URI"));
            }
          }
        }
        if (endpoint.isEmpty()) {
          if (problems.size() == before) {
            problems.add(
                problem(
                    TracingSettings.OTLP_ENDPOINT.key(),
                    "is required by tracing.exporter otlp"));
          }
        } else {
          try {
            Otlp.endpoint(endpoint.get().toString());
          } catch (IllegalArgumentException e) {
            problems.add(
                problem(
                    TracingSettings.OTLP_ENDPOINT.key(),
                    String.valueOf(e.getMessage()).replace("trace: the OTLP endpoint ", "")));
          }
        }
        Map<String, String> headers = new LinkedHashMap<>();
        Optional<Secret> secret = config.find(TracingSettings.OTLP_HEADERS);
        if (secret.isPresent() && !headers(secret.get().reveal(), headers)) {
          problems.add(
              problem(
                  TracingSettings.OTLP_HEADERS.key(), "must be Name=value pairs separated by commas"));
        }
        if (problems.size() > before || name == null || endpoint.isEmpty()) {
          return null;
        }
        List<Attr> resource = new ArrayList<>();
        resource.add(Attr.string("service.name", name));
        resource.add(Attr.string("deployment.environment.name", env));
        resource.add(Attr.string("service.instance.id", ids.generate()));
        if (version != null) {
          resource.add(Attr.string("service.version", version));
        }
        try {
          return Otlp.create(endpoint.get().toString(), headers, resource);
        } catch (IllegalArgumentException e) {
          // the endpoint was checked above: what is left is a header the client cannot send
          problems.add(
              problem(
                  TracingSettings.OTLP_HEADERS.key(),
                  "has a name or a value that cannot be sent as a header"));
          return null;
        }
      }
    }
    return null;
  }

  private static double ratio(String text, List<Problem> problems) {
    String number = text.strip();
    if (NUMBER.matcher(number).matches()) { // not the hexadecimal or suffixed forms Java also reads
      try {
        double value = Double.parseDouble(number);
        if (value >= 0 && value <= 1) {
          return value;
        }
      } catch (NumberFormatException e) {
        // reported below
      }
    }
    problems.add(
        problem(TracingSettings.SAMPLE_RATIO.key(), "must be a number from 0 to 1, was " + text));
    return 0;
  }

  /** Reads Name=value pairs separated by commas into {@code out}; false when the text is not that. */
  static boolean headers(String text, Map<String, String> out) {
    for (String pair : text.split(",", -1)) {
      if (pair.isBlank()) {
        continue;
      }
      int eq = pair.indexOf('=');
      String name = eq < 0 ? "" : pair.substring(0, eq).strip();
      if (name.isEmpty() || name.contains(" ") || name.contains("\t") || name.contains(":")) {
        return false;
      }
      out.put(name, pair.substring(eq + 1).strip());
    }
    return true;
  }

  private static Problem problem(String key, String message) {
    return Problem.of(App.CORE_ID, key, message);
  }
}
