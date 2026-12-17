package io.logres.seroni.admin;

import static io.logres.seroni.admin.AdminFixture.CONSOLE;
import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.core.Criticality;
import io.logres.seroni.core.Running;
import io.logres.seroni.http.TestResponse;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/** The about operation (admin contract section 4.2). */
class AdminAboutTest {

  TestResponse about(Running<AdminFixture.Services> app, String perms) {
    return AdminFixture.client(app).get("/api/admin/about").header("X-Perms", perms).send();
  }

  @Test
  void aboutReportsTheApplicationTheEnvironmentTheStartTimeAndEveryCheck() {
    try (var app = AdminFixture.start()) {
      app.health().add("up-check", () -> {});
      app.health().add("slow-info", () -> {
        throw new IllegalStateException("jdbc:postgresql://secret-host/db");
      }, Criticality.INFORMATIONAL);

      TestResponse r = about(app, CONSOLE);

      assertThat(r.status()).isEqualTo(200);
      JsonNode tree = r.tree();
      assertThat(tree.get("application").asString()).isEqualTo("acme");
      assertThat(tree.get("environment").asString()).isEqualTo("test");
      assertThat(tree.get("startedAt").asString()).isEqualTo("2026-10-16T08:00:00Z");
      assertThat(tree.get("ready").asBoolean()).isTrue(); // the failing check is informational
      assertThat(tree.get("checks").get(0).toString()).isEqualTo("{\"name\":\"up-check\",\"status\":\"UP\",\"critical\":true}");
      assertThat(tree.get("checks").get(1).toString()).isEqualTo("{\"name\":\"slow-info\",\"status\":\"DOWN\",\"critical\":false}");
      assertThat(r.body()).doesNotContain("secret-host");
    }
  }

  @Test
  void aCriticalFailureMakesItNotReady() {
    try (var app = AdminFixture.start()) {
      app.health().add("db", () -> {
        throw new IllegalStateException("down");
      });

      assertThat(about(app, CONSOLE).tree().get("ready").asBoolean()).isFalse();
    }
  }

  @Test
  void aboutNeedsTheConsolePermission() {
    try (var app = AdminFixture.start()) {
      assertThat(about(app, "acme:admin:users:view").status()).isEqualTo(403);
    }
  }
}
