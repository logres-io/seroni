package io.logres.seroni.trace;

import io.logres.seroni.core.ErrorLog;
import io.logres.seroni.trace.Tracer.Part;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.function.Predicate;
import org.jspecify.annotations.Nullable;

/**
 * One timed piece of work. Its methods are safe for concurrent use and do nothing on a span that
 * records nothing and on an ended span; none of them throws.
 *
 * <p>A span is made by {@link Tracer#root}, by {@link #child} or, for an application's own, by
 * {@link Trace#call}. It becomes the active span of a thread for the length of a body with {@link
 * #call} or {@link #run}. Work the body starts on another thread is outside the trace unless that
 * thread binds the span itself ({@code span.run(...)}), as a goroutine with a fresh context is in
 * Go.
 */
public final class Span {

  /** The span of a thread that has none: it does nothing and has no context. */
  static final Span NOOP = new Span(null, null, false, null, Map.of());

  private static final int MAX_EVENTS = 32;

  private final @Nullable Part part; // null: the span does nothing and has no context
  private final @Nullable Span parent;
  private final boolean root;
  private final @Nullable SpanId id;
  private volatile Map<String, String> logFields;

  // Guarded by part.lock.
  private boolean live; // recording and not ended
  private String name = "";
  private Kind kind = Kind.INTERNAL;
  private @Nullable SpanId parentId;
  private Instant start = Instant.EPOCH;
  private final List<Attr> attrs = new ArrayList<>();
  private @Nullable List<Event> events;
  private @Nullable List<Link> links;
  private Status status = Status.UNSET;
  private String message = "";
  private int droppedAttrs;
  private int droppedEvents;

  Span(
      @Nullable Part part,
      @Nullable Span parent,
      boolean root,
      @Nullable SpanId id,
      Map<String, String> logFields) {
    this.part = part;
    this.parent = parent;
    this.root = root;
    this.id = id;
    this.logFields = logFields;
  }

  /** A span that does nothing but carry log fields: for work outside any trace. */
  static Span fieldsOnly(Map<String, String> fields) {
    return new Span(null, null, false, null, ordered(fields));
  }

  // ---- what the tracer does to a span, under the part's lock ---------------------------------

  void begin(Kind kind, String name, @Nullable SpanId parentId, Instant now, List<Attr> given) {
    this.live = true;
    this.kind = kind;
    this.name = name;
    this.parentId = parentId;
    this.start = now;
    this.droppedAttrs = Attr.addTo(attrs, given);
  }

  void link(Link link) {
    List<Link> list = links;
    if (list == null) {
      list = new ArrayList<>();
      links = list;
    }
    list.add(link);
  }

  boolean isRoot() {
    return root;
  }

  String nameLocked() {
    return name;
  }

  /** Whether {@code ancestor} is above this span. */
  boolean under(Span ancestor) {
    for (Span p = parent; p != null; p = p.parent) {
      if (p == ancestor) {
        return true;
      }
    }
    return false;
  }

  /** Ends the span and returns what it recorded. */
  SpanData finish(Instant now, boolean truncated) {
    Part p = part;
    SpanId own = id;
    if (p == null || own == null) {
      throw new IllegalStateException("a span that does nothing has no data");
    }
    live = false;
    if (root && truncated) {
      Attr.addTo(attrs, List.of(Attr.bool(Attr.TRUNCATED, true)));
    }
    List<Event> e = events;
    List<Link> l = links;
    return new SpanData(
        p.traceId,
        own,
        parentId,
        p.state,
        name,
        kind,
        start,
        now,
        attrs,
        e == null ? List.of() : e,
        l == null ? List.of() : l,
        status,
        message,
        droppedAttrs,
        droppedEvents);
  }

  // ---- the public surface ----------------------------------------------------------------------

  /**
   * The span that does nothing and has no context: what a holder of a span starts with before the
   * framework gives it one.
   *
   * @return the span that does nothing
   */
  public static Span none() {
    return NOOP;
  }

  /**
   * What the span says of itself to the next process: what is written to an outgoing call or an
   * outbox row. Sampled is true when the part is already known to be kept.
   *
   * @return the context, or empty for a span that does nothing
   */
  public Optional<SpanContext> context() {
    Part p = part;
    SpanId own = id;
    if (p == null || own == null) {
      return Optional.empty();
    }
    return Optional.of(new SpanContext(p.traceId, own, p.mark() != KeepReason.NO, p.state));
  }

  /**
   * Starts a span beneath this one, without making it the active span: for a call whose body does
   * not need it bound (an outgoing attempt, a statement, a wait). End it with {@link #end}. On a
   * span that does nothing the child does nothing either.
   *
   * @param kind which side of a hop the child is
   * @param name its name
   * @param attrs attributes set when it starts
   * @return the child
   */
  public Span child(Kind kind, String name, Attr... attrs) {
    return child(kind, name, List.of(attrs));
  }

  /**
   * Starts a span beneath this one; see {@link #child(Kind, String, Attr...)}.
   *
   * @param kind which side of a hop the child is
   * @param name its name
   * @param attrs attributes set when it starts
   * @return the child
   */
  public Span child(Kind kind, String name, List<Attr> attrs) {
    Part p = part;
    if (p == null) {
      return NOOP;
    }
    Span child = new Span(p, this, false, p.tracer.newSpanId(), logFields);
    if (!p.recording) {
      return child;
    }
    Instant now = p.tracer.now();
    p.lock.lock();
    try {
      if (!p.closed) {
        child.begin(kind, name, id, now, attrs);
        p.open.add(child);
      }
    } finally {
      p.lock.unlock();
    }
    return child;
  }

  /**
   * Runs the body with this span as the thread's active span, and its trace id, span id and placed
   * log fields on every line the body logs. The span is not ended. A span that does nothing leaves
   * whatever span is active in place.
   *
   * @param <T> what the body returns
   * @param <X> what the body throws
   * @param body the work
   * @return the body's result
   * @throws X whatever the body throws
   */
  public <T extends @Nullable Object, X extends Throwable> T call(Trace.Work<T, X> body) throws X {
    return Trace.bind(this, body);
  }

  /**
   * {@link #call} for a body that returns nothing.
   *
   * @param <X> what the body throws
   * @param body the work
   * @throws X whatever the body throws
   */
  public <X extends Throwable> void run(Trace.Task<X> body) throws X {
    Trace.<@Nullable Void, X>bind(
        this,
        () -> {
          body.run();
          return null;
        });
  }

  /**
   * Marks the span's part as kept for a reason known while it runs ({@link KeepReason#CAPTURE},
   * {@link KeepReason#ASKED}, {@link KeepReason#CALLER}); its outgoing calls and outbox rows then
   * say so. A weaker reason than the part already has changes nothing, and neither do the reasons
   * known only at the end.
   *
   * @param reason why the part is kept
   */
  public void keep(KeepReason reason) {
    Part p = part;
    if (p == null || reason == KeepReason.SLOW || reason == KeepReason.ERROR) {
      return;
    }
    p.raise(reason);
  }

  /**
   * Keeps the span's part when capturing is switched on for this client ({@link
   * Tracer#captureWhen}). The framework calls it where it places a {@code Context}.
   *
   * @param client the client's id
   */
  public void capture(String client) {
    Part p = part;
    if (p == null) {
      return;
    }
    Predicate<String> on = p.tracer.capture();
    try {
      if (on != null && on.test(client)) {
        p.raise(KeepReason.CAPTURE);
      }
    } catch (RuntimeException e) {
      // a switch that fails keeps nothing; it never fails the work
    }
  }

  /**
   * Renames the span: a request's span is named for its route once the route is known.
   *
   * @param value the new name
   */
  public void name(String value) {
    Part p = recording();
    if (p == null) {
      return;
    }
    p.lock.lock();
    try {
      if (live) {
        name = value;
      }
    } finally {
      p.lock.unlock();
    }
  }

  /**
   * Says the span's part lasts as long as its client listens (a server-sent event stream), so that
   * its length is not slowness: the slow rule does not keep it.
   */
  public void stream() {
    Part p = part;
    if (p != null) {
      p.stream = true;
    }
  }

  /**
   * Sets attributes, replacing a key already set. A span holds at most 32; more are counted and
   * dropped. Never pass a value bound to a statement, a body, a query string, a credential, an
   * e-mail address or a secret (tracing contract, section 6.3).
   *
   * @param given the attributes
   */
  public void set(Attr... given) {
    Part p = recording();
    if (p == null) {
      return;
    }
    p.lock.lock();
    try {
      if (live) {
        droppedAttrs += Attr.addTo(attrs, List.of(given));
      }
    } finally {
      p.lock.unlock();
    }
  }

  /**
   * Records that something happened now. A span holds at most 32 events.
   *
   * @param what the event's name
   * @param given its attributes
   */
  public void event(String what, Attr... given) {
    Part p = recording();
    if (p == null) {
      return;
    }
    Instant now = p.tracer.now();
    p.lock.lock();
    try {
      if (!live) {
        return;
      }
      List<Event> list = events;
      if (list == null) {
        list = new ArrayList<>();
        events = list;
      }
      if (list.size() >= MAX_EVENTS) {
        droppedEvents++;
        return;
      }
      list.add(new Event(what, now, Attr.limitedList(List.of(given))));
    } finally {
      p.lock.unlock();
    }
  }

  /**
   * Marks the span as an error, with a safe scrubbed description (replacing known data-leaking
   * exception messages from SQL, network, URI, filesystem, and JSON parsers) cut to 200 bytes and
   * the class that failed as {@code error.type}, and its part as failed, which keeps it. Only
   * something unexpected is an error: an expected outcome is an attribute.
   *
   * @param failure what went wrong
   */
  public void fail(Throwable failure) {
    failed(safeFailureMessage(failure), failure);
  }

  /**
   * Walks the cause chain and replaces known data-leaking exception messages (SQL parameter values,
   * URLs with query strings, hostnames, filesystem paths, JSON input snippets) with short safe
   * descriptions while preserving {@code error.type}.
   */
  private static String safeFailureMessage(Throwable failure) {
    Throwable t = failure;
    for (int depth = 0; t != null && depth < 20; depth++) {
      String scrubbed = scrubKnownException(t);
      if (scrubbed != null) {
        return scrubbed;
      }
      Throwable next = t.getCause();
      t = next == t ? null : next;
    }
    return ErrorLog.text(failure);
  }

  private static @Nullable String scrubKnownException(Throwable t) {
    String cls = t.getClass().getName();
    // Walk superclass hierarchy for optional library exceptions (Jackson, JDBC/Postgres) without
    // adding compile dependencies to seroni-core.
    for (Class<?> c = t.getClass(); c != null && c != Object.class; c = c.getSuperclass()) {
      String name = c.getName();
      if (name.equals("java.sql.SQLException")) {
        String state = sqlStateOf(t);
        return state != null && !state.isBlank() ? "database error (SQLSTATE " + state + ")" : "database error";
      }
      if (name.equals("tools.jackson.core.JacksonException")
          || name.equals("com.fasterxml.jackson.core.JsonProcessingException")) {
        return "invalid JSON";
      }
    }
    if (t instanceof java.net.URISyntaxException || t instanceof java.net.MalformedURLException) {
      return "invalid URL";
    }
    if (t instanceof java.net.UnknownHostException) {
      return "DNS lookup failed";
    }
    if (t instanceof java.net.SocketTimeoutException) {
      return "network timeout";
    }
    if (t instanceof java.net.ConnectException) {
      return "connection refused";
    }
    if (t instanceof java.net.SocketException) {
      return "network error";
    }
    if (t instanceof java.nio.file.FileSystemException || t instanceof java.io.FileNotFoundException) {
      return "filesystem error";
    }
    if (cls.startsWith("io.vertx.core.http.") && cls.endsWith("Exception")) {
      return "HTTP client error";
    }
    return null;
  }

  private static @Nullable String sqlStateOf(Throwable t) {
    try {
      Object v = t.getClass().getMethod("getSQLState").invoke(t);
      return v instanceof String s ? s : null;
    } catch (ReflectiveOperationException ignored) {
      return null;
    }
  }

  /**
   * {@link #fail} with a message chosen by the caller in place of the failure's own text, for a
   * failure whose text may repeat data a span must not carry (a server's message that quotes a
   * bound value, an address). {@code error.type} is still the class of the failure; null sets
   * none. Every span the framework makes fails this way.
   *
   * @param text the fixed message
   * @param failure what went wrong, or null
   */
  public void failWith(String text, @Nullable Throwable failure) {
    failed(text, failure);
  }

  private void failed(String text, @Nullable Throwable failure) {
    Part p = recording();
    if (p == null) {
      return;
    }
    p.lock.lock();
    try {
      if (!live) {
        return;
      }
      status = Status.ERROR;
      message = Attr.cut(text, Attr.MAX_VALUE);
      if (failure != null) {
        droppedAttrs +=
            Attr.addTo(attrs, List.of(Attr.string(Attr.ERROR_TYPE, ErrorLog.type(failure))));
      }
      p.failed = true;
    } finally {
      p.lock.unlock();
    }
  }

  /**
   * Ends the span, and with it any span still open beneath it (each is logged at WARN once per
   * span name). Ending the root decides the part. A second call does nothing.
   */
  public void end() {
    Part p = recording();
    if (p == null) {
      return;
    }
    Instant now = p.tracer.now();
    List<String> left;
    Decision decision = null;
    List<SpanData> spans = new ArrayList<>();
    p.lock.lock();
    try {
      if (!live) {
        return;
      }
      Duration lasted = Duration.between(start, now);
      left = p.endLocked(this, now);
      if (root) {
        p.closed = true;
        decision = p.takeLocked(p.reasonLocked(lasted, true), spans);
      } else if (p.agedLocked(now)) {
        p.groupStart = now;
        decision = p.takeLocked(p.reasonLocked(Duration.ZERO, false), spans);
      }
    } finally {
      p.lock.unlock();
    }
    p.tracer.deliver(decision, spans, left);
  }

  /**
   * Places log fields beside this span: every line logged while it, or a span started beneath it
   * from now on, is the active span carries them after {@code trace_id} and {@code span_id}. They
   * replace the fields placed before. The framework places a {@code Context}'s fields this way
   * where it makes the {@code Context}.
   *
   * @param fields the fields, in the order they are written
   */
  public void logFields(Map<String, String> fields) {
    if (part == null) {
      return;
    }
    Map<String, String> before = allLogFields();
    logFields = ordered(fields);
    if (Trace.current() == this) {
      LogFields.replace(before, allLogFields());
    }
  }

  /** The fields placed beside this span, without the ids. */
  Map<String, String> placedLogFields() {
    return logFields;
  }

  /** Puts the placed fields back as they were, when this span is the one that carries them. */
  void restoreLogFields(Map<String, String> fields) {
    Map<String, String> before = allLogFields();
    logFields = fields;
    if (Trace.current() == this) {
      LogFields.replace(before, allLogFields());
    }
  }

  /** {@code trace_id}, {@code span_id}, then the placed fields. */
  Map<String, String> allLogFields() {
    Part p = part;
    SpanId own = id;
    Map<String, String> placed = logFields;
    if (p == null || own == null) {
      return placed;
    }
    Map<String, String> out = new LinkedHashMap<>();
    out.put("trace_id", p.traceId.toString());
    out.put("span_id", own.toString());
    for (Map.Entry<String, String> e : placed.entrySet()) {
      out.putIfAbsent(e.getKey(), e.getValue());
    }
    return out;
  }

  boolean doesNothing() {
    return part == null && logFields.isEmpty();
  }

  boolean hasPart() {
    return part != null;
  }

  private @Nullable Part recording() {
    Part p = part;
    return p != null && p.recording ? p : null;
  }

  private static Map<String, String> ordered(Map<String, String> fields) {
    return fields.isEmpty()
        ? Map.of()
        : Collections.unmodifiableMap(new LinkedHashMap<>(fields));
  }
}
