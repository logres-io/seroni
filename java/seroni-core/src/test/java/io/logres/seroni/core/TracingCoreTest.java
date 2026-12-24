package io.logres.seroni.core;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import com.sun.net.httpserver.HttpServer;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.ContextPlacement;
import io.logres.seroni.context.PerClient;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.metrics.MetricsSnapshot;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.CollectingExporter;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Origin;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.SpanData;
import io.logres.seroni.trace.Status;
import io.logres.seroni.trace.Trace;
import io.logres.seroni.trace.TraceRig;
import io.logres.seroni.trace.Tracer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.slf4j.MDC;
import org.slf4j.TestMdc;

/**
 * The core's part of the tracing contract: the tracer and its exporter (sections 7 and 8), placing
 * a {@code Context} (section 9), loop runs as roots and each client's turn as a span (section 6.1).
 */
class TracingCoreTest {

  @TempDir Path dir;

  @BeforeAll
  static void setUp() {
    TestMdc.install();
    // the log exporter writes at DEBUG; slf4j-simple reads a logger's level when it is first made
    System.setProperty("org.slf4j.simpleLogger.log.io.logres.seroni.tracing", "debug");
  }

  private AppOptions.Builder options(Map<String, String> env) {
    Map<String, String> all = new HashMap<>(env);
    all.putIfAbsent("APP_ENV", "test");
    return AppOptions.builder().configDirectory(dir).environment(all);
  }

  private App createApp(Map<String, String> env) {
    return App.create("demo", options(env).build());
  }

  private static List<Problem> problems(App app) {
    Throwable t = catchThrowable(() -> app.startAction(b -> {}));
    assertThat(t).isInstanceOf(StartupException.class);
    return ((StartupException) t).problems();
  }

  private static double counter(Running<?> running, String name, String label) {
    for (MetricsSnapshot.Family f : running.metrics().snapshot().families()) {
      if (f.name().equals(name)) {
        for (MetricsSnapshot.Sample s : f.samples()) {
          if (s.labelValues().equals(List.of(label))) {
            return s.value();
          }
        }
      }
    }
    return 0;
  }

  @Test
  void withoutAnExporterIdsAreMadeAndNothingIsRecorded() {
    try (Running<?> running = createApp(Map.of()).startAction(b -> {})) {
      Tracer tracer = running.tracer();
      Span root = tracer.root(Kind.SERVER, "GET /orders", Origin.none());
      assertThat(root.call(Trace::context)).as("ids without an exporter").isPresent();
      root.fail(new IllegalStateException("boom"));
      root.end();
      assertThat(running.health().check().results()).doesNotContainKey("tracing");
      assertThat(counter(running, "fw_tracing_parts_total", "error")).isZero();
      assertThat(running.name()).isEqualTo("demo");
    }
  }

  @Test
  void keptSpansReachAnExporterGivenInCode() {
    CollectingExporter exporter = new CollectingExporter();
    App app =
        App.create("demo", options(Map.of("TRACING_SAMPLE_RATIO", "0")).traceExporter(exporter).build());
    Running<?> running = app.startAction(b -> {});
    Tracer tracer = running.tracer();
    tracer.root(Kind.SERVER, "GET /orders", Origin.none()).end();
    Span failed = tracer.root(Kind.SERVER, "POST /orders", Origin.none());
    failed.run(() -> Trace.run("usecase place-order", inner -> inner.fail(new IllegalStateException("boom"))));
    failed.end();
    assertThat(running.health().check().results().get("tracing")).isInstanceOf(HealthResult.Up.class);
    assertThat(running.health().criticality("tracing")).isEqualTo(Criticality.INFORMATIONAL);
    running.close();
    assertThat(exporter.names())
        .as("the failed part's two, sent at shutdown")
        .containsExactly("usecase place-order", "POST /orders");
    assertThat(exporter.shut()).isTrue();
    assertThat(counter(running, "fw_tracing_parts_total", "error")).isEqualTo(1);
    assertThat(counter(running, "fw_tracing_parts_total", "no")).isEqualTo(1);
    assertThat(counter(running, "fw_tracing_spans_total", "exported")).isEqualTo(2);
    assertThat(counter(running, "fw_tracing_spans_total", "not_kept")).isEqualTo(1);
  }

  @Test
  void theOtlpExporterIsConfigured() throws Exception {
    List<String> bodies = new ArrayList<>();
    AtomicReference<String> key = new AtomicReference<>();
    HttpServer collector = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    collector.createContext(
        "/",
        exchange -> {
          synchronized (bodies) {
            bodies.add(
                exchange.getRequestURI().getPath()
                    + " "
                    + new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            key.set(exchange.getRequestHeaders().getFirst("X-Collector-Key"));
          }
          exchange.sendResponseHeaders(200, -1);
          exchange.close();
        });
    collector.start();
    try {
      Map<String, String> env = new LinkedHashMap<>();
      env.put("TRACING_EXPORTER", "otlp");
      env.put("TRACING_OTLP_ENDPOINT", "http://127.0.0.1:" + collector.getAddress().getPort());
      env.put("TRACING_OTLP_HEADERS", "X-Collector-Key=k1, X-Other=o");
      env.put("TRACING_SAMPLE_RATIO", "1");
      App app = App.create("demo", options(env).version("1.4.2").build());
      try (Running<?> running = app.startAction(b -> {})) {
        running.tracer().root(Kind.SERVER, "GET /orders", Origin.none()).end();
      }
      synchronized (bodies) {
        assertThat(bodies).hasSize(1);
        assertThat(key.get()).isEqualTo("k1");
        assertThat(bodies.get(0))
            .startsWith("/v1/traces ")
            .contains("{\"key\":\"service.name\",\"value\":{\"stringValue\":\"demo\"}}")
            .contains("{\"key\":\"deployment.environment.name\",\"value\":{\"stringValue\":\"test\"}}")
            .contains("{\"key\":\"service.instance.id\"")
            .contains("{\"key\":\"service.version\",\"value\":{\"stringValue\":\"1.4.2\"}}")
            .contains("\"name\":\"GET /orders\",\"kind\":2");
      }
    } finally {
      collector.stop(0);
    }
  }

  @Test
  void theLogExporterWritesADebugLinePerSpan() {
    try (LogCapture log = LogCapture.start()) {
      Span root;
      try (Running<?> running =
          createApp(Map.of("TRACING_EXPORTER", "log", "TRACING_SAMPLE_RATIO", "1")).startAction(b -> {})) {
        root =
            running
                .tracer()
                .root(Kind.SERVER, "GET /orders", Origin.none(), Attr.integer("http.response.status_code", 200));
        root.end();
      }
      List<String> lines = log.lines("span=GET /orders");
      assertThat(lines).hasSize(1);
      assertThat(lines.get(0))
          .contains("DEBUG")
          .contains("io.logres.seroni.tracing")
          .contains("kind=SERVER")
          .contains("http.response.status_code=200")
          .contains("trace_id=" + root.context().orElseThrow().traceId());
    }
  }

  @Test
  void theTracingSettingsAreChecked() {
    record Case(Map<String, String> env, String key, String message) {}
    Map<String, Case> cases = new LinkedHashMap<>();
    cases.put(
        "the log exporter outside local and test",
        new Case(
            Map.of("APP_ENV", "production", "TRACING_EXPORTER", "log"),
            "tracing.exporter",
            "log is allowed only when APP_ENV is local or test, and it is production"));
    cases.put(
        "otlp without an endpoint",
        new Case(Map.of("TRACING_EXPORTER", "otlp"), "tracing.otlp.endpoint", "is required by tracing.exporter otlp"));
    cases.put(
        "an endpoint that is not http",
        new Case(
            Map.of("TRACING_EXPORTER", "otlp", "TRACING_OTLP_ENDPOINT", "grpc://collector:4317"),
            "tracing.otlp.endpoint",
            "must be an absolute http or https URL"));
    cases.put(
        "headers that are not pairs",
        new Case(
            Map.of("TRACING_EXPORTER", "otlp", "TRACING_OTLP_ENDPOINT", "http://collector:4318", "TRACING_OTLP_HEADERS", "hunter2"),
            "tracing.otlp.headers",
            "must be Name=value pairs separated by commas"));
    cases.put("a queue of nothing", new Case(Map.of("TRACING_QUEUE_SIZE", "0"), "tracing.queue-size", "must be 1 to 1000000"));
    cases.put("too many spans", new Case(Map.of("TRACING_MAX_SPANS", "100001"), "tracing.max-spans", "must be 1 to 100000"));
    cases.put("a part held too briefly", new Case(Map.of("TRACING_MAX_PART_AGE", "500ms"), "tracing.max-part-age", "must be 1s to 1d"));
    cases.put("a slow threshold over a day", new Case(Map.of("TRACING_SLOW_THRESHOLD", "2d"), "tracing.slow-threshold", "must be 0s to 1d"));
    cases.forEach(
        (name, c) -> {
          List<Problem> found = problems(createApp(c.env()));
          assertThat(found).as(name).hasSize(1);
          assertThat(found.get(0).key()).as(name).isEqualTo(c.key());
          assertThat(found.get(0).message()).as(name).isEqualTo(c.message());
        });
    for (String ratio : List.of("2", "-0.1", "half", "NaN", "0x1p-1", "0.5f")) {
      List<Problem> found = problems(createApp(Map.of("TRACING_SAMPLE_RATIO", ratio)));
      assertThat(found).as(ratio).hasSize(1);
      assertThat(found.get(0).key()).isEqualTo("tracing.sample-ratio");
      assertThat(found.get(0).message()).isEqualTo("must be a number from 0 to 1, was " + ratio);
    }
    // a header's value is never repeated in a problem
    List<Problem> secret =
        problems(
            createApp(
                Map.of(
                    "TRACING_EXPORTER", "otlp",
                    "TRACING_OTLP_ENDPOINT", "http://collector:4318",
                    "TRACING_OTLP_HEADERS", "hunter2")));
    assertThat(secret.toString()).doesNotContain("hunter2");
  }

  @Test
  void anInvalidApplicationNameFailsStartUp() {
    App bad =
        App.create(
            "Not A Code",
            options(Map.of("TRACING_EXPORTER", "otlp", "TRACING_OTLP_ENDPOINT", "http://collector:4318")).build());
    List<Problem> found = problems(bad);
    assertThat(found).hasSize(1);
    assertThat(found.get(0).message()).contains("application name must match");
  }

  @Test
  void aMisspeltTracingNameInAFileFailsStartUp() throws Exception {
    java.nio.file.Files.writeString(dir.resolve(".env"), "TRACING_EXPORTR=otlp\n");
    List<Problem> found = problems(createApp(Map.of()));
    assertThat(found).hasSize(1);
    assertThat(found.get(0).message()).contains("TRACING_EXPORTR: unknown setting").contains("TRACING_EXPORTER");
  }

  @Test
  void placingAContextSetsItsAttributesItsLogFieldsAndAppliesTheCaptureSwitch() {
    CollectingExporter exporter = new CollectingExporter();
    App app =
        App.create("demo", options(Map.of("TRACING_SAMPLE_RATIO", "0")).traceExporter(exporter).build());
    Running<?> running = app.startAction(b -> {});
    Tracer tracer = running.tracer();
    tracer.captureWhen(client -> client.equals("acme"));
    for (String client : List.of("acme", "globex")) {
      Context cx =
          Context.of(new ClientId(client)).withPrincipal(new PrincipalId("usr_1")).withApplication(new ApplicationCode("orders"));
      Span root = tracer.root(Kind.SERVER, "GET /orders " + client, Origin.none());
      root.run(
          () -> {
            ContextPlacement.place(cx);
            assertThat(MDC.get("client")).isEqualTo(client);
            assertThat(MDC.get("correlation_id")).isEqualTo(cx.correlationId().value());
            assertThat(MDC.get("principal")).isEqualTo("usr_1");
            assertThat(MDC.get("application")).isEqualTo("orders");
            assertThat(MDC.get("trace_id")).isEqualTo(root.context().orElseThrow().traceId().toString());
          });
      assertThat(MDC.get("client")).as("restored after the body").isNull();
      assertThat(root.context().orElseThrow().sampled()).isEqualTo(client.equals("acme"));
      root.end();
    }
    ContextPlacement.place(Context.of(new ClientId("acme"))); // outside a trace: nothing happens
    assertThat(MDC.get("client")).isNull();
    running.close();
    assertThat(exporter.names()).as("only the client capturing is on for").containsExactly("GET /orders acme");
    SpanData s = exporter.spans().get(0);
    assertThat(TraceRig.str(s, "fw.client")).isEqualTo("acme");
    assertThat(TraceRig.str(s, "fw.principal")).isEqualTo("usr_1");
    assertThat(TraceRig.str(s, "fw.application")).isEqualTo("orders");
    assertThat(TraceRig.str(s, "fw.correlation_id")).isNotEmpty();
    assertThat(counter(running, "fw_tracing_parts_total", "capture")).isEqualTo(1);
  }

  @Test
  void aLoopRunIsARootASkippedRunMakesNoneAndAFailedRunIsAnErrorWithoutItsText() throws Exception {
    CollectingExporter exporter = new CollectingExporter();
    List<String> seen = java.util.Collections.synchronizedList(new ArrayList<>());
    CountDownLatch three = new CountDownLatch(1);
    LoopGate gate =
        new LoopGate() {
          private int n;

          @Override
          public Result enter(String loop, GatedRun work) throws Exception {
            n++;
            if (n == 2) {
              return new Skipped("someone else");
            }
            work.run(null);
            return new Ran();
          }
        };
    App app =
        App.create(
            "demo",
            options(Map.of("TRACING_SAMPLE_RATIO", "1", "APP_SHUTDOWN_DRAIN", "2s"))
                .traceExporter(exporter)
                .build());
    try (Running<?> running =
        app.startAction(
            b ->
                b.background()
                    .loop(
                        "sweep",
                        LoopOptions.every(Duration.ofMillis(10)).gatedBy(gate).downAfterFailures(1000),
                        tick -> {
                          if (tick.run() > 3) {
                            return;
                          }
                          seen.add(Trace.context().orElseThrow().traceId().toString());
                          if (tick.run() == 3) {
                            three.countDown();
                            throw new IllegalStateException("the ledger of client acme at 10.1.2.3 is locked");
                          }
                        }))) {
      assertThat(three.await(10, TimeUnit.SECONDS)).isTrue();
    }
    List<SpanData> spans = exporter.spans().stream().filter(s -> seen.contains(s.traceId().toString())).toList();
    assertThat(spans).as("a span for each run of the task, none for the skipped run").hasSize(2);
    for (int i = 0; i < 2; i++) {
      SpanData s = spans.get(i);
      assertThat(s.name()).isEqualTo("loop sweep");
      assertThat(s.kind()).isEqualTo(Kind.INTERNAL);
      assertThat(s.parent()).isNull();
      assertThat(s.traceId().toString()).isEqualTo(seen.get(i));
      assertThat(TraceRig.str(s, "fw.loop")).isEqualTo("sweep");
    }
    assertThat(spans.get(0).traceId()).as("two runs do not share a trace").isNotEqualTo(spans.get(1).traceId());
    assertThat(spans.get(0).status()).isEqualTo(Status.UNSET);
    assertThat(spans.get(1).status()).isEqualTo(Status.ERROR);
    assertThat(spans.get(1).message()).isEqualTo("the run failed");
    assertThat(TraceRig.str(spans.get(1), Attr.ERROR_TYPE)).isEqualTo("java.lang.IllegalStateException");
  }

  @Test
  void eachClientTurnIsASpanThatAppliesTheCaptureSwitchAndItsLinesCarryItsClient() throws Exception {
    CollectingExporter exporter = new CollectingExporter();
    CountDownLatch ran = new CountDownLatch(1);
    Map<String, String> spanOfLine = new java.util.concurrent.ConcurrentHashMap<>();
    Map<String, String> clientOfLine = new java.util.concurrent.ConcurrentHashMap<>();
    App app =
        App.create("demo", options(Map.of("TRACING_SAMPLE_RATIO", "0")).traceExporter(exporter).build());
    try (Running<?> running =
        app.startAction(
            b -> {
              b.tracer().captureWhen(client -> client.equals("acme"));
              b.background()
                  .loop(
                      "sweep",
                      LoopOptions.every(Duration.ofHours(1)),
                      tick -> {
                        if (tick.run() > 1) {
                          return;
                        }
                        PerClient.each(
                            Context.of(new ClientId("platform")),
                            List.of(new ClientId("globex"), new ClientId("acme")),
                            cx -> {
                              spanOfLine.put(cx.client().value(), String.valueOf(MDC.get("span_id")));
                              clientOfLine.put(cx.client().value(), String.valueOf(MDC.get("client")));
                              if (cx.client().value().equals("globex")) {
                                throw new IllegalStateException("globex's ledger at 10.1.2.3 is locked");
                              }
                              return 1;
                            });
                        ran.countDown();
                      });
            })) {
      assertThat(ran.await(10, TimeUnit.SECONDS)).isTrue();
    }
    SpanData root = exporter.spans().stream().filter(s -> s.name().equals("loop sweep")).findFirst().orElseThrow();
    assertThat(root.parent()).as("the run capturing is on for was kept as a root").isNull();
    Map<String, SpanData> turns = new HashMap<>();
    for (SpanData s : exporter.spans()) {
      if (s.name().equals("client turn")) {
        turns.put(TraceRig.str(s, "fw.client"), s);
      }
    }
    assertThat(turns).containsOnlyKeys("acme", "globex");
    assertThat(turns.get("acme").parent()).isEqualTo(root.spanId());
    assertThat(turns.get("acme").status()).isEqualTo(Status.UNSET);
    SpanData globex = turns.get("globex");
    assertThat(globex.status()).isEqualTo(Status.ERROR);
    assertThat(globex.message()).isEqualTo("work for client failed");
    // each turn's log lines carry its client and its span without the task adding them
    assertThat(clientOfLine).containsEntry("acme", "acme").containsEntry("globex", "globex");
    assertThat(spanOfLine.get("acme")).isEqualTo(turns.get("acme").spanId().toString());
  }

  @Test
  void aTurnOutsideATraceStillCarriesItsClientOnItsLines() {
    List<String> seen = new ArrayList<>();
    PerClient.each(
        Context.of(new ClientId("platform")),
        List.of(new ClientId("acme"), new ClientId("globex")),
        cx -> {
          seen.add(MDC.get("client") + " " + Trace.context().isPresent());
          return 1;
        });
    assertThat(seen).containsExactly("acme false", "globex false");
    assertThat(MDC.get("client")).isNull();
  }
}
