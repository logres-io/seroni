package io.logres.seroni.trace;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.sun.net.httpserver.HttpServer;
import io.logres.seroni.core.LogCapture;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.Test;

/** The export queue and the OTLP exporter (tracing contract, section 8). */
class ExportTest {

  /** Records the batches it is given and fails the first of them. */
  static final class FakeExporter implements Exporter {
    private int failures;
    private final List<List<SpanData>> batches = new ArrayList<>();
    private int calls;
    private boolean shut;

    FakeExporter(int failures) {
      this.failures = failures;
    }

    @Override
    public synchronized void export(List<SpanData> spans, Duration within) throws IOException {
      calls++;
      if (failures > 0) {
        failures--;
        throw new IOException("collector down");
      }
      batches.add(spans);
    }

    @Override
    public synchronized void shutdown() {
      shut = true;
    }

    synchronized List<Integer> sizes() {
      return batches.stream().map(List::size).toList();
    }

    synchronized int calls() {
      return calls;
    }

    synchronized boolean shut() {
      return shut;
    }
  }

  /** Collects what a queue reports. */
  static final class Counts {
    private final Map<String, Integer> by = new HashMap<>();
    private final AtomicInteger timed = new AtomicInteger();

    ExportQueue.Builder options(Exporter exporter) {
      return ExportQueue.builder(exporter)
          .backoff(Duration.ofMillis(1))
          .counted(
              (result, n) -> {
                synchronized (by) {
                  by.merge(result, n, Integer::sum);
                }
              })
          .timed(d -> timed.incrementAndGet());
    }

    int get(String result) {
      synchronized (by) {
        return by.getOrDefault(result, 0);
      }
    }
  }

  static List<SpanData> spansOf(int n) {
    TraceRig r = TraceRig.keepingAll();
    Span root = r.tracer().root(Kind.SERVER, "span", Origin.none());
    for (int i = 1; i < n; i++) {
      root.child(Kind.INTERNAL, "span").end();
    }
    root.end();
    return r.spans();
  }

  static void await(String what, BooleanSupplier done) throws InterruptedException {
    long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
    while (!done.getAsBoolean()) {
      if (System.nanoTime() > deadline) {
        throw new AssertionError("timed out waiting until " + what);
      }
      Thread.sleep(5);
    }
  }

  @Test
  void theQueueSendsBatchesOfALimitedSize() {
    Counts c = new Counts();
    FakeExporter e = new FakeExporter(0);
    ExportQueue q = c.options(e).batchSize(4).build();
    q.keep(spansOf(3));
    q.keep(spansOf(7));
    q.flush();
    assertThat(e.sizes()).containsExactly(4, 4, 2);
    assertThat(c.get(ExportQueue.EXPORTED)).isEqualTo(10);
    assertThat(c.timed.get()).isEqualTo(3);
    assertThat(q.failing()).isFalse();
  }

  @Test
  void aFullQueueDropsAndCounts() {
    Counts c = new Counts();
    ExportQueue q = c.options(new FakeExporter(0)).size(5).build();
    q.keep(spansOf(3));
    q.keep(spansOf(4));
    q.keep(spansOf(1));
    q.flush();
    assertThat(c.get(ExportQueue.DROPPED_QUEUE)).isEqualTo(3);
    assertThat(c.get(ExportQueue.EXPORTED)).isEqualTo(5);
  }

  @Test
  void aFailedExportIsTriedTwiceMore() {
    Counts c = new Counts();
    FakeExporter e = new FakeExporter(2);
    ExportQueue q = c.options(e).build();
    q.keep(spansOf(2));
    q.flush();
    assertThat(e.calls()).isEqualTo(3);
    assertThat(c.get(ExportQueue.EXPORTED)).isEqualTo(2);
    assertThat(c.get(ExportQueue.DROPPED_SEND)).isZero();
  }

  @Test
  void aBatchThatCannotBeSentIsDroppedAndThreeInARowAreAFailingQueue() {
    Counts c = new Counts();
    FakeExporter e = new FakeExporter(9);
    ExportQueue q = c.options(e).build();
    try (LogCapture log = LogCapture.start()) {
      for (int i = 0; i < 3; i++) {
        assertThat(q.failing()).as("failing after " + i + " dropped batches").isFalse();
        q.keep(spansOf(2));
        q.flush();
      }
      assertThat(e.calls()).isEqualTo(9);
      assertThat(c.get(ExportQueue.DROPPED_SEND)).isEqualTo(6);
      assertThat(q.failing()).isTrue();
      List<String> warnings = log.lines("WARN", "spans could not be exported and were dropped");
      assertThat(warnings).hasSize(3);
      assertThat(warnings.get(0)).contains("spans=2").contains("error=collector down");
    }
    q.keep(spansOf(1));
    q.flush();
    assertThat(q.failing()).as("after a batch was sent").isFalse();
  }

  @Test
  void closeSendsWhatIsLeftAndRefusesTheRest() {
    Counts c = new Counts();
    FakeExporter e = new FakeExporter(0);
    ExportQueue q = c.options(e).build();
    q.keep(spansOf(3));
    q.close(Duration.ofSeconds(5));
    q.keep(spansOf(2));
    q.flush();
    assertThat(e.shut()).isTrue();
    assertThat(c.get(ExportQueue.EXPORTED)).isEqualTo(3);
    assertThat(c.get(ExportQueue.DROPPED_QUEUE)).isEqualTo(2);
  }

  @Test
  void closeDropsWhatCannotBeSentInTime() {
    Counts c = new Counts();
    FakeExporter e = new FakeExporter(0);
    ExportQueue q = c.options(e).build();
    q.keep(spansOf(3));
    q.close(Duration.ZERO);
    assertThat(e.calls()).as("no time was left: no try and no waiting").isZero();
    assertThat(c.get(ExportQueue.DROPPED_SEND)).isEqualTo(3);
    assertThat(e.shut()).isTrue();
  }

  @Test
  void theSenderSendsEveryIntervalAndSoonerWhenABatchFills() throws Exception {
    Counts c = new Counts();
    FakeExporter e = new FakeExporter(0);
    ExportQueue q = c.options(e).batchSize(4).interval(Duration.ofMillis(300)).build();
    q.start();
    q.start(); // a second start does nothing
    q.keep(spansOf(1));
    assertThat(e.sizes()).as("sent before the interval").isEmpty();
    await("the interval passed", () -> e.sizes().equals(List.of(1)));
    long filled = System.nanoTime();
    q.keep(spansOf(4));
    await("a batch filled", () -> e.sizes().equals(List.of(1, 4)));
    assertThat(Duration.ofNanos(System.nanoTime() - filled)).as("a full batch does not wait for the interval").isLessThan(Duration.ofMillis(250));
    q.keep(spansOf(2));
    q.close(Duration.ofSeconds(5));
    assertThat(e.sizes()).as("close sends what is left").containsExactly(1, 4, 2);
    assertThat(e.shut()).isTrue();
  }

  @Test
  void theQueuesOptionsAreChecked() {
    assertThatThrownBy(() -> ExportQueue.builder(new FakeExporter(0)).size(-1).build())
        .hasMessage("trace: a queue's sizes and durations must not be negative");
    assertThatThrownBy(() -> ExportQueue.builder(new FakeExporter(0)).backoff(Duration.ofMillis(-1)).build())
        .hasMessage("trace: a queue's sizes and durations must not be negative");
  }

  /** A part with everything the encoding has to carry. */
  static List<SpanData> onePart() {
    TraceRig r = TraceRig.keepingAll();
    SpanContext producer =
        SpanContext.parse("00-" + TraceHeadersTest.TRACE_HEX + "-" + TraceHeadersTest.SPAN_HEX + "-01").orElseThrow();
    Span root =
        r.tracer()
            .root(
                Kind.CONSUMER,
                "dispatch orders \"placed\"",
                Origin.linkedTo(producer, true),
                Attr.string("fw.client", "acme"),
                Attr.integer("fw.dispatch.attempt", 2),
                Attr.bool("fw.data_only", false),
                Attr.floating("ratio", 0.5));
    Span db = root.child(Kind.CLIENT, "db InsertOrder");
    r.advance(Duration.ofNanos(1_500_000));
    db.event("retry", Attr.integer("attempt", 1));
    db.fail(new IllegalStateException("deadlock detected"));
    db.end();
    root.end();
    return r.spans();
  }

  /**
   * The same expected text as {@code go/trace/export_test.go} (TestTheOTLPBodyIsPinned), so the two
   * implementations are shown to send the same thing. Only {@code error.type} differs: it is the
   * Java class name where Go writes the Go type.
   */
  @Test
  void theOtlpBodyIsPinned() {
    List<SpanData> spans = onePart();
    assertThat(spans).hasSize(2);
    String trc = spans.get(0).traceId().toString();
    String child = spans.get(0).spanId().toString();
    String root = spans.get(1).spanId().toString();
    String want =
        "{\"resourceSpans\":[{\"resource\":{\"attributes\":[{\"key\":\"service.name\",\"value\":{\"stringValue\":\"orders\"}}]},"
            + "\"scopeSpans\":[{\"scope\":{\"name\":\"github.com/logres-io/seroni\"},\"spans\":["
            + "{\"traceId\":\"" + trc + "\",\"spanId\":\"" + child + "\",\"parentSpanId\":\"" + root + "\",\"name\":\"db InsertOrder\",\"kind\":3,"
            + "\"startTimeUnixNano\":\"1796288400000000000\",\"endTimeUnixNano\":\"1796288400001500000\","
            + "\"attributes\":[{\"key\":\"error.type\",\"value\":{\"stringValue\":\"java.lang.IllegalStateException\"}}],"
            + "\"events\":[{\"timeUnixNano\":\"1796288400001500000\",\"name\":\"retry\",\"attributes\":[{\"key\":\"attempt\",\"value\":{\"intValue\":\"1\"}}]}],"
            + "\"status\":{\"code\":2,\"message\":\"deadlock detected\"}},"
            + "{\"traceId\":\"" + trc + "\",\"spanId\":\"" + root + "\",\"name\":\"dispatch orders \\\"placed\\\"\",\"kind\":5,"
            + "\"startTimeUnixNano\":\"1796288400000000000\",\"endTimeUnixNano\":\"1796288400001500000\","
            + "\"attributes\":[{\"key\":\"fw.client\",\"value\":{\"stringValue\":\"acme\"}},{\"key\":\"fw.dispatch.attempt\",\"value\":{\"intValue\":\"2\"}},"
            + "{\"key\":\"fw.data_only\",\"value\":{\"boolValue\":false}},{\"key\":\"ratio\",\"value\":{\"doubleValue\":0.5}}],"
            + "\"links\":[{\"traceId\":\"" + TraceHeadersTest.TRACE_HEX + "\",\"spanId\":\"" + TraceHeadersTest.SPAN_HEX + "\"}]}"
            + "]}]}]}";
    assertThat(Otlp.encode(List.of(Attr.string("service.name", "orders")), spans)).isEqualTo(want);
  }

  @Test
  void numbersAreWrittenAsGoWritesThem() {
    Map<Double, String> cases = new LinkedHashMap<>();
    cases.put(0.5, "0.5");
    cases.put(1.0, "1");
    cases.put(0.0, "0");
    cases.put(-2.25, "-2.25");
    cases.put(100.0, "100");
    cases.put(123456.0, "123456");
    cases.put(1000000.0, "1e+06");
    cases.put(1234567.0, "1.234567e+06");
    cases.put(0.0001, "0.0001");
    cases.put(0.00001, "1e-05");
    cases.put(0.000012345, "1.2345e-05");
    cases.put(1e21, "1e+21");
    cases.put(1.5e-300, "1.5e-300");
    cases.put(0.1, "0.1");
    cases.put(3.141592653589793, "3.141592653589793");
    cases.put(Double.NaN, "\"NaN\"");
    cases.put(Double.POSITIVE_INFINITY, "\"Infinity\"");
    cases.put(Double.NEGATIVE_INFINITY, "\"-Infinity\"");
    cases.forEach(
        (value, want) -> {
          StringBuilder b = new StringBuilder();
          Otlp.number(b, value);
          assertThat(b.toString()).as(String.valueOf(value)).isEqualTo(want);
        });
  }

  @Test
  void textIsQuotedAsJson() {
    List<SpanData> spans = spansOf(1);
    String body =
        Otlp.encode(List.of(Attr.string("k", "a\"b\\c\nd\te\u0001f\u007f<é😀\uD83D>")), spans);
    assertThat(body).contains("{\"stringValue\":\"a\\\"b\\\\c\\nd\\te\\u0001f\u007f<é😀�>\"}");
  }

  @Test
  void theOtlpExporterPostsToTheCollector() throws Exception {
    List<String> seen = new ArrayList<>();
    List<byte[]> bodies = new ArrayList<>();
    AtomicInteger status = new AtomicInteger(200);
    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext(
        "/",
        exchange -> {
          synchronized (seen) {
            seen.add(
                exchange.getRequestMethod()
                    + " "
                    + exchange.getRequestURI().getPath()
                    + " "
                    + exchange.getRequestHeaders().getFirst("Content-Type")
                    + " "
                    + exchange.getRequestHeaders().getFirst("X-Collector-Key")
                    + " "
                    + exchange.getRequestHeaders().getFirst("traceparent"));
            bodies.add(exchange.getRequestBody().readAllBytes());
          }
          exchange.sendResponseHeaders(status.get(), -1);
          exchange.close();
        });
    server.start();
    try {
      List<Attr> resource = List.of(Attr.string("service.name", "orders"));
      Otlp e =
          Otlp.create(
              "http://127.0.0.1:" + server.getAddress().getPort(), Map.of("X-Collector-Key", "k"), resource);
      List<SpanData> spans = onePart();
      e.export(spans, Duration.ofSeconds(10));
      e.export(List.of(), Duration.ofSeconds(10));
      synchronized (seen) {
        assertThat(seen).as("an empty batch is not sent").containsExactly("POST /v1/traces application/json k null");
        assertThat(new String(bodies.get(0), StandardCharsets.UTF_8)).isEqualTo(Otlp.encode(resource, spans));
      }
      status.set(503);
      assertThatThrownBy(() -> e.export(spans, Duration.ofSeconds(10))).hasMessage("trace: the collector answered 503");
      e.shutdown();
    } finally {
      server.stop(0);
    }
  }

  @Test
  void anUnreachableCollectorIsAFailureWithoutTheEndpoint() throws Exception {
    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    int port = server.getAddress().getPort();
    server.stop(0);
    Otlp e = Otlp.create("http://127.0.0.1:" + port + "/collect/secret-path", Map.of(), List.of());
    assertThatThrownBy(() -> e.export(onePart(), Duration.ofSeconds(5)))
        .hasMessageStartingWith("trace: the collector could not be reached")
        .hasMessageNotContaining("secret-path")
        .hasMessageNotContaining("127.0.0.1");
    e.shutdown();
  }

  @Test
  void theOtlpEndpointIsChecked() {
    Map<String, String> refused = new LinkedHashMap<>();
    refused.put("", "trace: the OTLP endpoint must be an absolute http or https URL");
    refused.put("collector:4318", "trace: the OTLP endpoint must be an absolute http or https URL");
    refused.put("grpc://collector:4317", "trace: the OTLP endpoint must be an absolute http or https URL");
    refused.put("https://user:pw@collector.example", "trace: the OTLP endpoint must carry no user, query or fragment");
    refused.put("https://collector.example/?key=1", "trace: the OTLP endpoint must carry no user, query or fragment");
    refused.forEach(
        (endpoint, want) ->
            assertThatThrownBy(() -> Otlp.create(endpoint, Map.of(), List.of())).as(endpoint).hasMessage(want));
    assertThat(Otlp.endpoint("http://collector:4318").toString()).isEqualTo("http://collector:4318/v1/traces");
    assertThat(Otlp.endpoint("https://collector.example/").toString()).isEqualTo("https://collector.example/v1/traces");
    assertThat(Otlp.endpoint("https://collector.example/otlp/v1/traces").toString())
        .isEqualTo("https://collector.example/otlp/v1/traces");
    assertThatThrownBy(() -> Otlp.create("http://collector:4318", Map.of("Host", "elsewhere"), List.of()))
        .hasMessage("trace: an OTLP header has a name or a value that cannot be sent");
  }

  /**
   * Sends one small trace to the OTLP endpoint named by {@code FW_TEST_OTLP_ENDPOINT} (for example
   * {@code http://127.0.0.1:4318}, a local Jaeger) and prints its trace id, so that it can be
   * looked up there. Skipped without the variable: no other test needs a collector.
   */
  @Test
  void exportToARealCollector() throws Exception {
    String endpoint = System.getenv("FW_TEST_OTLP_ENDPOINT");
    Assumptions.assumeTrue(endpoint != null && !endpoint.isEmpty(), "FW_TEST_OTLP_ENDPOINT is not set");
    Otlp exporter =
        Otlp.create(
            endpoint,
            Map.of(),
            List.of(Attr.string("service.name", "fw-collector-check-java"), Attr.string("service.version", "test")));
    List<SpanData> kept = new ArrayList<>();
    Tracer tracer = Tracer.builder(java.time.InstantSource.system()).ratio(1).sink(kept::addAll).build();
    Span root =
        tracer.root(
            Kind.SERVER,
            "GET /orders/{id}",
            Origin.none(),
            Attr.string("http.request.method", "GET"),
            Attr.integer("http.response.status_code", 200));
    root.run(
        () ->
            Trace.run(
                "usecase place-order",
                useCase -> {
                  useCase.set(Attr.string("fw.usecase.outcome", "committed"));
                  Span statement =
                      useCase.child(Kind.CLIENT, "db InsertOrder", Attr.string(Attr.QUERY_TEXT, "INSERT INTO orders (id) VALUES ($1)"));
                  statement.event("retry", Attr.integer("attempt", 2));
                  statement.end();
                  Span failed = useCase.child(Kind.CLIENT, "POST rates", Attr.bool("fw.test", true), Attr.floating("fw.ratio", 0.5));
                  failed.failWith("could not connect", new IOException("refused"));
                  failed.end();
                }));
    String id = root.context().orElseThrow().traceId().toString();
    root.end();
    assertThat(kept).hasSize(4);
    exporter.export(kept, Duration.ofSeconds(10));
    exporter.shutdown();
    System.out.println("exported trace " + id);
  }
}
