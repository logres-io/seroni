package io.logres.seroni.database;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.core.App;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Running;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Savepoint;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * {@link Database#onConnection} (a read through the database runs on the caller's connection) and
 * the {@link CommitCallbacks} queue of the connections a database hands out.
 */
class CallersConnectionTest {

  static PostgresFixture pg;

  @TempDir Path dir;

  Running<Databases> app;
  Database main;
  Database other;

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
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          default: main
          instances:
            main: { url: %1$s, username: %2$s, password: %3$s, pool: { max: 4 } }
            other: { url: %1$s, username: %2$s, password: %3$s, pool: { max: 4 }, migrate: false }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()));
    App fw = App.create("app", AppOptions.builder().configDirectory(dir).environment(Map.of()).build());
    Databases.declare(fw);
    app = fw.start(Databases::build);
    main = app.services().get("main");
    other = app.services().get("other");
    pg.execute("CREATE TABLE t (id int PRIMARY KEY)");
  }

  @AfterEach
  void stop() {
    app.close();
  }

  static String backendOf(Connection c) throws SQLException {
    try (Statement s = c.createStatement();
        ResultSet rs = s.executeQuery("SELECT pg_backend_pid()")) {
      rs.next();
      return rs.getString(1);
    }
  }

  // ---- the view -----------------------------------------------------------------------------

  @Test
  void aReadThroughTheDatabaseRunsOnTheCallersConnectionAndSeesItsUncommittedWrites() throws Exception {
    try (Connection callers = main.dataSource().getConnection()) {
      callers.setAutoCommit(false);
      try (Statement s = callers.createStatement()) {
        s.executeUpdate("INSERT INTO t VALUES (1)");
      }
      String callersBackend = backendOf(callers);
      int seen =
          main.onConnection(
              callers,
              () -> {
                try (Connection c = main.dataSource().getConnection();
                    Statement s = c.createStatement();
                    ResultSet rs = s.executeQuery("SELECT count(*) FROM t")) {
                  assertThat(backendOf(c)).isEqualTo(callersBackend);
                  rs.next();
                  return rs.getInt(1);
                }
              });
      assertThat(seen).isEqualTo(1);
      assertThat(callers.isClosed()).as("closing the view left the caller's connection open").isFalse();
      callers.rollback();
    }
  }

  @Test
  void theBindingEndsWithTheWorkAndThePooledSourceIsNeverBound() throws Exception {
    try (Connection callers = main.dataSource().getConnection()) {
      callers.setAutoCommit(false);
      String callersBackend = backendOf(callers);
      List<String> backends = new ArrayList<>();
      main.onConnection(
          callers,
          () -> {
            try (Connection pooled = main.pooledDataSource().getConnection()) {
              backends.add(backendOf(pooled));
            }
            return null;
          });
      try (Connection after = main.dataSource().getConnection()) {
        backends.add(backendOf(after));
      }
      assertThat(backends).doesNotContain(callersBackend);
    }
  }

  @Test
  void anotherDatabaseInstanceIsNotAffected() throws Exception {
    try (Connection callers = main.dataSource().getConnection()) {
      callers.setAutoCommit(false);
      String callersBackend = backendOf(callers);
      String othersBackend =
          main.onConnection(
              callers,
              () -> {
                try (Connection c = other.dataSource().getConnection()) {
                  return backendOf(c);
                }
              });
      assertThat(othersBackend).isNotEqualTo(callersBackend);
    }
  }

  @Test
  void theViewRefusesToEndOrChangeTheCallersTransaction() throws Exception {
    try (Connection callers = main.dataSource().getConnection()) {
      callers.setAutoCommit(false);
      int level = callers.getTransactionIsolation();
      int differentLevel =
          level == Connection.TRANSACTION_SERIALIZABLE
              ? Connection.TRANSACTION_READ_COMMITTED
              : Connection.TRANSACTION_SERIALIZABLE;
      List<String> refusals = new CopyOnWriteArrayList<>();
      main.onConnection(
          callers,
          () -> {
            try (Connection c = main.dataSource().getConnection()) {
              Savepoint sp = c.setSavepoint();
              refuse(refusals, c::commit);
              refuse(refusals, c::rollback);
              refuse(refusals, () -> c.rollback(sp));
              refuse(refusals, () -> c.setAutoCommit(true));
              refuse(refusals, () -> c.abort(Runnable::run));
              refuse(refusals, () -> c.setTransactionIsolation(differentLevel));
              c.setAutoCommit(false); // already in a transaction: nothing to do
              c.setTransactionIsolation(level); // the level it has: nothing to do
              c.releaseSavepoint(sp);
              assertThat(c.getAutoCommit()).isFalse();
            }
            return null;
          });
      assertThat(refusals).hasSize(6).allSatisfy(m -> assertThat(m).contains("caller's transaction"));
      assertThat(callers.getAutoCommit()).isFalse();
      assertThat(callers.isClosed()).isFalse();
      callers.rollback();
    }
  }

  private interface Ending {
    void run() throws SQLException;
  }

  private static void refuse(List<String> messages, Ending ending) {
    assertThatThrownBy(ending::run).isInstanceOf(SQLException.class);
    try {
      ending.run();
    } catch (SQLException e) {
      messages.add(e.getMessage());
    }
  }

  @Test
  void statementsThroughTheViewAreTracedAsOnTheCallersConnection() throws Exception {
    try (Connection callers = main.dataSource().getConnection()) {
      callers.setAutoCommit(false);
      main.onConnection(
          callers,
          () -> {
            try (Connection c = main.dataSource().getConnection();
                Statement s = c.createStatement()) {
              assertThat(s.getConnection()).as("a statement answers with the traced connection").isSameAs(callers);
            }
            return null;
          });
    }
  }

  // ---- the queue of functions that wait for the commit --------------------------------------

  private static CommitCallbacks callbacksOf(Connection c) throws SQLException {
    assertThat(c.isWrapperFor(CommitCallbacks.class)).isTrue();
    return c.unwrap(CommitCallbacks.class);
  }

  @Test
  void aCommitRunsTheQueuedFunctionsInOrderAfterTheCommitAndOnlyOnce() throws Exception {
    List<String> order = new ArrayList<>();
    try (Connection c = main.dataSource().getConnection()) {
      c.setAutoCommit(false);
      try (Statement s = c.createStatement()) {
        s.executeUpdate("INSERT INTO t VALUES (1)");
      }
      callbacksOf(c).afterCommit(() -> order.add("a visible=" + pg.query("SELECT count(*) FROM t")));
      callbacksOf(c).afterCommit(() -> order.add("b"));
      assertThat(order).as("nothing before the commit").isEmpty();
      c.commit();
      assertThat(order).containsExactly("a visible=1", "b");
      c.commit();
      assertThat(order).as("emptied by the first commit").hasSize(2);
    }
  }

  @Test
  void aRollbackAndAClosingDropThem() throws Exception {
    List<String> ran = new ArrayList<>();
    try (Connection c = main.dataSource().getConnection()) {
      c.setAutoCommit(false);
      callbacksOf(c).afterCommit(() -> ran.add("rolled back"));
      c.rollback();
      c.commit();
      callbacksOf(c).afterCommit(() -> ran.add("closed"));
    }
    assertThat(ran).isEmpty();
  }

  @Test
  void aRollbackToASavepointKeepsWhatWasQueuedBeforeIt() throws Exception {
    List<String> ran = new ArrayList<>();
    try (Connection c = main.dataSource().getConnection()) {
      c.setAutoCommit(false);
      callbacksOf(c).afterCommit(() -> ran.add("before the savepoint"));
      Savepoint sp = c.setSavepoint();
      c.rollback(sp);
      c.commit();
    }
    assertThat(ran).containsExactly("before the savepoint");
  }

  @Test
  void aCommitThatFailsDropsThem() throws Exception {
    pg.execute("CREATE TABLE u (id int PRIMARY KEY DEFERRABLE INITIALLY DEFERRED)");
    List<String> ran = new ArrayList<>();
    try (Connection c = main.dataSource().getConnection()) {
      c.setAutoCommit(false);
      try (Statement s = c.createStatement()) {
        s.executeUpdate("INSERT INTO u VALUES (1), (1)"); // violates at commit
      }
      callbacksOf(c).afterCommit(() -> ran.add("never"));
      assertThatThrownBy(c::commit).isInstanceOf(SQLException.class);
      c.rollback();
      c.commit();
    }
    assertThat(ran).isEmpty();
  }

  @Test
  void switchingAutoCommitOnCommitsTheTransactionSoTheyRunAfterIt() throws Exception {
    List<String> ran = new ArrayList<>();
    try (Connection c = main.dataSource().getConnection()) {
      c.setAutoCommit(false);
      try (Statement s = c.createStatement()) {
        s.executeUpdate("INSERT INTO t VALUES (7)");
      }
      callbacksOf(c).afterCommit(() -> ran.add("visible=" + pg.query("SELECT count(*) FROM t")));
      c.setAutoCommit(true);
    }
    assertThat(ran).containsExactly("visible=1");
  }

  @Test
  void aFunctionThatThrowsIsLoggedAndTheRestStillRun() throws Exception {
    List<String> ran = new ArrayList<>();
    try (Connection c = main.dataSource().getConnection()) {
      c.setAutoCommit(false);
      callbacksOf(c).afterCommit(() -> { throw new IllegalStateException("boom"); });
      callbacksOf(c).afterCommit(() -> ran.add("next"));
      c.commit();
    }
    assertThat(ran).containsExactly("next");
  }

  @Test
  void aRawDriverConnectionIsNotAWrapperForTheCallbacks() throws Exception {
    try (Connection raw = java.sql.DriverManager.getConnection(pg.jdbcUrl(), pg.username(), pg.password())) {
      assertThat(raw.isWrapperFor(CommitCallbacks.class)).isFalse();
    }
  }
}
