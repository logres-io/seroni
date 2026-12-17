package io.logres.seroni.http;

import io.logres.seroni.core.ErrorLog;
import io.logres.seroni.core.ErrorOrigin;
import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.core.ServiceError;
import io.logres.seroni.core.Unavailability;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.Timer;
import io.logres.seroni.pipeline.Middleware;
import io.logres.seroni.validate.ValidationException;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.spi.LoggingEventBuilder;

/** The three middleware the framework installs, outermost first, not removable. */
final class FrameworkMiddleware {

  private static final Logger ACCESS = LoggerFactory.getLogger("io.logres.seroni.http.access");
  private static final Logger LOG = LoggerFactory.getLogger(FrameworkMiddleware.class);

  static final String CORRELATION_HEADER = "X-Correlation-Id";
  static final String NOSNIFF_HEADER = "X-Content-Type-Options";

  private FrameworkMiddleware() {}

  /**
   * Echoes the request's correlation id on every response, and marks every response
   * {@code X-Content-Type-Options: nosniff} (static-assets contract section 6.1).
   */
  static Middleware<Request, Response> correlationId() {
    return (request, next) ->
        next.handle(request)
            .header(CORRELATION_HEADER, request.correlationId().value())
            .header(NOSNIFF_HEADER, "nosniff");
  }

  /**
   * Turns exceptions into the error envelope, and logs a request that failed (http contract,
   * section 5). An expected outcome (a status below 500) is not a failure and is on the access
   * line only. A {@code 5xx} is logged once: here, unless whoever made it already did (the
   * use-case runner logs every {@code INTERNAL}).
   */
  static Middleware<Request, Response> errorMapping(Unavailability unavailability) {
    return (request, next) -> {
      try {
        Response response = next.handle(request);
        ErrorNote note = response.errorNote();
        ServiceError answered = note == null ? null : note.error();
        if (answered != null && response.status() >= 500 && !answered.reported()) {
          ErrorLog.add(failed(LOG.atError(), request), answered)
              .log("request failed (correlation id {})", request.correlationId());
        }
        return response;
      } catch (HttpException e) {
        if (e.status() >= 500) {
          ErrorLog.add(failed(LOG.atError(), request), e)
              .log("request failed (correlation id {})", request.correlationId());
        }
        return e.toResponse();
      } catch (ValidationException e) {
        return HttpErrors.of(e);
      } catch (ClientDisconnectedException e) {
        LOG.debug("client disconnected (correlation id {})", request.correlationId());
        return Response.noContent();
      } catch (Exception e) {
        Unavailability.Result unavailable = unavailability.find(e);
        if (unavailable != null) {
          // a service the request needs is unavailable (resilience contract, section 1.8)
          ErrorLog.add(failed(LOG.atWarn(), request), e)
              .log("service unavailable (correlation id {})", request.correlationId());
          return unavailableResponse(unavailable);
        }
        ErrorLog.add(failed(LOG.atError(), request), e)
            .log("unhandled exception (correlation id {})", request.correlationId());
        return HttpErrors.error(500, "INTERNAL", "internal error");
      }
    };
  }

  /**
   * Starts a line about a request that failed with which request it was: the correlation id, the
   * method and the matched route pattern, never the path, the query or the body.
   */
  private static LoggingEventBuilder failed(LoggingEventBuilder line, Request request) {
    return line.addKeyValue("correlation_id", request.correlationId().value())
        .addKeyValue("method", request.method().name())
        .addKeyValue("route", route(request));
  }

  private static @Nullable String text(@Nullable ErrorOrigin origin) {
    return origin == null ? null : origin.toString();
  }

  private static String route(Request request) {
    String template = request.routePattern();
    return template == null ? "<unmatched>" : template;
  }

  /** 503 UNAVAILABLE with Retry-After in whole seconds, rounded up, at least 1 (1 when unknown). */
  static Response unavailableResponse(Unavailability.Result unavailable) {
    java.time.Duration wait = unavailable.retryAfter();
    long seconds = wait == null || wait.isNegative() || wait.isZero() ? 1 : Math.max(1, (wait.toNanos() + 999_999_999L) / 1_000_000_000L);
    return HttpErrors.error(503, "UNAVAILABLE", "a service this request needs is unavailable")
        .header("Retry-After", Long.toString(seconds));
  }

  /**
   * Logs method, path template, status, duration and correlation id, and records the request
   * metrics with the same labels. Never query or body; the route label is the matched pattern or
   * {@code <unmatched>}, so request paths never become label values. For a request that ended
   * with an error the line also carries {@code error_code} (the envelope's {@code error} value)
   * and, when the error says where it was made, {@code error_origin}.
   */
  static Middleware<Request, Response> accessLog(
      MonotonicClock clock, Metrics metrics, Unavailability unavailability) {
    Counter requests =
        metrics.counter(
            "fw_http_server_requests_total",
            "HTTP requests by method, route pattern and status.",
            "method",
            "route",
            "status");
    Timer durations =
        metrics.timer(
            "fw_http_server_request_duration_seconds",
            "HTTP request duration by method and route pattern.",
            "method",
            "route");
    return (request, next) -> {
      long start = clock.nanos();
      int status = 500;
      @Nullable String errorCode = null;
      @Nullable String errorOrigin = null;
      try {
        Response response = next.handle(request);
        status = response.status();
        ErrorNote note = response.errorNote();
        if (note != null) {
          errorCode = note.code();
          errorOrigin = text(note.origin());
        }
        return response;
      } catch (HttpException e) {
        status = e.status();
        errorCode = e.code();
        errorOrigin = text(e.origin());
        throw e;
      } catch (ClientDisconnectedException e) {
        throw e; // the client abandoned the request: the line names no error
      } catch (Exception e) {
        // the error mapping outside this one answers 503 for an unavailable service, 500 otherwise
        boolean unavailable = unavailability.find(e) != null;
        status = unavailable ? 503 : 500;
        errorCode = unavailable ? "UNAVAILABLE" : "INTERNAL";
        errorOrigin = ErrorLog.fields(e).get(ErrorLog.ORIGIN); // an exception that says where it was made
        throw e;
      } finally {
        String route = route(request);
        long took = clock.nanos() - start;
        String method = request.method().name();
        requests.labels(method, route, Integer.toString(status)).inc();
        durations.labels(method, route).recordNanos(took);
        if (ACCESS.isInfoEnabled()) {
          LoggingEventBuilder line = ACCESS.atInfo();
          if (errorCode != null) {
            line = line.addKeyValue(ErrorLog.CODE, errorCode);
          }
          if (errorOrigin != null) {
            line = line.addKeyValue(ErrorLog.ORIGIN, errorOrigin);
          }
          line.log(
              "{} {} {} {}ms cid={}",
              request.method(),
              route,
              status,
              took / 1_000_000,
              request.correlationId());
        }
      }
    };
  }
}
