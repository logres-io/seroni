package io.flowcatalyst.framework.auth;

import java.util.Optional;
import tools.jackson.databind.JsonNode;

/**
 * Translates a verified JWT's raw claim object into a {@link Principal} ({@code
 * docs/contracts/standalone.md} section 3).
 *
 * <p>The default mapper ({@link #flowCatalyst()}) reads FlowCatalyst's claim layout ({@code type},
 * {@code tier}, {@code client_id}, {@code clients}, {@code applications}, {@code roles}). Supply a
 * custom mapper when authenticating against a standalone OIDC provider (Keycloak, Auth0, Microsoft
 * Entra ID, AWS Cognito, Okta).
 */
@FunctionalInterface
public interface ClaimsMapper {

  /**
   * Maps verified claims into a {@link Principal}. Return empty to refuse the token with reason
   * {@code sub}.
   *
   * @param claims the verified JWT claim payload
   * @param withScopes true for bearer access tokens, false for OIDC ID tokens
   * @return the mapped principal, or empty to refuse
   */
  Optional<Principal> map(JsonNode claims, boolean withScopes);

  /** Returns the default FlowCatalyst claim mapper. */
  static ClaimsMapper flowCatalyst() {
    return (claims, withScopes) -> {
      String sub = Jwt.text(claims, "sub");
      if (sub == null || sub.isBlank()) {
        return Optional.empty();
      }
      return Optional.of(Claims.principal(claims, withScopes));
    };
  }
}
