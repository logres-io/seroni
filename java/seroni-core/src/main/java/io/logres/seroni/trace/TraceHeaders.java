package io.logres.seroni.trace;

import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;

/**
 * The W3C Trace Context headers, level 1 (tracing contract, sections 2 and 5): reading a request's
 * context, and the framework's own {@code tracestate} entry {@code fw=t{seconds}}, which says when
 * an outbox row was written.
 */
public final class TraceHeaders {

  /** The header that carries the trace id, the span id and the flags. */
  public static final String TRACEPARENT = "traceparent";

  /** The header that carries the trace's opaque state. */
  public static final String TRACESTATE = "tracestate";

  /**
   * How long after its row was written a delivery still continues the producer's trace. A later
   * one starts a new trace that links back, so a trace does not stay open for days.
   */
  public static final Duration LATE_AFTER = Duration.ofHours(1);

  private static final int STATE_MAX = 512;
  private static final String STATE_KEY = "fw";

  private TraceHeaders() {}

  /**
   * Whether a {@code tracestate} value may be passed on.
   *
   * @param state the value
   * @return true for at most 512 characters of visible ASCII
   */
  public static boolean validState(String state) {
    if (state.length() > STATE_MAX) {
      return false;
    }
    for (int i = 0; i < state.length(); i++) {
      char c = state.charAt(i);
      if (c < 0x20 || c > 0x7e) {
        return false;
      }
    }
    return true;
  }

  /**
   * Reads the trace context of a request's headers. More than one {@code traceparent} header, or
   * an invalid one, is no context. A {@code tracestate} that may not be passed on is dropped.
   *
   * @param traceparent every value of the {@code traceparent} header
   * @param tracestate every value of the {@code tracestate} header, joined with commas
   * @return the caller's context, or empty
   */
  public static Optional<SpanContext> extract(List<String> traceparent, List<String> tracestate) {
    if (traceparent.size() != 1) {
      return Optional.empty();
    }
    Optional<SpanContext> parsed = SpanContext.parse(traceparent.get(0).strip());
    if (parsed.isEmpty()) {
      return parsed;
    }
    String state = String.join(",", tracestate);
    return validState(state) ? Optional.of(parsed.get().withState(state)) : parsed;
  }

  /**
   * Returns the state with the framework's entry saying when an outbox row was written (whole
   * seconds), placed first as the specification asks of the party that changes the state. Entries
   * are dropped from the end when the result would be longer than 512 characters.
   *
   * @param state the trace's state, empty for none
   * @param written when the row was written
   * @return the state to write on the row
   */
  public static String stateWrittenAt(String state, Instant written) {
    List<String> members = new ArrayList<>();
    members.add(STATE_KEY + "=t" + written.getEpochSecond());
    members.addAll(others(state));
    while (String.join(",", members).length() > STATE_MAX) {
      members.remove(members.size() - 1);
    }
    return String.join(",", members);
  }

  /**
   * Returns the state without the framework's entry: what an outgoing call passes on, since the
   * entry speaks of an outbox row and not of a call made now.
   *
   * @param state the trace's state
   * @return the state for an outgoing call
   */
  public static String stateWithoutWrittenAt(String state) {
    if (!state.contains(STATE_KEY + "=")) {
      return state;
    }
    return String.join(",", others(state));
  }

  /**
   * Reads the framework's entry of a state: when the outbox row a delivery comes from was written.
   *
   * @param state the trace's state
   * @return the instant, or empty when the entry is missing or malformed
   */
  public static Optional<Instant> writtenAt(String state) {
    for (String raw : state.split(",", -1)) {
      String member = raw.strip();
      int eq = member.indexOf('=');
      if (eq < 0 || !member.substring(0, eq).equals(STATE_KEY)) {
        continue;
      }
      String value = member.substring(eq + 1);
      if (value.length() < 2 || value.length() > 13 || value.charAt(0) != 't') {
        return Optional.empty();
      }
      for (int i = 1; i < value.length(); i++) {
        if (value.charAt(i) < '0' || value.charAt(i) > '9') {
          return Optional.empty();
        }
      }
      return Optional.of(Instant.ofEpochSecond(Long.parseLong(value.substring(1))));
    }
    return Optional.empty();
  }

  /** The entries of a state that are well formed and not the framework's own. */
  private static List<String> others(String state) {
    List<String> out = new ArrayList<>();
    for (String raw : state.split(",", -1)) {
      String member = raw.strip();
      int eq = member.indexOf('=');
      if (eq < 0 || member.substring(0, eq).equals(STATE_KEY)) {
        continue;
      }
      out.add(member);
    }
    return out;
  }
}
