package io.logres.seroni.database;

import io.logres.seroni.config.Config;
import io.logres.seroni.config.Secret;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.Instances;
import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.core.TracingSettings;
import io.logres.seroni.metrics.Metrics;
import java.sql.SQLException;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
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

  /**
   * Declares the {@code database} module on an application for linear assembly, with its instances
   * named in code (env-files contract, section 7). Each instance's keys are ordinary settings:
   * {@code database.instances.<name>.url}, {@code .username}, {@code .password} (a secret), {@code
   * .pool.max}, {@code .migrate} and the others of {@link InstanceSettings}.
   *
   * @param app the application
   * @param names the instance names; the first is the default, and migrations run on it. None
   *     declares one instance, {@code main}.
   * @throws IllegalArgumentException for a name that is not a valid key segment, or one given twice
   */
  public static void declare(App app, String... names) {
    Declarer d = app.module(ID);
    Map<String, InstanceSettings> byName = new LinkedHashMap<>();
    for (String name : Instances.names(ID, names)) {
      byName.put(name, InstanceSettings.declare(d, name));
    }
    d.contribute(Declared.class, new Declared(byName));
  }

  /** The instances the application named and their declared settings, contributed by {@link #declare}. */
  record Declared(Map<String, InstanceSettings> instances) {}

  /**
   * Builds all declared {@code database} instances, applies all declared {@link MigrationSet}s to
   * the default instance (the first named), registers {@code database:<name>} health checks, and
   * closes pools on shutdown.
   */
  public static Databases build(Boot boot) {
    Map<String, InstanceSettings> declared =
        boot.contributions(Declared.class).stream()
            .findFirst()
            .map(Declared::instances)
            .orElseThrow(() -> new IllegalStateException("Databases.declare(app) was not called"));
    Instances<Database> instances =
        Instances.build(
            Database.class,
            ID,
            List.copyOf(declared.keySet()),
            (name, built) ->
                createInstance(
                    name,
                    java.util.Objects.requireNonNull(declared.get(name)),
                    boot.config(),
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
      String name,
      InstanceSettings in,
      Config config,
      boolean spans,
      Metrics metrics,
      MonotonicClock clock) {
    String url = config.get(in.url());
    String username = config.get(in.username());
    Secret password = config.find(in.password()).orElse(Secret.of(""));
    int max = config.get(in.poolMax());
    int minIdle = config.get(in.poolMinIdle());
    Duration connectTimeout = config.get(in.poolConnectTimeout());
    Duration loginTimeout = config.get(in.poolLoginTimeout());
    Duration idleTimeout = config.get(in.poolIdleTimeout());
    Duration maxLifetime = config.get(in.poolMaxLifetime());
    Duration keepalive = config.get(in.poolKeepalive());
    Duration leakDetection = config.get(in.poolLeakDetection());
    boolean migrate = config.get(in.migrate());

    // min-idle against pool.max: the one range that needs two values; each range alone is checked
    // when configuration loads.
    if (max >= 1 && max <= MAX_POOL && minIdle > max) {
      throw new StartupException(
          List.of(
              new Problem(
                  ID,
                  in.poolMinIdle().key(),
                  config.sourceOf(in.poolMinIdle()),
                  "must be 0 to pool.max (" + max + "), was " + minIdle,
                  null)));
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
   * @return the first instance named in code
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
