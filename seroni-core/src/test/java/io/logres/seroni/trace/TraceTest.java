package io.logres.seroni.trace;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.core.LogCapture;
import java.time.Duration;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.slf4j.MDC;
import org.slf4j.TestMdc;

/** Spans, local parts and the keep rule (tracing contract, sections 1, 4, 6 and 7). */
class TraceTest {

  static final String TRACE_HEX = TraceHeadersTest.TRACE_HEX;
  static final String SPAN_HEX = TraceHeadersTest.SPAN_HEX;

  @BeforeAll
  static void anMdcThatHolds() {
    TestMdc.install();
  }

  /** An application's own exception. */
  static final class NoOrderException extends Exception {
    private static final long serialVersionUID = 1L;

    NoOrderException(String id) {
      super("no order " + id);
    }
  }

  @Test
  void aPartThatEndedWellAndIsOutsideTheShareIsNotKept() {
    TraceRig r = TraceRig.create();
    Span root = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    root.run(() -> Trace.run("price order", span -> {}));
    assertThat(root.context().orElseThrow().sampled()).as("a part nobody is keeping").isFalse();
    root.end();
    assertThat(r.onlyDecision()).isEqualTo(new Decision(KeepReason.NO, 2, 0));
    assertThat(r.spans()).isEmpty();
  }

  @Test
  void aPartWithAnErrorIsKeptWhole() {
    TraceRig r = TraceRig.create();
    Span root =
        r.tracer().root(Kind.SERVER, "POST /orders", Origin.none(), Attr.string("http.route", "/orders"));
    root.run(
        () ->
            Trace.run(
                "usecase place-order",
                useCase -> {
                  Span db =
                      Trace.current()
                          .child(
                              Kind.CLIENT,
                              "db InsertOrder",
                              Attr.string(Attr.QUERY_TEXT, "INSERT INTO orders (id) VALUES ($1)"));
                  r.advance(Duration.ofMillis(3));
                  db.fail(new IllegalStateException("connection reset"));
                  db.end();
                }));
    root.end();
    assertThat(r.onlyDecision().reason()).isEqualTo(KeepReason.ERROR);
    List<SpanData> spans = r.spans();
    assertThat(spans).extracting(SpanData::name).containsExactly("db InsertOrder", "usecase place-order", "POST /orders");
    SpanData failed = spans.get(0);
    assertThat(failed.status()).isEqualTo(Status.ERROR);
    assertThat(failed.message()).isEqualTo("connection reset");
    assertThat(failed.kind()).isEqualTo(Kind.CLIENT);
    assertThat(Duration.between(failed.start(), failed.end())).isEqualTo(Duration.ofMillis(3));
    assertThat(failed.parent()).isEqualTo(spans.get(1).spanId());
    assertThat(spans.get(1).parent()).isEqualTo(spans.get(2).spanId());
    assertThat(spans.get(2).parent()).isNull();
    assertThat(spans.get(0).traceId()).isEqualTo(spans.get(2).traceId());
    assertThat(spans.get(2).status()).isEqualTo(Status.UNSET);
    assertThat(TraceRig.str(spans.get(2), "http.route")).isEqualTo("/orders");
  }

  @Test
  void aSlowPartIsKept() {
    TraceRig slow = TraceRig.create(b -> b.slowThreshold(Duration.ofSeconds(2)));
    Span root = slow.tracer().root(Kind.SERVER, "GET /report", Origin.none());
    slow.advance(Duration.ofSeconds(2));
    root.end();
    assertThat(slow.onlyDecision().reason()).isEqualTo(KeepReason.SLOW);
    assertThat(slow.spans()).hasSize(1);

    TraceRig quick = TraceRig.create(b -> b.slowThreshold(Duration.ofSeconds(2)));
    root = quick.tracer().root(Kind.SERVER, "GET /report", Origin.none());
    quick.advance(Duration.ofSeconds(2).minusNanos(1));
    root.end();
    assertThat(quick.onlyDecision().reason()).as("just under the threshold").isEqualTo(KeepReason.NO);
  }

  @Test
  void theShareIsAFunctionOfTheTraceId() {
    Tracer tenth = Tracer.builder(InstantSource.system()).ratio(0.1).build();
    Tracer again = Tracer.builder(InstantSource.system()).ratio(0.1).ids(TraceIds.seeded(9)).build();
    TraceIds ids = TraceIds.seeded(7);
    int in = 0;
    int n = 20_000;
    for (int i = 0; i < n; i++) {
      TraceId id = ids.traceId();
      assertThat(tenth.inShare(id)).isEqualTo(again.inShare(id));
      if (tenth.inShare(id)) {
        in++;
      }
    }
    assertThat(in).as("trace ids in a share of 0.1").isBetween(n / 10 - 300, n / 10 + 300);
    Tracer all = Tracer.builder(InstantSource.system()).ratio(1).build();
    Tracer none = Tracer.builder(InstantSource.system()).build();
    for (int i = 0; i < 100; i++) {
      TraceId id = ids.traceId();
      assertThat(all.inShare(id)).isTrue();
      assertThat(none.inShare(id)).isFalse();
    }
  }

  @Test
  void theShareAgreesWithTheGoImplementation() {
    // the rule is the low 63 bits of the id's last eight bytes against ratio * 2^63, in both
    Tracer half = Tracer.builder(InstantSource.system()).ratio(0.5).build();
    assertThat(half.inShare(SpanContext.parse("00-" + "1".repeat(16) + "7fffffffffffffff" + "-" + SPAN_HEX + "-00").orElseThrow().traceId())).isTrue();
    assertThat(half.inShare(SpanContext.parse("00-" + "1".repeat(16) + "8000000000000000" + "-" + SPAN_HEX + "-00").orElseThrow().traceId())).isFalse();
    assertThat(half.inShare(SpanContext.parse("00-" + "1".repeat(16) + "ffffffffffffffff" + "-" + SPAN_HEX + "-00").orElseThrow().traceId())).isFalse();
  }

  @Test
  void aPartInTheShareSaysSoToTheNextProcess() {
    TraceRig r = TraceRig.keepingAll();
    Span root = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    SpanContext seen = root.call(() -> Trace.context().orElseThrow());
    assertThat(seen.sampled()).isTrue();
    assertThat(seen).isEqualTo(root.context().orElseThrow());
    root.end();
    assertThat(r.onlyDecision().reason()).isEqualTo(KeepReason.SHARE);
    assertThat(r.spans()).hasSize(1);
  }

  @Test
  void aCallersSampledFlagIsHonouredOnlyWhenTheCallerIsVerified() {
    SpanContext caller =
        SpanContext.parse("00-" + TRACE_HEX + "-" + SPAN_HEX + "-01").orElseThrow().withState("vendor=a");
    for (boolean verified : List.of(true, false)) {
      TraceRig r = TraceRig.create();
      Span root = r.tracer().root(Kind.CONSUMER, "dispatch orders", Origin.childOf(caller, verified));
      SpanContext c = root.context().orElseThrow();
      assertThat(c.traceId()).isEqualTo(caller.traceId());
      assertThat(c.spanId()).isNotEqualTo(caller.spanId());
      assertThat(c.state()).isEqualTo("vendor=a");
      assertThat(c.sampled()).isEqualTo(verified);
      root.end();
      assertThat(r.onlyDecision().reason()).isEqualTo(verified ? KeepReason.CALLER : KeepReason.NO);
      if (verified) {
        assertThat(r.spans()).hasSize(1);
        assertThat(r.spans().get(0).parent()).isEqualTo(caller.spanId());
        assertThat(r.spans().get(0).state()).isEqualTo("vendor=a");
      }
    }
  }

  @Test
  void aLateDeliveryStartsANewTraceThatLinksBack() {
    SpanContext producer =
        SpanContext.parse("00-" + TRACE_HEX + "-" + SPAN_HEX + "-01").orElseThrow().withState("fw=t1796290200");
    TraceRig r = TraceRig.create();
    Span root = r.tracer().root(Kind.CONSUMER, "dispatch reminders", Origin.linkedTo(producer, true));
    SpanContext c = root.context().orElseThrow();
    assertThat(c.traceId()).as("a new trace").isNotEqualTo(producer.traceId());
    assertThat(c.state()).isEmpty();
    assertThat(c.sampled()).as("kept because the producer's was").isTrue();
    root.end();
    assertThat(r.spans()).hasSize(1);
    SpanData s = r.spans().get(0);
    assertThat(s.parent()).isNull();
    assertThat(s.links()).containsExactly(new Link(producer.traceId(), producer.spanId()));
  }

  @Test
  void anOperatorOrAPermittedCallerKeepsAPartWhileItRuns() {
    for (KeepReason reason : List.of(KeepReason.CAPTURE, KeepReason.ASKED)) {
      TraceRig r = TraceRig.create();
      Span root = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
      Span child = root.child(Kind.INTERNAL, "inside");
      child.keep(reason);
      assertThat(root.context().orElseThrow().sampled()).as("sampled after keep").isTrue();
      child.keep(KeepReason.SHARE);
      child.end();
      root.end();
      assertThat(r.onlyDecision().reason()).isEqualTo(reason);
      assertThat(r.spans()).hasSize(2);
    }
    TraceRig r = TraceRig.create();
    Span root = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    root.keep(KeepReason.ERROR);
    root.keep(KeepReason.SLOW);
    root.end();
    assertThat(r.onlyDecision().reason()).as("a reason known only at the end").isEqualTo(KeepReason.NO);
  }

  @Test
  void theCaptureSwitchKeepsThePartOfTheClientItIsOnFor() {
    TraceRig r = TraceRig.create();
    Span before = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    before.capture("acme"); // no switch yet
    before.end();
    r.tracer().captureWhen(client -> client.equals("acme"));
    Span acme = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    acme.child(Kind.INTERNAL, "client turn").capture("acme");
    acme.end();
    Span globex = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    globex.capture("globex");
    globex.end();
    r.tracer()
        .captureWhen(
            client -> {
              throw new IllegalStateException("the switch failed");
            });
    Span failing = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    failing.capture("acme");
    failing.end();
    assertThat(r.reasons()).containsExactly(KeepReason.NO, KeepReason.CAPTURE, KeepReason.NO, KeepReason.NO);
  }

  @Test
  void anErrorOutranksEveryOtherReason() {
    TraceRig r = TraceRig.create(b -> b.ratio(1).slowThreshold(Duration.ofSeconds(1)));
    Span root = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    root.keep(KeepReason.CAPTURE);
    root.fail(new IllegalStateException("boom"));
    r.advance(Duration.ofMinutes(1));
    root.end();
    assertThat(r.onlyDecision().reason()).isEqualTo(KeepReason.ERROR);
  }

  @Test
  void aStreamIsNotSlowAndASpanCanBeRenamed() {
    TraceRig r = TraceRig.create(b -> b.slowThreshold(Duration.ofSeconds(1)));
    Span root = r.tracer().root(Kind.SERVER, "GET <unmatched>", Origin.none());
    Span inner = root.child(Kind.INTERNAL, "inside");
    inner.stream();
    inner.end();
    root.name("GET /orders/{id}/events");
    r.advance(Duration.ofHours(1));
    root.end();
    root.name("too late");
    assertThat(r.onlyDecision().reason()).as("a stream that lasted an hour").isEqualTo(KeepReason.NO);

    TraceRig kept = TraceRig.keepingAll();
    root = kept.tracer().root(Kind.SERVER, "GET <unmatched>", Origin.none());
    root.name("GET /orders/{id}");
    root.end();
    assertThat(kept.spans()).extracting(SpanData::name).containsExactly("GET /orders/{id}");
  }

  @Test
  void aFailedSpanCarriesTheClassThatFailedAndTheWholeText() {
    TraceRig r = TraceRig.create();
    Span root = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    root.fail(new RuntimeException("loading order 7", new NoOrderException("7")));
    root.end();
    SpanData s = r.spans().get(0);
    assertThat(TraceRig.str(s, Attr.ERROR_TYPE)).isEqualTo(NoOrderException.class.getName());
    assertThat(s.message()).isEqualTo("loading order 7: no order 7");
  }

  @Test
  void aSpanFailedWithAFixedMessageNeverCarriesTheFailuresText() {
    TraceRig r = TraceRig.create();
    Span root = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    root.failWith("answered 500", new IllegalStateException("the row of acme at 10.1.2.3"));
    root.end();
    SpanData s = r.spans().get(0);
    assertThat(s.status()).isEqualTo(Status.ERROR);
    assertThat(s.message()).isEqualTo("answered 500");
    assertThat(TraceRig.str(s, Attr.ERROR_TYPE)).isEqualTo("java.lang.IllegalStateException");

    TraceRig noType = TraceRig.create();
    root = noType.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    root.failWith("answered 503", null);
    root.end();
    assertThat(noType.spans().get(0).attr(Attr.ERROR_TYPE)).isNull();
    assertThat(noType.onlyDecision().reason()).isEqualTo(KeepReason.ERROR);
  }

  @Test
  void withoutAnActiveSpanACallDoesNothingAndNeverThrows() throws Exception {
    AtomicReference<Span> given = new AtomicReference<>();
    String out =
        Trace.call(
            "nobody is tracing",
            span -> {
              given.set(span);
              span.set(Attr.string("k", "v"));
              span.event("e");
              span.fail(new IllegalStateException("x"));
              span.keep(KeepReason.CAPTURE);
              span.capture("acme");
              span.name("renamed");
              span.stream();
              span.logFields(Map.of("client", "acme"));
              span.end();
              assertThat(Trace.context()).isEmpty();
              assertThat(Trace.logFields()).isEmpty();
              assertThat(span.child(Kind.CLIENT, "beneath").context()).isEmpty();
              return "done";
            });
    assertThat(out).isEqualTo("done");
    assertThat(given.get().context()).isEmpty();
    assertThat(Trace.current().context()).isEmpty();
    assertThat(MDC.get("trace_id")).isNull();

    Span none = Tracer.none().root(Kind.SERVER, "no tracer", Origin.none());
    assertThat(none.call(() -> Trace.context())).isEmpty();
    none.end();

    // the body's own exception passes through unchanged
    assertThatThrownBy(() -> Trace.run("fails", span -> { throw new NoOrderException("7"); }))
        .isInstanceOf(NoOrderException.class);
  }

  @Test
  void withoutASinkIdsAreMadeAndNothingIsRecorded() {
    TraceRig r = TraceRig.withoutSink(b -> b.ratio(1));
    Span root = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    root.run(
        () ->
            Trace.run(
                "inside",
                child -> {
                  SpanContext c = Trace.context().orElseThrow();
                  assertThat(c.traceId()).isEqualTo(root.context().orElseThrow().traceId());
                  assertThat(c.spanId()).isNotEqualTo(root.context().orElseThrow().spanId());
                  assertThat(c.sampled()).as("the share is still told").isTrue();
                  assertThat(MDC.get("trace_id")).isEqualTo(c.traceId().toString());
                  child.fail(new IllegalStateException("x"));
                }));
    root.end();
    assertThat(r.decisions()).isEmpty();
    assertThat(r.kept()).isEmpty();
  }

  @Test
  void aSpanLeftOpenIsEndedWithItsParentAndLoggedOncePerName() {
    TraceRig r = TraceRig.keepingAll();
    try (LogCapture log = LogCapture.start()) {
      for (int i = 0; i < 2; i++) {
        Span root = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
        Span outer = root.child(Kind.INTERNAL, "outer");
        Span inner = outer.child(Kind.INTERNAL, "forgotten-" + System.identityHashCode(r));
        r.advance(Duration.ofSeconds(1));
        outer.end();
        inner.set(Attr.string("late", "x"));
        inner.end();
        root.end();
      }
      String name = "forgotten-" + System.identityHashCode(r);
      assertThat(r.kept()).hasSize(2);
      assertThat(r.kept().get(0)).hasSize(3);
      SpanData forgotten = r.kept().get(0).stream().filter(s -> s.name().equals(name)).findFirst().orElseThrow();
      SpanData outer = r.kept().get(0).stream().filter(s -> s.name().equals("outer")).findFirst().orElseThrow();
      assertThat(forgotten.end()).isEqualTo(outer.end());
      assertThat(Duration.between(forgotten.start(), forgotten.end())).isEqualTo(Duration.ofSeconds(1));
      assertThat(forgotten.attr("late")).as("an attribute set on an ended span").isNull();
      assertThat(log.lines("span=" + name)).as("logged once per span name").hasSize(1);
      assertThat(log.lines("span=" + name).get(0)).contains("WARN");
    }
  }

  @Test
  void aSpanStartedAfterTheRootEndedRecordsNothing() {
    TraceRig r = TraceRig.keepingAll();
    Span root = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    root.end();
    root.end();
    Span late = root.child(Kind.INTERNAL, "a thread that outlived the request");
    late.fail(new IllegalStateException("x"));
    late.end();
    assertThat(late.context().orElseThrow().traceId())
        .as("the late span carries the trace's id for its log lines")
        .isEqualTo(root.context().orElseThrow().traceId());
    assertThat(r.onlyDecision().spans()).isEqualTo(1);
    assertThat(r.spans()).hasSize(1);
  }

  @Test
  void attributesAndEventsAreLimited() {
    TraceRig r = TraceRig.keepingAll();
    Span root = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    root.set(Attr.string("long", "é".repeat(150)), Attr.string(Attr.QUERY_TEXT, "x".repeat(5000)));
    root.set(Attr.integer("n", 1), Attr.bool("b", true), Attr.floating("f", 1.5), Attr.string("", "no key"));
    root.set(Attr.integer("n", 2));
    for (int i = 0; i < 40; i++) {
      root.set(Attr.integer("k" + (char) ('A' + i), i));
      root.event("retry", Attr.integer("attempt", i));
    }
    root.fail(new IllegalStateException("m".repeat(300)));
    root.end();
    assertThat(r.spans()).hasSize(1);
    SpanData s = r.spans().get(0);
    String longValue = TraceRig.str(s, "long");
    assertThat(longValue.getBytes(java.nio.charset.StandardCharsets.UTF_8)).hasSize(200);
    assertThat(longValue).endsWith("é");
    assertThat(TraceRig.str(s, Attr.QUERY_TEXT)).hasSize(4000);
    assertThat(s.attr("n")).isEqualTo(new Attr.Int("n", 2));
    assertThat(s.attr("b")).isEqualTo(new Attr.Bool("b", true));
    assertThat(s.attr("f")).isEqualTo(new Attr.Dbl("f", 1.5));
    // 13 over the limit, and the failure's error.type
    assertThat(s.attrs()).hasSize(32);
    assertThat(s.droppedAttrs()).isEqualTo(14);
    assertThat(s.events()).hasSize(32);
    assertThat(s.droppedEvents()).isEqualTo(8);
    assertThat(s.events().get(1).attrs()).containsExactly(Attr.integer("attempt", 1));
    assertThat(s.message()).hasSize(200);
  }

  @Test
  void aPartHoldsALimitedNumberOfSpans() {
    TraceRig r = TraceRig.create(b -> b.ratio(1).maxSpans(3));
    Span root = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    for (int i = 0; i < 5; i++) {
      root.child(Kind.INTERNAL, "step").end();
    }
    root.end();
    assertThat(r.onlyDecision()).isEqualTo(new Decision(KeepReason.SHARE, 4, 2));
    List<SpanData> spans = r.spans();
    assertThat(spans).hasSize(4);
    assertThat(spans.get(3).name()).isEqualTo("GET /orders");
    assertThat(spans.get(3).attr(Attr.TRUNCATED)).isEqualTo(new Attr.Bool(Attr.TRUNCATED, true));
  }

  @Test
  void aLongPartIsDecidedInGroups() {
    TraceRig r = TraceRig.create(b -> b.maxPartAge(Duration.ofMinutes(10)));
    Span root = r.tracer().root(Kind.CONSUMER, "job nightly-export", Origin.none());
    Span a = root.child(Kind.INTERNAL, "page 1");
    r.advance(Duration.ofMinutes(9));
    a.end();
    assertThat(r.decisions()).as("before the age limit").isEmpty();
    Span b = root.child(Kind.INTERNAL, "page 2");
    r.advance(Duration.ofMinutes(1));
    b.end();
    assertThat(r.decisions()).containsExactly(new Decision(KeepReason.NO, 2, 0));
    assertThat(r.kept()).isEmpty();
    Span c = root.child(Kind.INTERNAL, "page 3");
    c.fail(new IllegalStateException("disk full"));
    c.end();
    root.end();
    assertThat(r.decisions()).hasSize(2);
    assertThat(r.decisions().get(1).reason()).isEqualTo(KeepReason.ERROR);
    assertThat(r.kept()).hasSize(1);
    assertThat(r.kept().get(0)).hasSize(2);
  }

  @Test
  void logLinesCarryTheTraceAndThePlacedFields() {
    TraceRig r = TraceRig.create();
    Span root = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    Map<String, String> placed = new LinkedHashMap<>();
    placed.put("client", "acme");
    placed.put("correlation_id", "c-1");
    assertThat(MDC.get("trace_id")).isNull();
    root.run(
        () -> {
          String traceId = root.context().orElseThrow().traceId().toString();
          assertThat(MDC.get("trace_id")).isEqualTo(traceId);
          assertThat(MDC.get("span_id")).isEqualTo(root.context().orElseThrow().spanId().toString());
          assertThat(MDC.get("client")).as("nothing is placed yet").isNull();
          root.logFields(placed);
          assertThat(MDC.get("client")).isEqualTo("acme");
          Trace.run(
              "inside",
              child -> {
                String spanId = child.context().orElseThrow().spanId().toString();
                assertThat(new ArrayList<>(Trace.logFields().entrySet()))
                    .containsExactly(
                        Map.entry("trace_id", traceId),
                        Map.entry("span_id", spanId),
                        Map.entry("client", "acme"),
                        Map.entry("correlation_id", "c-1"));
                assertThat(MDC.get("span_id")).isEqualTo(spanId);
                assertThat(MDC.get("client")).isEqualTo("acme");
                // a turn for another client replaces the placed fields for its body only
                Trace.withLogFields(
                    Map.of("client", "globex"),
                    () -> {
                      assertThat(Trace.logFields()).containsEntry("client", "globex").doesNotContainKey("correlation_id");
                      assertThat(MDC.get("client")).isEqualTo("globex");
                      assertThat(MDC.get("correlation_id")).isNull();
                      return null;
                    });
                assertThat(MDC.get("client")).isEqualTo("acme");
                assertThat(MDC.get("correlation_id")).isEqualTo("c-1");
              });
          assertThat(MDC.get("span_id")).as("the outer span is active again").isEqualTo(root.context().orElseThrow().spanId().toString());
        });
    assertThat(MDC.get("trace_id")).as("restored when the body ended").isNull();
    assertThat(MDC.get("span_id")).isNull();
    assertThat(MDC.get("client")).isNull();
    assertThat(MDC.get("correlation_id")).isNull();
    root.end();
  }

  @Test
  void placedFieldsWithoutASpanAreOnTheLinesOfTheBodyOnly() {
    String seen =
        Trace.withLogFields(
            Map.of("client", "acme"),
            () -> {
              assertThat(Trace.logFields()).containsExactly(Map.entry("client", "acme"));
              assertThat(Trace.context()).isEmpty();
              return MDC.get("client");
            });
    assertThat(seen).isEqualTo("acme");
    assertThat(MDC.get("client")).isNull();
    assertThat(Trace.logFields()).isEmpty();
  }

  @Test
  void aThreadThatBindsTheSpanContinuesTheTraceAndAnotherIsOutsideIt() throws Exception {
    TraceRig r = TraceRig.keepingAll();
    Span root = r.tracer().root(Kind.SERVER, "GET /orders", Origin.none());
    root.logFields(Map.of("client", "acme"));
    AtomicReference<String> outside = new AtomicReference<>("unset");
    AtomicReference<String> inside = new AtomicReference<>();
    AtomicReference<String> insideClient = new AtomicReference<>();
    root.run(
        () -> {
          Span active = Trace.current();
          Thread fresh = Thread.ofVirtual().inheritInheritableThreadLocals(false).start(() -> outside.set(Trace.context().map(SpanContext::traceparent).orElse(null)));
          Thread bound =
              Thread.ofVirtual()
                  .inheritInheritableThreadLocals(false)
                  .start(
                      () ->
                          active.run(
                              () ->
                                  Trace.run(
                                      "export",
                                      span -> {
                                        inside.set(Trace.context().orElseThrow().traceId().toString());
                                        insideClient.set(MDC.get("client"));
                                      })));
          fresh.join();
          bound.join();
        });
    root.end();
    assertThat(outside.get()).as("a thread without the binding is outside the trace").isNull();
    assertThat(inside.get()).isEqualTo(root.context().orElseThrow().traceId().toString());
    assertThat(insideClient.get()).isEqualTo("acme");
    assertThat(r.spans()).extracting(SpanData::name).containsExactly("export", "GET /orders");
  }

  @Test
  void theOptionsAreChecked() {
    InstantSource clock = InstantSource.system();
    assertThatThrownBy(() -> Tracer.builder(clock).ratio(1.5).build()).hasMessage("trace: the ratio must be between 0 and 1");
    assertThatThrownBy(() -> Tracer.builder(clock).ratio(Double.NaN).build()).hasMessage("trace: the ratio must be between 0 and 1");
    assertThatThrownBy(() -> Tracer.builder(clock).slowThreshold(Duration.ofSeconds(-1)).build())
        .hasMessage("trace: the slow threshold must not be negative");
    assertThatThrownBy(() -> Tracer.builder(clock).maxSpans(-1).build()).hasMessage("trace: the most spans must not be negative");
    assertThatThrownBy(() -> Tracer.builder(clock).maxPartAge(Duration.ofSeconds(-1)).build())
        .hasMessage("trace: the part's age must not be negative");
    assertThat(Tracer.builder(clock).build()).as("the smallest options").isNotNull();
  }

  @Test
  void spansOfOnePartMayEndOnManyThreads() throws Exception {
    TraceRig r = TraceRig.create(b -> b.ratio(1).maxSpans(1000));
    Span root = r.tracer().root(Kind.SERVER, "GET /fan-out", Origin.none());
    List<Thread> threads = new ArrayList<>();
    for (int i = 0; i < 50; i++) {
      threads.add(
          Thread.ofVirtual()
              .start(
                  () -> {
                    Span s = root.child(Kind.CLIENT, "GET inventory");
                    s.set(Attr.integer("attempt", 1));
                    s.event("sent");
                    s.run(() -> Trace.run("decode", inner -> {}));
                    s.end();
                    root.context();
                  }));
    }
    for (Thread t : threads) {
      t.join();
    }
    root.end();
    assertThat(r.onlyDecision().spans()).isEqualTo(101);
    assertThat(r.spans()).hasSize(101);
  }

  @Test
  void idsAreNeverZeroAndRepeatForASeed() {
    TraceIds a = TraceIds.seeded(3);
    TraceIds b = TraceIds.seeded(3);
    Set<SpanId> seen = new HashSet<>();
    for (int i = 0; i < 1000; i++) {
      TraceId ta = a.traceId();
      SpanId sa = a.spanId();
      assertThat(ta).isEqualTo(b.traceId());
      assertThat(sa).isEqualTo(b.spanId());
      assertThat(seen.add(sa)).as("a repeated id").isTrue();
    }
    TraceId x = TraceIds.random().traceId();
    TraceId y = TraceIds.random().traceId();
    assertThat(x).isNotEqualTo(y);
    assertThat(x.toString()).hasSize(32).matches("[0-9a-f]{32}");
    assertThat(a.spanId().toString()).hasSize(16).matches("[0-9a-f]{16}");
    assertThatThrownBy(() -> new TraceId(0, 0)).isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> new SpanId(0)).isInstanceOf(IllegalArgumentException.class);
    assertThat(Kind.CONSUMER + " " + Kind.INTERNAL + " " + KeepReason.CAPTURE.label()).isEqualTo("CONSUMER INTERNAL capture");
  }
}
