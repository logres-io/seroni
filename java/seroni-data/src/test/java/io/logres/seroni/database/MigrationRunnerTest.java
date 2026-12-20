package io.logres.seroni.database;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.StartupException;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.function.Consumer;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class MigrationRunnerTest {

  static PostgresFixture pg;

  @TempDir Path dir;
  private Path configDir;
  private Path modA;
  private Path modB;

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
    configDir = Files.createDirectories(dir.resolve("config"));
    modA = Files.createDirectories(dir.resolve("a"));
    modB = Files.createDirectories(dir.resolve("b"));
    yaml("main", "");
  }

  private void yaml(String defaultName, String extra) throws IOException {
    Files.writeString(
        configDir.resolve("application.yaml"),
        """
        database:
          default: %s
          instances:
            main:
              url: %s
              username: %s
              password: %s
              pool: { max: 4 }
              %s
        """
            .formatted(defaultName, pg.jdbcUrl(), pg.username(), pg.password(), extra));
  }

  private App buildApp(List<Consumer<App>> contributors) {
    App app =
        App.create(
            "app", AppOptions.builder().configDirectory(configDir).environment(Map.of()).build());
    Databases.declare(app);
    for (Consumer<App> c : contributors) {
      c.accept(app);
    }
    return app;
  }

  private StartupException failure(TestMigrations... modules) {
    List<Consumer<App>> list = new ArrayList<>();
    for (TestMigrations m : modules) {
      list.add(m::declare);
    }
    return failureWith(list);
  }

  private StartupException failureWith(List<Consumer<App>> contributors) {
    Throwable t = catchThrowable(() -> buildApp(contributors).start(Databases::build).close());
    assertThat(t).isInstanceOf(StartupException.class);
    return (StartupException) t;
  }

  private void startAndClose(TestMigrations... modules) {
    List<Consumer<App>> list = new ArrayList<>();
    for (TestMigrations m : modules) {
      list.add(m::declare);
    }
    buildApp(list).start(Databases::build).close();
  }

  private List<String> history() {
    List<String> rows = new ArrayList<>();
    String all =
        pg.query(
            "SELECT string_agg(module || ':' || version || ':' || description, ',' ORDER BY module, version) "
                + "FROM fw_schema_history");
    if (all != null) {
      rows.addAll(List.of(all.split(",")));
    }
    return rows;
  }

  private boolean tableExists(String name) {
    return "t".equals(pg.query("SELECT to_regclass('" + name + "') IS NOT NULL"));
  }

  // ---- applying ---------------------------------------------------------------------------

  @Test
  void appliesSetsInModuleOrderAndByVersionWithinASet() throws IOException {
    TestMigrations.write(modA, "V0002__second.sql", "INSERT INTO log(msg) VALUES ('a2');");
    TestMigrations.write(modA, "V0001__first.sql", "CREATE TABLE log(id serial, msg text); INSERT INTO log(msg) VALUES ('a1');");
    TestMigrations.write(modB, "V0001__b_first.sql", "INSERT INTO log(msg) VALUES ('b1');");
    startAndClose(TestMigrations.in("alpha", modA), TestMigrations.in("beta", modB));
    assertThat(pg.query("SELECT string_agg(msg, ',' ORDER BY id) FROM log")).isEqualTo("a1,a2,b1");
    assertThat(history()).containsExactly("alpha:1:first", "alpha:2:second", "beta:1:b first");
    assertThat(pg.query("SELECT length(checksum) FROM fw_schema_history WHERE module = 'alpha' AND version = 1"))
        .isEqualTo("64");
    assertThat(pg.query("SELECT count(*) FROM fw_schema_history WHERE applied_at IS NOT NULL"))
        .isEqualTo("3");
  }

  @Test
  void checksumIsTheSha256OfTheFileBytes() throws Exception {
    String sql = "CREATE TABLE t(id int);";
    TestMigrations.write(modA, "V0001__t.sql", sql);
    startAndClose(TestMigrations.in("alpha", modA));
    String expected =
        java.util.HexFormat.of()
            .formatHex(
                java.security.MessageDigest.getInstance("SHA-256")
                    .digest(sql.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
    assertThat(pg.query("SELECT checksum FROM fw_schema_history")).isEqualTo(expected);
  }

  @Test
  void aSecondStartAppliesNothingAgain() throws IOException {
    TestMigrations.write(modA, "V0001__t.sql", "CREATE TABLE t(id int); INSERT INTO t VALUES (1);");
    startAndClose(TestMigrations.in("alpha", modA));
    startAndClose(TestMigrations.in("alpha", modA));
    assertThat(pg.query("SELECT count(*) FROM t")).isEqualTo("1");
    assertThat(history()).hasSize(1);
  }

  @Test
  void aNewVersionIsAppliedAlone() throws IOException {
    TestMigrations.write(modA, "V0001__t.sql", "CREATE TABLE t(id int); INSERT INTO t VALUES (1);");
    startAndClose(TestMigrations.in("alpha", modA));
    TestMigrations.write(modA, "V0002__more.sql", "INSERT INTO t VALUES (2);");
    startAndClose(TestMigrations.in("alpha", modA));
    assertThat(pg.query("SELECT count(*) FROM t")).isEqualTo("2");
    assertThat(history()).containsExactly("alpha:1:t", "alpha:2:more");
  }

  @Test
  void versionsOfDifferentModulesAreIndependent() throws IOException {
    TestMigrations.write(modA, "V0001__a.sql", "CREATE TABLE a(id int);");
    TestMigrations.write(modB, "V0001__b.sql", "CREATE TABLE b(id int);");
    startAndClose(TestMigrations.in("alpha", modA), TestMigrations.in("beta", modB));
    assertThat(tableExists("a") && tableExists("b")).isTrue();
  }

  @Test
  void theAdvisoryLockIsReleasedAfterTheRun() throws IOException {
    TestMigrations.write(modA, "V0001__a.sql", "CREATE TABLE a(id int);");
    startAndClose(TestMigrations.in("alpha", modA));
    assertThat(pg.query("SELECT pg_try_advisory_lock(" + MigrationRunner.ADVISORY_LOCK_KEY + ")"))
        .isEqualTo("t");
  }

  @Test
  void theAdvisoryLockIsReleasedAfterAFailedRun() throws IOException {
    TestMigrations.write(modA, "V0001__bad.sql", "SELECT nope FROM nowhere;");
    failure(TestMigrations.in("alpha", modA));
    assertThat(pg.query("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory'")).isEqualTo("0");
  }

  @Test
  void instancesStartingTogetherApplyEachFileOnce() throws Exception {
    TestMigrations.write(
        modA,
        "V0001__slow.sql",
        "CREATE TABLE counter(n int); SELECT pg_sleep(1); INSERT INTO counter VALUES (1);");
    TestMigrations.write(modA, "V0002__more.sql", "INSERT INTO counter VALUES (2);");
    int starters = 4;
    CountDownLatch go = new CountDownLatch(1);
    List<CompletableFuture<Void>> runs = new ArrayList<>();
    for (int i = 0; i < starters; i++) {
      TestMigrations mod = TestMigrations.in("alpha", modA);
      runs.add(
          CompletableFuture.runAsync(
              () -> {
                try {
                  go.await();
                } catch (InterruptedException e) {
                  throw new IllegalStateException(e);
                }
                startAndClose(mod);
              }));
    }
    go.countDown();
    CompletableFuture.allOf(runs.toArray(new CompletableFuture<?>[0])).get();
    assertThat(pg.query("SELECT string_agg(n::text, ',' ORDER BY n) FROM counter")).isEqualTo("1,2");
    assertThat(history()).containsExactly("alpha:1:slow", "alpha:2:more");
  }

  @Test
  void migrationsDoNotRunWhenMigrateIsFalse() throws IOException {
    yaml("main", "migrate: false");
    TestMigrations.write(modA, "V0001__a.sql", "CREATE TABLE a(id int);");
    startAndClose(TestMigrations.in("alpha", modA));
    assertThat(tableExists("a")).isFalse();
    assertThat(tableExists("fw_schema_history")).isFalse();
  }

  @Test
  void migrationsRunOnTheDefaultInstanceOnly() throws IOException {
    pg.execute("DROP DATABASE IF EXISTS second");
    pg.createDatabase("second");
    Files.writeString(
        configDir.resolve("application.yaml"),
        """
        database:
          default: main
          instances:
            second: { url: %s, username: %s, password: %s }
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(
                pg.jdbcUrl("second"), pg.username(), pg.password(),
                pg.jdbcUrl(), pg.username(), pg.password()));
    TestMigrations.write(modA, "V0001__a.sql", "CREATE TABLE a(id int);");
    startAndClose(TestMigrations.in("alpha", modA));
    assertThat(tableExists("a")).isTrue();
    assertThat(queryOn(pg.jdbcUrl("second"), "SELECT to_regclass('a') IS NOT NULL")).isEqualTo("f");
  }

  private String queryOn(String url, String sql) {
    try (java.sql.Connection c = java.sql.DriverManager.getConnection(url, pg.username(), pg.password());
        java.sql.Statement s = c.createStatement();
        java.sql.ResultSet rs = s.executeQuery(sql)) {
      rs.next();
      return rs.getString(1);
    } catch (java.sql.SQLException e) {
      throw new IllegalStateException(e);
    }
  }

  @Test
  void noMigrationSetsIsFine() {
    startAndClose();
    assertThat(tableExists("fw_schema_history")).isFalse();
  }

  // ---- failures ---------------------------------------------------------------------------

  @Test
  void aFailingFileRollsBackAndNamesModuleFileAndDatabaseError() throws IOException {
    TestMigrations.write(modA, "V0001__ok.sql", "CREATE TABLE ok(id int);");
    TestMigrations.write(
        modA, "V0002__bad.sql", "CREATE TABLE half(id int); INSERT INTO missing_table VALUES (1);");
    TestMigrations.write(modA, "V0003__never.sql", "CREATE TABLE never(id int);");
    StartupException e = failure(TestMigrations.in("alpha", modA));
    assertThat(e.getMessage())
        .contains("module 'alpha'")
        .contains("V0002__bad.sql")
        .contains("missing_table")
        .contains("rolled back");
    assertThat(tableExists("ok")).isTrue();
    assertThat(tableExists("half")).as("the failed file's first statement is rolled back").isFalse();
    assertThat(tableExists("never")).isFalse();
    assertThat(history()).containsExactly("alpha:1:ok");
  }

  @Test
  void aFailedFileIsRetriedOnTheNextStart() throws IOException {
    TestMigrations.write(modA, "V0001__bad.sql", "SELECT 1/0;");
    failure(TestMigrations.in("alpha", modA));
    TestMigrations.write(modA, "V0001__bad.sql", "CREATE TABLE fixed(id int);");
    startAndClose(TestMigrations.in("alpha", modA));
    assertThat(tableExists("fixed")).isTrue();
  }

  @Test
  void aChangedChecksumFailsStartUpAndAppliesNothing() throws IOException {
    TestMigrations.write(modA, "V0001__t.sql", "CREATE TABLE t(id int);");
    startAndClose(TestMigrations.in("alpha", modA));
    TestMigrations.write(modA, "V0001__t.sql", "CREATE TABLE t(id int, extra int);");
    TestMigrations.write(modA, "V0002__more.sql", "CREATE TABLE more(id int);");
    StartupException e = failure(TestMigrations.in("alpha", modA));
    assertThat(e.getMessage()).contains("module 'alpha'").contains("V0001__t.sql").contains("changed");
    assertThat(tableExists("more")).as("nothing is applied after a validation failure").isFalse();
  }

  @Test
  void anAppliedVersionWhoseFileIsGoneFails() throws IOException {
    TestMigrations.write(modA, "V0001__t.sql", "CREATE TABLE t(id int);");
    TestMigrations.write(modA, "V0002__u.sql", "CREATE TABLE u(id int);");
    startAndClose(TestMigrations.in("alpha", modA));
    Files.delete(modA.resolve("migrations/V0002__u.sql"));
    StartupException e = failure(TestMigrations.in("alpha", modA));
    assertThat(e.getMessage()).contains("module 'alpha'").contains("version 2").contains("file is gone");
  }

  @Test
  void aNeverAppliedFileBelowTheHighestAppliedVersionFails() throws IOException {
    TestMigrations.write(modA, "V0002__two.sql", "CREATE TABLE two(id int);");
    startAndClose(TestMigrations.in("alpha", modA));
    TestMigrations.write(modA, "V0001__one.sql", "CREATE TABLE one(id int);");
    StartupException e = failure(TestMigrations.in("alpha", modA));
    assertThat(e.getMessage()).contains("V0001__one.sql").contains("never applied").contains("(2)");
    assertThat(tableExists("one")).isFalse();
  }

  @Test
  void aLowerVersionIsFineWhileNothingHigherWasApplied() throws IOException {
    TestMigrations.write(modA, "V0001__one.sql", "CREATE TABLE one(id int);");
    TestMigrations.write(modA, "V0003__three.sql", "CREATE TABLE three(id int);");
    startAndClose(TestMigrations.in("alpha", modA));
    assertThat(history()).containsExactly("alpha:1:one", "alpha:3:three");
  }

  @Test
  void twoFilesWithOneVersionFail() throws IOException {
    TestMigrations.write(modA, "V0001__a.sql", "CREATE TABLE a(id int);");
    TestMigrations.write(modA, "V1__b.sql", "CREATE TABLE b(id int);");
    StartupException e = failure(TestMigrations.in("alpha", modA));
    assertThat(e.getMessage()).contains("module 'alpha'").contains("same version (1)");
    assertThat(tableExists("a")).isFalse();
  }

  @Test
  void badFileNamesAndVersionZeroFail() throws IOException {
    TestMigrations.write(modA, "V0000__zero.sql", "SELECT 1;");
    TestMigrations.write(modA, "create_table.sql", "SELECT 1;");
    TestMigrations.write(modA, "notes.txt", "ignored");
    StartupException e = failure(TestMigrations.in("alpha", modA));
    assertThat(e.problems()).hasSize(2);
    assertThat(e.getMessage()).contains("V0000__zero.sql").contains("create_table.sql");
  }

  @Test
  void aMissingLocationFails() throws IOException {
    Consumer<App> broken =
        app ->
            app.module("broken")
                .contribute(
                    MigrationSet.class,
                    new MigrationSet("broken", getClass().getClassLoader(), "does/not/exist"));
    assertThat(failureWith(List.of(broken)).getMessage())
        .contains("module 'broken'")
        .contains("does/not/exist");
  }

  // ---- files outside a transaction ------------------------------------------------------------

  private static final String CREATE_T =
      "CREATE TABLE t(id int); INSERT INTO t SELECT generate_series(1, 100);";

  private String indexState(String name) {
    return pg.query(
        "SELECT count(*) || ':' || coalesce(bool_and(indisvalid), false) FROM pg_index"
            + " WHERE indexrelid = to_regclass('"
            + name
            + "')");
  }

  @Test
  void theMarkerIsTheFirstLineAlone() {
    assertThat(MigrationRunner.noTransactionMarker("-- no-transaction\nCREATE INDEX")).isTrue();
    assertThat(MigrationRunner.noTransactionMarker("-- no-transaction \r\nCREATE INDEX")).isTrue();
    assertThat(MigrationRunner.noTransactionMarker("-- no-transaction")).isTrue();
    assertThat(MigrationRunner.noTransactionMarker("-- x\n-- no-transaction\nCREATE INDEX")).isFalse();
    assertThat(MigrationRunner.noTransactionMarker("--no-transaction\nCREATE INDEX")).isFalse();
    assertThat(MigrationRunner.noTransactionMarker(" -- no-transaction\nCREATE INDEX")).isFalse();
  }

  @Test
  void aFileMarkedNoTransactionRunsOutsideOne() throws IOException {
    TestMigrations.write(modA, "V0001__create_t.sql", CREATE_T);
    TestMigrations.write(
        modA,
        "V0002__index_t.sql",
        "-- no-transaction \r\n-- built while t is written\r\n"
            + "CREATE INDEX CONCURRENTLY IF NOT EXISTS t_id ON t (id);\r\n");
    startAndClose(TestMigrations.in("alpha", modA));
    startAndClose(TestMigrations.in("alpha", modA));
    assertThat(indexState("t_id")).isEqualTo("1:true");
    assertThat(history()).containsExactly("alpha:1:create t", "alpha:2:index t");
  }

  @Test
  void withoutTheMarkerOnTheFirstLineTheFileRunsInATransaction() throws IOException {
    for (String body :
        List.of(
            "CREATE INDEX CONCURRENTLY t_id ON t (id)",
            "-- the index\n-- no-transaction\nCREATE INDEX CONCURRENTLY t_id ON t (id)",
            "--no-transaction\nCREATE INDEX CONCURRENTLY t_id ON t (id)")) {
      pg.reset();
      TestMigrations.write(modA, "V0001__create_t.sql", CREATE_T);
      TestMigrations.write(modA, "V0002__index_t.sql", body);
      StartupException e = failure(TestMigrations.in("alpha", modA));
      assertThat(e.getMessage())
          .as(body)
          .contains("V0002__index_t.sql")
          .contains("rolled back")
          .contains("cannot run inside a transaction block");
    }
  }

  /**
   * A concurrent build that fails leaves an INVALID index, and IF NOT EXISTS passes over it on the
   * next run: the runner names it and does not record the file until it is dropped.
   */
  @Test
  void anInvalidIndexIsReportedAndTheFileIsNotRecorded() throws IOException {
    TestMigrations.write(modA, "V0001__create_t.sql", CREATE_T + " INSERT INTO t VALUES (7);");
    TestMigrations.write(
        modA,
        "V0002__unique_t.sql",
        "-- no-transaction\nCREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS t_unique ON t (id)");

    assertThat(failure(TestMigrations.in("alpha", modA)).getMessage())
        .contains("V0002__unique_t.sql")
        .contains(
            "migration failed; it ran outside a transaction, so nothing was rolled back: ");
    assertThat(indexState("t_unique")).isEqualTo("1:false");

    assertThat(failure(TestMigrations.in("alpha", modA)).getMessage())
        .contains("V0002__unique_t.sql")
        .contains(
            "INVALID index t_unique: a CREATE INDEX CONCURRENTLY that failed or was cancelled"
                + " leaves one, and IF NOT EXISTS passes over it. The file is not recorded as"
                + " applied; run DROP INDEX CONCURRENTLY t_unique; and start again");
    assertThat(history()).containsExactly("alpha:1:create t");

    pg.execute("DROP INDEX CONCURRENTLY t_unique");
    pg.execute("DELETE FROM t WHERE ctid = (SELECT max(ctid) FROM t WHERE id = 7)");
    startAndClose(TestMigrations.in("alpha", modA));
    assertThat(indexState("t_unique")).isEqualTo("1:true");
    assertThat(history()).containsExactly("alpha:1:create t", "alpha:2:unique t");
  }

  /**
   * A runner that waits for the advisory lock holds no snapshot while it waits, so a concurrent
   * index build of the lock's holder does not wait for it. Waiting in pg_advisory_lock would: the
   * deadlock detector then ends the build or the waiting runner.
   */
  @Test
  void aRunnerWaitingForTheLockDoesNotHoldUpAConcurrentIndexBuild() throws Exception {
    TestMigrations.write(modA, "V0001__create_u.sql", "CREATE TABLE u(id int);");
    try (java.sql.Connection holder =
            java.sql.DriverManager.getConnection(pg.jdbcUrl(), pg.username(), pg.password());
        java.sql.Statement s = holder.createStatement()) {
      s.execute(CREATE_T);
      s.execute("SELECT pg_advisory_lock(" + MigrationRunner.ADVISORY_LOCK_KEY + ")");
      TestMigrations mod = TestMigrations.in("alpha", modA);
      CompletableFuture<Void> run = CompletableFuture.runAsync(() -> startAndClose(mod));
      Thread.sleep(500); // the runner is waiting for the lock
      s.execute("SET statement_timeout = '20s'");
      s.execute("CREATE INDEX CONCURRENTLY t_id ON t (id)");
      assertThat(run).as("the runner waits for the lock").isNotDone();
      s.execute("SELECT pg_advisory_unlock(" + MigrationRunner.ADVISORY_LOCK_KEY + ")");
      run.get(30, java.util.concurrent.TimeUnit.SECONDS);
    }
    assertThat(indexState("t_id")).isEqualTo("1:true");
    assertThat(tableExists("u")).isTrue();
  }

  @Test
  void migrationsReadFromAJar() throws Exception {
    Path jar = dir.resolve("mig.jar");
    try (java.util.zip.ZipOutputStream z = new java.util.zip.ZipOutputStream(Files.newOutputStream(jar))) {
      z.putNextEntry(new java.util.zip.ZipEntry("db/migration/"));
      z.closeEntry();
      z.putNextEntry(new java.util.zip.ZipEntry("db/migration/V0001__from_jar.sql"));
      z.write("CREATE TABLE from_jar(id int);".getBytes(java.nio.charset.StandardCharsets.UTF_8));
      z.closeEntry();
    }
    java.net.URLClassLoader loader =
        new java.net.URLClassLoader(new java.net.URL[] {jar.toUri().toURL()}, null);
    Consumer<App> m =
        app ->
            app.module("jarmod")
                .contribute(MigrationSet.class, new MigrationSet("jarmod", loader, "db/migration"));
    buildApp(List.of(m)).start(Databases::build).close();
    assertThat(tableExists("from_jar")).isTrue();
  }
}
