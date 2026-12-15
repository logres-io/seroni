package io.logres.seroni.http;

/**
 * The running HTTP server (implemented by {@code seroni-http-vertx}). Modules that need
 * lifecycle hooks (such as {@code PushModule} ending SSE streams on drain) depend on this interface
 * rather than a specific server backend.
 */
public interface HttpServer {

  /**
   * The port the server is bound to; useful when {@code http.port} is {@code 0}.
   *
   * @return the bound port
   * @throws IllegalStateException when the server is not running
   */
  int port();

  /**
   * Whether shutdown has begun. New requests get 503 and {@code /health/ready} reports down.
   *
   * @return true once shutdown has started
   */
  boolean isDraining();

  /**
   * Adds an action that runs when shutdown begins, <em>before</em> the drain: after new requests
   * start getting {@code 503} and readiness reports down, and before the server waits for the
   * requests in flight.
   *
   * @param action what to run
   */
  void beforeDrain(Runnable action);
}
