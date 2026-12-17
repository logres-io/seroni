package io.logres.seroni.auth;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.conformance.Conformance;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * The ML-DSA-65 beside RS256 vectors ({@code conformance/auth/mldsa-token.json}, contract sections
 * 5.2 and 5.5): a fixed key set, a fixed now and access tokens, each with the answer it must get.
 * Go runs the same file ({@code TestMLDSATokenVectors}).
 */
class MlDsaTokenConformanceTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();

  @Test
  void everyCaseGivesTheExpectedAnswer() throws Exception {
    JsonNode vector = JSON.readTree(Conformance.read("auth/mldsa-token.json"));
    Map<String, Jwt.Key> keys = new HashMap<>();
    for (JsonNode jwk : vector.path("jwks").path("keys")) {
      Jwt.Key key = Platform.signingKey(jwk);
      assertThat(key).as("key " + jwk.path("kid").asString()).isNotNull();
      keys.put(jwk.path("kid").asString(), key);
    }
    assertThat(keys.values().stream().map(Jwt.Key::alg)).containsExactlyInAnyOrder("RS256", "ML-DSA-65");
    Jwt.KeySource source = kid -> Optional.ofNullable(keys.get(kid));
    String issuer = vector.path("issuer").asString();
    Instant now = Instant.parse(vector.path("now").asString());
    assertThat(vector.path("cases").size()).isGreaterThanOrEqualTo(8);
    for (JsonNode c : vector.path("cases")) {
      String got =
          switch (Jwt.verify(c.path("token").asString(), source)) {
            case Jwt.Checked.Refused r -> r.reason();
            case Jwt.Checked.Ok ok -> Claims.accessToken(ok.claims(), issuer, List.of(issuer), now).orElse("valid");
          };
      assertThat(got).as(c.path("name").asString()).isEqualTo(c.path("expect").asString());
    }
  }
}
