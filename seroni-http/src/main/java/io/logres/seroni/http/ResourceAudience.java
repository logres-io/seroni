package io.logres.seroni.http;

import java.util.Objects;

/**
 * The audience a route's bearer tokens must name when the route is a protected resource of its own
 * (RFC 8707 resource indicators; MCP contract section 4.4), such as the MCP endpoint. Mark the
 * route with {@link RouteOptions#forResource(ResourceAudience)}; a {@link ResourceResolver} resolves
 * it.
 *
 * @param resource the resource's canonical URI: a token is accepted when its {@code aud} is this
 *     string or an array containing it
 * @param issuerAllowedBy when not empty, a token whose audience is the platform's issuer (as every
 *     other route requires) is accepted as well, and this names the setting that allows it (the
 *     one-release transition of MCP contract section 4.4); the resolver says so at WARN, once per
 *     process
 */
public record ResourceAudience(String resource, String issuerAllowedBy) {

  /**
   * Checks the values.
   *
   * @throws IllegalArgumentException when the resource is blank
   */
  public ResourceAudience {
    Objects.requireNonNull(resource);
    Objects.requireNonNull(issuerAllowedBy);
    if (resource.isBlank()) {
      throw new IllegalArgumentException("a resource audience needs the resource's URI");
    }
  }

  /**
   * The audience of a resource that accepts only tokens issued for it.
   *
   * @param resource the resource's canonical URI
   * @return the audience
   */
  public static ResourceAudience of(String resource) {
    return new ResourceAudience(resource, "");
  }
}
