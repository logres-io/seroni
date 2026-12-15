package io.logres.seroni.context;

import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.Trace;
import java.util.ArrayList;
import java.util.List;

/**
 * What the framework does where it makes a {@link Context} for a piece of work (a route's context
 * resolution, a dispatch or scheduled-job handler, each turn of {@link PerClient}): it places the
 * context beside the active span (tracing contract, sections 7 and 9).
 *
 * <p>Placing sets the client, the correlation id, the principal's id and the application on the
 * span, puts the context's {@linkplain Context#logFields() log fields} on every line logged while
 * the span, or one started beneath it afterwards, is active, and keeps the span's part when an
 * operator switched capturing on for the client. The {@code Context} itself stays an explicit
 * value: nothing of it is ever read back from the span.
 *
 * <p>A module that makes a {@code Context} of its own for a piece of work (a consumer of another
 * queue, a command) calls {@link #place} inside the span of that work. Outside a trace it does
 * nothing.
 */
public final class ContextPlacement {

  private ContextPlacement() {}

  /**
   * Places the context beside the active span.
   *
   * @param context the context of the work the span measures
   */
  public static void place(Context context) {
    place(Trace.current(), context);
  }

  /**
   * Places the context beside a span.
   *
   * @param span the span that measures the work
   * @param context the context of that work
   */
  public static void place(Span span, Context context) {
    List<Attr> attrs = new ArrayList<>(4);
    attrs.add(Attr.string("fw.client", context.client().value()));
    attrs.add(Attr.string("fw.correlation_id", context.correlationId().value()));
    PrincipalId principal = context.principal();
    if (principal != null) {
      attrs.add(Attr.string("fw.principal", principal.value()));
    }
    ApplicationCode application = context.application();
    if (application != null) {
      attrs.add(Attr.string("fw.application", application.value()));
    }
    span.set(attrs.toArray(Attr[]::new));
    span.logFields(context.logFields());
    span.capture(context.client().value());
  }
}
