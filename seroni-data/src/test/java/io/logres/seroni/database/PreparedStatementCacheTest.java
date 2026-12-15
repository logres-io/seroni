package io.logres.seroni.database;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.MetricsSnapshot;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Duration;
import java.util.List;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.postgresql.PGStatement;

class PreparedStatementCacheTest {

  static PostgresFixture pg;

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

  private VirtualConnectionPool.Builder poolBuilder() {
    return VirtualConnectionPool.builder(pg.jdbcUrl())
        .poolName("stmt-cache-test")
        .username(pg.username())
        .password(pg.password())
        .maxPoolSize(1)
        .minIdle(0);
  }

  @Test
  void reusesUnderlyingPreparedStatementAcrossBorrowsAndNamedQueries() throws Exception {
    String sql = "-- name: EchoInt :one\nSELECT ?::int";
    try (VirtualConnectionPool pool = poolBuilder().build()) {
      PGStatement firstPhysical;
      try (Connection c = pool.getConnection();
          PreparedStatement ps = c.prepareStatement(sql)) {
        firstPhysical = ps.unwrap(PGStatement.class);
        ps.setInt(1, 7);
        try (ResultSet rs = ps.executeQuery()) {
          assertThat(rs.next()).isTrue();
          assertThat(rs.getInt(1)).isEqualTo(7);
        }
      }

      // Second checkout reuses the same physical connection and cached PreparedStatement.
      try (Connection c = pool.getConnection();
          PreparedStatement ps = c.prepareStatement(sql)) {
        assertThat(ps.unwrap(PGStatement.class)).isSameAs(firstPhysical);
        ps.setInt(1, 99);
        try (ResultSet rs = ps.executeQuery()) {
          assertThat(rs.next()).isTrue();
          assertThat(rs.getInt(1)).isEqualTo(99);
        }
      }
      assertThat(pool.stats().totalCreated()).isEqualTo(1);
    }
  }

  @Test
  void clearsParametersAndBatchOnLogicalCloseAndEnforcesClosedState() throws Exception {
    pg.execute("CREATE TABLE cache_items (id int PRIMARY KEY, label text NOT NULL)");
    String selectSql = "SELECT ?::text";
    String insertSql = "INSERT INTO cache_items (id, label) VALUES (?, ?)";

    try (VirtualConnectionPool pool = poolBuilder().build()) {
      try (Connection c = pool.getConnection()) {
        PreparedStatement ps = c.prepareStatement(selectSql);
        PGStatement underlying = ps.unwrap(PGStatement.class);
        ps.setString(1, "secret-first");
        try (ResultSet rs = ps.executeQuery()) {
          assertThat(rs.next()).isTrue();
          assertThat(rs.getString(1)).isEqualTo("secret-first");
        }
        ps.close();
        assertThat(ps.isClosed()).isTrue();
        ps.close(); // double close is a safe no-op
        assertThat(catchThrowable(ps::executeQuery)).isInstanceOf(SQLException.class);
        assertThat(catchThrowable(() -> ps.setString(1, "x"))).isInstanceOf(SQLException.class);
        assertThat(catchThrowable(ps::getConnection)).isInstanceOf(SQLException.class);
        assertThat(((Statement) underlying).isClosed()).isFalse();

        // Re-borrowing the same SQL must NOT retain previous parameter values.
        try (PreparedStatement ps2 = c.prepareStatement(selectSql)) {
          assertThat(ps2.unwrap(PGStatement.class)).isSameAs(underlying);
          // Executing without binding parameter 1 fails because clearParameters() ran on close.
          assertThat(catchThrowable(ps2::executeQuery)).isInstanceOf(SQLException.class);
        }

        // Batch left unexecuted before close is cleared before reuse.
        try (PreparedStatement batch1 = c.prepareStatement(insertSql)) {
          batch1.setInt(1, 1);
          batch1.setString(2, "abandoned");
          batch1.addBatch();
          // Intentionally close without executeBatch().
        }
        try (PreparedStatement batch2 = c.prepareStatement(insertSql)) {
          batch2.setInt(1, 2);
          batch2.setString(2, "kept");
          batch2.addBatch();
          assertThat(batch2.executeBatch()).containsExactly(1);
        }
      }
      assertThat(pg.query("SELECT count(*) FROM cache_items")).isEqualTo("1");
      assertThat(pg.query("SELECT label FROM cache_items WHERE id = 2")).isEqualTo("kept");
    }
  }

  @Test
  void concurrentNestedPreparesOfSameSqlDoNotCollide() throws Exception {
    String sql = "SELECT ?::int";
    try (VirtualConnectionPool pool = poolBuilder().build()) {
      try (Connection c = pool.getConnection();
          PreparedStatement outer = c.prepareStatement(sql);
          PreparedStatement inner = c.prepareStatement(sql)) {
        assertThat(outer.unwrap(PGStatement.class)).isNotSameAs(inner.unwrap(PGStatement.class));

        outer.setInt(1, 10);
        inner.setInt(1, 20);
        try (ResultSet outerRs = outer.executeQuery();
            ResultSet innerRs = inner.executeQuery()) {
          assertThat(outerRs.next()).isTrue();
          assertThat(innerRs.next()).isTrue();
          assertThat(outerRs.getInt(1)).isEqualTo(10);
          assertThat(innerRs.getInt(1)).isEqualTo(20);
        }
      }
    }
  }

  @Test
  void evictsAndClosesLeastRecentlyUsedStatementAtCapacity() throws Exception {
    try (VirtualConnectionPool pool = poolBuilder().statementCacheSize(2).build()) {
      try (Connection c = pool.getConnection()) {
        PGStatement s1;
        PGStatement s2;
        try (PreparedStatement ps = c.prepareStatement("SELECT 1")) {
          s1 = ps.unwrap(PGStatement.class);
        }
        try (PreparedStatement ps = c.prepareStatement("SELECT 2")) {
          s2 = ps.unwrap(PGStatement.class);
        }
        // Touch SELECT 1 so SELECT 2 becomes LRU.
        try (PreparedStatement ps = c.prepareStatement("SELECT 1")) {
          assertThat(ps.unwrap(PGStatement.class)).isSameAs(s1);
        }
        // Preparing SELECT 3 evicts and closes SELECT 2.
        try (PreparedStatement ps = c.prepareStatement("SELECT 3")) {
          ps.executeQuery().close();
        }
        assertThat(((Statement) s2).isClosed()).as("LRU statement closed on eviction").isTrue();
        assertThat(((Statement) s1).isClosed()).as("MRU statement stays cached").isFalse();
      }
    }
  }

  @Test
  void closesCachedStatementsWhenPhysicalConnectionRetiresOrPoolCloses() throws Exception {
    PGStatement cachedOnRetired;
    try (VirtualConnectionPool pool =
        poolBuilder().maxLifetime(Duration.ofMillis(60)).idleTimeout(Duration.ofMinutes(5)).build()) {
      try (Connection c = pool.getConnection();
          PreparedStatement ps = c.prepareStatement("SELECT 1")) {
        cachedOnRetired = ps.unwrap(PGStatement.class);
        ps.executeQuery().close();
      }
      assertThat(((Statement) cachedOnRetired).isClosed()).isFalse();

      Thread.sleep(90);
      pool.tend();
      assertThat(((Statement) cachedOnRetired).isClosed())
          .as("retired connection closes its cached statements")
          .isTrue();

      // Also verify pool.close() closes cached statements on remaining idle connections.
      PGStatement cachedOnClose;
      try (Connection c = pool.getConnection();
          PreparedStatement ps = c.prepareStatement("SELECT 2")) {
        cachedOnClose = ps.unwrap(PGStatement.class);
        ps.executeQuery().close();
      }
      assertThat(((Statement) cachedOnClose).isClosed()).isFalse();
      pool.close();
      assertThat(((Statement) cachedOnClose).isClosed())
          .as("pool close closes cached statements")
          .isTrue();
    }
  }

  @Test
  void invalidatesCachedStatementOnExecutionErrorAndDdl() throws Exception {
    pg.execute("CREATE TABLE evolve (id int PRIMARY KEY, v int NOT NULL)");
    pg.execute("INSERT INTO evolve (id, v) VALUES (1, 10)");

    try (VirtualConnectionPool pool = poolBuilder().build()) {
      try (Connection c = pool.getConnection()) {
        // Error invalidation: a failing execution evicts and closes the cached statement.
        PGStatement failingPhysical;
        try (PreparedStatement ps = c.prepareStatement("SELECT ?::uuid")) {
          failingPhysical = ps.unwrap(PGStatement.class);
          ps.setString(1, "not-a-uuid");
          assertThat(catchThrowable(ps::executeQuery)).isInstanceOf(SQLException.class);
        }
        assertThat(((Statement) failingPhysical).isClosed())
            .as("statement invalidated on SQLException")
            .isTrue();

        try (PreparedStatement ps = c.prepareStatement("SELECT ?::uuid")) {
          assertThat(ps.unwrap(PGStatement.class)).isNotSameAs(failingPhysical);
        }

        // DDL invalidation: ALTER TABLE evicts cached statements so schema changes stay safe.
        PGStatement beforeDdl;
        try (PreparedStatement ps = c.prepareStatement("SELECT v FROM evolve WHERE id = ?")) {
          beforeDdl = ps.unwrap(PGStatement.class);
          ps.setInt(1, 1);
          try (ResultSet rs = ps.executeQuery()) {
            assertThat(rs.next()).isTrue();
            assertThat(rs.getInt(1)).isEqualTo(10);
          }
        }
        try (Statement ddl = c.createStatement()) {
          ddl.execute("ALTER TABLE evolve ALTER COLUMN v TYPE text USING v::text");
        }
        try (PreparedStatement ps = c.prepareStatement("SELECT v FROM evolve WHERE id = ?")) {
          assertThat(ps.unwrap(PGStatement.class)).isNotSameAs(beforeDdl);
          assertThat(((Statement) beforeDdl).isClosed()).isTrue();
          ps.setInt(1, 1);
          try (ResultSet rs = ps.executeQuery()) {
            assertThat(rs.next()).isTrue();
            assertThat(rs.getString(1)).isEqualTo("10");
          }
        }
      }
    }
  }

  @Test
  void multiArgOverloadsAndDisabledCacheBypassStatementCache() throws Exception {
    pg.execute("CREATE TABLE gen_keys (id serial PRIMARY KEY, name text NOT NULL)");
    try (VirtualConnectionPool pool = poolBuilder().build()) {
      try (Connection c = pool.getConnection()) {
        PGStatement first;
        try (PreparedStatement ps =
            c.prepareStatement(
                "INSERT INTO gen_keys (name) VALUES (?)", Statement.RETURN_GENERATED_KEYS)) {
          first = ps.unwrap(PGStatement.class);
          ps.setString(1, "a");
          assertThat(ps.executeUpdate()).isEqualTo(1);
        }
        assertThat(((Statement) first).isClosed()).isTrue();
      }
    }

    try (VirtualConnectionPool disabled = poolBuilder().statementCacheSize(0).build()) {
      assertThat(disabled.statementCacheSize()).isZero();
      try (Connection c = disabled.getConnection()) {
        PGStatement first;
        try (PreparedStatement ps = c.prepareStatement("SELECT 1")) {
          first = ps.unwrap(PGStatement.class);
          ps.executeQuery().close();
        }
        assertThat(((Statement) first).isClosed()).isTrue();
      }
    }
  }

  @Test
  void poolGaugeMetricsTrackLivePoolStateAtScrapeTimeIncludingBackgroundEviction() throws Exception {
    Metrics metrics = Metrics.memory(1000, MonotonicClock.system());
    try (VirtualConnectionPool pool =
        poolBuilder()
            .maxPoolSize(3)
            .minIdle(0)
            .idleTimeout(Duration.ofMillis(50))
            .build()) {
      StatementTracer tracer =
          new StatementTracer("main", pg.jdbcUrl(), false, metrics, MonotonicClock.system(), pool);
      TracedDataSource ds = new TracedDataSource(pool, tracer);

      assertThat(gauge(metrics, "max")).isEqualTo(3.0);
      assertThat(gauge(metrics, "in_use")).isEqualTo(0.0);
      assertThat(gauge(metrics, "idle")).isEqualTo(0.0);

      try (Connection c1 = ds.getConnection();
          Connection c2 = ds.getConnection()) {
        assertThat(c1.isValid(2)).isTrue();
        assertThat(c2.isValid(2)).isTrue();
        assertThat(gauge(metrics, "in_use")).isEqualTo(2.0);
        assertThat(gauge(metrics, "idle")).isEqualTo(0.0);
        assertThat(gauge(metrics, "max")).isEqualTo(3.0);
      }

      assertThat(gauge(metrics, "in_use")).isEqualTo(0.0);
      assertThat(gauge(metrics, "idle")).isEqualTo(2.0);

      // Background idle eviction updates the gauge immediately on scrape without any borrow/return.
      Thread.sleep(80);
      pool.tend();
      assertThat(gauge(metrics, "in_use")).isEqualTo(0.0);
      assertThat(gauge(metrics, "idle")).isEqualTo(0.0);
      assertThat(gauge(metrics, "max")).isEqualTo(3.0);
    }
  }

  @Test
  void cachedAndPooledStatementWrappersImplementEveryJdbcMethod() throws Exception {
    for (Method m : PreparedStatement.class.getMethods()) {
      if (Modifier.isStatic(m.getModifiers())) {
        continue;
      }
      Class<?> declaredBy =
          CachedPreparedStatement.class
              .getMethod(m.getName(), m.getParameterTypes())
              .getDeclaringClass();
      assertThat(declaredBy.isInterface())
          .as("CachedPreparedStatement must explicitly delegate %s", m)
          .isFalse();
    }
    for (Method m : Statement.class.getMethods()) {
      if (Modifier.isStatic(m.getModifiers())) {
        continue;
      }
      Class<?> declaredBy =
          PooledStatement.class.getMethod(m.getName(), m.getParameterTypes()).getDeclaringClass();
      assertThat(declaredBy.isInterface())
          .as("PooledStatement must explicitly delegate %s", m)
          .isFalse();
    }
  }

  private static double gauge(Metrics metrics, String state) {
    for (MetricsSnapshot.Family f : metrics.snapshot().families()) {
      if (f.name().equals(StatementTracer.CONNECTIONS)) {
        return f.samples().stream()
            .filter(s -> s.labelValues().equals(List.of("main", state)))
            .findFirst()
            .orElseThrow()
            .value();
      }
    }
    throw new AssertionError("missing " + StatementTracer.CONNECTIONS + " family");
  }
}
