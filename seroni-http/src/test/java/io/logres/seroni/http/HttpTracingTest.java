package io.logres.seroni.http;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.context.PrincipalKind;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.KeepReason;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.SpanContext;
import io.logres.seroni.trace.SpanData;
import io.logres.seroni.trace.Status;
import io.logres.seroni.trace.Trace;
import io.logres.seroni.trace.TraceRig;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicReference;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.slf4j.MDC;
import org.slf4j.TestMdc;

/**
 * The request span (tracing contract, sections 3, 5, 6.1 and 7): the port of
 * {@code go/httpfw/tracing_test.go}, and what differs in Java, where a streamed body is written
 * after the handler returned.
 */
class HttpTracingTest {

  static final String CALLER_TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
  static final String CALLER_SPAN = "00f067aa0ba902b7";
  static final String CALLER = "00-" + CALLER_TRACE + "-" + CALLER_SPAN + "-01";
  static final String KEEP = "demo:admin:tracing:capture";

  @BeforeAll
  static void setUp() {
    TestMdc.install();
  }

  /** What a middleware inside the access log saw in the log fields of its thread. */
  private final Map<String, String> fieldsAtTheAccessLine = new LinkedHashMap<>();

  private final AtomicReference<String> seen = new AtomicReference<>("");

  private Routes orderRoutes() {
    Routes routes = new Routes();
    routes.use(
        (request, next) -> {
          try {
            return next.handle(request);
          } finally {
            Map<String, String> now = MDC.getCopyOfContextMap();
            fieldsAtTheAccessLine.clear();
            if (now != null) {
              fieldsAtTheAccessLine.putAll(now);
            }
          }
        });
    routes.get("/orders/{id}", r -> Response.ok(Map.of()));
    routes.get(
        "/broken",
        r -> {
          throw new IllegalStateException("the database said no: secret detail");
        });
    routes.get(
        "/panics",
        r -> {
          throw new StackOverflowError("boom");
        });
    routes.get(
        "/refused",
        r -> {
          throw new HttpException(409, "CONFLICT", "already shipped");
        });
    return routes;
  }

  private Routes contextRoutes() {
    Routes routes = new Routes();
    routes.get(
        "/orders",
        r -> {
          seen.set(Trace.context().map(SpanContext::traceparent).orElse(""));
          Map<String, String> now = MDC.getCopyOfContextMap();
          fieldsAtTheAccessLine.clear();
          if (now != null) {
            fieldsAtTheAccessLine.putAll(now);
          }
          return Response.ok(List.of());
        },
        RouteOptions.requiresContext());
    return routes;
  }

  private static ContextResolver fixedContext(String... permissions) {
    return request ->
        Context.of(new ClientId("acme"))
            .withPrincipal(new PrincipalId("usr_1"))
            .withPermissions(Set.of(permissions));
  }

  private static TestClient client(TraceRig rig, @Nullable ContextResolver resolver, Routes routes) {
    return TestClient.of(
        routes, resolver, Metrics.noop(), RequestTracing.of(rig.tracer(), rig.clock(), "demo"));
  }

  @Test
  void aRequestIsAServerSpanNamedForItsRoute() {
    TraceRig rig = TraceRig.keepingAll();
    TestResponse res = client(rig, null, orderRoutes()).get("/orders/ord_7?expand=lines").send();
    assertThat(rig.spans()).hasSize(1);
    SpanData s = rig.spans().get(0);
    assertThat(s.name()).isEqualTo("GET /orders/{id}");
    assertThat(s.kind()).isEqualTo(Kind.SERVER);
    assertThat(s.status()).isEqualTo(Status.UNSET);
    assertThat(s.parent()).isNull();
    assertThat(TraceRig.str(s, "http.request.method")).isEqualTo("GET");
    assertThat(TraceRig.str(s, "http.route")).isEqualTo("/orders/{id}");
    assertThat(TraceRig.integer(s, "http.response.status_code")).isEqualTo(200);
    for (Attr a : s.attrs()) {
      assertThat(a.toString()).as("an attribute carries the path's id or the query").doesNotContain("ord_7").doesNotContain("expand");
    }
    assertThat(res.header("traceparent")).isEqualTo("00-" + s.traceId() + "-" + s.spanId() + "-01");
    // the access line is written inside the span: a middleware within it sees the fields of its line
    assertThat(fieldsAtTheAccessLine)
        .containsEntry("trace_id", s.traceId().toString())
        .containsEntry("span_id", s.spanId().toString());
    assertThat(MDC.get("trace_id")).as("restored when the request ended").isNull();
  }

  @Test
  void aCallersTraceIsContinuedAndItsSampledFlagIsNotTrusted() {
    TraceRig kept = TraceRig.keepingAll();
    TestResponse res =
        client(kept, null, orderRoutes()).get("/orders/1").header("traceparent", CALLER).header("tracestate", "vendor=a").send();
    assertThat(kept.spans()).hasSize(1);
    SpanData s = kept.spans().get(0);
    assertThat(s.traceId().toString()).isEqualTo(CALLER_TRACE);
    assertThat(String.valueOf(s.parent())).isEqualTo(CALLER_SPAN);
    assertThat(s.state()).isEqualTo("vendor=a");
    assertThat(res.header("traceparent"))
        .as("this server's span in the caller's trace")
        .startsWith("00-" + CALLER_TRACE + "-")
        .doesNotContain(CALLER_SPAN);

    TraceRig quiet = TraceRig.create();
    res = client(quiet, null, orderRoutes()).get("/orders/1").header("traceparent", CALLER).send();
    assertThat(quiet.reasons()).as("an unverified caller's sampled flag").containsExactly(KeepReason.NO);
    assertThat(res.header("traceparent")).endsWith("-00");

    TraceRig invalid = TraceRig.keepingAll();
    client(invalid, null, orderRoutes())
        .get("/orders/1")
        .header("traceparent", "00-" + CALLER_TRACE.toUpperCase(Locale.ROOT) + "-" + CALLER_SPAN + "-01")
        .send();
    assertThat(invalid.spans()).hasSize(1);
    assertThat(invalid.spans().get(0).traceId().toString()).as("an invalid traceparent is treated as absent").isNotEqualTo(CALLER_TRACE);
    assertThat(invalid.spans().get(0).parent()).isNull();
  }

  @Test
  void aDeliveryLongAfterItsRowWasWrittenStartsANewTraceThatLinksBack() {
    String header = "00-" + CALLER_TRACE + "-" + CALLER_SPAN + "-00";
    TraceRig soon = TraceRig.keepingAll();
    client(soon, null, orderRoutes())
        .get("/orders/1")
        .header("traceparent", header)
        .header("tracestate", state(soon, Duration.ofMinutes(10)))
        .send();
    SpanData child = soon.spans().get(0);
    assertThat(child.traceId().toString()).as("ten minutes after: a child of the producer's span").isEqualTo(CALLER_TRACE);
    assertThat(String.valueOf(child.parent())).isEqualTo(CALLER_SPAN);
    assertThat(child.links()).isEmpty();

    TraceRig late = TraceRig.keepingAll();
    client(late, null, orderRoutes())
        .get("/orders/1")
        .header("traceparent", header)
        .header("tracestate", state(late, Duration.ofHours(3)))
        .send();
    assertThat(late.spans()).hasSize(1);
    SpanData root = late.spans().get(0);
    assertThat(root.traceId().toString()).as("three hours after: a new trace").isNotEqualTo(CALLER_TRACE);
    assertThat(root.parent()).isNull();
    assertThat(root.links()).hasSize(1);
    assertThat(root.links().get(0).traceId().toString()).isEqualTo(CALLER_TRACE);
    assertThat(root.links().get(0).spanId().toString()).isEqualTo(CALLER_SPAN);
  }

  private static String state(TraceRig rig, Duration age) {
    return "fw=t" + rig.clock().instant().minus(age).getEpochSecond() + ",vendor=a";
  }

  @Test
  void onlyAServerErrorIsAnErrorAndItIsAlwaysKept() {
    record Case(String name, long status, KeepReason reason) {}
    Map<String, Case> cases = new LinkedHashMap<>();
    cases.put("/orders/1", new Case("GET /orders/{id}", 200, KeepReason.NO));
    cases.put("/refused", new Case("GET /refused", 409, KeepReason.NO));
    cases.put("/nowhere", new Case("GET <unmatched>", 404, KeepReason.NO));
    cases.put("/broken", new Case("GET /broken", 500, KeepReason.ERROR));
    cases.put("/panics", new Case("GET /panics", 500, KeepReason.ERROR));
    cases.forEach(
        (target, c) -> {
          TraceRig rig = TraceRig.create();
          TestResponse res = client(rig, null, orderRoutes()).get(target).send();
          assertThat(res.status()).as(target).isEqualTo((int) c.status());
          assertThat(rig.reasons()).as(target).containsExactly(c.reason());
          assertThat(res.header("traceparent")).as(target).isNotNull();
          if (c.reason() == KeepReason.NO) {
            return;
          }
          assertThat(rig.spans()).as(target).hasSize(1);
          SpanData s = rig.spans().get(0);
          assertThat(s.name()).isEqualTo(c.name());
          assertThat(s.status()).isEqualTo(Status.ERROR);
          assertThat(s.message()).isEqualTo("answered 500");
          assertThat(TraceRig.integer(s, "http.response.status_code")).isEqualTo(c.status());
          assertThat(s.toString()).as("the span carries the exception's text").doesNotContain("secret");
        });
  }

  @Test
  void aResolvedContextsFieldsAreOnTheHandlersLogLines() {
    TraceRig rig = TraceRig.keepingAll();
    TestResponse res = client(rig, fixedContext(), contextRoutes()).get("/orders").send();
    assertThat(res.status()).isEqualTo(200);
    assertThat(seen.get()).as("the handler runs inside the span the response names").isEqualTo(res.header("traceparent"));
    assertThat(fieldsAtTheAccessLine)
        .containsKeys("trace_id", "span_id", "correlation_id")
        .containsEntry("client", "acme")
        .containsEntry("principal", "usr_1");
    SpanData s = rig.spans().get(0);
    assertThat(TraceRig.str(s, "fw.client")).isEqualTo("acme");
    assertThat(TraceRig.str(s, "fw.principal")).isEqualTo("usr_1");
    assertThat(TraceRig.str(s, "fw.correlation_id")).isEqualTo(res.header("X-Correlation-Id"));
    assertThat(MDC.get("client")).as("restored when the request ended").isNull();
  }

  @Test
  void theKeepHeaderNeedsThePermission() {
    record Case(String permission, @Nullable String header, KeepReason reason) {}
    Map<String, Case> cases = new LinkedHashMap<>();
    cases.put("with the permission", new Case(KEEP, "1", KeepReason.ASKED));
    cases.put("with a wildcard", new Case("demo:admin:*:*", "1", KeepReason.ASKED));
    cases.put("without the permission", new Case("demo:orders:orders:read", "1", KeepReason.NO));
    cases.put("without the header", new Case(KEEP, null, KeepReason.NO));
    cases.put("another value", new Case(KEEP, "true", KeepReason.NO));
    cases.forEach(
        (name, c) -> {
          TraceRig rig = TraceRig.create();
          TestClient.Call call = client(rig, fixedContext(c.permission()), contextRoutes()).get("/orders");
          if (c.header() != null) {
            call = call.header("X-Trace-Keep", c.header());
          }
          call.send();
          assertThat(rig.reasons()).as(name).containsExactly(c.reason());
          if (c.reason() == KeepReason.ASKED) {
            assertThat(seen.get()).as("the handler's outgoing context says sampled").endsWith("-01");
          }
        });
    // an application without a name has no such permission: the header is ignored
    TraceRig rig = TraceRig.create();
    TestClient.of(contextRoutes(), fixedContext("*:*:*:*"), Metrics.noop(), RequestTracing.of(rig.tracer(), rig.clock(), null))
        .get("/orders")
        .header("X-Trace-Keep", "1")
        .send();
    assertThat(rig.reasons()).containsExactly(KeepReason.NO);
  }

  @Test
  void aServiceAccountIsAVerifiedCaller() {
    record Case(PrincipalKind kind, @Nullable String traceparent, KeepReason reason) {}
    Map<String, Case> cases = new LinkedHashMap<>();
    cases.put("a service that keeps its trace", new Case(PrincipalKind.SERVICE, CALLER, KeepReason.CALLER));
    cases.put(
        "a service that does not",
        new Case(PrincipalKind.SERVICE, CALLER.substring(0, CALLER.length() - 1) + "0", KeepReason.NO));
    cases.put("a user whose browser says sampled", new Case(PrincipalKind.USER, CALLER, KeepReason.NO));
    cases.put("a service that sent no trace context", new Case(PrincipalKind.SERVICE, null, KeepReason.NO));
    cases.forEach(
        (name, c) -> {
          TraceRig rig = TraceRig.create();
          ContextResolver as = r -> Context.of(new ClientId("acme")).withPrincipal(new PrincipalId("svc_1"), c.kind());
          TestClient.Call call = client(rig, as, contextRoutes()).get("/orders");
          if (c.traceparent() != null) {
            call = call.header("traceparent", c.traceparent());
          }
          call.send();
          assertThat(rig.reasons()).as(name).containsExactly(c.reason());
        });
  }

  @Test
  void aHandlerThatVerifiedItsCallerSaysSo() {
    Routes routes = new Routes();
    routes.post(
        "/hooks/signed",
        r -> {
          r.trustCaller();
          return Response.noContent();
        });
    routes.post("/hooks/open", r -> Response.noContent());
    TraceRig rig = TraceRig.create();
    TestClient client = client(rig, null, routes);
    client.post("/hooks/open").header("traceparent", CALLER).send();
    client.post("/hooks/signed").header("traceparent", CALLER).send();
    client.post("/hooks/signed").send();
    assertThat(rig.reasons()).containsExactly(KeepReason.NO, KeepReason.CALLER, KeepReason.NO);
  }

  @Test
  void withoutTracingARequestIsServedAsBefore() {
    TestResponse res =
        TestClient.of(orderRoutes()).get("/orders/1").header("traceparent", CALLER).header("X-Trace-Keep", "1").send();
    assertThat(res.status()).isEqualTo(200);
    assertThat(res.header("traceparent")).isNull();
    assertThat(fieldsAtTheAccessLine).doesNotContainKey("trace_id");
  }

  @Test
  void aStreamedBodyIsWrittenInsideTheSpanWhichEndsWhenTheWritingEnds() {
    List<String> during = new ArrayList<>();
    Duration threeSeconds = Duration.ofSeconds(3);
    TraceRig[] rigs = new TraceRig[1];
    Routes routes = new Routes();
    for (String kind : List.of("text/event-stream", "text/csv")) {
      routes.get(
          kind.equals("text/csv") ? "/export" : "/events",
          r ->
              Response.stream(
                  200,
                  kind,
                  out -> {
                    TraceRig rig = rigs[0];
                    during.add(rig.decisions().size() + " decided, in a trace " + Trace.context().isPresent());
                    rig.advance(threeSeconds);
                    out.write("data: 1\n\n".getBytes(StandardCharsets.UTF_8));
                  }));
    }
    routes.get(
        "/slow",
        r -> {
          rigs[0].advance(threeSeconds);
          return Response.noContent();
        });
    routes.get(
        "/fails",
        r ->
            Response.stream(
                200,
                "text/csv",
                out -> {
                  throw new IllegalStateException("row 7 of acme's export is broken");
                }));

    // a stream of server-sent events is long by design: its length is not slowness
    rigs[0] = TraceRig.create(b -> b.slowThreshold(Duration.ofSeconds(2)));
    TestClient client = client(rigs[0], null, routes);
    TestResponse events = client.get("/events").send();
    assertThat(events.body()).isEqualTo("data: 1\n\n");
    assertThat(events.header("traceparent")).isNotNull();
    assertThat(during).containsExactly("0 decided, in a trace true");
    assertThat(rigs[0].reasons()).containsExactly(KeepReason.NO);

    // any other streamed body is work, and slow work is kept; so is a slow handler
    client.get("/export").send();
    client.get("/slow").send();
    assertThat(rigs[0].reasons()).containsExactly(KeepReason.NO, KeepReason.SLOW, KeepReason.SLOW);
    SpanData export = rigs[0].named("GET /export");
    assertThat(Duration.between(export.start(), export.end())).isEqualTo(threeSeconds);

    // a HEAD answer has no body to write: its span ends at once
    client.request(Method.HEAD, "/events").send();
    assertThat(rigs[0].reasons()).hasSize(4);

    // a writer that throws is an error named by its class, never by its text
    rigs[0] = TraceRig.create();
    try {
      client(rigs[0], null, routes).get("/fails").send();
    } catch (RuntimeException expected) {
      // the test client has no connection to break: the writer's exception reaches the test
    }
    assertThat(rigs[0].reasons()).containsExactly(KeepReason.ERROR);
    SpanData failed = rigs[0].named("GET /fails");
    assertThat(failed.message()).isEqualTo("the stream failed");
    assertThat(TraceRig.str(failed, Attr.ERROR_TYPE)).isEqualTo("java.lang.IllegalStateException");
    assertThat(failed.toString()).doesNotContain("acme");
  }
}
