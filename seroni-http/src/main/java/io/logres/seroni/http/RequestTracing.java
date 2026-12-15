package io.logres.seroni.http;

import io.logres.seroni.trace.Tracer;
import java.time.InstantSource;
import org.jspecify.annotations.Nullable;

/**
 * Makes every request a {@code SERVER} span of the application's tracer (tracing contract,
 * sections 3, 5, 6 and 7). The caller's {@code traceparent} is read and continued, the span's own
 * is written on every response, and the span is bound while the request is handled, so the access
 * line, the handler's log lines and the spans beneath (a use case, a statement, an outgoing call)
 * belong to it.
 *
 * <p>The HTTP server module builds this from the application's {@link Tracer}; a test that
 * compiles routes itself passes one to {@link Routes#compile(ContextResolver,
 * io.logres.seroni.core.MonotonicClock, io.logres.seroni.metrics.Metrics,
 * RequestTracing)}.
 *
 * @param tracer the application's tracer
 * @param clock the clock the late-delivery rule reads: a request whose {@code tracestate} says
 *     its outbox row was written more than an hour ago starts a new trace that links back
 * @param keepPermission the permission a caller needs for {@code X-Trace-Keep: 1} to keep its
 *     request's trace, {@code {application}:admin:tracing:capture}; null when the application
 *     has no name, and the header is then ignored
 */
public record RequestTracing(Tracer tracer, InstantSource clock, @Nullable String keepPermission) {

  /** The request header with which a caller that may asks for its trace to be kept. */
  public static final String KEEP_HEADER = "X-Trace-Keep";

  /** Requests are served without spans and without a {@code traceparent} on the response. */
  static RequestTracing none() {
    return new RequestTracing(Tracer.none(), InstantSource.system(), null);
  }

  /**
   * Request tracing for an application.
   *
   * @param tracer the application's tracer
   * @param clock the application's clock
   * @param application the application's name, or null when it has none
   * @return the request tracing, whose keep permission is {@code
   *     {application}:admin:tracing:capture}
   */
  public static RequestTracing of(Tracer tracer, InstantSource clock, @Nullable String application) {
    return new RequestTracing(
        tracer, clock, application == null ? null : application + ":admin:tracing:capture");
  }
}
