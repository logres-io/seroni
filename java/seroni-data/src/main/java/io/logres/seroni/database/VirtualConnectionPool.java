package io.logres.seroni.database;

import java.io.PrintWriter;
import java.sql.Connection;
import java.sql.Driver;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.sql.SQLFeatureNotSupportedException;
import java.sql.SQLNonTransientConnectionException;
import java.sql.SQLTransientConnectionException;
import java.time.Duration;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.Properties;
import java.util.concurrent.ConcurrentLinkedDeque;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.LongAdder;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * A JDBC connection pool built for virtual threads (ported from Seroni's {@code ConnectionPool}).
 *
 * <p>Key properties compared to platform-thread pools:
 *
 * <ul>
 *   <li><strong>Zero platform threads:</strong> housekeeping runs on one daemon virtual thread and
 *       optional leak detection spawns a virtual thread only when configured; no carrier threads
 *       are consumed and shutdown leaves zero lingering threads.
 *   <li><strong>Zero per-thread state:</strong> no {@code ThreadLocal} fast-lists that are built
 *       and discarded on every ephemeral virtual thread.
 *   <li><strong>LIFO idle stack + non-fair semaphore:</strong> recently used connections stay hot
 *       while older connections age out toward {@code idleTimeout} or {@code maxLifetime}.
 *   <li><strong>O(1) stats:</strong> {@link #stats()}, {@link #activeCount()}, and {@link
 *       #idleCount()} read atomic counters without scanning a shared bag.
 * </ul>
 */
public final class VirtualConnectionPool implements DataSource, AutoCloseable {

  private static final Logger LOG = LoggerFactory.getLogger(VirtualConnectionPool.class);

  /** Default maximum physical connection lifetime (30 minutes, staggered with ~2.5% jitter). */
  public static final Duration DEFAULT_MAX_LIFETIME = Duration.ofMinutes(30);

  /** Default idle eviction timeout (10 minutes). */
  public static final Duration DEFAULT_IDLE_TIMEOUT = Duration.ofMinutes(10);

  /** Default number of {@link java.sql.PreparedStatement}s cached per physical connection. */
  public static final int DEFAULT_STATEMENT_CACHE_SIZE = ConnectionStatementCache.DEFAULT_CAPACITY;

  /** A connection reused within this window is trusted without an extra {@code isValid} ping. */
  private static final long TRUSTED_NANOS = TimeUnit.MILLISECONDS.toNanos(500);

  private static final int VALIDATION_SECONDS = 5;

  private final String poolName;
  private final Driver driver;
  private final String url;
  private final Properties connectProperties;
  private final Map<String, String> exposedDriverProperties;
  private final int maxPoolSize;
  private final int minIdle;
  private final long connectionTimeoutMillis;
  private final long timeoutNanos;
  private final long idleNanos;
  private final long maxLifetimeNanos;
  private final long keepaliveNanos;
  private final long leakDetectionNanos;
  private final int statementCacheSize;
  private final long tendIntervalMillis;

  private final Semaphore permits;
  private final ConcurrentLinkedDeque<PooledEntry> idle = new ConcurrentLinkedDeque<>();
  private final AtomicInteger open = new AtomicInteger();
  private final AtomicInteger active = new AtomicInteger();
  private final AtomicInteger opened = new AtomicInteger();
  private final AtomicLong statementCacheEpoch = new AtomicLong();
  private final LongAdder totalBorrows = new LongAdder();
  private final LongAdder totalTimeouts = new LongAdder();
  private final LongAdder totalCreated = new LongAdder();
  private final LongAdder totalRetired = new LongAdder();
  private final LongAdder totalLeaks = new LongAdder();
  private final AtomicBoolean tending = new AtomicBoolean();
  private final Thread housekeeper;

  private volatile boolean closed;
  private volatile int loginTimeoutSeconds;
  private volatile @Nullable PrintWriter logWriter;

  static final class PooledEntry {
    final Connection connection;
    final long createdNanos;
    final long lifetimeNanos;
    final @Nullable ConnectionStatementCache statementCache;
    volatile long lastUsedNanos;
    volatile long lastValidatedNanos;
    volatile @Nullable AtomicBoolean leakReturned;
    volatile @Nullable Thread leakWatcher;

    PooledEntry(
        Connection connection,
        long createdNanos,
        long lifetimeNanos,
        @Nullable ConnectionStatementCache statementCache) {
      this.connection = connection;
      this.createdNanos = createdNanos;
      this.lifetimeNanos = lifetimeNanos;
      this.statementCache = statementCache;
      this.lastUsedNanos = createdNanos;
      this.lastValidatedNanos = createdNanos;
    }
  }

  /** Creates a builder for a pool targeting {@code url}. */
  public static Builder builder(String url) {
    return new Builder(url);
  }

  /** Fluent builder for {@link VirtualConnectionPool}. */
  public static final class Builder {
    private final String url;
    private String poolName = "seroni-db";
    private String username = "";
    private String password = "";
    private int maxPoolSize = 10;
    private int minIdle = 1;
    private Duration connectionTimeout = Duration.ofSeconds(5);
    private Duration idleTimeout = DEFAULT_IDLE_TIMEOUT;
    private Duration maxLifetime = DEFAULT_MAX_LIFETIME;
    private Duration keepaliveTime = Duration.ZERO;
    private Duration leakDetectionThreshold = Duration.ZERO;
    private int statementCacheSize = DEFAULT_STATEMENT_CACHE_SIZE;
    private final Map<String, String> driverProperties = new LinkedHashMap<>();

    private Builder(String url) {
      this.url = Objects.requireNonNull(url, "url");
    }

    public Builder poolName(String poolName) {
      this.poolName = Objects.requireNonNull(poolName, "poolName");
      return this;
    }

    public Builder username(String username) {
      this.username = Objects.requireNonNull(username, "username");
      return this;
    }

    public Builder password(String password) {
      this.password = Objects.requireNonNull(password, "password");
      return this;
    }

    public Builder maxPoolSize(int maxPoolSize) {
      this.maxPoolSize = maxPoolSize;
      return this;
    }

    public Builder minIdle(int minIdle) {
      this.minIdle = minIdle;
      return this;
    }

    public Builder connectionTimeout(Duration connectionTimeout) {
      this.connectionTimeout = Objects.requireNonNull(connectionTimeout, "connectionTimeout");
      return this;
    }

    public Builder idleTimeout(Duration idleTimeout) {
      this.idleTimeout = Objects.requireNonNull(idleTimeout, "idleTimeout");
      return this;
    }

    public Builder maxLifetime(Duration maxLifetime) {
      this.maxLifetime = Objects.requireNonNull(maxLifetime, "maxLifetime");
      return this;
    }

    public Builder keepaliveTime(Duration keepaliveTime) {
      this.keepaliveTime = Objects.requireNonNull(keepaliveTime, "keepaliveTime");
      return this;
    }

    public Builder leakDetectionThreshold(Duration leakDetectionThreshold) {
      this.leakDetectionThreshold =
          Objects.requireNonNull(leakDetectionThreshold, "leakDetectionThreshold");
      return this;
    }

    /**
     * Maximum number of {@link java.sql.PreparedStatement}s cached per physical connection (default
     * {@value #DEFAULT_STATEMENT_CACHE_SIZE}). Set to {@code 0} to disable statement caching.
     */
    public Builder statementCacheSize(int statementCacheSize) {
      this.statementCacheSize = statementCacheSize;
      return this;
    }

    public Builder driverProperty(String key, String value) {
      this.driverProperties.put(
          Objects.requireNonNull(key, "key"), Objects.requireNonNull(value, "value"));
      return this;
    }

    public VirtualConnectionPool build() throws SQLException {
      return new VirtualConnectionPool(this);
    }
  }

  private VirtualConnectionPool(Builder builder) throws SQLException {
    if (builder.maxPoolSize < 1) {
      throw new IllegalArgumentException("maxPoolSize must be >= 1, was " + builder.maxPoolSize);
    }
    if (builder.minIdle < 0 || builder.minIdle > builder.maxPoolSize) {
      throw new IllegalArgumentException(
          "minIdle must be 0 to maxPoolSize (" + builder.maxPoolSize + "), was " + builder.minIdle);
    }
    if (builder.statementCacheSize < 0) {
      throw new IllegalArgumentException(
          "statementCacheSize must be >= 0, was " + builder.statementCacheSize);
    }
    this.poolName = builder.poolName;
    this.url = builder.url;
    this.driver = DriverManager.getDriver(url);
    this.maxPoolSize = builder.maxPoolSize;
    this.minIdle = builder.minIdle;
    this.connectionTimeoutMillis = builder.connectionTimeout.toMillis();
    this.timeoutNanos = builder.connectionTimeout.toNanos();
    this.idleNanos = builder.idleTimeout.toNanos();
    this.maxLifetimeNanos = builder.maxLifetime.toNanos();
    this.keepaliveNanos = builder.keepaliveTime.toNanos();
    this.leakDetectionNanos = builder.leakDetectionThreshold.toNanos();
    this.statementCacheSize = builder.statementCacheSize;

    this.exposedDriverProperties =
        Collections.unmodifiableMap(new LinkedHashMap<>(builder.driverProperties));
    this.connectProperties = new Properties();
    this.connectProperties.putAll(builder.driverProperties);
    if (!builder.username.isEmpty()) {
      this.connectProperties.setProperty("user", builder.username);
    }
    if (!builder.password.isEmpty()) {
      this.connectProperties.setProperty("password", builder.password);
    }
    String loginProp = builder.driverProperties.get("loginTimeout");
    if (loginProp != null) {
      try {
        this.loginTimeoutSeconds = Integer.parseInt(loginProp);
      } catch (NumberFormatException ignored) {
        this.loginTimeoutSeconds = 0;
      }
    }

    this.permits = new Semaphore(maxPoolSize);
    this.tendIntervalMillis =
        tendIntervalMillis(builder.idleTimeout, builder.keepaliveTime, builder.maxLifetime);
    this.housekeeper =
        Thread.ofVirtual().name(poolName + "-housekeeper").start(this::housekeepLoop);
  }

  private static long tendIntervalMillis(
      Duration idleTimeout, Duration keepaliveTime, Duration maxLifetime) {
    long interval = 30_000L;
    if (!idleTimeout.isZero()) {
      interval = Math.min(interval, Math.clamp(idleTimeout.toMillis() / 2, 50L, 30_000L));
    }
    if (!keepaliveTime.isZero()) {
      interval = Math.min(interval, Math.clamp(keepaliveTime.toMillis() / 2, 50L, 30_000L));
    }
    if (!maxLifetime.isZero()) {
      interval = Math.min(interval, Math.clamp(maxLifetime.toMillis() / 4, 50L, 30_000L));
    }
    return interval;
  }

  private void housekeepLoop() {
    while (!closed) {
      try {
        Thread.sleep(tendIntervalMillis);
      } catch (InterruptedException e) {
        if (closed) {
          return;
        }
        Thread.currentThread().interrupt();
        return;
      }
      if (!closed && tending.compareAndSet(false, true)) {
        tend();
      }
    }
  }

  // ---- public metadata & O(1) stats -----------------------------------------------------------

  /** The pool's name (e.g. {@code fw-db-main}). */
  public String poolName() {
    return poolName;
  }

  /** Configured maximum number of open connections. */
  public int maxPoolSize() {
    return maxPoolSize;
  }

  /** Configured minimum number of idle connections maintained by housekeeping. */
  public int minIdle() {
    return minIdle;
  }

  /** Configured caller wait timeout in milliseconds. */
  public long connectionTimeoutMillis() {
    return connectionTimeoutMillis;
  }

  /** Configured per-connection prepared statement cache capacity ({@code 0} when disabled). */
  public int statementCacheSize() {
    return statementCacheSize;
  }

  long statementCacheEpoch() {
    return statementCacheEpoch.get();
  }

  void invalidateStatementCaches() {
    statementCacheEpoch.incrementAndGet();
  }

  /** Unmodifiable view of the non-secret driver properties configured on this pool. */
  public Map<String, String> driverProperties() {
    return exposedDriverProperties;
  }

  /** Current number of checked-out connections in O(1) with zero allocation. */
  public int activeCount() {
    return Math.max(0, active.get());
  }

  /** Current number of idle connections in O(1) with zero allocation. */
  public int idleCount() {
    int openNow = open.get();
    int activeNow = Math.max(0, active.get());
    return Math.max(0, openNow - activeNow);
  }

  /** Full snapshot of pool occupancy and lifetime counters. */
  public PoolStats stats() {
    int openNow = open.get();
    int activeNow = Math.max(0, active.get());
    int idleNow = Math.max(0, openNow - activeNow);
    return new PoolStats(
        maxPoolSize,
        openNow,
        activeNow,
        idleNow,
        permits.getQueueLength(),
        totalBorrows.sum(),
        totalTimeouts.sum(),
        totalCreated.sum(),
        totalRetired.sum(),
        totalLeaks.sum());
  }

  /** Whether {@link #close()} has been called on this pool. */
  public boolean isClosed() {
    return closed;
  }

  // ---- DataSource -----------------------------------------------------------------------------

  @Override
  public Connection getConnection() throws SQLException {
    return new PooledJdbcConnection(this, acquire());
  }

  @Override
  public Connection getConnection(String username, String password) throws SQLException {
    throw new SQLFeatureNotSupportedException(
        "Per-call credentials are not supported by VirtualConnectionPool");
  }

  @Override
  public @Nullable PrintWriter getLogWriter() {
    return logWriter;
  }

  @Override
  public void setLogWriter(@Nullable PrintWriter out) {
    this.logWriter = out;
  }

  @Override
  public void setLoginTimeout(int seconds) {
    this.loginTimeoutSeconds = seconds;
  }

  @Override
  public int getLoginTimeout() {
    return loginTimeoutSeconds;
  }

  @Override
  public java.util.logging.Logger getParentLogger() throws SQLFeatureNotSupportedException {
    throw new SQLFeatureNotSupportedException("VirtualConnectionPool uses SLF4J");
  }

  @Override
  public <T> T unwrap(Class<T> iface) throws SQLException {
    if (iface.isInstance(this)) {
      return iface.cast(this);
    }
    throw new SQLException("VirtualConnectionPool is not a wrapper for " + iface.getName());
  }

  @Override
  public boolean isWrapperFor(Class<?> iface) {
    return iface.isInstance(this);
  }

  // ---- lifecycle ------------------------------------------------------------------------------

  /** Closes all idle connections immediately and retires borrowed connections as they return. */
  @Override
  public void close() {
    if (closed) {
      return;
    }
    closed = true;
    housekeeper.interrupt();
    drain();
  }

  // ---- internal borrow/return/tend ------------------------------------------------------------

  PooledEntry acquire() throws SQLException {
    if (closed) {
      throw new SQLNonTransientConnectionException("Connection pool '" + poolName + "' is closed");
    }
    try {
      if (!permits.tryAcquire(timeoutNanos, TimeUnit.NANOSECONDS)) {
        totalTimeouts.increment();
        throw new SQLTransientConnectionException(
            poolName
                + " - Connection is not available, request timed out after "
                + connectionTimeoutMillis
                + "ms (all "
                + maxPoolSize
                + " connections in use)");
      }
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new SQLTransientConnectionException(
          poolName + " - Interrupted while waiting for a database connection", e);
    }

    if (closed) {
      permits.release();
      throw new SQLNonTransientConnectionException("Connection pool '" + poolName + "' is closed");
    }

    try {
      long now = System.nanoTime();
      PooledEntry pooled;
      // The permit bounds the borrowers, not the connections: housekeeping opens connections beside
      // them. So a new one also needs a place under the maximum. When there is none, a connection
      // is on its way back to the idle stack or being closed, and the borrower looks again.
      while (true) {
        while ((pooled = idle.pollFirst()) != null) {
          if (usable(pooled, now)) {
            pooled.lastUsedNanos = now;
            pooled.lastValidatedNanos = now;
            return markBorrowed(pooled);
          }
          retire(pooled);
        }
        if (reserve(maxPoolSize)) {
          return markBorrowed(connect(now));
        }
        if (closed) {
          throw new SQLNonTransientConnectionException(
              "Connection pool '" + poolName + "' is closed");
        }
        Thread.yield();
      }
    } catch (SQLException | RuntimeException | Error e) {
      permits.release();
      throw e;
    }
  }

  /** Counts a connection about to be opened, unless there are {@code limit} already. */
  private boolean reserve(int limit) {
    int now;
    do {
      now = open.get();
      if (now >= limit) {
        return false;
      }
    } while (!open.compareAndSet(now, now + 1));
    return true;
  }

  private PooledEntry markBorrowed(PooledEntry pooled) {
    active.incrementAndGet();
    totalBorrows.increment();
    if (leakDetectionNanos > 0) {
      long thresholdMs = TimeUnit.NANOSECONDS.toMillis(leakDetectionNanos);
      long sleepMs = Math.max(1L, TimeUnit.NANOSECONDS.toMillis(leakDetectionNanos));
      Exception stack = new Exception("Connection leak detection triggered");
      AtomicBoolean returned = new AtomicBoolean();
      pooled.leakReturned = returned;
      pooled.leakWatcher =
          Thread.ofVirtual()
              .name(poolName + "-leak-detector")
              .start(
                  () -> {
                    try {
                      Thread.sleep(sleepMs);
                    } catch (InterruptedException e) {
                      return;
                    }
                    if (!closed && !returned.get()) {
                      totalLeaks.increment();
                      LOG.warn(
                          "Database connection in pool '{}' held longer than {} ms",
                          poolName,
                          thresholdMs,
                          stack);
                    }
                  });
    }
    return pooled;
  }

  private static void cancelLeakWatcher(PooledEntry pooled) {
    AtomicBoolean returned = pooled.leakReturned;
    if (returned != null) {
      pooled.leakReturned = null;
      returned.set(true);
    }
    Thread watcher = pooled.leakWatcher;
    if (watcher != null) {
      pooled.leakWatcher = null;
      watcher.interrupt();
    }
  }

  void release(PooledEntry pooled) {
    cancelLeakWatcher(pooled);
    active.decrementAndGet();
    if (closed) {
      retire(pooled);
    } else {
      idle.addFirst(pooled);
      if (closed && idle.remove(pooled)) {
        retire(pooled);
      }
    }
    permits.release();
  }

  void discard(PooledEntry pooled) {
    cancelLeakWatcher(pooled);
    active.decrementAndGet();
    retire(pooled);
    permits.release();
  }

  private void drain() {
    PooledEntry pooled;
    while ((pooled = idle.pollFirst()) != null) {
      retire(pooled);
    }
  }

  private boolean usable(PooledEntry pooled, long now) {
    if (expired(pooled, now)) {
      return false;
    }
    return now - pooled.lastValidatedNanos <= TRUSTED_NANOS || alive(pooled);
  }

  /** Opens a connection in the place {@link #reserve} took; gives the place back on failure. */
  private PooledEntry connect(long now) throws SQLException {
    Connection connection = null;
    try {
      connection = driver.connect(url, connectProperties);
    } finally {
      if (connection == null) {
        open.decrementAndGet();
      }
    }
    if (connection == null) {
      throw new SQLNonTransientConnectionException("the JDBC driver refused the database URL");
    }
    totalCreated.increment();
    long lifetime = 0L;
    if (maxLifetimeNanos > 0) {
      // Stagger expiry across up to 16 connections (~2.5% jitter) so they do not all rotate at once.
      long sooner = (opened.getAndIncrement() & 15) * (maxLifetimeNanos / 640);
      lifetime = Math.max(1L, maxLifetimeNanos - sooner);
    }
    ConnectionStatementCache statementCache =
        statementCacheSize > 0
            ? new ConnectionStatementCache(
                connection, statementCacheSize, statementCacheEpoch.get())
            : null;
    return new PooledEntry(connection, now, lifetime, statementCache);
  }

  private void retire(PooledEntry pooled) {
    totalRetired.increment();
    try {
      if (pooled.statementCache != null) {
        pooled.statementCache.closeAll();
      }
      pooled.connection.close();
    } catch (SQLException e) {
      LOG.debug("Ignoring error closing retired connection in pool '{}'", poolName, e);
    } finally {
      open.decrementAndGet(); // its place is free once the server has the connection back
    }
  }

  /**
   * Proactively retires connections past {@code maxLifetime}, evicts idle connections past {@code
   * idleTimeout} down to {@code minIdle}, pings idle connections past {@code keepaliveTime}, and
   * warms connections up to {@code minIdle}. Package-private for deterministic tests.
   */
  void tend() {
    try {
      if (closed || !permits.tryAcquire()) {
        return;
      }
      try {
        // One connection at a time: this holds one permit, so it may keep one connection from the
        // borrowers. Holding more would leave them to open others past the maximum.
        for (Iterator<PooledEntry> oldest = idle.descendingIterator(); !closed && oldest.hasNext(); ) {
          PooledEntry pooled = oldest.next();
          if (needsTending(pooled, System.nanoTime()) && idle.remove(pooled)) {
            tend(pooled);
          }
        }
        while (!closed && reserve(minIdle)) {
          idle.addLast(connect(System.nanoTime()));
        }
        if (closed) {
          drain();
        }
      } catch (SQLException e) {
        LOG.warn("Opening a database connection to keep min-idle failed in pool '{}'", poolName, e);
      } finally {
        permits.release();
      }
    } finally {
      tending.set(false);
    }
  }

  private boolean needsTending(PooledEntry pooled, long now) {
    return expired(pooled, now)
        || idledOut(pooled, now)
        || (keepaliveNanos > 0 && now - pooled.lastValidatedNanos >= keepaliveNanos);
  }

  private static boolean expired(PooledEntry pooled, long now) {
    return pooled.lifetimeNanos > 0 && now - pooled.createdNanos > pooled.lifetimeNanos;
  }

  private boolean idledOut(PooledEntry pooled, long now) {
    return idleNanos > 0 && open.get() > minIdle && now - pooled.lastUsedNanos > idleNanos;
  }

  /** Retires a connection taken from the idle stack, or puts it back when a ping finds it alive. */
  private void tend(PooledEntry pooled) {
    long now = System.nanoTime();
    if (expired(pooled, now) || idledOut(pooled, now) || !alive(pooled)) {
      retire(pooled);
      return;
    }
    pooled.lastValidatedNanos = now;
    idle.addLast(pooled);
  }

  private static boolean alive(PooledEntry pooled) {
    try {
      return pooled.connection.isValid(VALIDATION_SECONDS);
    } catch (SQLException e) {
      return false;
    }
  }
}
