package io.logres.seroni.trace;

import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.jspecify.annotations.Nullable;

/**
 * The active span of the current thread, and an application's own spans beneath it (tracing
 * contract, sections 4 and 6.2).
 *
 * <pre>{@code
 * Money price = Trace.call("price order", span -> {
 *   span.set(Attr.string("orders.channel", channel));
 *   return pricing.price(order);
 * });
 * }</pre>
 *
 * <p>The active span travels in a {@link ScopedValue}, never in a thread-local, and it is
 * plumbing: no rule, permission or tenant decision is ever read from it, and the request's {@code
 * Context} stays an explicit value. The framework binds a span around a request, a use-case run,
 * a dispatch or scheduled-job handler, a loop run and each client's turn. Work started on another
 * thread is outside the trace, as a goroutine with a fresh context is in Go, unless that thread
 * binds the span itself:
 *
 * <pre>{@code
 * Span span = Trace.current();
 * executor.submit(() -> span.run(() -> export(batch)));
 * }</pre>
 *
 * <p>While a span is bound its {@code trace_id} and {@code span_id}, and the fields placed beside
 * it ({@link Span#logFields}), are in SLF4J's {@code MDC} of the binding thread, so every line
 * logged there carries them; they are put back as they were when the body ends. The {@code MDC}
 * is only written, for log decoration: nothing is read back from it.
 */
public final class Trace {

  private static final ScopedValue<Span> ACTIVE = ScopedValue.newInstance();

  private Trace() {}

  /**
   * A body that returns a value.
   *
   * @param <T> what it returns
   * @param <X> what it throws
   */
  @FunctionalInterface
  public interface Work<T extends @Nullable Object, X extends Throwable> {

    /**
     * Does the work.
     *
     * @return the result
     * @throws X any failure
     */
    T call() throws X;
  }

  /**
   * A body that returns nothing.
   *
   * @param <X> what it throws
   */
  @FunctionalInterface
  public interface Task<X extends Throwable> {

    /**
     * Does the work.
     *
     * @throws X any failure
     */
    void run() throws X;
  }

  /**
   * A body that is given its span and returns a value.
   *
   * @param <T> what it returns
   * @param <X> what it throws
   */
  @FunctionalInterface
  public interface SpanWork<T extends @Nullable Object, X extends Throwable> {

    /**
     * Does the work.
     *
     * @param span the span made for the body; one that does nothing outside a trace
     * @return the result
     * @throws X any failure
     */
    T call(Span span) throws X;
  }

  /**
   * A body that is given its span and returns nothing.
   *
   * @param <X> what it throws
   */
  @FunctionalInterface
  public interface SpanTask<X extends Throwable> {

    /**
     * Does the work.
     *
     * @param span the span made for the body; one that does nothing outside a trace
     * @throws X any failure
     */
    void run(Span span) throws X;
  }

  /**
   * The active span of the current thread.
   *
   * @return the span, or one that does nothing when the thread has none
   */
  public static Span current() {
    return ACTIVE.isBound() ? ACTIVE.get() : Span.NOOP;
  }

  /**
   * The context of the active span: what is written to an outgoing call or an outbox row.
   *
   * @return the context, or empty when the thread has no span
   */
  public static Optional<SpanContext> context() {
    return current().context();
  }

  /**
   * Runs the body in an {@code INTERNAL} span beneath the active span, bound as the active span
   * for the body and ended when the body returns or throws. With no active span the body runs
   * with a span that does nothing; the call never fails for a reason of its own, so library code
   * may call it unconditionally.
   *
   * <p>An exception the body throws is not recorded: it may be an expected outcome. Call {@link
   * Span#fail} for something unexpected.
   *
   * @param <T> what the body returns
   * @param <X> what the body throws
   * @param name the span's name: a fixed text, never a value from a request
   * @param body the work
   * @return the body's result
   * @throws X whatever the body throws
   */
  public static <T extends @Nullable Object, X extends Throwable> T call(
      String name, SpanWork<T, X> body) throws X {
    return call(Kind.INTERNAL, name, List.of(), body);
  }

  /**
   * {@link #call(String, SpanWork)} for a span of another kind, with attributes set when it
   * starts: the framework's own {@code CLIENT} and {@code CONSUMER} spans.
   *
   * @param <T> what the body returns
   * @param <X> what the body throws
   * @param kind which side of a hop the span is
   * @param name the span's name
   * @param attrs attributes set when it starts
   * @param body the work
   * @return the body's result
   * @throws X whatever the body throws
   */
  public static <T extends @Nullable Object, X extends Throwable> T call(
      Kind kind, String name, List<Attr> attrs, SpanWork<T, X> body) throws X {
    Span span = current().child(kind, name, attrs);
    try {
      return bind(span, () -> body.call(span));
    } finally {
      span.end();
    }
  }

  /**
   * {@link #call(String, SpanWork)} for a body that returns nothing.
   *
   * @param <X> what the body throws
   * @param name the span's name
   * @param body the work
   * @throws X whatever the body throws
   */
  public static <X extends Throwable> void run(String name, SpanTask<X> body) throws X {
    Trace.<@Nullable Void, X>call(
        Kind.INTERNAL,
        name,
        List.of(),
        span -> {
          body.run(span);
          return null;
        });
  }

  /**
   * Runs the body with these log fields placed: beside the active span when there is one (they
   * replace the fields placed before and are put back when the body ends), otherwise on their own,
   * so that work outside any trace still says whom it is for.
   *
   * @param <T> what the body returns
   * @param <X> what the body throws
   * @param fields the fields, in the order they are written
   * @param body the work
   * @return the body's result
   * @throws X whatever the body throws
   */
  public static <T extends @Nullable Object, X extends Throwable> T withLogFields(
      Map<String, String> fields, Work<T, X> body) throws X {
    Span active = current();
    if (!active.hasPart()) {
      return bind(Span.fieldsOnly(fields), body);
    }
    Map<String, String> before = active.placedLogFields();
    active.logFields(fields);
    try {
      return body.call();
    } finally {
      active.restoreLogFields(before);
    }
  }

  /**
   * The fields a line logged now carries without its call site adding them: {@code trace_id} and
   * {@code span_id} of the active span, then the fields placed beside it.
   *
   * @return the fields in order; empty when the thread has no span and no placed fields
   */
  public static Map<String, String> logFields() {
    return current().allLogFields();
  }

  /** Binds the span as the active span for the body, and its fields to the thread's log lines. */
  static <T extends @Nullable Object, X extends Throwable> T bind(Span span, Work<T, X> body)
      throws X {
    if (span.doesNothing()) {
      return body.call();
    }
    Map<String, String> outer = current().allLogFields();
    LogFields.replace(outer, span.allLogFields());
    try {
      return ScopedValue.where(ACTIVE, span).call(body::call);
    } finally {
      // the span's fields may have been placed while it was bound
      LogFields.replace(span.allLogFields(), current().allLogFields());
    }
  }
}
