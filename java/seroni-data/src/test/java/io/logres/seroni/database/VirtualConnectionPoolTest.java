package io.logres.seroni.database;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.SQLTransientConnectionException;
import java.sql.Statement;
import java.time.Duration;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class VirtualConnectionPoolTest {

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
        .poolName("test-vpool")
        .username(pg.username())
        .password(pg.password());
  }

  @Test
  void usesZeroPlatformThreadsAndTracksO1Stats() throws Exception {
    try (VirtualConnectionPool pool =
        poolBuilder().poolName("zero-platform-check").maxPoolSize(4).minIdle(1).build()) {
      assertThat(
              Thread.getAllStackTraces().keySet().stream()
                  .filter(t -> t.getName().contains("zero-platform-check")))
          .isEmpty();

      try (Connection c1 = pool.getConnection();
          Connection c2 = pool.getConnection()) {
        PoolStats busy = pool.stats();
        assertThat(busy.max()).isEqualTo(4);
        assertThat(busy.open()).isEqualTo(2);
        assertThat(busy.active()).isEqualTo(2);
        assertThat(busy.idle()).isEqualTo(0);
        assertThat(busy.totalBorrows()).isEqualTo(2);
        assertThat(busy.totalCreated()).isEqualTo(2);
        assertThat(pool.activeCount()).isEqualTo(2);
        assertThat(pool.idleCount()).isEqualTo(0);

        try (Statement st = c1.createStatement();
            ResultSet rs = st.executeQuery("SELECT 42")) {
          assertThat(rs.next()).isTrue();
          assertThat(rs.getInt(1)).isEqualTo(42);
        }
        assertThat(c2.isValid(2)).isTrue();
      }

      PoolStats after = pool.stats();
      assertThat(after.open()).isEqualTo(2);
      assertThat(after.active()).isEqualTo(0);
      assertThat(after.idle()).isEqualTo(2);
      assertThat(after.totalBorrows()).isEqualTo(2);
      assertThat(after.totalRetired()).isEqualTo(0);
    }
  }

  @Test
  void rollsBackDirtyTransactionAndRestoresAutoCommitOnClose() throws Exception {
    pg.execute("CREATE TABLE rollback_check (id int PRIMARY KEY)");
    try (VirtualConnectionPool pool = poolBuilder().maxPoolSize(1).minIdle(1).build()) {
      try (Connection c = pool.getConnection()) {
        c.setAutoCommit(false);
        try (PreparedStatement ps = c.prepareStatement("INSERT INTO rollback_check (id) VALUES (?)")) {
          ps.setInt(1, 99);
          ps.executeUpdate();
        }
        // Intentionally close without committing or rolling back
      }

      assertThat(pg.query("SELECT count(*) FROM rollback_check")).isEqualTo("0");

      try (Connection c = pool.getConnection()) {
        assertThat(c.getAutoCommit()).isTrue();
      }
      assertThat(pool.stats().totalCreated()).as("physical connection reused after clean rollback").isEqualTo(1);
    }
  }

  @Test
  void rotatesConnectionsPastMaxLifetime() throws Exception {
    try (VirtualConnectionPool pool =
        poolBuilder()
            .maxPoolSize(2)
            .minIdle(0)
            .maxLifetime(Duration.ofMillis(60))
            .idleTimeout(Duration.ofMinutes(10))
            .build()) {
      try (Connection c = pool.getConnection()) {
        assertThat(c.isValid(2)).isTrue();
      }
      assertThat(pool.stats().totalCreated()).isEqualTo(1);
      assertThat(pool.stats().totalRetired()).isEqualTo(0);

      Thread.sleep(90);
      pool.tend();

      PoolStats afterTend = pool.stats();
      assertThat(afterTend.totalRetired()).isGreaterThanOrEqualTo(1);
      assertThat(afterTend.open()).isEqualTo(0);

      try (Connection c = pool.getConnection()) {
        assertThat(c.isValid(2)).isTrue();
      }
      assertThat(pool.stats().totalCreated()).isEqualTo(2);
    }
  }

  @Test
  void evictsIdleConnectionsDownToMinIdleAndSupportsKeepalive() throws Exception {
    try (VirtualConnectionPool pool =
        poolBuilder()
            .maxPoolSize(3)
            .minIdle(1)
            .idleTimeout(Duration.ofMillis(60))
            .keepaliveTime(Duration.ofMillis(30))
            .build()) {
      try (Connection c1 = pool.getConnection();
          Connection c2 = pool.getConnection()) {
        assertThat(c1.isValid(2)).isTrue();
        assertThat(c2.isValid(2)).isTrue();
      }
      assertThat(pool.stats().open()).isEqualTo(2);

      Thread.sleep(90);
      pool.tend();

      PoolStats after = pool.stats();
      assertThat(after.open()).isEqualTo(1);
      assertThat(after.idle()).isEqualTo(1);
      assertThat(after.totalRetired()).isEqualTo(1);
    }
  }

  @Test
  void detectsLeakedConnectionsWithoutSpawningPlatformThreads() throws Exception {
    try (VirtualConnectionPool pool =
        poolBuilder()
            .poolName("leak-check")
            .maxPoolSize(2)
            .minIdle(0)
            .leakDetectionThreshold(Duration.ofMillis(50))
            .build()) {
      // Prompt return does not trigger leak detection
      try (Connection c = pool.getConnection()) {
        assertThat(c.isValid(2)).isTrue();
      }
      Thread.sleep(80);
      assertThat(pool.stats().totalLeaks()).isEqualTo(0);

      // Holding longer than threshold increments totalLeaks
      try (Connection c = pool.getConnection()) {
        assertThat(c.isValid(2)).isTrue();
        Thread.sleep(110);
      }
      assertThat(pool.stats().totalLeaks()).isEqualTo(1);
      assertThat(
              Thread.getAllStackTraces().keySet().stream()
                  .filter(t -> t.getName().contains("leak-check")))
          .isEmpty();
    }
  }

  @Test
  void enforcesPoolLimitAndRecordsTimeoutsUnderVirtualThreadContention() throws Exception {
    try (VirtualConnectionPool pool =
        poolBuilder()
            .maxPoolSize(2)
            .minIdle(0)
            .connectionTimeout(Duration.ofMillis(80))
            .build()) {
      try (Connection c1 = pool.getConnection();
          Connection c2 = pool.getConnection()) {
        assertThat(c1.isValid(2)).isTrue();
        assertThat(c2.isValid(2)).isTrue();

        Throwable thrown = catchThrowable(pool::getConnection);
        assertThat(thrown)
            .isInstanceOf(SQLTransientConnectionException.class)
            .hasMessageContaining("timed out");
        assertThat(pool.stats().totalTimeouts()).isEqualTo(1);
      }

      // Now run 16 concurrent virtual threads sharing 2 connections
      int tasks = 16;
      CountDownLatch done = new CountDownLatch(tasks);
      AtomicInteger succeeded = new AtomicInteger();
      try (ExecutorService exec = Executors.newVirtualThreadPerTaskExecutor()) {
        for (int i = 0; i < tasks; i++) {
          exec.execute(
              () -> {
                try (Connection c = pool.getConnection();
                    Statement st = c.createStatement();
                    ResultSet rs = st.executeQuery("SELECT 1")) {
                  if (rs.next() && rs.getInt(1) == 1) {
                    succeeded.incrementAndGet();
                  }
                } catch (SQLException e) {
                  throw new RuntimeException(e);
                } finally {
                  done.countDown();
                }
              });
        }
      }
      assertThat(done.await(10, TimeUnit.SECONDS)).isTrue();
      assertThat(succeeded.get()).isEqualTo(tasks);
      assertThat(pool.stats().open()).isLessThanOrEqualTo(2);
      assertThat(pool.stats().active()).isEqualTo(0);
    }
  }
}
