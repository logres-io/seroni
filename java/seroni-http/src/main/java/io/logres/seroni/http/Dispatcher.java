package io.logres.seroni.http;

import io.logres.seroni.context.Context;
import io.logres.seroni.context.ContextPlacement;
import io.logres.seroni.context.PrincipalKind;
import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.core.Unavailability;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.pipeline.Middleware;
import io.logres.seroni.pipeline.Pipeline;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.KeepReason;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Origin;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.SpanContext;
import io.logres.seroni.trace.Trace;
import io.logres.seroni.trace.TraceHeaders;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.io.UncheckedIOException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.TreeMap;
import java.util.stream.Collectors;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Runs a request through the full pipeline: correlation id, error mapping, access log, global
 * middleware, routing, context resolution, route middleware, handler. Server adapters call
 * {@link #handle}; so does {@link TestClient}.
 *
 * <p>With {@link RequestTracing} the whole pipeline runs inside the request's {@code SERVER} span
 * (tracing contract, section 6.1), which is the active span of the handling thread.
 */
public final class Dispatcher {

  private static final Logger LOG = LoggerFactory.getLogger(Dispatcher.class);
  private static final String UNMATCHED = "<unmatched>";

  private final Router router;
  private final @Nullable ContextResolver resolver;
  private final @Nullable SpaHandler spa;
  private final List<String> routeLines;
  private final Pipeline<Request, Response> pipeline;
  private final Pipeline<Request, Response> serverOwnPipeline;
  private final Set<String> serverOwn;
  private final DrainSignal drain = new DrainSignal();
  private final RequestTracing tracing;
  private final Map<Operation<?, ?>, Router.Compiled> operations;
  private final Middleware<Request, Response> innerErrorMapping;

  Dispatcher(
      Router router,
      List<Middleware<Request, Response>> global,
      @Nullable ContextResolver resolver,
      MonotonicClock clock,
      Metrics metrics,
      List<String> routeLines,
      @Nullable SpaHandler spa,
      @Nullable CorsPolicy cors,
      @Nullable Unavailability unavailability,
      Set<String> serverOwn,
      RequestTracing tracing,
      Map<Operation<?, ?>, Router.Compiled> operations) {
    this.tracing = tracing;
    IdentityHashMap<Operation<?, ?>, Router.Compiled> bound = new IdentityHashMap<>(operations);
    this.operations = Collections.unmodifiableMap(bound);
    this.router = router;
    this.resolver = resolver;
    this.spa = spa;
    this.routeLines = List.copyOf(routeLines);
    this.serverOwn = Set.copyOf(serverOwn);
    Unavailability detectors = unavailability != null ? unavailability : Unavailability.create();
    List<Middleware<Request, Response>> all = new ArrayList<>();
    all.add(FrameworkMiddleware.correlationId());
    if (cors != null) {
      all.add(Cors.middleware(cors)); // outside the error mapping: errors carry the headers too
    }
    this.innerErrorMapping = FrameworkMiddleware.errorMapping(detectors);
    all.add(innerErrorMapping);
    all.add(FrameworkMiddleware.accessLog(clock, metrics, detectors));
    // the server's own routes (health, metrics) run without the application's global middleware
    this.serverOwnPipeline = Pipeline.of(List.copyOf(all), this::route);
    all.addAll(global);
    this.pipeline = Pipeline.of(all, this::route);
  }

  /**
   * Tells requests that the server is draining. The HTTP server begins it when shutdown starts
   * (before its drain of in-flight requests); {@link Request#drain()} reaches it from a request.
   *
   * @return the signal
   */
  public DrainSignal drain() {
    return drain;
  }

  /**
   * Handles a request. Never throws: every failure becomes a response.
   *
   * @param request the request
   * @return the response; for HEAD requests the body is already dropped
   */
  public Response handle(Request request) {
    if (serverOwn.contains(request.method() + " " + request.path())) {
      request.setSpan(Span.none(), false);
      return piped(request);
    }
    Optional<SpanContext> caller =
        TraceHeaders.extract(
            request.headers(TraceHeaders.TRACEPARENT), request.headers(TraceHeaders.TRACESTATE));
    Span span =
        tracing
            .tracer()
            .root(Kind.SERVER, request.method() + " " + UNMATCHED, origin(caller));
    request.setSpan(span, caller.isPresent() && caller.get().sampled());
    // as the request began: what a keep rule adds later is on the handler's outgoing calls
    String traceparent = span.context().map(SpanContext::traceparent).orElse(null);
    Response response = span.call(() -> piped(request));
    if (traceparent != null) {
      response = response.header(TraceHeaders.TRACEPARENT, traceparent);
    }
    return ending(span, request, response);
  }

  /**
   * A caller's trace is continued, its sampled flag not yet trusted. A delivery long after its
   * outbox row was written starts a new trace that links back (tracing contract, section 5).
   */
  private Origin origin(Optional<SpanContext> caller) {
    if (caller.isEmpty()) {
      return Origin.none();
    }
    SpanContext from = caller.get();
    Optional<Instant> written = TraceHeaders.writtenAt(from.state());
    if (written.isPresent()
        && Duration.between(written.get(), tracing.clock().instant())
                .compareTo(TraceHeaders.LATE_AFTER)
            > 0) {
      return Origin.linkedTo(from, false);
    }
    return Origin.childOf(from, false);
  }

  private Response piped(Request request) {
    Response response;
    try {
      request.setDrain(drain);
      request.setDispatcher(this);
      response =
          (serverOwn.contains(request.method() + " " + request.path()) ? serverOwnPipeline : pipeline)
              .handle(request);
    } catch (Exception | Error e) {
      LOG.error("unhandled failure outside the error mapping (correlation id {})", request.correlationId(), e);
      response =
          HttpErrors.error(500, "INTERNAL", "internal error")
              .header(FrameworkMiddleware.NOSNIFF_HEADER, "nosniff");
    }
    return request.method() == Method.HEAD ? response.withoutBody() : response;
  }

  /**
   * Names the request's span for its route, records how it was answered and ends it. Only a 5xx is
   * an error: a 4xx is an outcome. The message is the status and never an exception's text, which
   * the log line carries beside the trace id.
   *
   * <p>A streamed body is written by the server after this method returns, so its span stays open
   * and bound while the body is written and ends when the writing ends. A stream of server-sent
   * events is long by design and exempt from the slow rule.
   */
  private static Response ending(Span span, Request request, Response response) {
    String method = request.method().name();
    String pattern = request.routePattern();
    String route = pattern == null ? UNMATCHED : pattern;
    int status = response.status();
    span.name(method + " " + route);
    span.set(
        Attr.string("http.request.method", method),
        Attr.string("http.route", route),
        Attr.integer("http.response.status_code", status));
    if (status >= 500) {
      span.failWith("answered " + status, null);
    }
    if (!(response.body() instanceof Response.Body.Stream stream) || span.context().isEmpty()) {
      span.end();
      return response;
    }
    String type = response.contentType();
    if (type != null && type.toLowerCase(java.util.Locale.ROOT).startsWith("text/event-stream")) {
      span.stream();
    }
    StreamBody writer = stream.writer();
    return response.withBody(
        new Response.Body.Stream(
            out -> {
              try {
                span.run(() -> writer.writeTo(out));
              } catch (RuntimeException | Error e) {
                if (!(e instanceof ClientDisconnectedException)) {
                  span.failWith("the stream failed", e);
                }
                throw e;
              } finally {
                span.end();
              }
            }));
  }

  /**
   * One line per route, for the start-up log.
   *
   * @return lines like {@code GET /orders/{id} (orders)}
   */
  public List<String> describeRoutes() {
    return routeLines;
  }

  private Response route(Request request) throws Exception {
    String path = request.path();
    if (!path.startsWith("/")) {
      tooLarge(request);
      throw new HttpException(404, "NOT_FOUND", "no route for this path");
    }
    List<String> segments = new ArrayList<>();
    try {
      for (String raw : path.substring(1).split("/", -1)) {
        segments.add(Percent.decode(raw, false));
      }
    } catch (HttpException e) {
      tooLarge(request); // an oversized body is answered 413 before a malformed path, as before routing
      throw e;
    }
    Router.Match match = router.match(request.method(), segments);
    if (match instanceof Router.Found f) {
      // the matched route's own body limit, if it has one, replaces the server's from here on
      request.bind(
          f.route().pattern().text(), f.params(), f.route().acceptsForms(), f.route().maxBodyBytes(), f.route().openToHeld());
    }
    tooLarge(request);
    switch (match) {
      case Router.NotFound n -> {
        // the SPA is the router's fallback: consulted only when no route has this path
        SpaHandler s = spa;
        if (s == null) {
          throw new HttpException(404, "NOT_FOUND", "no route for this path");
        }
        return s.answer(request, segments);
      }
      case Router.MethodNotAllowed m -> {
        return HttpErrors.error(405, "METHOD_NOT_ALLOWED", "method not allowed for this path")
            .header("Allow", allow(m.allowed()));
      }
      case Router.Options o -> {
        return Response.noContent().header("Allow", allow(o.allowed()));
      }
      case Router.Found f -> {
        if (f.route().requiresContext()) {
          ContextResolver r = resolver;
          if (r == null) {
            throw new IllegalStateException("route requires a context but there is no resolver");
          }
          ResourceAudience audience = f.route().resource();
          Context ctx;
          if (audience == null) {
            ctx = r.resolve(request);
          } else if (r instanceof ResourceResolver rr) {
            ctx = rr.resolveResource(request, audience);
          } else {
            throw new IllegalStateException("a route marked RouteOptions.forResource without a ResourceResolver");
          }
          if (ctx == null) {
            throw new IllegalStateException("the ContextResolver returned null");
          }
          Context placed = ctx.withCorrelationId(request.correlationId());
          request.setContext(placed);
          traced(request, placed);
        }
        return f.route().pipeline().handle(request);
      }
    }
  }

  /**
   * Places the resolved context beside the request's span and applies the two keep rules that need
   * to know the caller: a service account is a verified caller, and a caller holding the
   * permission may ask for its trace to be kept (tracing contract, section 7).
   */
  private void traced(Request request, Context context) {
    Span span = request.span();
    if (context.principalKind() == PrincipalKind.SERVICE) {
      request.trustCaller();
    }
    String keep = tracing.keepPermission();
    if (keep != null
        && "1".equals(request.header(RequestTracing.KEEP_HEADER))
        && context.hasPermission(keep)) {
      span.keep(KeepReason.ASKED);
    }
    ContextPlacement.place(span, context);
  }

  /**
   * Runs a bound operation's route in process for {@code outer} ({@link OperationCalls#call}): the
   * error mapping around the route's middleware and handler, in an {@code INTERNAL} span beneath the
   * active span.
   */
  OperationResult call(Request outer, Operation<?, ?> operation, OperationCall call) {
    Router.Compiled route = operations.get(operation);
    if (route == null) {
      throw new IllegalStateException("the operation " + operation.label() + " is not bound in this server");
    }
    Context context = outer.contextOrNull();
    if (route.requiresContext() && context == null) {
      throw new IllegalStateException(
          "operation " + operation.label() + " requires a context and the calling route has none");
    }
    String pattern = route.pattern().text();
    Map<String, String> params = new LinkedHashMap<>();
    StringBuilder path = new StringBuilder();
    for (int i = 0; i < route.pattern().segments().size(); i++) {
      path.append('/');
      if (!route.pattern().isParam(i)) {
        path.append(route.pattern().segments().get(i));
        continue;
      }
      String name = route.pattern().paramNames().get(params.size());
      String value = call.path().get(name);
      if (value == null) {
        throw new IllegalArgumentException("the call gives no value for the path parameter '" + name + "'");
      }
      params.put(name, value);
      path.append(URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20"));
    }
    Map<String, List<String>> headers = new LinkedHashMap<>();
    for (String name : List.of("authorization", "user-agent", "x-forwarded-for")) {
      List<String> values = outer.headers(name);
      if (!values.isEmpty()) {
        headers.put(name, values);
      }
    }
    headers.put("x-correlation-id", List.of(outer.correlationId().value()));
    byte[] body = call.body();
    if (body.length > 0) {
      headers.put("content-type", List.of("application/json"));
    }
    RawRequest raw =
        new RawRequest(
            operation.method(),
            path.toString(),
            query(call.query()),
            headers,
            new ByteArrayInputStream(body),
            body.length,
            outer.serverMaxBodyBytes(),
            outer.protocol(),
            outer.remoteAddress());
    Request inner = Request.of(raw);
    inner.bind(pattern, params, route.acceptsForms(), route.maxBodyBytes());
    inner.setDrain(drain);
    inner.setDispatcher(this);
    inner.copyAttributesFrom(outer);
    if (route.requiresContext() && context != null) {
      inner.setContext(context);
    }
    Pipeline<Request, Response> run =
        Pipeline.of(
            List.of(innerErrorMapping),
            r -> {
              tooLarge(r);
              return route.pipeline().handle(r);
            });
    return Trace.call(
        Kind.INTERNAL,
        "call " + operation.method() + " " + pattern,
        List.of(Attr.string("http.route", pattern)),
        span -> {
          inner.setSpan(span, false);
          Response response;
          try {
            response = run.handle(inner);
          } catch (Exception e) {
            // the error mapping answers every exception; this is not reached
            throw new IllegalStateException("the error mapping let a failure through", e);
          }
          int status = response.status();
          span.set(Attr.integer("http.response.status_code", status));
          if (status >= 500) {
            span.failWith("answered " + status, null);
          }
          Kept kept = new Kept(call.maxResponseBytes());
          try {
            response.writeBody(kept);
          } catch (IOException e) {
            throw new UncheckedIOException("the response of " + operation.label() + " could not be read", e);
          }
          return new OperationResult(status, response.headers(), kept.over ? new byte[0] : kept.bytes(), kept.over);
        });
  }

  /** The query of an in-process call, its names in order, form-encoded; null when it has none. */
  private static @Nullable String query(Map<String, List<String>> query) {
    StringBuilder sb = new StringBuilder();
    for (Map.Entry<String, List<String>> e : new TreeMap<>(query).entrySet()) {
      for (String v : e.getValue()) {
        if (!sb.isEmpty()) {
          sb.append('&');
        }
        sb.append(URLEncoder.encode(e.getKey(), StandardCharsets.UTF_8))
            .append('=')
            .append(URLEncoder.encode(v, StandardCharsets.UTF_8));
      }
    }
    return sb.isEmpty() ? null : sb.toString();
  }

  /** Keeps a response body in memory up to a limit; past it, keeps nothing and says so. */
  private static final class Kept extends OutputStream {
    private final long limit;
    private ByteArrayOutputStream buf = new ByteArrayOutputStream();
    boolean over;

    Kept(long limit) {
      this.limit = limit;
    }

    @Override
    public void write(int b) {
      write(new byte[] {(byte) b}, 0, 1);
    }

    @Override
    public void write(byte[] b, int off, int len) {
      if (over || (long) buf.size() + len > limit) {
        over = true;
        buf = new ByteArrayOutputStream();
        return;
      }
      buf.write(b, off, len);
    }

    byte[] bytes() {
      return buf.toByteArray();
    }
  }

  private static void tooLarge(Request request) {
    if (request.declaredBodyTooLarge()) {
      throw new HttpException(413, "PAYLOAD_TOO_LARGE", "request body is too large");
    }
  }

  private static String allow(java.util.Set<Method> methods) {
    return methods.stream().map(Method::name).sorted().collect(Collectors.joining(", "));
  }
}
