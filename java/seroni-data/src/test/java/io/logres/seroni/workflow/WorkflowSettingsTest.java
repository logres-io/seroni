package io.logres.seroni.workflow;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.core.App;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Retention;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

/** The defaults and ranges of workflows contract section 11. */
class WorkflowSettingsTest {

  private static PostgresFixture pg;

  @BeforeAll
  static void start() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stop() {
    pg.close();
  }

  private static void launch(Path dir, Map<String, String> settings) throws Exception {
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          default: main
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()));
    Map<String, String> env = new HashMap<>(Map.of("APP_ENV", "test"));
    settings.forEach(
        (key, value) -> env.put(key.toUpperCase(Locale.ROOT).replace('.', '_').replace('-', '_'), value));
    App app =
        App.create(
            "billing",
            AppOptions.builder().configDirectory(dir).environment(env).shutdownHook(false).build());
    Databases.declare(app);
    Partitions.declare(app);
    Workflows.Declared declared = Workflows.declare(app);
    app.start(
            boot -> {
              Databases dbs = Databases.build(boot);
              Partitions.Builder partitions = Partitions.builder(boot, dbs);
              Workflows.tables(Retention.dropAfter(Duration.ofDays(90))).forEach(partitions::table);
              return Workflows.builder(boot, declared, dbs.defaultInstance(), partitions.build()).build();
            })
        .close();
  }

  @Test
  void theDefaultsAreTheContracts(@TempDir Path dir) throws Exception {
    assertThat(Workflows.DELIVERY_BUDGET.defaultValue()).isEqualTo(Duration.ofSeconds(10));
    assertThat(Workflows.MAX_SLEEP_HOP.defaultValue()).isEqualTo(Duration.ofDays(7));
    assertThat(Workflows.MAX_PAYLOAD_BYTES.defaultValue()).isEqualTo(65536);
    assertThat(Workflows.PROGRESS_INTERVAL.defaultValue()).isEqualTo(Duration.ofSeconds(1));
    assertThat(Workflows.REPAIR_INTERVAL.defaultValue()).isEqualTo(Duration.ofMinutes(5));
    assertThat(Workflows.REPAIR_GRACE.defaultValue()).isEqualTo(Duration.ofMinutes(2));
    launch(dir, Map.of());
  }

  @ParameterizedTest
  @CsvSource({
    "workflow.delivery-budget, 0s, 10m, -1s, 601s",
    "workflow.max-sleep-hop, 1h, 720h, 59m, 721h",
    "workflow.max-payload-bytes, 1024, 1048576, 1023, 1048577",
    "workflow.progress-interval, 0s, 1m, -1s, 61s",
    "workflow.repair-interval, 30s, 24h, 29s, 1441m",
    "workflow.repair-interval, 0s, 0s, -1s, 1s",
    "workflow.repair-grace, 10s, 24h, 9s, 1441m",
    "workflow.dispatch-pool-id, a, dpl_0123456789-AB, 'a b', dpl_0123456789-ABC",
    "workflow.dispatch-pool-code, a, mail-pool_2, 'a b', a.b",
  })
  void aValueOutsideItsRangeIsRefusedAtStartUp(
      String key, String least, String most, String below, String above, @TempDir Path dir) {
    for (String good : new String[] {least, most}) {
      assertThatCode(() -> launch(dir, Map.of(key, good))).as(good).doesNotThrowAnyException();
    }
    for (String bad : new String[] {below, above}) {
      assertThatThrownBy(() -> launch(dir, Map.of(key, bad)))
          .as(bad)
          .isInstanceOf(StartupException.class)
          .hasMessageContaining(key);
    }
  }

  @Test
  void aPoolCodeIsAtMostOneHundredCharacters(@TempDir Path dir) {
    String key = "workflow.dispatch-pool-code";
    assertThatCode(() -> launch(dir, Map.of(key, "p".repeat(100)))).doesNotThrowAnyException();
    assertThatThrownBy(() -> launch(dir, Map.of(key, "p".repeat(101))))
        .isInstanceOf(StartupException.class)
        .hasMessageContaining(key);
  }
}
