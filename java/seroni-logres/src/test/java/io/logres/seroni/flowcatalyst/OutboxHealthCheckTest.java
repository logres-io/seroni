package io.logres.seroni.flowcatalyst;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Criticality;
import io.logres.seroni.core.App;
import io.logres.seroni.core.HealthReport;
import io.logres.seroni.core.HealthResult;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.usecase.OutboxWriter;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** The {@code outbox} health check against the real {@code outbox_messages} migration. */
class OutboxHealthCheckTest {

  static final Instant NOW = Instant.parse("2026-10-09T12:00:00Z");

  static PostgresFixture pg;

  @TempDir Path dir;

  FakePlatform platform;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stopPostgres() {
    pg.close();
  }

  @BeforeEach
  void setUp() throws IOException {
    pg.reset();
    platform = FakePlatform.start();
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
  void tearDown() {
    platform.close();
  }

  private Map<String, String> env(String... extra) {
    Map<String, String> env = new HashMap<>();
    env.put("FLOWCATALYST_BASE_URL", platform.baseUrl());
    env.put("FLOWCATALYST_APPLICATION", "orders");
    env.put("FLOWCATALYST_CLIENT_ID", FakePlatform.CLIENT_ID);
    env.put("FLOWCATALYST_CLIENT_SECRET", FakePlatform.CLIENT_SECRET);
    for (int i = 0; i < extra.length; i += 2) {
      env.put(extra[i], extra[i + 1]);
    }
    return env;
  }

  private Running<FlowCatalyst.Service> start(boolean withDatabase, boolean withOutbox, Map<String, String> env) {
    App fw =
        App.create(
            "orders",
            AppOptions.builder().configDirectory(dir).environment(env).instantSource(() -> NOW).build());
    if (withDatabase) {
      Databases.declare(fw);
    }
    if (withOutbox) {
      OutboxWriter.declare(fw);
    }
    FlowCatalyst.declare(fw);
    return fw.start(
        b -> {
          Database db = withDatabase ? Databases.build(b).defaultInstance() : null;
          return FlowCatalyst.builder(b).database(db).build();
        });
  }

  private Running<FlowCatalyst.Service> start() {
    return start(true, true, env());
  }

  private static void insert(String id, int status, Instant createdAt) {
    pg.execute(
        "INSERT INTO outbox_messages (id, type, payload, status, created_at, updated_at)"
            + " VALUES ('%s', 'EVENT', '{}', %d, '%s', '%s')"
                .formatted(id, status, createdAt, createdAt));
  }

  private static HealthResult outbox(Running<?> app) {
    return app.health().check().results().get("outbox");
  }

  @Test
  void anEmptyOutboxIsUp() {
    try (Running<FlowCatalyst.Service> app = start()) {
      assertThat(outbox(app)).isEqualTo(new HealthResult.Up());
    }
  }

  @Test
  void aPendingRowYoungerThanTheLimitIsUp() {
    try (Running<FlowCatalyst.Service> app = start()) {
      insert("r1", 0, NOW.minus(Duration.ofMinutes(4)));
      assertThat(outbox(app)).isEqualTo(new HealthResult.Up());
    }
  }

  @Test
  void aPendingRowExactlyAtTheLimitIsUp() {
    try (Running<FlowCatalyst.Service> app = start()) {
      insert("r1", 0, NOW.minus(Duration.ofMinutes(5)));
      assertThat(outbox(app)).isEqualTo(new HealthResult.Up());
    }
  }

  @Test
  void aPendingRowOlderThanTheLimitIsDownAndSaysWhy() {
    try (Running<FlowCatalyst.Service> app = start()) {
      insert("young", 0, NOW.minusSeconds(10));
      insert("old", 0, NOW.minus(Duration.ofMinutes(5)).minusSeconds(1));
      HealthResult result = outbox(app);
      assertThat(result).isInstanceOf(HealthResult.Down.class);
      assertThat(((HealthResult.Down) result).reason())
          .contains("301s")
          .contains("stale after 300s")
          .contains("outbox processor");
    }
  }

  @Test
  void aStaleBacklogIsInformationalByDefaultAndCriticalWhenConfigured() {
    try (Running<FlowCatalyst.Service> app = start()) {
      insert("old", 0, NOW.minus(Duration.ofHours(1)));
      HealthReport report = app.health().check();
      assertThat(report.criticality("outbox")).isEqualTo(Criticality.INFORMATIONAL);
      assertThat(report.results().get("outbox")).isInstanceOf(HealthResult.Down.class);
      assertThat(report.isReady()).isTrue();
    }
    try (Running<FlowCatalyst.Service> app = start(true, true, env("APP_HEALTH_CRITICAL", "outbox"))) {
      HealthReport report = app.health().check();
      assertThat(report.criticality("outbox")).isEqualTo(Criticality.CRITICAL);
      assertThat(report.isReady()).isFalse();
    }
  }

  @Test
  void anInProgressRowCountsAsUndelivered() {
    try (Running<FlowCatalyst.Service> app = start()) {
      insert("claimed", 9, NOW.minus(Duration.ofMinutes(30)));
      assertThat(outbox(app)).isInstanceOf(HealthResult.Down.class);
    }
  }

  @Test
  void terminallyFailedRowsAreNotABacklog() {
    try (Running<FlowCatalyst.Service> app = start()) {
      for (int status : new int[] {1, 2, 3, 4, 5, 6}) {
        insert("failed-" + status, status, NOW.minus(Duration.ofDays(2)));
      }
      assertThat(outbox(app)).isEqualTo(new HealthResult.Up());
    }
  }

  @Test
  void theLimitIsASetting() {
    try (Running<FlowCatalyst.Service> app = start(true, true, env("FLOWCATALYST_OUTBOX_STALE_AFTER", "30s"))) {
      insert("r1", 0, NOW.minusSeconds(31));
      assertThat(outbox(app)).isInstanceOf(HealthResult.Down.class);
    }
  }

  @Test
  void theCheckOnlyReads() {
    try (Running<FlowCatalyst.Service> app = start()) {
      insert("old", 0, NOW.minus(Duration.ofHours(1)));
      insert("claimed", 9, NOW.minus(Duration.ofHours(1)));
      String before = pg.query("SELECT string_agg(id || ':' || status || ':' || updated_at, ',' ORDER BY id) FROM outbox_messages");
      outbox(app);
      outbox(app);
      String after = pg.query("SELECT string_agg(id || ':' || status || ':' || updated_at, ',' ORDER BY id) FROM outbox_messages");
      assertThat(after).isEqualTo(before);
    }
  }

  @Test
  void withoutTheTableThereIsNoCheck() {
    try (Running<FlowCatalyst.Service> app = start(true, false, env())) {
      assertThat(app.health().check().results())
          .containsKey("database:main")
          .doesNotContainKey("outbox");
    }
  }

  @Test
  void withoutADatabaseThereIsNoCheck() {
    try (Running<FlowCatalyst.Service> app = start(false, false, env())) {
      assertThat(app.health().check().results())
          .containsKey("flowcatalyst")
          .doesNotContainKey("outbox");
    }
  }

  @Test
  void aDisabledModuleAddsNoCheck() {
    try (Running<FlowCatalyst.Service> app = start(true, true, Map.of("FLOWCATALYST_ENABLED", "false"))) {
      assertThat(app.health().check().results()).doesNotContainKey("outbox");
    }
  }

  @Test
  void theDatabaseGoingAwayIsDownNotUp() {
    try (Running<FlowCatalyst.Service> app = start()) {
      pg.execute("ALTER TABLE outbox_messages RENAME TO outbox_messages_gone");
      HealthResult result = outbox(app);
      assertThat(result).isInstanceOf(HealthResult.Down.class);
      assertThat(((HealthResult.Down) result).reason()).contains("outbox_messages");
    }
  }

  @Test
  void aNonPositiveLimitFailsStartUp() {
    Throwable t = catchThrowable(() -> start(true, true, env("FLOWCATALYST_OUTBOX_STALE_AFTER", "0s")).close());
    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(((StartupException) t).problems())
        .extracting(Problem::key)
        .containsExactly("flowcatalyst.outbox.stale-after");
  }
}
