package io.logres.seroni.auth;

import io.logres.seroni.context.Context;

/**
 * Decides, right after a request's {@link Context} is resolved, whether the application serves the
 * Context's client: the client lifecycle's gate (tenant-lifecycle contract section 8). Returning
 * lets the request through; throwing refuses it before any handler, and an {@link
 * io.logres.seroni.http.HttpException} (a 403 or a 503 with its envelope) is answered as
 * it says. It is not called for the platform client.
 *
 * <p>The auth module does not depend on the lifecycle module: this is the seam it fills, with
 * {@code app.get(AuthContextResolver.class).gateClients(registry::check)}.
 */
@FunctionalInterface
public interface ClientGate {

  /**
   * Refuses the request by throwing, or lets it through by returning.
   *
   * @param cx the resolved Context
   * @param openToHeld whether the route was declared with {@link
   *     io.logres.seroni.http.RouteOptions#openToHeldClients()}
   * @throws Exception the refusal
   */
  void check(Context cx, boolean openToHeld) throws Exception;
}
