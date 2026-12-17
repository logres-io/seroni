package io.logres.seroni.trace;

import java.time.Instant;
import java.util.List;

/**
 * Something that happened at one instant inside a span.
 *
 * @param name what happened
 * @param time when
 * @param attrs its attributes
 */
public record Event(String name, Instant time, List<Attr> attrs) {

  /** Copies the attributes. */
  public Event {
    attrs = List.copyOf(attrs);
  }
}
