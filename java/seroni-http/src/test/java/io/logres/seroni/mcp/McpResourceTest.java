package io.logres.seroni.mcp;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.conformance.Conformance;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.http.ResourceAudience;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

/**
 * The endpoint as a protected resource of its own (contract sections 4.4 and 4.5): the canonical
 * form of {@code mcp.public-url}, the audience the endpoint asks for, the transition, and what the
 * definition sync declares.
 */
class McpResourceTest {

  @TempDir Path dir;

  /** Runs {@code conformance/mcp/resource-uris.json}, shared with Go and checked against the platform. */
  @Test
  void theResourceVectors() {
    JsonNode file = Rig.JSON.readTree(Conformance.read("mcp/resource-uris.json"));
    List<String> wrong = new ArrayList<>();
    int count = 0;
    for (JsonNode c : file.get("cases")) {
      count++;
      String name = c.get("name").asString();
      String uri = c.get("uri").asString();
      JsonNode expect = c.get("expect");
      ResourceUris.Canonical got = ResourceUris.canonical(uri);
      if (expect.path("refused").asBoolean(false)) {
        if (got instanceof ResourceUris.Accepted a) {
          wrong.add(name + ": " + uri + " was accepted as " + a.uri());
        }
      } else if (!(got instanceof ResourceUris.Accepted a && a.uri().equals(expect.get("canonical").asString()))) {
        wrong.add(name + ": " + uri + " gave " + got + ", want " + expect.get("canonical").asString());
      }
    }
    assertThat(count).isGreaterThanOrEqualTo(50);
    assertThat(wrong).isEmpty();
  }

  @Test
  void theEndpointAsksForATokenIssuedForItsResource() {
    String resource = "https://audience.example.com/mcp";
    try (Rig r = Rig.start(dir, new Rig.Options().env("MCP_PUBLIC_URL", "HTTPS://Audience.Example.com:443/mcp"))) {
      Rig.Answer a = r.old("reader", "tools/list", "");
      assertThat(a.status()).as(a.body()).isEqualTo(200);
      assertThat(Things.ASKED.get(resource)).isEqualTo(ResourceAudience.of(resource));

      a = r.old("platform", "tools/list", "");
      assertThat(a.status()).isEqualTo(401);
      assertThat(a.header("WWW-Authenticate"))
          .isEqualTo("Bearer resource_metadata=\"https://audience.example.com/.well-known/oauth-protected-resource/mcp\"");

      Rig.Answer md = r.send("GET", "/.well-known/oauth-protected-resource/mcp", null, "");
      assertThat(md.status()).isEqualTo(200);
      assertThat(md.body()).startsWith("{\"resource\":\"" + resource + "\",\"authorization_servers\":[\"https://platform.example.com\"],");
    }
  }

  @Test
  void theTransitionSettingAcceptsATokenIssuedForThePlatform() {
    String resource = "https://transition.example.com/mcp";
    try (Rig r =
        Rig.start(dir, new Rig.Options().env("MCP_PUBLIC_URL", resource, "MCP_ACCEPT_ISSUER_AUDIENCE", "true"))) {
      Rig.Answer a = r.old("platform", "tools/list", "");
      assertThat(a.status()).as(a.body()).isEqualTo(200);
      assertThat(Things.ASKED.get(resource)).isEqualTo(new ResourceAudience(resource, "mcp.accept-issuer-audience"));
      assertThat(Mcp.ACCEPT_ISSUER_AUDIENCE.key()).isEqualTo("mcp.accept-issuer-audience");
    }
  }

  /** The public URL must be acceptable as a resource: the platform issues tokens for nothing else. */
  @Test
  void thePublicUrlMustBeAResource() {
    Map<String, String> cases =
        Map.of(
            "http://things.example.com/mcp", "must use https (http only on localhost, 127.0.0.1 or [::1])",
            "https://things.example.com/{tool}", "has a character in its path that must be percent-encoded",
            "https://things.example.com/mcp?x", "must carry no user, query or fragment");
    cases.forEach(
        (url, want) -> {
          String problems;
          try (Rig r = Rig.start(dir, new Rig.Options().env("MCP_PUBLIC_URL", url))) {
            throw new AssertionError("started with " + url + ": " + r);
          } catch (StartupException e) {
            problems = e.problems().stream().map(Problem::toString).collect(Collectors.joining("\n"));
          }
          assertThat(problems).as(url).contains("mcp.public-url", want);
        });
    try (Rig r = Rig.start(dir, new Rig.Options().env("MCP_PUBLIC_URL", "http://127.0.0.1:8080/mcp"))) {
      assertThat(r.old("reader", "tools/list", "").status()).isEqualTo(200);
    }
  }

  /** What the flowcatalyst module syncs: the canonical public URL and the name, only while enabled. */
  @Test
  void theProtectedResourceToSync() {
    ApplicationCode things = new ApplicationCode("things");
    try (Rig r = Rig.start(dir, new Rig.Options().env("MCP_PUBLIC_URL", "https://Things.Example.com:443/mcp"))) {
      assertThat(Mcp.protectedResource(r.app.config(), things))
          .isEqualTo(new Mcp.Resource("https://things.example.com/mcp", "things tools"));
    }
    try (Rig r = Rig.start(dir, new Rig.Options().limit(null).env("MCP_ENABLED", "false", "MCP_PUBLIC_URL", ""))) {
      assertThat(Mcp.protectedResource(r.app.config(), things)).isEqualTo(new Mcp.Off());
    }
  }
}
