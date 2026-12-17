package io.logres.seroni.auth;

import java.time.Instant;
import org.jspecify.annotations.Nullable;

/**
 * A verified platform access token ({@code token_use=api}).
 *
 * @param principal who it is for, with the token's {@code scope} as {@link Principal#scopes()}
 * @param authorizedParty the OAuth client it was issued to ({@code azp}), or null
 * @param expiresAt its {@code exp}
 * @param resource the resource it was issued for (its {@code aud}, RFC 8707) when it was verified by
 *     {@link PlatformTokens#verifyResource} and names it; null for a token issued for the platform
 */
public record AccessToken(Principal principal, @Nullable String authorizedParty, Instant expiresAt, @Nullable String resource) {

  /**
   * A token issued for the platform.
   *
   * @param principal who it is for
   * @param authorizedParty the OAuth client it was issued to, or null
   * @param expiresAt its {@code exp}
   */
  public AccessToken(Principal principal, @Nullable String authorizedParty, Instant expiresAt) {
    this(principal, authorizedParty, expiresAt, null);
  }

  /**
   * Whether the token carries a permission, by exact name.
   *
   * @param scope the permission
   * @return true when carried
   */
  public boolean hasScope(String scope) {
    return principal.hasScope(scope);
  }

  /**
   * Whether the principal may act for a client.
   *
   * @param client the client's platform id or identifier
   * @return true when allowed
   * @see Principal#mayActFor(String)
   */
  public boolean mayActFor(String client) {
    return principal.mayActFor(client);
  }

  /**
   * Whether the principal may use an application.
   *
   * @param applicationCode the application's code
   * @return true when allowed
   * @see Principal#mayUse(String)
   */
  public boolean mayUse(String applicationCode) {
    return principal.mayUse(applicationCode);
  }
}
