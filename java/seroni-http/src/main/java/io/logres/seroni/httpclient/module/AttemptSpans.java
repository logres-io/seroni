package io.logres.seroni.httpclient.module;

import io.logres.seroni.httpclient.ClientTracing;
import io.logres.seroni.httpclient.RequestMethod;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.SpanContext;
import io.logres.seroni.trace.Trace;
import io.logres.seroni.trace.TraceHeaders;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;
import org.jspecify.annotations.Nullable;

/**
 * Each attempt of an outgoing call as a {@code CLIENT} span beneath the caller's active span,
 * named {@code {METHOD} {service name}} (tracing contract, sections 3 and 6.1). The attempt
 * carries its own span's {@code traceparent}, so the service's span is its child, and the trace's
 * state without the framework's own entry. Outside a trace it does nothing and sends no header.
 *
 * <p>A failure to get an answer and a {@code 5xx} are errors; an interrupted caller and every
 * other status are outcomes. The span never carries the cause's text, the filled path or the
 * query.
 */
final class AttemptSpans implements ClientTracing {

  static final AttemptSpans INSTANCE = new AttemptSpans();

  private AttemptSpans() {}

  @Override
  public Attempt attempt(
      String service, RequestMethod method, String pathTemplate, String serverAddress, int attempt) {
    Span span =
        Trace.current()
            .child(
                Kind.CLIENT,
                method.name() + " " + service,
                Attr.string("http.request.method", method.name()),
                Attr.string("server.address", serverAddress),
                Attr.string("fw.http.service", service),
                Attr.string("fw.http.path", pathTemplate),
                Attr.integer("fw.http.attempt", attempt));
    if (attempt > 1) {
      span.set(Attr.integer("http.request.resend_count", attempt - 1));
    }
    Optional<SpanContext> context = span.context();
    if (context.isEmpty()) {
      return Attempt.NONE;
    }
    Map<String, String> headers = new LinkedHashMap<>();
    headers.put(TraceHeaders.TRACEPARENT, context.get().traceparent());
    String state = TraceHeaders.stateWithoutWrittenAt(context.get().state());
    if (!state.isEmpty()) {
      headers.put(TraceHeaders.TRACESTATE, state);
    }
    return new Attempt() {
      @Override
      public Map<String, String> headers() {
        return headers;
      }

      @Override
      public void answered(int status) {
        span.set(Attr.integer("http.response.status_code", status));
        if (status >= 500) {
          span.failWith("answered " + status, null);
        }
        span.end();
      }

      @Override
      public void failed(String what, @Nullable Throwable cause) {
        span.failWith(what, cause);
        span.end();
      }

      @Override
      public void abandoned() {
        span.end();
      }
    };
  }
}
