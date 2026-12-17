package io.logres.seroni.trace;

import java.util.Optional;

/**
 * What one span says of itself to the next process: its trace, its own id, whether the trace is
 * being kept, and the trace's opaque state (tracing contract, sections 1 and 2).
 *
 * @param traceId the trace
 * @param spanId the span
 * @param sampled bit 0 of the flags: the sender is keeping the trace
 * @param state the {@code tracestate} header's value, empty when there is none
 */
public record SpanContext(TraceId traceId, SpanId spanId, boolean sampled, String state) {

  private static final int LENGTH = 55;

  /**
   * The {@code traceparent} header's value, version 00.
   *
   * @return {@code 00-{trace id}-{span id}-{01 or 00}}
   */
  public String traceparent() {
    return "00-" + traceId + "-" + spanId + (sampled ? "-01" : "-00");
  }

  /**
   * The same context with another state.
   *
   * @param value the {@code tracestate} value, empty for none
   * @return the copy
   */
  public SpanContext withState(String value) {
    return new SpanContext(traceId, spanId, sampled, value);
  }

  /**
   * Reads a {@code traceparent} header's value. Anything that is not a well-formed value with ids
   * that are not all zero is refused, and the caller treats it as absent: version {@code ff},
   * upper-case hexadecimal, an all-zero id, any other shape. For a version above 00 the first 55
   * characters are read the same way and whatever follows must start with {@code -}.
   *
   * @param text the header's value
   * @return the context, without a state; empty when the value is invalid
   */
  public static Optional<SpanContext> parse(String text) {
    if (text.length() < LENGTH
        || text.charAt(2) != '-'
        || text.charAt(35) != '-'
        || text.charAt(52) != '-') {
      return Optional.empty();
    }
    long version = Hex.parse(text, 0, 2);
    if (version < 0 || version == 0xff) {
      return Optional.empty();
    }
    if (version == 0 && text.length() != LENGTH) {
      return Optional.empty();
    }
    if (text.length() > LENGTH && text.charAt(LENGTH) != '-') {
      return Optional.empty();
    }
    long flags = Hex.parse(text, 53, 2);
    if (flags < 0 || !Hex.isLower(text, 3, 32) || !Hex.isLower(text, 36, 16)) {
      return Optional.empty();
    }
    long high = Hex.parse(text, 3, 16);
    long low = Hex.parse(text, 19, 16);
    long span = Hex.parse(text, 36, 16);
    if ((high == 0 && low == 0) || span == 0) {
      return Optional.empty();
    }
    return Optional.of(
        new SpanContext(new TraceId(high, low), new SpanId(span), (flags & 1) == 1, ""));
  }
}
