package io.logres.seroni.database;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.assertThatIllegalStateException;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.HealthResult;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.SQLException;
import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class DatabaseModuleTest {

  static PostgresFixture pg;

  @TempDir Path dir;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stopPostgres() {
    pg.close();
  }

  @BeforeEach
  void reset() {
    pg.reset();
  }

  private final StringBuilder envText = new StringBuilder();
  private final StringBuilder localText = new StringBuilder();
  private String[] names = {"main"};

  /** The instances the application names in code; the first is the default. */
  private void names(String... instances) {
    this.names = instances;
  }

  /** Adds lines to {@code .env}, and writes both files. */
  private void env(String text) throws IOException {
    envText.append(text);
    flush();
  }

  /** Adds lines to {@code .env.local}, where a secret goes, and writes both files. */
  private void local(String text) throws IOException {
    localText.append(text);
    flush();
  }

  private void flush() throws IOException {
    Files.writeString(dir.resolve(".env"), envText.toString());
    Files.writeString(dir.resolve(".env.local"), localText.toString());
  }

  private static String prefix(String name) {
    return "DATABASE_INSTANCES_" + name.toUpperCase(java.util.Locale.ROOT) + "_";
  }

  /** The test database as an instance, with the given extra {@code .env} lines. */
  private void instance(String name, String url, String extra) throws IOException {
    env(prefix(name) + "URL=" + url + "\n" + prefix(name) + "USERNAME=" + pg.username() + "\n" + extra);
    local(prefix(name) + "PASSWORD=" + pg.password() + "\n");
  }

  private Running<Databases> start(Map<String, String> env) {
    App app =
        App.create("app", AppOptions.builder().configDirectory(dir).environment(env).build());
    Databases.declare(app, names);
    return app.start(Databases::build);
  }

  private StartupException failure(Map<String, String> env) {
    Throwable t = catchThrowable(() -> start(env).close());
    assertThat(t).isInstanceOf(StartupException.class);
    return (StartupException) t;
  }

  /** The pool behind the traced data source an instance hands out, reached the JDBC way. */
  static VirtualConnectionPool pool(Database db) {
    try {
      return db.dataSource().unwrap(VirtualConnectionPool.class);
    } catch (SQLException e) {
      throw new AssertionError("the data source does not unwrap to its pool", e);
    }
  }

  @Test
  void startsWithAPooledInstanceAndAHealthCheck() throws Exception {
    instance(
        "main",
        pg.jdbcUrl(),
        "DATABASE_INSTANCES_MAIN_POOL_MAX=3\nDATABASE_INSTANCES_MAIN_POOL_MIN_IDLE=1\n"
            + "DATABASE_INSTANCES_MAIN_POOL_CONNECT_TIMEOUT=2s\nDATABASE_INSTANCES_MAIN_MIGRATE=true\n");
    try (Running<Databases> app = start(Map.of())) {
      Database db = app.services().defaultInstance();
      assertThat(db.name()).isEqualTo("main");
      VirtualConnectionPool pool = pool(db);
      assertThat(pool.maxPoolSize()).isEqualTo(3);
      assertThat(pool.poolName()).isEqualTo("fw-db-main");
      db.ping();
      assertThat(db.poolStats().max()).isEqualTo(3);
      assertThat(db.poolStats().totalBorrows()).isPositive();
      assertThat(app.health().check().results()).containsEntry("database:main", new HealthResult.Up());
    }
  }

  @Test
  void passwordCanComeFromTheEnvironmentAsASecret() throws IOException {
    env("DATABASE_INSTANCES_MAIN_URL=" + pg.jdbcUrl() + "\nDATABASE_INSTANCES_MAIN_USERNAME=" + pg.username() + "\n");
    try (Running<Databases> app = start(Map.of("DATABASE_INSTANCES_MAIN_PASSWORD", pg.password()))) {
      assertThat(app.services().defaultInstance()).isNotNull();
    }
  }

  @Test
  void severalInstancesAndTheDefault() throws IOException {
    pg.execute("DROP DATABASE IF EXISTS other");
    pg.createDatabase("other");
    names("second", "first");
    instance("first", pg.jdbcUrl(), "");
    instance("second", pg.jdbcUrl("other"), "");
    try (Running<Databases> app = start(Map.of())) {
      Databases dbs = app.services();
      assertThat(dbs.names()).containsExactly("second", "first");
      assertThat(dbs.defaultInstance().name()).isEqualTo("second");
      assertThat(dbs.get("first").name()).isEqualTo("first");
      assertThatIllegalArgumentException()
          .isThrownBy(() -> dbs.get("third"))
          .withMessageContaining("second, first");
      assertThat(app.health().check().results().keySet())
          .containsExactlyInAnyOrder("database:first", "database:second");
    }
  }

  @Test
  void theInstanceNamedByDefaultIsMainAndItsUrlIsRequired() {
    StartupException e = failure(Map.of());
    assertThat(e.problems()).singleElement().satisfies(p -> {
      assertThat(p.key()).isEqualTo("database.instances.main.url");
      assertThat(p.message()).contains("missing required setting").contains("DATABASE_INSTANCES_MAIN_URL");
    });
  }

  @Test
  void aBadInstanceNameIsRefusedWhenDeclared() {
    assertThatIllegalArgumentException().isThrownBy(() -> Databases.declare(App.create("app"), "Bad Name"));
    assertThatIllegalArgumentException().isThrownBy(() -> Databases.declare(App.create("app"), "a", "a"));
  }

  @Test
  void anUnreachableDatabaseFailsStartUpNamingTheInstance() throws IOException {
    env(
        "DATABASE_INSTANCES_MAIN_URL=jdbc:postgresql://127.0.0.1:1/none\nDATABASE_INSTANCES_MAIN_USERNAME=u\n"
            + "DATABASE_INSTANCES_MAIN_POOL_CONNECT_TIMEOUT=1s\n");
    local("DATABASE_INSTANCES_MAIN_PASSWORD=hunter2\n");
    StartupException e = failure(Map.of());
    assertThat(e.getMessage())
        .contains("module 'database'")
        .contains("database.instances.main")
        .contains("cannot connect to database instance 'main'");
    assertThat(e.getMessage()).doesNotContain("hunter2");
  }

  @Test
  void aWrongPasswordFailsAndTheMessageDoesNotRepeatIt() throws IOException {
    env("DATABASE_INSTANCES_MAIN_URL=" + pg.jdbcUrl() + "\nDATABASE_INSTANCES_MAIN_USERNAME=" + pg.username() + "\n");
    local("DATABASE_INSTANCES_MAIN_PASSWORD=wrong-password-xyz\n");
    StartupException e = failure(Map.of());
    assertThat(e.getMessage()).contains("main").doesNotContain("wrong-password-xyz");
  }

  @Test
  void aMissingUrlAndAMisspeltNameAreReported() throws IOException {
    names("a", "b");
    env("DATABASE_INSTANCES_A_USERNAME=u\n");
    instance("b", pg.jdbcUrl(), "DATABASE_INSTANCES_B_POOL_MAXX=3\nDATABASE_INSTANCES_B_TYPO=1\n");
    StartupException e = failure(Map.of());
    assertThat(e.getMessage())
        .contains("database.instances.a.url")
        .contains("DATABASE_INSTANCES_B_POOL_MAXX: unknown setting")
        .contains("DATABASE_INSTANCES_B_TYPO: unknown setting");
  }

  @Test
  void aFailureClosesTheInstancesAlreadyBuilt() throws IOException {
    names("good", "bad");
    instance("good", pg.jdbcUrl(), "");
    instance("bad", "jdbc:postgresql://127.0.0.1:1/none", "DATABASE_INSTANCES_BAD_POOL_CONNECT_TIMEOUT=1s\n");
    failure(Map.of());
    // The good pool is closed and uses zero platform threads; nothing should remain.
    assertThat(
            Thread.getAllStackTraces().keySet().stream()
                .filter(t -> t.getName().startsWith("fw-db-good")))
        .allSatisfy(t -> assertThat(t.isAlive()).isFalse());
  }

  @Test
  void closingTheApplicationClosesThePools() throws IOException {
    instance("main", pg.jdbcUrl(), "");
    Running<Databases> app = start(Map.of());
    VirtualConnectionPool pool = pool(app.services().defaultInstance());
    app.close();
    assertThat(pool.isClosed()).isTrue();
  }

  @Test
  void requireTableChecksExistenceAndExplainsThatMigrationsDoNotRunThere() throws Exception {
    instance("main", pg.jdbcUrl(), "");
    pg.execute("CREATE TABLE present(id int)");
    try (Running<Databases> app = start(Map.of())) {
      Database db = app.services().defaultInstance();
      db.requireTable("present", "the thing");
      assertThat(db.tableExists("absent")).isFalse();
      assertThatIllegalStateException()
          .isThrownBy(() -> db.requireTable("absent", "the thing"))
          .withMessageContaining("the thing")
          .withMessageContaining("'absent'")
          .withMessageContaining("'main'")
          .withMessageContaining("migrations do not run on this instance");
    }
  }

  @Test
  void healthIsDownWhenThePoolIsClosed() throws IOException {
    instance("main", pg.jdbcUrl(), "");
    try (Running<Databases> app = start(Map.of())) {
      pool(app.services().defaultInstance()).close();
      assertThat(app.health().check().results().get("database:main"))
          .isInstanceOf(HealthResult.Down.class);
    }
  }

  // ---- an instance is a connection: configuration (config-and-code contract, section 3.2) ------

  @Test
  void theDefaults() throws IOException {
    instance("main", pg.jdbcUrl(), "");
    try (Running<Databases> app = start(Map.of())) {
      Database db = app.services().defaultInstance();
      VirtualConnectionPool pool = pool(db);
      assertThat(pool.maxPoolSize()).isEqualTo(10);
      assertThat(pool.minIdle()).isEqualTo(1);
      assertThat(pool.connectionTimeoutMillis()).isEqualTo(5000);
      assertThat(pool.driverProperties()).containsEntry("loginTimeout", "10");
      assertThat(db.migrates()).isTrue();
    }
  }

  @Test
  void eachInstanceHasItsOwnPoolAndTheEnvironmentOverridesOneValue() throws IOException {
    pg.execute("DROP DATABASE IF EXISTS other");
    pg.createDatabase("other");
    names("first", "second");
    instance("first", pg.jdbcUrl(), "DATABASE_INSTANCES_FIRST_POOL_MAX=7\n");
    instance(
        "second",
        pg.jdbcUrl("other"),
        "DATABASE_INSTANCES_SECOND_POOL_MAX=5\nDATABASE_INSTANCES_SECOND_POOL_MIN_IDLE=0\nDATABASE_INSTANCES_SECOND_MIGRATE=false\n");
    try (Running<Databases> app = start(Map.of("DATABASE_INSTANCES_SECOND_POOL_MAX", "2"))) {
      Databases dbs = app.services();
      assertThat(pool(dbs.get("first")).maxPoolSize()).isEqualTo(7);
      assertThat(pool(dbs.get("second")).maxPoolSize()).isEqualTo(2);
      assertThat(dbs.get("second").migrates()).isFalse();
    }
  }

  @Test
  void thePoolRangesAreCheckedAtStartUp() throws IOException {
    instance("main", pg.jdbcUrl(), "");
    // just inside every bound starts
    try (Running<Databases> app =
        start(
            Map.of(
                "DATABASE_INSTANCES_MAIN_POOL_MAX", "1",
                "DATABASE_INSTANCES_MAIN_POOL_MIN_IDLE", "0",
                "DATABASE_INSTANCES_MAIN_POOL_CONNECT_TIMEOUT", "250ms"))) {
      assertThat(pool(app.services().defaultInstance()).connectionTimeoutMillis())
          .isEqualTo(250);
    }
    try (Running<Databases> app =
        start(
            Map.of(
                "DATABASE_INSTANCES_MAIN_POOL_MAX", "1000",
                "DATABASE_INSTANCES_MAIN_POOL_MIN_IDLE", "0",
                "DATABASE_INSTANCES_MAIN_POOL_CONNECT_TIMEOUT", "5m"))) {
      assertThat(pool(app.services().defaultInstance()).maxPoolSize())
          .isEqualTo(1000);
    }
    // min-idle may equal max
    try (Running<Databases> app = start(Map.of("DATABASE_INSTANCES_MAIN_POOL_MAX", "3", "DATABASE_INSTANCES_MAIN_POOL_MIN_IDLE", "3"))) {
      assertThat(pool(app.services().defaultInstance()).minIdle())
          .isEqualTo(3);
    }
    // just outside every bound fails, naming the key and where it came from
    assertOutOfRange("DATABASE_INSTANCES_MAIN_POOL_MAX", "0", "database.instances.main.pool.max", "1 to 1000");
    assertOutOfRange("DATABASE_INSTANCES_MAIN_POOL_MAX", "1001", "database.instances.main.pool.max", "1 to 1000");
    assertOutOfRange("DATABASE_INSTANCES_MAIN_POOL_MIN_IDLE", "-1", "database.instances.main.pool.min-idle", "0 to pool.max");
    assertOutOfRange("DATABASE_INSTANCES_MAIN_POOL_MIN_IDLE", "11", "database.instances.main.pool.min-idle", "0 to pool.max (10)");
    assertOutOfRange(
        "DATABASE_INSTANCES_MAIN_POOL_CONNECT_TIMEOUT", "249ms", "database.instances.main.pool.connect-timeout", "250ms to 5m");
    assertOutOfRange(
        "DATABASE_INSTANCES_MAIN_POOL_CONNECT_TIMEOUT", "300001ms", "database.instances.main.pool.connect-timeout", "250ms to 5m");
  }

  private void assertOutOfRange(String variable, String value, String key, String message) {
    StartupException e = failure(Map.of(variable, value));
    assertThat(e.problems()).singleElement().satisfies(p -> {
      assertThat(p.module()).isEqualTo("database");
      assertThat(p.key()).isEqualTo(key);
      assertThat(p.source()).isEqualTo("environment variable " + variable);
      assertThat(p.message()).contains(message);
    });
  }

  @Test
  void aDriverKeyFailsStartUpInAFileAndInTheEnvironment() throws IOException {
    instance("main", pg.jdbcUrl(), "DATABASE_INSTANCES_MAIN_DRIVER=postgresql\n");
    StartupException e = failure(Map.of());
    assertThat(e.problems()).singleElement().satisfies(p -> {
      assertThat(p.message()).contains("PostgreSQL is the only database driver");
    });
    envText.setLength(0);
    localText.setLength(0);
    instance("main", pg.jdbcUrl(), "");
    assertThat(failure(Map.of("DATABASE_INSTANCES_MAIN_DRIVER", "postgresql")).problems())
        .singleElement()
        .satisfies(p -> assertThat(p.source()).isEqualTo("environment variable DATABASE_INSTANCES_MAIN_DRIVER"));
  }
}
