package io.logres.seroni.http;

/**
 * Runs a typed operation's route in process, for an adapter that serves typed operations over
 * another protocol (the MCP adapter, MCP contract section 6). An application's handler does not
 * call another operation this way: it calls the use case.
 */
public final class OperationCalls {

  private OperationCalls() {}

  /**
   * Runs the operation's compiled route as it runs for an HTTP request: its route middleware, the
   * permission check, the parameters, the body, the handler. A failure is answered and logged by
   * the framework's error mapping, so the result always has a status and, for a failure, the error
   * envelope. It runs with the {@code Context}, the correlation id, the attributes and the trace of
   * {@code request}, the request the adapter is serving, and with its {@code Authorization}, {@code
   * User-Agent} and {@code X-Forwarded-For} headers, as one {@code INTERNAL} span {@code call
   * {METHOD} {pattern}} beneath the active span. Global middleware, CORS and the access log are not
   * run again.
   *
   * @param request the request the adapter is serving; on a route that requires a context when the
   *     operation does
   * @param operation the operation, bound in the server that serves {@code request}
   * @param call the path values, the query, the body and the response limit
   * @return how the operation answered
   * @throws IllegalStateException when the operation has no route in this server, or needs a
   *     context the calling route has not resolved
   * @throws IllegalArgumentException when the call gives no value for a path parameter
   */
  public static OperationResult call(Request request, Operation<?, ?> operation, OperationCall call) {
    Dispatcher d = request.dispatcher();
    if (d == null) {
      throw new IllegalStateException(
          "the operation " + operation.label() + " is not bound in this server: the request is not served by a dispatcher");
    }
    return d.call(request, operation, call);
  }
}
