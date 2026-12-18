package io.logres.seroni.flowcatalyst;

import static io.logres.seroni.flowcatalyst.Receiving.NOW;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.core.App;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.flowcatalyst.CategoryResult.Outcome;
import io.logres.seroni.flowcatalyst.DefinitionSync.Category;
import io.logres.seroni.flowcatalyst.DefinitionSync.Mode;
import io.logres.seroni.push.Pushes;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * The platform half of push (push contract section 18): the topic rules and the JWKS of {@code
 * push.ticket.key} synced as the category {@code PUSH}, after the definitions.
 */
class PlatformPushTest {

  /** The TEST key of conformance/push/tickets.json, published on purpose. */
  static final String KEY = "test-2026-a:5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc";

  static final JsonMapper JSON = JsonMapper.builder().build();

  static PostgresFixture pg;

  @TempDir Path dir;

  FakePlatform platform;
  Running<Receiving.Rig> app;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stopPostgres() {
    pg.close();
  }

  @BeforeEach
  void start() throws IOException {
    pg.reset();
    platform = FakePlatform.start();
    platform.respond(
        "push",
        200,
        "{\"rules\":{\"created\":2,\"updated\":0,\"deleted\":0},\"keys\":1,\"syncedPatterns\":[\"orders:order:{id}\",\"orders:public\"]}");
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()));
  }

  @AfterEach
  void stop() {
    if (app != null) {
      app.close();
    }
    platform.close();
  }

  Map<String, String> env(String... extra) {
    Map<String, String> env = Receiving.env(platform, extra);
    env.put("FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL", "https://orders.example.com");
    env.put("PUSH_TICKET_KEY", KEY);
    return env;
  }

  Running<Receiving.Rig> startWith(boolean withPushes, Map<String, String> env) {
    App fw =
        App.create(
            "orders",
            AppOptions.builder().configDirectory(dir).environment(env).instantSource(() -> NOW).build());
    Databases.declare(fw);
    Pushes.declare(fw);
    FlowCatalyst.declare(fw);
    app =
        fw.start(
            b -> {
              Database db = Databases.build(b).defaultInstance();
              Pushes pushes =
                  Pushes.builder(b, db)
                      .application(new ApplicationCode("orders"))
                      .topic("orders:order:{id}", "orders:order:view")
                      .publicTopic("orders:public")
                      .build();
              FlowCatalyst.Service fc = FlowCatalyst.builder(b).database(db).pushes(withPushes ? pushes : null).build();
              return new Receiving.Rig(fc, new io.logres.seroni.http.Routes(), db, null);
            });
    return app;
  }

  FakePlatform.Recorded pushSync() {
    return platform.syncRequests().stream().filter(r -> r.isSyncOf("push")).findFirst().orElseThrow();
  }

  @Test
  void theRulesAndTheJwksAreSyncedAsPushAfterTheDefinitions() {
    startWith(true, env());
    SyncReport report = app.services().sync().run(Mode.APPLY);
    CategoryResult push = report.of(Category.PUSH);
    assertThat(push.outcome()).isEqualTo(Outcome.SYNCED);
    assertThat(push.sent()).isEqualTo(2);
    assertThat(push.created()).isEqualTo(2);
    assertThat(push.codes()).containsExactly("orders:order:{id}", "orders:public");
    List<Category> order = report.categories().stream().map(CategoryResult::category).toList();
    assertThat(order).contains(Category.EVENT_TYPES);
    assertThat(order.indexOf(Category.PUSH)).as("after every definition category").isGreaterThan(order.indexOf(Category.EVENT_TYPES));
    for (Category c : order) {
      if (c != Category.PUSH && c != Category.FLAGS) {
        assertThat(order.indexOf(c)).as(c.name()).isLessThan(order.indexOf(Category.PUSH));
      }
    }

    FakePlatform.Recorded sync = pushSync();
    assertThat(sync.path()).isEqualTo("/api/applications/orders/push/sync");
    JsonNode body = sync.json();
    assertThat(body.propertyNames()).containsExactly("rules", "keys");
    assertThat(body.path("rules")).hasSize(2);
    assertThat(body.path("rules").get(0).propertyNames()).containsExactly("pattern", "requires", "public");
    assertThat(body.path("rules").get(0).path("pattern").asString()).isEqualTo("orders:order:{id}");
    assertThat(body.path("rules").get(0).path("requires").get(0).asString()).isEqualTo("orders:order:view");
    assertThat(body.path("rules").get(0).path("public").asBoolean()).isFalse();
    assertThat(body.path("rules").get(1).path("pattern").asString()).isEqualTo("orders:public");
    assertThat(body.path("rules").get(1).path("public").asBoolean()).isTrue();
    JsonNode keys = body.path("keys").path("keys");
    assertThat(keys).hasSize(1);
    assertThat(keys.get(0).path("kid").asString()).isEqualTo("test-2026-a");
    assertThat(keys.get(0).path("x").asString()).isEqualTo("C5tnrYkj67IDkzahPXBR70jrqnjByoUmQMvv4oOk5S8");
    assertThat(sync.body()).as("the private seed never leaves the application").doesNotContain("5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc");
  }

  @Test
  void aDryRunListsThePatternsAndSendsNothing() {
    startWith(true, env());
    SyncReport report = app.services().sync().run(Mode.DRY_RUN);
    CategoryResult push = report.of(Category.PUSH);
    assertThat(push.outcome()).isEqualTo(Outcome.WOULD_SYNC);
    assertThat(push.codes()).containsExactly("orders:order:{id}", "orders:public");
    assertThat(platform.syncRequests()).isEmpty();
  }

  @Test
  void withNoPushModuleThereIsNoPushCategory() {
    startWith(false, env());
    SyncReport report = app.services().sync().run(Mode.APPLY);
    assertThat(report.categories()).extracting(CategoryResult::category).doesNotContain(Category.PUSH);
    assertThat(platform.syncRequests()).noneMatch(r -> r.isSyncOf("push"));
  }

  @Test
  void aPlatformWithoutTheGatewayFailsTheCategoryAndTheOthersStillSync() {
    platform.respond("push", 404, "{\"error\":\"not found\"}");
    startWith(true, env());
    Throwable thrown = catchThrowable(() -> app.services().sync().run(Mode.APPLY));
    assertThat(thrown).isInstanceOf(SyncException.class);
    SyncReport report = ((SyncException) thrown).report();
    assertThat(report.of(Category.PUSH).outcome()).isEqualTo(Outcome.FAILED);
    assertThat(report.of(Category.EVENT_TYPES).outcome()).isNotEqualTo(Outcome.FAILED);
  }

  @Test
  void withTheModuleDisabledThereIsOneWarningAndNothingIsSynced() {
    try (LogCapture logs = LogCapture.start()) {
      startWith(true, env("FLOWCATALYST_ENABLED", "false"));
      assertThat(logs.text().lines().filter(l -> l.contains("the push rules and ticket keys are not synced to the push gateway")).count())
          .isEqualTo(1);
    }
    assertThat(platform.syncRequests()).isEmpty();
  }

  @Test
  void withTheModuleEnabledThereIsNoDisabledWarning() {
    try (LogCapture logs = LogCapture.start()) {
      startWith(true, env());
      assertThat(logs.text()).doesNotContain("not synced to the push gateway");
    }
  }
}
