package io.logres.seroni.database;

import io.logres.seroni.config.InstanceConfig;
import io.logres.seroni.config.Secret;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Instances;
import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.core.TracingSettings;
import io.logres.seroni.metrics.Metrics;
import java.sql.SQLException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;

/** The registry of named database instances. */
public final class Databases implements AutoCloseable {

  /** The module id. */
  public static final String ID = "database";

  /** The largest {@code pool.max} accepted. */
  static final int MAX_POOL = 1000;

  /** The shortest {@code pool.connect-timeout} accepted. */
  static final Duration MIN_CONNECT_TIMEOUT = Duration.ofMillis(250);

  /** The longest {@code pool.connect-timeout} accepted. */
  static final Duration MAX_CONNECT_TIMEOUT = Duration.ofMinutes(5);

  /** The shortest {@code pool.login-timeout} accepted (the JDBC driver counts whole seconds). */
  static final Duration MIN_LOGIN_TIMEOUT = Duration.ofSeconds(1);

  /** The longest {@code pool.login-timeout} accepted. */
  static final Duration MAX_LOGIN_TIMEOUT = Duration.ofMinutes(5);

  /** The default {@code pool.login-timeout}. */
  static final Duration DEFAULT_LOGIN_TIMEOUT = Duration.ofSeconds(10);

  private final Instances<Database> instances;

  Databases(Instances<Database> instances) {
    this.instances = instances;
  }

  /** Declares the {@code database} module on an application for linear assembly. */
  public static void declare(App app) {
    app.module(ID);
  }

  /**
   * Builds all configured {@code database} instances, applies all declared {@link MigrationSet}s to
   * the default instance, registers {@code database:<name>} health checks, and closes pools on
   * shutdown.
   */
  public static Databases build(Boot boot) {
    Instances<Database> instances =
        Instances.build(
            Database.class,
            ID,
            "database",
            boot.config(),
            (name, section, built) ->
                createInstance(
                    name,
                    section,
                    boot.config().get(TracingSettings.DATABASE),
                    boot.metrics(),
                    boot.monotonicClock()));
    try {
      migrate(instances, boot.contributions(MigrationSet.class));
    } catch (StartupException e) {
      instances.close();
      throw e;
    }
    Databases databases = new Databases(instances);
    boot.onClose(ID, databases);
    for (String name : databases.names()) {
      Database db = databases.get(name);
      boot.health().add("database:" + name, db::ping);
    }
    return databases;
  }

  static void migrate(Instances<Database> instances, List<MigrationSet> sets) {
    if (sets.isEmpty() || instances.names().isEmpty()) {
      return;
    }
    Database target = instances.defaultInstance();
    if (!target.migrates()) {
      return;
    }
    Migrations.apply(target.name(), target.pooledDataSource(), sets);
  }

  static Database createInstance(
      String name, InstanceConfig config, boolean spans, Metrics metrics, MonotonicClock clock) {
    String url = config.string("url");
    String username = config.string("username", "");
    Secret password = config.findSecret("password").orElse(Secret.of(""));
    InstanceConfig pool = config.section("pool");
    int max = pool.integer("max", 10);
    int minIdle = pool.integer("min-idle", 1);
    Duration connectTimeout = pool.duration("connect-timeout", Duration.ofSeconds(5));
    Duration loginTimeout = pool.duration("login-timeout", DEFAULT_LOGIN_TIMEOUT);
    Duration idleTimeout = pool.duration("idle-timeout", VirtualConnectionPool.DEFAULT_IDLE_TIMEOUT);
    Duration maxLifetime = pool.duration("max-lifetime", VirtualConnectionPool.DEFAULT_MAX_LIFETIME);
    Duration keepalive = pool.duration("keepalive", Duration.ZERO);
    Duration leakDetection = pool.duration("leak-detection", Duration.ZERO);
    boolean migrate = config.bool("migrate", true);

    // Checked before any connection is opened; every problem of the instance at once.
    List<Problem> problems = new ArrayList<>();
    boolean maxValid = max >= 1 && max <= MAX_POOL;
    if (!maxValid) {
      problems.add(outOfRange(pool, "max", "must be 1 to 1000, was " + max));
    }
    // against pool.max only when that is valid, so one wrong value is one problem
    if (minIdle < 0 || (maxValid && minIdle > max)) {
      problems.add(outOfRange(pool, "min-idle", "must be 0 to pool.max (" + max + "), was " + minIdle));
    }
    if (connectTimeout.compareTo(MIN_CONNECT_TIMEOUT) < 0
        || connectTimeout.compareTo(MAX_CONNECT_TIMEOUT) > 0) {
      problems.add(outOfRange(pool, "connect-timeout", "must be 250ms to 5m, was " + connectTimeout));
    }
    if (loginTimeout.compareTo(MIN_LOGIN_TIMEOUT) < 0
        || loginTimeout.compareTo(MAX_LOGIN_TIMEOUT) > 0
        || loginTimeout.toMillis() % 1000 != 0) {
      problems.add(
          outOfRange(pool, "login-timeout", "must be 1s to 5m in whole seconds, was " + loginTimeout));
    }
    if (idleTimeout.isNegative()) {
      problems.add(outOfRange(pool, "idle-timeout", "must be >= 0s, was " + idleTimeout));
    }
    if (maxLifetime.isNegative()) {
      problems.add(outOfRange(pool, "max-lifetime", "must be >= 0s, was " + maxLifetime));
    }
    if (keepalive.isNegative()) {
      problems.add(outOfRange(pool, "keepalive", "must be >= 0s, was " + keepalive));
    }
    if (leakDetection.isNegative()) {
      problems.add(outOfRange(pool, "leak-detection", "must be >= 0s, was " + leakDetection));
    }
    if (!problems.isEmpty()) {
      throw new StartupException(problems);
    }

    VirtualConnectionPool.Builder poolBuilder =
        VirtualConnectionPool.builder(url)
            .poolName("fw-db-" + name)
            .username(username)
            .password(password.reveal())
            .maxPoolSize(max)
            .minIdle(minIdle)
            .connectionTimeout(connectTimeout)
            .idleTimeout(idleTimeout)
            .maxLifetime(maxLifetime)
            .keepaliveTime(keepalive)
            .leakDetectionThreshold(leakDetection)
            // The driver's own limit for one attempt (pgjdbc "loginTimeout", seconds): without it a
            // server that accepts the connection and never answers holds the attempt for ever.
            .driverProperty("loginTimeout", String.valueOf(loginTimeout.toSeconds()));
    // Enable server-side prepared statements and statement caching on PostgreSQL so repeated
    // queries skip parse/bind overhead (Seroni benchmark lesson).
    if (url.startsWith("jdbc:postgresql:")) {
      if (!url.contains("prepareThreshold=")) {
        poolBuilder.driverProperty("prepareThreshold", "1");
      }
      if (!url.contains("preparedStatementCacheQueries=")) {
        poolBuilder.driverProperty("preparedStatementCacheQueries", "256");
      }
      if (!url.contains("preparedStatementCacheSizeMiB=")) {
        poolBuilder.driverProperty("preparedStatementCacheSizeMiB", "5");
      }
    }

    VirtualConnectionPool pooled;
    try {
      pooled = poolBuilder.build();
    } catch (SQLException e) {
      throw new IllegalStateException(
          "cannot connect to database instance '" + name + "': " + e.getMessage(), e);
    }
    Database db;
    try {
      db = new Database(name, pooled, migrate, new StatementTracer(name, url, spans, metrics, clock, pooled));
    } catch (RuntimeException e) {
      pooled.close();
      throw e;
    }
    try {
      db.ping();
    } catch (SQLException | RuntimeException e) {
      pooled.close();
      throw new IllegalStateException(
          "cannot connect to database instance '"
              + name
              + "': "
              + e.getMessage()
              + (timedOut(e)
                  ? " (limits: pool.connect-timeout "
                      + connectTimeout
                      + ", pool.login-timeout "
                      + loginTimeout
                      + "; the database is not answering, check the url and that it is running)"
                  : ""),
          e);
    }
    return db;
  }

  private static boolean timedOut(Throwable t) {
    for (Throwable c = t; c != null; c = c.getCause()) {
      String m = c.getMessage();
      if (m != null && m.toLowerCase(java.util.Locale.ROOT).contains("timed out")) {
        return true;
      }
    }
    return false;
  }

  private static Problem outOfRange(InstanceConfig section, String key, String message) {
    return new Problem(ID, section.path() + "." + key, section.sourceOf(key), message, null);
  }

  /**
   * Returns the named instance.
   *
   * @param name the instance name
   * @return the instance
   * @throws IllegalArgumentException naming the known instances when there is no such instance
   */
  public Database get(String name) {
    return instances.get(name);
  }

  /**
   * The default instance, the one migrations run on.
   *
   * @return the instance named by {@code database.default}, or the only instance
   * @throws IllegalStateException when no instance is configured
   */
  public Database defaultInstance() {
    return instances.defaultInstance();
  }

  /**
   * The configured instance names.
   *
   * @return names in configuration order
   */
  public Set<String> names() {
    return instances.names();
  }

  /** Closes every pool. */
  @Override
  public void close() {
    instances.close();
  }
}
