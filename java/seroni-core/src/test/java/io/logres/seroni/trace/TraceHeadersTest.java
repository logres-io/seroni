package io.logres.seroni.trace;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.Test;

/** The wire format of the tracing contract, section 2: W3C Trace Context, level 1. */
class TraceHeadersTest {

  static final String TRACE_HEX = "4bf92f3577b34da6a3ce929d0e0e4736";
  static final String SPAN_HEX = "00f067aa0ba902b7";

  @Test
  void aTraceparentIsReadAndWrittenBack() {
    for (String flags : List.of("00", "01")) {
      String in = "00-" + TRACE_HEX + "-" + SPAN_HEX + "-" + flags;
      SpanContext c = SpanContext.parse(in).orElseThrow();
      assertThat(c.traceId().toString()).isEqualTo(TRACE_HEX);
      assertThat(c.spanId().toString()).isEqualTo(SPAN_HEX);
      assertThat(c.sampled()).isEqualTo(flags.equals("01"));
      assertThat(c.traceparent()).isEqualTo(in);
    }
  }

  @Test
  void onlyTheSampledBitOfTheFlagsIsRead() {
    SpanContext fe = SpanContext.parse("00-" + TRACE_HEX + "-" + SPAN_HEX + "-fe").orElseThrow();
    assertThat(fe.sampled()).isFalse();
    SpanContext three = SpanContext.parse("00-" + TRACE_HEX + "-" + SPAN_HEX + "-03").orElseThrow();
    assertThat(three.sampled()).isTrue();
    assertThat(three.traceparent()).isEqualTo("00-" + TRACE_HEX + "-" + SPAN_HEX + "-01");
  }

  @Test
  void anInvalidTraceparentIsAbsent() {
    Map<String, String> invalid = new LinkedHashMap<>();
    invalid.put("empty", "");
    invalid.put("too short", "00-" + TRACE_HEX + "-" + SPAN_HEX + "-0");
    invalid.put("version ff", "ff-" + TRACE_HEX + "-" + SPAN_HEX + "-01");
    invalid.put("version 00 with more", "00-" + TRACE_HEX + "-" + SPAN_HEX + "-01-extra");
    invalid.put("a later version, no dash", "01-" + TRACE_HEX + "-" + SPAN_HEX + "-01extra");
    invalid.put("upper-case trace id", "00-" + TRACE_HEX.toUpperCase(Locale.ROOT) + "-" + SPAN_HEX + "-01");
    invalid.put("upper-case span id", "00-" + TRACE_HEX + "-" + SPAN_HEX.toUpperCase(Locale.ROOT) + "-01");
    invalid.put("an all-zero trace id", "00-" + "0".repeat(32) + "-" + SPAN_HEX + "-01");
    invalid.put("an all-zero span id", "00-" + TRACE_HEX + "-" + "0".repeat(16) + "-01");
    invalid.put("not hexadecimal", "00-" + "g".repeat(32) + "-" + SPAN_HEX + "-01");
    invalid.put("flags not hexadecimal", "00-" + TRACE_HEX + "-" + SPAN_HEX + "-zz");
    invalid.put("the wrong separators", "00_" + TRACE_HEX + "_" + SPAN_HEX + "_01");
    invalid.put("a version that is not", "0x-" + TRACE_HEX + "-" + SPAN_HEX + "-01");
    invalid.forEach((name, in) -> assertThat(SpanContext.parse(in)).as(name).isEmpty());
  }

  @Test
  void aLaterVersionIsReadByItsFirstFields() {
    SpanContext c =
        SpanContext.parse("01-" + TRACE_HEX + "-" + SPAN_HEX + "-01-what-comes-later").orElseThrow();
    assertThat(c.traceId().toString()).isEqualTo(TRACE_HEX);
    assertThat(c.sampled()).isTrue();
    assertThat(SpanContext.parse("cc-" + TRACE_HEX + "-" + SPAN_HEX + "-00"))
        .as("a later version of exactly 55 characters")
        .isPresent();
  }

  @Test
  void anIdWhoseBytesAreAllOnesIsRead() {
    SpanContext c = SpanContext.parse("00-" + "f".repeat(32) + "-" + "f".repeat(16) + "-01").orElseThrow();
    assertThat(c.traceparent()).isEqualTo("00-" + "f".repeat(32) + "-" + "f".repeat(16) + "-01");
  }

  @Test
  void headersAreExtracted() {
    Optional<SpanContext> c =
        TraceHeaders.extract(
            List.of(" 00-" + TRACE_HEX + "-" + SPAN_HEX + "-01 "), List.of("vendor=a", "other=b"));
    assertThat(c).isPresent();
    assertThat(c.get().state()).isEqualTo("vendor=a,other=b");
    assertThat(c.get().traceparent()).isEqualTo("00-" + TRACE_HEX + "-" + SPAN_HEX + "-01");
  }

  @Test
  void twoTraceparentHeadersAreNoContext() {
    String one = "00-" + TRACE_HEX + "-" + SPAN_HEX + "-01";
    assertThat(TraceHeaders.extract(List.of(one, one), List.of())).isEmpty();
    assertThat(TraceHeaders.extract(List.of(), List.of())).isEmpty();
  }

  @Test
  void aTracestateThatMayNotBePassedOnIsDropped() {
    Map<String, String> states = new LinkedHashMap<>();
    states.put("longer than 512 characters", "k=" + "v".repeat(511));
    states.put("a control character", "k=a\tb");
    states.put("not ASCII", "k=é");
    states.forEach(
        (name, state) -> {
          Optional<SpanContext> c =
              TraceHeaders.extract(List.of("00-" + TRACE_HEX + "-" + SPAN_HEX + "-00"), List.of(state));
          assertThat(c).as(name).isPresent();
          assertThat(c.get().state()).as(name).isEmpty();
        });
    assertThat(TraceHeaders.validState("k=" + "v".repeat(510))).as("512 characters").isTrue();
  }

  @Test
  void theFrameworksEntrySaysWhenARowWasWritten() {
    Instant written = Instant.parse("2026-12-03T09:30:00.750Z");
    String state = TraceHeaders.stateWrittenAt("vendor=a, fw=t1 ,other=b", written);
    assertThat(state).isEqualTo("fw=t1796290200,vendor=a,other=b");
    assertThat(TraceHeaders.writtenAt(state)).contains(Instant.parse("2026-12-03T09:30:00Z"));
    assertThat(TraceHeaders.stateWrittenAt("", written)).isEqualTo("fw=t1796290200");
  }

  @Test
  void theFrameworksEntryDropsEntriesFromTheEndToFit() {
    String longState = "a=" + "x".repeat(300) + ",b=" + "y".repeat(300);
    assertThat(TraceHeaders.stateWrittenAt(longState, Instant.ofEpochSecond(1_796_290_200L)))
        .isEqualTo("fw=t1796290200,a=" + "x".repeat(300));
  }

  @Test
  void anOutgoingCallDropsTheFrameworksEntry() {
    Map<String, String> cases = new LinkedHashMap<>();
    cases.put("", "");
    cases.put("vendor=a", "vendor=a");
    cases.put("fw=t1796290200", "");
    cases.put("fw=t1796290200,vendor=a,other=b", "vendor=a,other=b");
    cases.put("vendor=a, fw=t1 ,other=b", "vendor=a,other=b");
    cases.put("vendorfw=t1", "vendorfw=t1");
    cases.forEach((in, want) -> assertThat(TraceHeaders.stateWithoutWrittenAt(in)).as(in).isEqualTo(want));
  }

  @Test
  void aMissingOrMalformedEntryIsNoInstant() {
    Map<String, String> states = new LinkedHashMap<>();
    states.put("no state", "");
    states.put("another party's", "vendor=t1796290200");
    states.put("no letter", "fw=1796290200");
    states.put("not a number", "fw=tsoon");
    states.put("negative", "fw=t-5");
    states.put("nothing after the t", "fw=t");
    states.put("too long", "fw=t1234567890123");
    states.forEach((name, state) -> assertThat(TraceHeaders.writtenAt(state)).as(name).isEmpty());
  }
}
