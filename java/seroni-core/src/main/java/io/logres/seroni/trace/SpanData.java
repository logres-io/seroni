package io.logres.seroni.trace;

import java.time.Instant;
import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * A finished span, as the sink and an exporter see it.
 *
 * @param traceId the trace
 * @param spanId the span
 * @param parent the parent's span id; null for the root of a trace
 * @param state the trace's {@code tracestate}, empty when there is none
 * @param name the span's name
 * @param kind which side of a hop it is
 * @param start when it started
 * @param end when it ended
 * @param attrs its attributes
 * @param events what happened inside it
 * @param links the spans of other traces it follows from
 * @param status whether it is an error
 * @param message the error's message when the status is {@link Status#ERROR}, cut to 200 bytes
 * @param droppedAttrs how many attributes went over the limit
 * @param droppedEvents how many events went over the limit
 */
public record SpanData(
    TraceId traceId,
    SpanId spanId,
    @Nullable SpanId parent,
    String state,
    String name,
    Kind kind,
    Instant start,
    Instant end,
    List<Attr> attrs,
    List<Event> events,
    List<Link> links,
    Status status,
    String message,
    int droppedAttrs,
    int droppedEvents) {

  /** Copies the lists. */
  public SpanData {
    attrs = List.copyOf(attrs);
    events = List.copyOf(events);
    links = List.copyOf(links);
  }

  /**
   * The attribute with that key.
   *
   * @param key the key
   * @return the attribute, or null when the span has none with that key
   */
  public @Nullable Attr attr(String key) {
    for (Attr a : attrs) {
      if (a.key().equals(key)) {
        return a;
      }
    }
    return null;
  }
}
