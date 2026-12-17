/**
 * The framework's tracing core (tracing contract, {@code docs/contracts/tracing.md}): trace and
 * span ids, the W3C Trace Context wire format, spans, the rule for which of them are kept, the
 * export queue and the framework's own OTLP exporter. On the JDK and SLF4J only.
 *
 * <p>There is no global tracer. An application has one {@link
 * io.logres.seroni.trace.Tracer}, built by the core module and provided as a service.
 * The active span travels in a {@link java.lang.ScopedValue}: the framework binds it around a
 * request, a use-case run, a handler, a loop run and a client's turn, and {@link
 * io.logres.seroni.trace.Trace#call} starts an application's own span beneath it. With
 * no active span that call runs its body with a span that does nothing, so library code may call
 * it unconditionally.
 *
 * <p>The spans one process makes for one trace under one root are a local part. A part is recorded
 * in memory and decided when its root ends: it is kept when it failed, when it was slow, when its
 * trace id falls inside the share, or when someone asked for it (contract section 7). Kept spans
 * go to the tracer's sink; the rest are dropped.
 */
@NullMarked
package io.logres.seroni.trace;

import org.jspecify.annotations.NullMarked;
