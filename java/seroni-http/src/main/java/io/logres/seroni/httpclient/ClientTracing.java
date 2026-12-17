package io.logres.seroni.httpclient;

import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * Makes a span of every attempt and gives the attempt the trace headers it carries. This library
 * knows no tracing of its own: the framework adapter passes an implementation over the
 * application's tracer, so that each attempt is a {@code CLIENT} span whose {@code traceparent}
 * the request carries and a retried request is several sibling spans (tracing contract, sections
 * 3 and 6.1). The default, {@link #NONE}, does nothing and adds no header.
 */
@FunctionalInterface
public interface ClientTracing {

  /** No tracing: nothing is recorded and no header is added. */
  ClientTracing NONE = (service, method, pathTemplate, serverAddress, attempt) -> Attempt.NONE;

  /**
   * An attempt is about to be sent.
   *
   * @param service the service's name
   * @param method the request method
   * @param pathTemplate the path template, never the filled path
   * @param serverAddress the host, with the port when the base URL names one
   * @param attempt 1 for the first attempt
   * @return the attempt, told how it ended exactly once
   */
  Attempt attempt(
      String service, RequestMethod method, String pathTemplate, String serverAddress, int attempt);

  /** One attempt between its start and its end. */
  interface Attempt {

    /** An attempt nobody watches. */
    Attempt NONE =
        new Attempt() {
          @Override
          public Map<String, String> headers() {
            return Map.of();
          }

          @Override
          public void answered(int status) {}

          @Override
          public void failed(String what, @Nullable Throwable cause) {}

          @Override
          public void abandoned() {}
        };

    /**
     * The headers the attempt carries: {@code traceparent}, and {@code tracestate} when the trace
     * has one. They replace a header of the same name the caller set.
     *
     * @return the headers, empty outside a trace
     */
    Map<String, String> headers();

    /**
     * The service answered.
     *
     * @param status the status
     */
    void answered(int status);

    /**
     * No answer was received.
     *
     * @param what the failure's kind in fixed words (could not connect, timed out), never the
     *     cause's text, which may hold an address
     * @param cause what failed, or null
     */
    void failed(String what, @Nullable Throwable cause);

    /** The caller was interrupted while it waited: an outcome, not a failure of the service. */
    void abandoned();
  }
}
