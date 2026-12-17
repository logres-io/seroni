package io.logres.seroni.auth;

import static org.assertj.core.api.Assertions.assertThat;

import com.networknt.schema.SchemaLocation;
import com.networknt.schema.SchemaRegistry;
import com.networknt.schema.SpecificationVersion;
import io.logres.seroni.conformance.Conformance;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.http.Json;
import io.logres.seroni.http.Method;
import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.http.openapi.OpenApi;
import io.logres.seroni.http.openapi.OpenApiDocument;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

/**
 * {@code GET /auth/session} and {@code POST /auth/logout} as typed operations (sessions contract
 * section 4.5): the fixed components in {@code conformance/openapi/auth.json}, the security schemes
 * this module contributes, the {@code endSessionUrl} omission (section 4.4), and the real answers
 * validating against the emitted schemas.
 */
class AuthOpenApiTest {

  @TempDir Path dir;

  AuthApp t;

  @AfterEach
  void close() {
    if (t != null) {
      t.close();
    }
  }

  /** The document of an application with only auth declared: no configuration is read. */
  static String document(boolean bearer, boolean fieldWorkers) {
    App app = App.create("flowcatalyst-auth", AppOptions.builder().environment(Map.of()).build());
    OpenApi.info(app.module("app"), "flowcatalyst-auth", "1");
    Auth.declare(app, bearer, fieldWorkers);
    return switch (OpenApi.document(app.declarations())) {
      case OpenApiDocument.Written w -> w.json();
      case OpenApiDocument.Refused r -> throw new AssertionError(String.join("\n", r.problems()));
    };
  }

  @Test
  void theTwoOperationsAndTheirFixedComponentsAreTheConformanceVector() {
    String json = document(true, false);
    Conformance.check("openapi/auth.json", json);

    JsonNode doc = Json.mapper().readTree(json);
    assertThat(doc.get("paths").propertyNames()).containsExactly("/auth/logout", "/auth/session");
    assertThat(doc.path("components").path("schemas").propertyNames())
        .containsExactly("AuthCsrf", "AuthLogout", "AuthPrincipal", "AuthSession", "AuthSessionAnonymous", "AuthSessionAuthenticated", "Error");
    JsonNode session = doc.path("paths").path("/auth/session").path("get");
    assertThat(session.get("operationId").asString()).isEqualTo("getAuthSession");
    assertThat(session.get("responses").propertyNames()).containsExactly("200", "default");
    assertThat(session.has("security")).isFalse();
    JsonNode logout = doc.path("paths").path("/auth/logout").path("post");
    assertThat(logout.get("operationId").asString()).isEqualTo("logout");
    assertThat(logout.get("responses").propertyNames()).containsExactly("200", "403", "415", "default");
    assertThat(logout.has("security")).isFalse();
    assertThat(doc.path("components").path("schemas").path("AuthSession").toString())
        .isEqualTo("{\"oneOf\":[{\"$ref\":\"#/components/schemas/AuthSessionAuthenticated\"},{\"$ref\":\"#/components/schemas/AuthSessionAnonymous\"}]}");
    assertThat(doc.path("components").path("schemas").path("AuthSessionAuthenticated").path("properties").propertyNames())
        .containsExactly(
            "authenticated", "principal", "tier", "client", "clients", "applications", "roles", "permissions", "authTime",
            "expiresAt", "idleExpiresAt", "csrf");
    assertThat(doc.path("components").path("schemas").path("AuthSessionAuthenticated").path("properties").path("authenticated").toString())
        .isEqualTo("{\"type\":\"boolean\",\"const\":true}");
    assertThat(doc.path("components").path("schemas").path("AuthSessionAnonymous").path("properties").path("authenticated").toString())
        .isEqualTo("{\"type\":\"boolean\",\"const\":false}");
    assertThat(doc.path("components").path("schemas").path("AuthLogout").toString())
        .isEqualTo(
            "{\"type\":\"object\",\"properties\":{\"loggedOut\":{\"type\":\"boolean\",\"const\":true},"
                + "\"endSessionUrl\":{\"type\":\"string\"}},\"required\":[\"loggedOut\"],\"additionalProperties\":false}");
    assertThat(doc.path("components").path("securitySchemes").toString())
        .isEqualTo(
            "{\"session\":{\"type\":\"apiKey\",\"in\":\"cookie\",\"name\":\"__Host-fw_session\"},"
                + "\"bearer\":{\"type\":\"http\",\"scheme\":\"bearer\",\"bearerFormat\":\"JWT\"}}");
  }

  record Pong(boolean ok) {}

  static final Operation<NoBody, Pong> PING = Operation.get("/api/ping", Pong.class).id("ping").requiresContext().build();

  static JsonNode pingDocument(boolean bearer, boolean fieldWorkers) {
    App app = App.create("flowcatalyst-auth", AppOptions.builder().environment(Map.of()).build());
    OpenApi.info(app.module("app"), "flowcatalyst-auth", "1");
    OpenApi.declare(app.module("ping"), PING);
    Auth.declare(app, bearer, fieldWorkers);
    return switch (OpenApi.document(app.declarations())) {
      case OpenApiDocument.Written w -> Json.mapper().readTree(w.json());
      case OpenApiDocument.Refused r -> throw new AssertionError(String.join("\n", r.problems()));
    };
  }

  @Test
  void withFieldWorkersTheDpopSchemeIsContributedAndOperationsListItLast() {
    JsonNode doc = pingDocument(true, true);

    assertThat(doc.path("components").path("securitySchemes").path("dpop").toString())
        .isEqualTo(
            "{\"type\":\"http\",\"scheme\":\"DPoP\",\"bearerFormat\":\"fc-field+jwt\","
                + "\"description\":\"A FlowCatalyst field access token as `Authorization: DPoP <token>`, with a `DPoP` proof header"
                + " (RFC 9449, ES256). The application answers `401` with a `DPoP-Nonce` header when the proof needs its nonce.\"}");
    assertThat(doc.path("components").path("securitySchemes").propertyNames()).containsExactly("session", "bearer", "dpop");
    assertThat(doc.path("paths").path("/api/ping").path("get").path("security").toString())
        .isEqualTo("[{\"session\":[]},{\"bearer\":[]},{\"dpop\":[]}]");
  }

  @Test
  void withoutFieldWorkersThereIsNoDpopScheme() {
    JsonNode doc = pingDocument(true, false);

    assertThat(doc.path("components").path("securitySchemes").propertyNames()).containsExactly("session", "bearer");
    assertThat(doc.path("paths").path("/api/ping").path("get").path("security").toString())
        .isEqualTo("[{\"session\":[]},{\"bearer\":[]}]");
  }

  @Test
  void withoutBearerTokensOnlyTheSessionSchemeIsContributed() {
    JsonNode doc = Json.mapper().readTree(document(false, false));

    assertThat(doc.path("components").path("securitySchemes").propertyNames()).containsExactly("session");
  }

  // ---- endSessionUrl (section 4.4, amended) --------------------------------------------------------

  private TestResponse logout() {
    return t.browser().send(t.client.request(Method.POST, "/auth/logout"), null);
  }

  @Test
  void endSessionUrlIsOmittedWhenDiscoveryHasNone() {
    t = AuthApp.start(dir);
    Map<String, Object> changes = new HashMap<>();
    changes.put("end_session_endpoint", null);
    t.provider.discoveryChanges(changes);

    TestResponse r = logout();

    assertThat(r.status()).isEqualTo(200);
    assertThat(r.body()).isEqualTo("{\"loggedOut\":true}");
  }

  @Test
  void endSessionUrlIsOmittedWhenThePlatformCannotBeRead() {
    t = AuthApp.start(dir);
    t.provider.down(true);

    assertThat(logout().body()).isEqualTo("{\"loggedOut\":true}");
  }

  // ---- the real answers against the emitted schemas -----------------------------------------------

  static void assertValid(String component, String body) {
    String doc = document(true, false);
    var schema =
        SchemaRegistry.withDefaultDialect(SpecificationVersion.DRAFT_2020_12, b -> b.schemas(Map.of("https://auth.test/openapi.json", doc)))
            .getSchema(SchemaLocation.of("https://auth.test/openapi.json#/components/schemas/" + component));
    assertThat(schema.validate(Json.mapper().readTree(body), c -> c.executionConfig(x -> x.formatAssertionsEnabled(true))))
        .as(component + ": " + body)
        .isEmpty();
  }

  @Test
  void whatTheEndpointsAnswerValidatesAgainstTheDocument() {
    t = AuthApp.start(dir);
    Browser anonymous = t.browser();
    assertValid("AuthSession", anonymous.get("/auth/session").body());
    assertValid("AuthLogout", logout().body());

    t.provider.signInAs(Map.of("roles", List.of("orders:clerk")));
    Browser b = t.browser();
    b.signIn("/");
    String session = b.get("/auth/session").body();
    assertThat(session).contains("\"authenticated\":true");
    assertValid("AuthSession", session);
    assertValid("AuthSessionAuthenticated", session);
  }

  @Test
  void anUnknownTierIsLeftOutRatherThanBreakingTheDocument() {
    t = AuthApp.start(dir);
    t.provider.signInAs(Map.of("tier", "GALACTIC"));
    Browser b = t.browser();
    b.signIn("/");

    String session = b.get("/auth/session").body();
    assertThat(session).contains("\"authenticated\":true").doesNotContain("tier");
    assertValid("AuthSession", session);
  }
}
