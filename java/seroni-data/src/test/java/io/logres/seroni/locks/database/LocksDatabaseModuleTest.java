package io.logres.seroni.locks.database;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.locks.AcquireResult;
import io.logres.seroni.locks.LockKey;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.locks.Locks;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Map;
import java.util.function.BiFunction;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class LocksDatabaseModuleTest {

  static PostgresFixture pg;

  @TempDir Path dir;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stop() {
    pg.close();
  }

  @BeforeEach
  void reset() {
    pg.reset();
    pg.execute("DROP DATABASE IF EXISTS second");
    pg.createDatabase("second");
  }

  private void yaml() {
    pg.writeEnvFilesAt(
        dir,
        "main",
        pg.jdbcUrl(),
        "DATABASE_INSTANCES_SECOND_URL=" + pg.jdbcUrl("second") + "\nDATABASE_INSTANCES_SECOND_USERNAME="
            + pg.username() + "\n");
    try {
      Files.writeString(
          dir.resolve(".env.local"),
          "DATABASE_INSTANCES_MAIN_PASSWORD=" + pg.password() + "\nDATABASE_INSTANCES_SECOND_PASSWORD="
              + pg.password() + "\n");
    } catch (IOException e) {
      throw new java.io.UncheckedIOException(e);
    }
  }

  private Running<Locks> start(BiFunction<Databases, Boot, Locks> locksBuilder) throws IOException {
    yaml();
    App fw = App.create("app", AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
    Databases.declare(fw, "main", "second");
    Locks.declare(fw);
    DatabaseLockStores.declare(fw);
    return fw.start(
        b -> {
          Databases dbs = Databases.build(b);
          return locksBuilder.apply(dbs, b);
        });
  }

  private StartupException failure(BiFunction<Databases, Boot, Locks> locksBuilder) {
    Throwable t = catchThrowable(() -> start(locksBuilder).close());
    assertThat(t).isInstanceOf(StartupException.class);
    return (StartupException) t;
  }

  @Test
  void theStoreWorksOnTheDefaultDatabaseAfterTheModuleMigration() throws IOException {
    try (Running<Locks> app =
        start((dbs, b) -> Locks.builder().store("main", DatabaseLockStores.store(dbs.defaultInstance(), b)).build())) {
      LockStore store = app.services().defaultInstance();
      assertThat(store.tryAcquire(LockKey.service("k"), Duration.ofSeconds(5)))
          .isInstanceOf(AcquireResult.Acquired.class);
      assertThat(pg.query("SELECT module || ':' || version FROM fw_schema_history"))
          .isEqualTo("locks-database:1");
      assertThat(pg.query("SELECT count(*) FROM fw_lock")).isEqualTo("1");
    }
  }

  @Test
  void theModuleListOrderDoesNotMatter() throws IOException {
    yaml();
    App fw = App.create("app", AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
    DatabaseLockStores.declare(fw);
    Locks.declare(fw);
    Databases.declare(fw, "main", "second");
    try (Running<Locks> app =
        fw.start(
            b -> {
              Databases dbs = Databases.build(b);
              return Locks.builder().store("main", DatabaseLockStores.store(dbs.defaultInstance(), b)).build();
            })) {
      assertThat(app.services().defaultInstance()).isNotNull();
    }
  }

  @Test
  void withoutTheMigrationModuleTheDefaultDatabaseStoreFailsStartUpSayingWhy() throws IOException {
    yaml();
    App fw = App.create("app", AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
    Databases.declare(fw, "main", "second");
    Locks.declare(fw);
    Throwable t =
        catchThrowable(
            () ->
                fw.start(
                        b -> {
                          Databases dbs = Databases.build(b);
                          return Locks.builder()
                              .store("main", DatabaseLockStores.store(dbs.defaultInstance(), b))
                              .build();
                        })
                    .close());
    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(t.getMessage())
        .contains("fw_lock")
        .contains("DatabaseLockStores.declare(app)")
        .contains("'main'");
  }

  @Test
  void aNonDefaultDatabaseWithoutTheTableFailsStartUp() {
    StartupException e =
        failure((dbs, b) -> Locks.builder().store("odd", DatabaseLockStores.store(dbs.get("second"), b)).build());
    assertThat(e.getMessage())
        .contains("fw_lock")
        .contains("'second'")
        .contains("migrations do not run on this instance");
  }

  @Test
  void aNonDefaultDatabaseWithTheTableWorks() throws IOException {
    pg.execute(
        pg.jdbcUrl("second"),
        "CREATE SEQUENCE fw_lock_fence; CREATE TABLE fw_lock (lock_key text PRIMARY KEY, owner_token text, "
            + "fencing_token bigint NOT NULL, expires_at timestamptz NOT NULL)");
    try (Running<Locks> app =
        start((dbs, b) -> Locks.builder().store("odd", DatabaseLockStores.store(dbs.get("second"), b)).build())) {
      assertThat(app.services().get("odd").tryAcquire(LockKey.service("k"), Duration.ofSeconds(5)))
          .isInstanceOf(AcquireResult.Acquired.class);
    }
  }

  @Test
  void anUnknownDatabaseNameIsReportedWithTheStore() {
    StartupException e =
        failure((dbs, b) -> Locks.builder().store("a", DatabaseLockStores.store(dbs.get("nope"), b)).build());
    assertThat(e.getMessage()).contains("nope");
  }

  @Test
  void theDatabaseAndMemoryStoresCanRunSideBySide() throws IOException {
    try (Running<Locks> app =
        start(
            (dbs, b) ->
                Locks.builder()
                    .store("db", DatabaseLockStores.store(dbs.defaultInstance(), b))
                    .store("mem", Locks.memory(b))
                    .defaultStore("db")
                    .build())) {
      Locks all = app.services();
      LockKey key = LockKey.service("both");
      assertThat(all.get("db").tryAcquire(key, Duration.ofSeconds(5))).isInstanceOf(AcquireResult.Acquired.class);
      assertThat(all.get("mem").tryAcquire(key, Duration.ofSeconds(5))).isInstanceOf(AcquireResult.Acquired.class);
    }
  }
}
