package io.logres.seroni.httpclient.module;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import com.sun.net.httpserver.HttpServer;
import io.logres.seroni.httpclient.HttpClientException;
import io.logres.seroni.httpclient.HttpClients;
import io.logres.seroni.httpclient.RetryPolicy;
import io.logres.seroni.httpclient.ServiceClient;
import io.logres.seroni.httpclient.ServiceOptions;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Origin;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.SpanContext;
import io.logres.seroni.trace.SpanData;
import io.logres.seroni.trace.Status;
import io.logres.seroni.trace.TraceRig;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.IntUnaryOperator;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/**
 * Each attempt of an outgoing call is a {@code CLIENT} span whose {@code traceparent} the attempt
 * carries (tracing contract, sections 3 and 6): the port of {@code go/httpclient/tracing_test.go}.
 */
class HttpClientTracingTest {

  /** What one request carried. */
  record Sent(String path, String traceparent, String tracestate) {}

  HttpServer server;
  HttpClients engine;
  ServiceClients clients;
  final List<Sent> sent = Collections.synchronizedList(new ArrayList<>());
  final AtomicInteger calls = new AtomicInteger();
  volatile IntUnaryOperator statusOfCall = n -> 200;

  @BeforeEach
  void start() throws IOException {
    server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
    server.createContext(
        "/",
        exchange -> {
          exchange.getRequestBody().readAllBytes();
          sent.add(
              new Sent(
                  exchange.getRequestURI().getRawPath(),
                  String.valueOf(exchange.getRequestHeaders().getFirst("traceparent")),
                  String.valueOf(exchange.getRequestHeaders().getFirst("tracestate"))));
          byte[] answer = "[]".getBytes(StandardCharsets.UTF_8);
          exchange.getResponseHeaders().add("Content-Type", "application/json");
          exchange.sendResponseHeaders(statusOfCall.applyAsInt(calls.incrementAndGet()), answer.length);
          try (OutputStream out = exchange.getResponseBody()) {
            out.write(answer);
          }
        });
    server.start();
    engine = HttpClients.create();
    clients = ServiceClients.create(engine, Metrics.noop());
  }

  @AfterEach
  void stop() {
    engine.close();
    server.stop(0);
  }

  String authority() {
    return "127.0.0.1:" + server.getAddress().getPort();
  }

  ServiceClient orders(RetryPolicy retry) {
    return clients.register(
        ServiceOptions.builder("orders", URI.create("http://" + authority() + "/v1")).retry(retry).build());
  }

  /** Runs the body inside a root span that continues a caller's trace, and returns the rig and the root's context. */
  static TraceRig traced(SpanContext[] root, Runnable body) {
    TraceRig rig = TraceRig.keepingAll();
    SpanContext caller =
        SpanContext.parse("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")
            .orElseThrow()
            .withState("fw=t1796290200,vendor=a");
    Span span = rig.tracer().root(Kind.SERVER, "GET /checkout", Origin.childOf(caller, true));
    root[0] = span.context().orElseThrow();
    span.run(body::run);
    span.end();
    return rig;
  }

  static List<SpanData> clientSpans(TraceRig rig) {
    return rig.spans().stream().filter(s -> s.kind() == Kind.CLIENT).toList();
  }

  @Test
  void anAttemptIsAClientSpanAndCarriesItsTraceparent() {
    ServiceClient orders = orders(RetryPolicy.defaults());
    SpanContext[] root = new SpanContext[1];
    TraceRig rig =
        traced(
            root,
            () ->
                assertThat(orders.get("/orders/{id}").pathParam("id", "ord_7").query("secret", "s3cr3t").send().status())
                    .isEqualTo(200));
    List<SpanData> spans = clientSpans(rig);
    assertThat(spans).hasSize(1);
    SpanData s = spans.get(0);
    assertThat(s.name()).isEqualTo("GET orders");
    assertThat(s.status()).isEqualTo(Status.UNSET);
    assertThat(s.parent()).isEqualTo(root[0].spanId());
    assertThat(s.traceId()).isEqualTo(root[0].traceId());
    assertThat(TraceRig.str(s, "http.request.method")).isEqualTo("GET");
    assertThat(TraceRig.str(s, "fw.http.service")).isEqualTo("orders");
    assertThat(TraceRig.str(s, "fw.http.path")).isEqualTo("/orders/{id}");
    assertThat(TraceRig.integer(s, "fw.http.attempt")).isEqualTo(1);
    assertThat(TraceRig.integer(s, "http.response.status_code")).isEqualTo(200);
    assertThat(TraceRig.str(s, "server.address")).isEqualTo(authority());
    for (Attr a : s.attrs()) {
      assertThat(a.toString()).as("an attribute carries the path's value or the query").doesNotContain("ord_7").doesNotContain("s3cr3t");
    }
    assertThat(sent.get(0).traceparent())
        .as("the attempt's own span")
        .isEqualTo("00-" + root[0].traceId() + "-" + s.spanId() + "-01");
    assertThat(sent.get(0).tracestate())
        .as("the caller's state passed on without the framework's own entry")
        .isEqualTo("vendor=a");
  }

  @Test
  void aRetriedCallIsSeveralSiblingSpansAndAServerErrorIsAnError() {
    statusOfCall = n -> n < 3 ? 503 : 200;
    ServiceClient orders =
        orders(RetryPolicy.defaults().withMaxAttempts(3).withBackoff(Duration.ofMillis(1), Duration.ofMillis(5)));
    SpanContext[] root = new SpanContext[1];
    TraceRig rig = traced(root, () -> assertThat(orders.get("/orders").send().status()).isEqualTo(200));
    List<SpanData> spans = clientSpans(rig);
    assertThat(spans).as("one span per attempt").hasSize(3);
    Set<String> carried = new HashSet<>();
    for (int i = 0; i < 3; i++) {
      SpanData s = spans.get(i);
      assertThat(s.parent()).isEqualTo(root[0].spanId());
      assertThat(TraceRig.integer(s, "fw.http.attempt")).isEqualTo(i + 1);
      if (i < 2) {
        assertThat(s.status()).isEqualTo(Status.ERROR);
        assertThat(s.message()).isEqualTo("answered 503");
      } else {
        assertThat(s.status()).isEqualTo(Status.UNSET);
      }
      carried.add(sent.get(i).traceparent());
    }
    assertThat(carried).as("each attempt carries its own traceparent").hasSize(3);
  }

  @Test
  void aFailureToConnectSaysItsKindAndNotTheAddress() {
    ServiceClient orders = orders(RetryPolicy.none());
    server.stop(0);
    SpanContext[] root = new SpanContext[1];
    TraceRig rig =
        traced(
            root,
            () -> {
              Throwable t = catchThrowable(() -> orders.get("/orders").send());
              assertThat(t).isInstanceOf(HttpClientException.class);
              assertThat(((HttpClientException) t).kind()).isEqualTo(HttpClientException.Kind.CONNECT);
            });
    List<SpanData> spans = clientSpans(rig);
    assertThat(spans).hasSize(1);
    assertThat(spans.get(0).status()).isEqualTo(Status.ERROR);
    assertThat(spans.get(0).message()).isEqualTo("could not connect").doesNotContain("127.0.0.1");
  }

  @Test
  void withoutATraceNoTraceparentIsSent() {
    assertThat(orders(RetryPolicy.defaults()).get("/orders").send().status()).isEqualTo(200);
    assertThat(sent.get(0).traceparent()).isEqualTo("null");
    assertThat(sent.get(0).tracestate()).isEqualTo("null");
  }
}
