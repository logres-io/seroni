package io.logres.seroni.flowcatalyst;

import static io.logres.seroni.flowcatalyst.Receiving.NOW;
import static io.logres.seroni.flowcatalyst.Receiving.SECRET;
import static io.logres.seroni.flowcatalyst.Receiving.TS;
import static io.logres.seroni.flowcatalyst.Receiving.sign;
import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.http.RequestTracing;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.CollectingExporter;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.SpanContext;
import io.logres.seroni.trace.SpanData;
import io.logres.seroni.trace.Status;
import io.logres.seroni.trace.Trace;
import io.logres.seroni.trace.TraceRig;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Consumer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * A delivery is a {@code CONSUMER} span inside its request's span and continues the producer's
 * trace when the platform carried it; a firing is a root of its own (tracing contract, sections 5
 * to 7): the port of {@code go/flowcatalyst/tracing_test.go}.
 */
class ReceiverTracingTest {

  static final String TYPE = "orders:billing:invoice:created";
  static final String ENVELOPE =
      """
      {"id":"dj_0HZXEQ5Y8JY5Z","type":"orders:billing:invoice:created","attemptNumber":1,\
      "source":"orders:billing","subject":"billing.invoice.42","correlationId":"corr-1",\
      "messageGroup":"billing:invoice:42","clientId":"clt_1","clientCode":"acme",\
      "data":{"invoiceId":"42"}}""";
  static final String PRODUCER_TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
  static final String PRODUCER_SPAN = "00f067aa0ba902b7";

  @TempDir Path dir;

  FakePlatform platform;
  Running<Routes> app;
  final CollectingExporter exporter = new CollectingExporter();

  @BeforeEach
  void setUp() {
    platform = FakePlatform.start();
  }

  @AfterEach
  void tearDown() {
    if (app != null) {
      app.close();
    }
    platform.close();
  }

  /** Starts a traced application and returns a client whose requests are spans of its tracer. */
  private TestClient start(String ratio, Consumer<Receivers> registrar, String... env) {
    Map<String, String> all = Receiving.env(platform, env);
    all.put("TRACING_SAMPLE_RATIO", ratio);
    all.put("APP_SHUTDOWN_DRAIN", "5s");
    App fw =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(all)
                .instantSource(() -> NOW)
                .traceExporter(exporter)
                .build());
    FlowCatalyst.declare(fw);
    app =
        fw.start(
            b -> {
              Routes routes = new Routes();
              FlowCatalyst.Service fc = FlowCatalyst.builder(b).routes(routes).build();
              registrar.accept(fc.receivers());
              return routes;
            });
    return TestClient.of(
        app.services(),
        null,
        Metrics.noop(),
        RequestTracing.of(app.tracer(), () -> NOW, "orders"));
  }

  /** The trace context the platform carried from the row's writer, written {@code age} ago. */
  private static TestClient.Call fromProducer(TestClient.Call call, String flags, Duration age) {
    return call.header("traceparent", "00-" + PRODUCER_TRACE + "-" + PRODUCER_SPAN + "-" + flags)
        .header("tracestate", "fw=t" + NOW.minus(age).getEpochSecond());
  }

  private static TestClient.Call delivery(TestClient client, String path, boolean signed) {
    TestClient.Call call =
        client
            .post(path)
            .header("Content-Type", "application/json")
            .header("X-Dispatch-Job-Id", "dj_0HZXEQ5Y8JY5Z")
            .header("X-Event-Type", TYPE)
            .header("X-FlowCatalyst-Client", "clt_1:acme")
            .body(ENVELOPE);
    if (signed) {
      call = call.header("X-FlowCatalyst-Timestamp", TS).header("X-FlowCatalyst-Signature", sign(SECRET, TS, ENVELOPE));
    }
    return call;
  }

  /** Closes the application, which sends what its tracer holds, and returns the span of that name. */
  private List<SpanData> exported() {
    app.close();
    return exporter.spans();
  }

  private static SpanData named(List<SpanData> spans, String name) {
    return spans.stream()
        .filter(s -> s.name().equals(name))
        .findFirst()
        .orElseThrow(() -> new AssertionError("no span " + name + " among " + spans.stream().map(SpanData::name).toList()));
  }

  @Test
  void aSignedDeliveryContinuesTheProducersTraceAndItsHandlerIsAConsumerSpan() {
    List<String> handlerTrace = new CopyOnWriteArrayList<>();
    TestClient client =
        start(
            "0",
            r ->
                r.onDispatch(
                    TYPE,
                    (ctx, d) -> {
                      handlerTrace.add(Trace.context().map(SpanContext::traceparent).orElse(""));
                      return DispatchResult.ack();
                    }));
    TestResponse res = fromProducer(delivery(client, "/fc/dispatch", true), "01", Duration.ofMinutes(1)).send();
    assertThat(res.status()).isEqualTo(200);
    List<SpanData> spans = exported();
    // kept: the platform's signature passed and the producer kept its trace
    SpanData root = named(spans, "POST /fc/dispatch");
    assertThat(root.traceId().toString()).isEqualTo(PRODUCER_TRACE);
    assertThat(String.valueOf(root.parent())).as("a child of the producer's span").isEqualTo(PRODUCER_SPAN);
    assertThat(root.kind()).isEqualTo(Kind.SERVER);
    assertThat(TraceRig.str(root, "fw.client")).as("the run's Context is on the request span").isEqualTo("acme");
    assertThat(TraceRig.str(root, "fw.correlation_id")).isEqualTo("corr-1");
    SpanData handler = named(spans, "dispatch " + TYPE);
    assertThat(handler.kind()).isEqualTo(Kind.CONSUMER);
    assertThat(handler.parent()).isEqualTo(root.spanId());
    assertThat(handler.status()).isEqualTo(Status.UNSET);
    assertThat(TraceRig.str(handler, "fw.dispatch.job_id")).isEqualTo("dj_0HZXEQ5Y8JY5Z");
    assertThat(TraceRig.str(handler, "fw.dispatch.event_type")).isEqualTo(TYPE);
    assertThat(TraceRig.str(handler, "fw.dispatch.result")).isEqualTo("ack");
    // the handler has a thread of its own, and its span is the active one there
    assertThat(handlerTrace).containsExactly("00-" + PRODUCER_TRACE + "-" + handler.spanId() + "-01");
  }

  @Test
  void anUnsignedDeliveryCannotTurnCapturingOn() {
    TestClient client =
        start(
            "0",
            r -> r.onDispatch(TYPE, (ctx, d) -> DispatchResult.ack()),
            "FLOWCATALYST_RECEIVERS_REQUIRE_SIGNATURE",
            "false",
            "FLOWCATALYST_RECEIVERS_SIGNING_SECRET",
            null);
    assertThat(fromProducer(delivery(client, "/fc/dispatch", false), "01", Duration.ofMinutes(1)).send().status())
        .isEqualTo(200);
    assertThat(exported()).as("an unverified caller's sampled flag kept spans").isEmpty();
  }

  @Test
  void aHandlerThatFailsIsAnErrorNamedByItsClassAndKeepsThePart() {
    TestClient client =
        start(
            "0",
            r ->
                r.onDispatch(
                    "billing",
                    "orders:billing:*",
                    (ctx, d) -> {
                      throw new IllegalStateException("card 4111 1111 1111 1111 was declined");
                    }));
    assertThat(delivery(client, "/fc/dispatch/billing", true).send().status()).isEqualTo(503);
    List<SpanData> spans = exported();
    // named for the registered pattern, never the delivered type
    SpanData handler = named(spans, "dispatch billing orders:billing:*");
    assertThat(handler.status()).isEqualTo(Status.ERROR);
    assertThat(handler.message()).isEqualTo("the handler failed");
    assertThat(TraceRig.str(handler, Attr.ERROR_TYPE)).isEqualTo("java.lang.IllegalStateException");
    assertThat(spans.toString()).doesNotContain("4111");
    assertThat(named(spans, "POST /fc/dispatch/{endpoint}").status()).as("the request answered 503").isEqualTo(Status.ERROR);
  }

  @Test
  void aFiringIsARootOfItsOwnThatLinksToTheRequest() throws Exception {
    List<String> ran = new CopyOnWriteArrayList<>();
    TestClient client =
        start(
            "1",
            r ->
                r.onScheduledJob(
                    "orders-sweep",
                    (ctx, f) -> {
                      ran.add(Trace.context().orElseThrow().traceId().toString());
                      return JobResult.success();
                    },
                    JobOptions.alwaysConcurrent()));
    String body =
        """
        {"jobId":"sj_1","jobCode":"orders-sweep","instanceId":"si_1","scheduledFor":"2026-10-09T12:00:00Z",\
        "firedAt":"2026-10-09T12:00:00.25Z","triggerKind":"CRON","correlationId":"corr-si_1",\
        "tracksCompletion":true,"concurrent":true}""";
    TestResponse res =
        client
            .post("/fc/scheduled-jobs")
            .header("Content-Type", "application/json")
            .header("X-FlowCatalyst-Signature", sign(SECRET, TS, body))
            .header("X-FlowCatalyst-Timestamp", TS)
            .body(body)
            .send();
    assertThat(res.status()).isEqualTo(202);
    assertThat(platform.awaitInstanceCalls("complete", 1, 10_000)).hasSize(1);
    List<SpanData> spans = exported(); // waits for the run and sends what the tracer holds
    SpanData job = named(spans, "job orders-sweep");
    SpanData request = named(spans, "POST /fc/scheduled-jobs");
    assertThat(job.kind()).isEqualTo(Kind.CONSUMER);
    assertThat(job.parent()).as("a root of a trace of its own").isNull();
    assertThat(job.traceId()).isNotEqualTo(request.traceId());
    assertThat(job.status()).isEqualTo(Status.UNSET);
    assertThat(job.links()).hasSize(1);
    assertThat(job.links().get(0).traceId()).as("the request that delivered the firing").isEqualTo(request.traceId());
    assertThat(job.links().get(0).spanId()).isEqualTo(request.spanId());
    assertThat(TraceRig.str(job, "fw.job.code")).isEqualTo("orders-sweep");
    assertThat(TraceRig.str(job, "fw.job.instance_id")).isEqualTo("si_1");
    assertThat(TraceRig.str(job, "fw.job.outcome")).isEqualTo("success");
    assertThat(TraceRig.str(job, "fw.client")).isNotEmpty();
    assertThat(ran).as("the handler ran in the job's trace").containsExactly(job.traceId().toString());
  }

  @Test
  void aFiringThatFailsIsAnErrorInFixedWords() throws Exception {
    TestClient client =
        start(
            "0",
            r ->
                r.onScheduledJob(
                    "orders-sweep",
                    (ctx, f) -> JobResult.failure("the ledger of acme at 10.1.2.3 is locked"),
                    JobOptions.alwaysConcurrent()));
    String body =
        """
        {"jobId":"sj_1","jobCode":"orders-sweep","instanceId":"si_2","scheduledFor":"2026-10-09T12:00:00Z",\
        "firedAt":"2026-10-09T12:00:00.25Z","triggerKind":"CRON","correlationId":"corr-si_2",\
        "tracksCompletion":true,"concurrent":true}""";
    assertThat(
            client
                .post("/fc/scheduled-jobs")
                .header("Content-Type", "application/json")
                .header("X-FlowCatalyst-Signature", sign(SECRET, TS, body))
                .header("X-FlowCatalyst-Timestamp", TS)
                .body(body)
                .send()
                .status())
        .isEqualTo(202);
    assertThat(platform.awaitInstanceCalls("complete", 1, 10_000)).hasSize(1);
    List<SpanData> spans = exported();
    SpanData job = named(spans, "job orders-sweep");
    assertThat(job.status()).isEqualTo(Status.ERROR);
    assertThat(job.message()).isEqualTo("the job failed");
    assertThat(TraceRig.str(job, "fw.job.outcome")).isEqualTo("failure");
    assertThat(spans.toString()).doesNotContain("10.1.2.3");
  }
}
