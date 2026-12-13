package io.flowcatalyst.framework.auth;

import static org.assertj.core.api.Assertions.assertThat;

import io.flowcatalyst.framework.context.PrincipalId;
import io.flowcatalyst.framework.context.PrincipalKind;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

class ClaimsMapperTest {

  MutableClock clock;
  TestOidcProvider provider;

  @BeforeEach
  void start() {
    clock = new MutableClock(Instant.parse("2026-12-13T12:00:00Z"));
    provider = TestOidcProvider.start(clock);
  }

  @AfterEach
  void stop() {
    provider.close();
  }

  @Test
  void mapsStandaloneOidcClaimsWithCustomAudienceAndNoTokenUse() {
    Map<String, Object> claims = new HashMap<>();
    claims.put("sub", "kc_user_42");
    claims.put("aud", "https://api.orders.example");
    claims.put("token_use", null);
    claims.put("email", "ada@example.com");
    claims.put("name", "Ada Lovelace");
    claims.put("tid", "tenant-acme");
    claims.put("realm_access", Map.of("roles", List.of("orders-admin", "orders-viewer")));

    String token = provider.accessToken(claims);

    // Default verifier rejects because aud != issuer and token_use != api.
    PlatformTokens defaults =
        PlatformTokens.createAllowingPlainHttp(provider.issuer(), Duration.ofSeconds(5), clock);
    assertThat(defaults.verify(token)).isEqualTo(new TokenResult.Invalid("aud"));

    // Standalone verifier with custom audience, no required token_use, and custom ClaimsMapper.
    ClaimsMapper mapper =
        (node, withScopes) -> {
          String sub = node.path("sub").asString("");
          if (sub.isBlank()) {
            return Optional.empty();
          }
          String tid = node.path("tid").asString("");
          List<String> roles = new ArrayList<>();
          JsonNode rawRoles = node.path("realm_access").path("roles");
          if (rawRoles.isArray()) {
            for (JsonNode r : rawRoles) {
              if (r.isString()) {
                roles.add(r.asString());
              }
            }
          }
          return Optional.of(
              new Principal(
                  new PrincipalId(sub),
                  PrincipalKind.USER,
                  node.path("name").asString(""),
                  node.path("email").asString(""),
                  null,
                  tid,
                  List.of(tid),
                  List.of("*"),
                  roles,
                  Set.of()));
        };

    PlatformTokens standalone =
        defaults
            .withAudience("https://api.orders.example")
            .withRequiredTokenUse(null)
            .withClaimsMapper(mapper);

    TokenResult res = standalone.verify(token);
    assertThat(res).isInstanceOf(TokenResult.Valid.class);
    Principal p = ((TokenResult.Valid) res).token().principal();
    assertThat(p.id().value()).isEqualTo("kc_user_42");
    assertThat(p.homeClient()).isEqualTo("tenant-acme");
    assertThat(p.name()).isEqualTo("Ada Lovelace");
    assertThat(p.email()).isEqualTo("ada@example.com");
    assertThat(p.roles()).containsExactly("orders-admin", "orders-viewer");
  }
}
