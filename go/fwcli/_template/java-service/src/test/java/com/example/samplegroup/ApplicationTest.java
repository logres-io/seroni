package com.example.samplegroup;

import static org.assertj.core.api.Assertions.assertThat;

import com.example.samplegroup.SampleItemEvents.SampleItemOpened;
import io.logres.seroni.auth.AuthTesting;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.http.openapi.OpenApiTesting;
import io.logres.seroni.usecase.OutboxTesting;
import java.nio.file.Path;
import java.time.Instant;
import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/**
 * End-to-end integration tests against real embedded PostgreSQL 18 (zero Docker): typed HTTP
 * operations, sessions and permissions, outbox events, admin overview and committed OpenAPI
 * contract.
 */
class ApplicationTest {

  static final Instant NOW = Instant.parse("2026-10-14T10:00:00Z");

  static PostgresFixture pg;

  Running<Application.Services> running;
  TestClient client;
  AuthTesting auth;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stopPostgres() {
    pg.close();
  }

  @BeforeEach
  void startApp() {
    pg.reset();
    running =
        Application.start(
            AppOptions.builder()
                .configDirectory(Path.of("config"))
                .environment(
                    Map.of(
                        "APP_ENV", "test",
                        "HTTP_HOST", "127.0.0.1",
                        "HTTP_PORT", "0",
                        "DATABASE_INSTANCES_MAIN_URL", pg.jdbcUrl(),
                        "DATABASE_INSTANCES_MAIN_USERNAME", pg.username(),
                        "DATABASE_INSTANCES_MAIN_PASSWORD", pg.password(),
                        "AUTH_ISSUER", "http://127.0.0.1:18080",
                        "AUTH_CLIENT_ID", "sample-app-test",
                        "AUTH_PUBLIC_BASE_URL", "http://127.0.0.1:18091"))
                .instantSource(() -> NOW)
                .build());
    client = running.services().http().testClient();
    auth = AuthTesting.of(running.services().auth());
  }

  @AfterEach
  void stopApp() {
    running.close();
  }

  String editorCookie(String clientId, String identifier) {
    return auth.cookie(
        AuthTesting.clientUser("prn_editor_" + identifier, clientId, identifier, "sample-app:editor"));
  }

  String viewerCookie(String clientId, String identifier) {
    return auth.cookie(
        AuthTesting.clientUser("prn_viewer_" + identifier, clientId, identifier, "sample-app:viewer"));
  }

  String adminCookie() {
    return auth.cookie(AuthTesting.user("prn_admin", "sample-app:admin"));
  }

  @Test
  void openListReadAndCloseWriteEventsAndRespectClientIsolation() throws Exception {
    String acmeEditor = editorCookie("clt_acme", "acme");
    String globexViewer = viewerCookie("clt_globex", "globex");

    TestResponse created =
        client
            .post("/api/sample-items")
            .header("Cookie", acmeEditor)
            .header("Sec-Fetch-Site", "same-origin")
            .jsonBody("{\"title\":\"First item\"}")
            .send();
    assertThat(created.status()).isEqualTo(201);
    String id = created.tree().get("id").asString();
    assertThat(id).startsWith("sampleitem_");
    assertThat(created.header("Location")).isEqualTo("/api/sample-items/" + id);
    assertThat(created.tree().get("status").asString()).isEqualTo("OPEN");
    assertThat(created.tree().get("version").asLong()).isEqualTo(1L);

    // Outbox event committed in the same transaction.
    var events =
        OutboxTesting.eventsOf(
            running.services().db(), SampleItemEvents.OPENED, SampleItemOpened.class);
    assertThat(events).hasSize(1);
    assertThat(events.getFirst().data().title()).isEqualTo("First item");

    // Client isolation: another client gets 404.
    TestResponse otherClient =
        client
            .get("/api/sample-items/" + id)
            .header("Cookie", globexViewer)
            .header("Accept", "application/json")
            .send();
    assertThat(otherClient.status()).isEqualTo(404);
    assertThat(otherClient.tree().get("error").asString()).isEqualTo("SAMPLE_ITEM_NOT_FOUND");

    // Close twice: second close is an idempotent no-op (version stays 2).
    TestResponse closed =
        client
            .post("/api/sample-items/" + id + "/close")
            .header("Cookie", acmeEditor)
            .header("Sec-Fetch-Site", "same-origin")
            .send();
    assertThat(closed.status()).isEqualTo(200);
    assertThat(closed.tree().get("status").asString()).isEqualTo("CLOSED");
    assertThat(closed.tree().get("version").asLong()).isEqualTo(2L);

    TestResponse closedAgain =
        client
            .post("/api/sample-items/" + id + "/close")
            .header("Cookie", acmeEditor)
            .header("Sec-Fetch-Site", "same-origin")
            .send();
    assertThat(closedAgain.status()).isEqualTo(200);
    assertThat(closedAgain.tree().get("version").asLong()).isEqualTo(2L);

    // List filters by status.
    JsonNode listed =
        client
            .get("/api/sample-items?status=CLOSED")
            .header("Cookie", acmeEditor)
            .header("Accept", "application/json")
            .send()
            .tree();
    assertThat(listed.get("items").size()).isEqualTo(1);
    assertThat(listed.get("items").get(0).get("id").asString()).isEqualTo(id);
  }

  @Test
  void validationPermissionsAndAdminOverviewAreEnforced() {
    String acmeEditor = editorCookie("clt_acme", "acme");
    String acmeViewer = viewerCookie("clt_acme", "acme");
    String admin = adminCookie();

    // Unauthenticated fetch receives 401.
    assertThat(
            client
                .get("/api/sample-items")
                .header("Accept", "application/json")
                .header("Sec-Fetch-Mode", "cors")
                .send()
                .status())
        .isEqualTo(401);

    // Viewer cannot open a sample item (403 FORBIDDEN).
    TestResponse forbidden =
        client
            .post("/api/sample-items")
            .header("Cookie", acmeViewer)
            .header("Sec-Fetch-Site", "same-origin")
            .jsonBody("{\"title\":\"Denied\"}")
            .send();
    assertThat(forbidden.status()).isEqualTo(403);
    assertThat(forbidden.tree().get("error").asString()).isEqualTo("FORBIDDEN");

    // Blank title is rejected by the validator with 400.
    TestResponse invalid =
        client
            .post("/api/sample-items")
            .header("Cookie", acmeEditor)
            .header("Sec-Fetch-Site", "same-origin")
            .jsonBody("{\"title\":\"   \"}")
            .send();
    assertThat(invalid.status()).isEqualTo(400);
    assertThat(invalid.tree().get("details").has("title")).isTrue();

    // Admin overview reports counts for the caller's client.
    TestResponse overview =
        client
            .get("/api/admin/sample-items/overview")
            .header("Cookie", admin)
            .header("Accept", "application/json")
            .send();
    assertThat(overview.status()).isEqualTo(200);
    assertThat(overview.tree().get("open").asInt()).isZero();
    assertThat(overview.tree().get("closed").asInt()).isZero();
  }

  @Test
  void theCommittedOpenApiDocumentIsCurrent() {
    OpenApiTesting.assertBuilds(Application.declare());
    OpenApiTesting.assertCommitted(Application.declare(), Path.of("web/openapi.json"));
  }
}
