package io.logres.seroni.database;

import static org.assertj.core.api.Assertions.assertThat;

import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.Driver;
import java.sql.DriverManager;
import java.sql.DriverPropertyInfo;
import java.sql.SQLException;
import java.sql.SQLFeatureNotSupportedException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Properties;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

/** The pool never has more connections open than its maximum, whatever housekeeping is doing. */
@Timeout(30)
class VirtualConnectionPoolLimitTest {

  /** A driver whose connections only count themselves; its pings and connects can be held up. */
  private static final class CountingDriver implements Driver {
    final AtomicInteger open = new AtomicInteger();
    final AtomicInteger peak = new AtomicInteger();
    final AtomicInteger pings = new AtomicInteger();
    final CountDownLatch waiting = new CountDownLatch(1);
    final CountDownLatch answer = new CountDownLatch(1);
    volatile int slowPing = -1;
    final AtomicBoolean slowConnect = new AtomicBoolean();

    private boolean ping() throws InterruptedException {
      if (pings.incrementAndGet() == slowPing) {
        waiting.countDown();
        answer.await();
      }
      return true;
    }

    @Override
    public Connection connect(String url, Properties info) throws SQLException {
      if (!acceptsURL(url)) {
        return null;
      }
      if (slowConnect.compareAndSet(true, false)) {
        waiting.countDown();
        try {
          answer.await();
        } catch (InterruptedException e) {
          throw new SQLException(e);
        }
      }
      peak.accumulateAndGet(open.incrementAndGet(), Math::max);
      AtomicBoolean closed = new AtomicBoolean();
      return (Connection)
          Proxy.newProxyInstance(
              getClass().getClassLoader(),
              new Class<?>[] {Connection.class},
              (proxy, method, args) ->
                  switch (method.getName()) {
                    case "isValid" -> ping();
                    case "isClosed" -> closed.get();
                    case "getAutoCommit" -> true;
                    case "close" -> {
                      if (closed.compareAndSet(false, true)) {
                        open.decrementAndGet();
                      }
                      yield null;
                    }
                    default -> null;
                  });
    }

    @Override
    public boolean acceptsURL(String url) {
      return url.equals("jdbc:counting:x");
    }

    @Override
    public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
      return new DriverPropertyInfo[0];
    }

    @Override
    public int getMajorVersion() {
      return 1;
    }

    @Override
    public int getMinorVersion() {
      return 0;
    }

    @Override
    public boolean jdbcCompliant() {
      return false;
    }

    @Override
    public java.util.logging.Logger getParentLogger() throws SQLFeatureNotSupportedException {
      throw new SQLFeatureNotSupportedException();
    }
  }

  private final CountingDriver driver = new CountingDriver();

  @BeforeEach
  void register() throws SQLException {
    DriverManager.registerDriver(driver);
  }

  @AfterEach
  void deregister() throws SQLException {
    driver.answer.countDown();
    DriverManager.deregisterDriver(driver);
  }

  @Test
  void aSlowKeepaliveDoesNotOpenConnectionsPastTheMaximum() throws Exception {
    try (var pool =
        VirtualConnectionPool.builder("jdbc:counting:x")
            .maxPoolSize(5)
            .minIdle(0)
            .keepaliveTime(Duration.ofMillis(200))
            .idleTimeout(Duration.ofHours(1))
            .build()) {
      List<Connection> held = new ArrayList<>();
      for (int i = 0; i < 5; i++) {
        held.add(pool.getConnection());
      }
      driver.slowPing = 5; // housekeeping has seen four connections and waits for the fifth
      for (Connection c : held) {
        c.close();
      }
      assertThat(driver.waiting.await(10, TimeUnit.SECONDS)).isTrue();

      List<Connection> again = new ArrayList<>();
      for (int i = 0; i < 4; i++) {
        again.add(pool.getConnection());
      }
      assertThat(driver.peak).hasValue(5);
      driver.answer.countDown();
      again.add(pool.getConnection()); // the one that was being pinged is back
      for (Connection c : again) {
        c.close();
      }
      assertThat(driver.peak).hasValue(5);
      assertThat(pool.stats().open()).isEqualTo(5);
    }
  }

  @Test
  void openingUpToMinIdleBesideABorrowerStaysWithinTheMaximum() throws Exception {
    try (var pool = VirtualConnectionPool.builder("jdbc:counting:x").maxPoolSize(2).minIdle(2).build()) {
      driver.slowConnect.set(true);
      CompletableFuture<Connection> borrower =
          CompletableFuture.supplyAsync(
              () -> {
                try {
                  return pool.getConnection();
                } catch (SQLException e) {
                  throw new IllegalStateException(e);
                }
              });
      assertThat(driver.waiting.await(10, TimeUnit.SECONDS)).isTrue();
      pool.tend(); // the borrower is still connecting
      driver.answer.countDown();
      borrower.get(10, TimeUnit.SECONDS).close();
      assertThat(driver.peak).hasValue(2);
    }
  }
}
