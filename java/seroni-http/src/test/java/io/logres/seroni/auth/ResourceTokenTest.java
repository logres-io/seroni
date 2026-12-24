package io.logres.seroni.auth;

import static io.logres.seroni.auth.AuthApp.RESOURCE;
import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.http.TestResponse;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * A route that is a protected resource of its own (MCP contract section 4.4; the port of {@code
 * go/auth/resource_test.go}): it accepts only a bearer token issued for its resource (RFC 8707,
 * {@code aud} the resource's canonical URI), and that token opens no other route.
 */
class ResourceTokenTest {

  @TempDir Path dir;
  AuthApp t;

  @BeforeEach
  void start() {
    t = AuthApp.start(dir);
  }

  @AfterEach
  void stop() {
    t.close();
  }

  private String token(@org.jspecify.annotations.Nullable Object aud) {
    Map<String, Object> changes = new HashMap<>(Map.of("sub", "prn_AGENT", "scope", "orders:thing:view"));
    if (aud != null) {
      changes.put("aud", aud);
    }
    return "Bearer " + t.provider.accessToken(changes);
  }

  private TestResponse post(String path, String authorization) {
    return t.client.post(path).header("Authorization", authorization).send();
  }

  @Test
  void aResourceRouteAcceptsOnlyTokensIssuedForTheResource() {
    String resource = token(RESOURCE);
    TestResponse r = post("/mcp", resource);
    assertThat(r.status()).as(r.body()).isEqualTo(200);
    assertThat(r.tree().path("principal").asString()).isEqualTo("prn_AGENT");
    assertThat(r.tree().path("source").asString()).isEqualTo("BEARER");

    // the resource's token opens nothing else
    assertThat(t.client.get("/api/me").header("Authorization", resource).send().status()).isEqualTo(401);

    // a token issued for the platform does not open the resource
    assertThat(post("/mcp", token(null)).status()).isEqualTo(401);
    // an array naming the resource does; one naming only the issuer does not
    assertThat(post("/mcp", token(List.of(t.provider.issuer().toString(), RESOURCE))).status()).isEqualTo(200);
    assertThat(post("/mcp", token(List.of(t.provider.issuer().toString()))).status()).isEqualTo(401);
    // a token for another resource, or for the resource spelled otherwise (compared as strings)
    assertThat(post("/mcp", token("https://other.example/mcp")).status()).isEqualTo(401);
    assertThat(post("/mcp", token("https://APP.example/mcp")).status()).isEqualTo(401);
    assertThat(post("/mcp", token(RESOURCE + "/")).status()).isEqualTo(401);

    // a session cookie or another scheme is not a bearer token for the resource
    assertThat(t.client.post("/mcp").send().status()).isEqualTo(401);
    assertThat(post("/mcp", "Basic YTpi").status()).isEqualTo(401);
  }

  @Test
  void theTransitionAcceptsTheIssuerAudienceAndSaysSoOnce() {
    String platform = token(null);
    try (LogCapture log = LogCapture.start()) {
      assertThat(post("/mcp-transition", platform).status()).isEqualTo(200);
      assertThat(post("/mcp-transition", platform).status()).isEqualTo(200);
      assertThat(post("/mcp-transition", token(RESOURCE)).status()).isEqualTo(200);
      assertThat(post("/mcp-transition", token("https://other.example/mcp")).status()).isEqualTo(401);
      String text = log.text();
      String warning = "a token issued for the platform, not for this resource, was accepted because mcp.accept-issuer-audience is true";
      assertThat(text.split(java.util.regex.Pattern.quote(warning), -1)).hasSize(2);
      assertThat(text).contains("resource=" + RESOURCE).doesNotContain(platform.substring(7));
    }
  }

  /**
   * A token requested without scopes carries roles alone. When they are mapped to nothing the log
   * says why the caller is refused, once for each principal.
   */
  @Test
  void rolesThatGiveNoPermissionsAreExplainedOnce() {
    try (LogCapture log = LogCapture.start()) {
      for (Map<String, Object> claims :
          List.<Map<String, Object>>of(
              Map.of("sub", "prn_ROLES", "scope", "", "roles", List.of("other:clerk")),
              Map.of("sub", "prn_ROLES", "scope", "", "roles", List.of("other:clerk")),
              Map.of("sub", "prn_SECOND", "scope", "", "roles", List.of("other:clerk")),
              Map.of("sub", "prn_SCOPED", "scope", "orders:thing:view", "roles", List.of("other:clerk")),
              Map.of("sub", "prn_NEITHER", "scope", "", "roles", List.of()))) {
        String bearer = "Bearer " + t.provider.accessToken(claims);
        assertThat(t.client.get("/api/me").header("Authorization", bearer).send().status()).isEqualTo(200);
      }
      String text = log.text();
      assertThat(text.split("gives no permissions here", -1)).hasSize(3);
      assertThat(text).contains("prn_ROLES", "prn_SECOND", "other:clerk").doesNotContain("prn_SCOPED", "prn_NEITHER");
    }
  }
}
