package io.logres.seroni.http;

import io.logres.seroni.context.Context;

/**
 * A {@link ContextResolver} that also resolves the context of a route marked with {@link
 * RouteOptions#forResource(ResourceAudience)} (MCP contract section 4.4). The auth module's
 * resolver is one. Start-up fails when such a route exists and the provided resolver is not one,
 * so a resolver of the application's own never lets every token through to it.
 */
public interface ResourceResolver extends ContextResolver {

  /**
   * Resolves the context from a bearer token issued for the route's resource (its {@code aud}).
   *
   * @param request the request
   * @param audience the route's audience
   * @return the context, never null
   * @throws HttpException with status 401 and code {@code UNAUTHENTICATED} for any other credential
   * @throws Exception any other failure, which becomes a 500
   */
  Context resolveResource(Request request, ResourceAudience audience) throws Exception;
}
