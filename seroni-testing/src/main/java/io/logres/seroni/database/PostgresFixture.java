package io.logres.seroni.database;

import io.zonky.test.db.postgres.embedded.EmbeddedPostgres;
import java.io.IOException;
import java.net.ServerSocket;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.atomic.AtomicInteger;
import org.jspecify.annotations.Nullable;

/**
 * A real PostgreSQL 18 for one test class, backed by an embedded PostgreSQL instance (no Docker
 * required) or by {@code FW_TEST_DATABASE_URL} when set in CI. One embedded PostgreSQL server is
 * started per JVM and each {@link #start()} allocates an isolated database dropped on {@link
 * #close()}.
 */
public final class PostgresFixture implements AutoCloseable {

  private static final int DEV_POSTGRES_PORT = 15432;
  private static final int DEV_HTTP_PORT = 8080;
  private static final AtomicInteger DB_SEQ = new AtomicInteger();

  private static final Object SERVER_LOCK = new Object();
  private static final Set<String> ACTIVE_DATABASES = new HashSet<>();
  private static @Nullable EmbeddedPostgres sharedEmbedded;
  private static int sharedPort;

  private final String host;
  private final int port;
  private final String database;
  private final String adminDatabase;
  private final String user;
  private final String pass;
  private final boolean ownsDatabase;

  private PostgresFixture(
      String host,
      int port,
      String database,
      String adminDatabase,
      String user,
      String pass,
      boolean ownsDatabase) {
    this.host = host;
    this.port = port;
    this.database = database;
    this.adminDatabase = adminDatabase;
    this.user = user;
    this.pass = pass;
    this.ownsDatabase = ownsDatabase;
  }

  /** Starts (or connects to) PostgreSQL 18 and creates an isolated database for the test class. */
  public static PostgresFixture start() {
    String envUrl = System.getenv("FW_TEST_DATABASE_URL");
    if (envUrl != null && !envUrl.isBlank()) {
      return startExternal(envUrl.trim());
    }
    int port = ensureEmbeddedStarted();
    String dbName;
    synchronized (SERVER_LOCK) {
      dbName = ACTIVE_DATABASES.add("test") ? "test" : "fw_test_" + DB_SEQ.incrementAndGet();
      ACTIVE_DATABASES.add(dbName);
    }
    PostgresFixture fx =
        new PostgresFixture("127.0.0.1", port, dbName, "postgres", "postgres", "postgres", true);
    fx.executeOnAdmin("DROP DATABASE IF EXISTS " + dbName + " WITH (FORCE)");
    fx.executeOnAdmin("CREATE DATABASE " + dbName);
    return fx;
  }

  private static PostgresFixture startExternal(String raw) {
    String normalized = raw.startsWith("jdbc:") ? raw.substring("jdbc:".length()) : raw;
    URI uri = URI.create(normalized);
    String scheme = uri.getScheme();
    if (!"postgres".equals(scheme) && !"postgresql".equals(scheme)) {
      throw new IllegalArgumentException(
          "FW_TEST_DATABASE_URL must be a postgres:// or postgresql:// URL");
    }
    int port = uri.getPort() > 0 ? uri.getPort() : 5432;
    if (port == DEV_POSTGRES_PORT) {
      throw new IllegalArgumentException(
          "FW_TEST_DATABASE_URL points at port 15432; tests never use the development database");
    }
    String host = uri.getHost() != null ? uri.getHost() : "127.0.0.1";
    String adminDb =
        uri.getPath() != null && uri.getPath().length() > 1 ? uri.getPath().substring(1) : "postgres";
    String user = "postgres";
    String pass = "postgres";
    if (uri.getRawUserInfo() != null) {
      int colon = uri.getRawUserInfo().indexOf(':');
      if (colon >= 0) {
        user = URLDecoder.decode(uri.getRawUserInfo().substring(0, colon), StandardCharsets.UTF_8);
        pass = URLDecoder.decode(uri.getRawUserInfo().substring(colon + 1), StandardCharsets.UTF_8);
      } else {
        user = URLDecoder.decode(uri.getRawUserInfo(), StandardCharsets.UTF_8);
      }
    }
    String dbName = "fw_test_" + ProcessHandle.current().pid() + "_" + DB_SEQ.incrementAndGet();
    PostgresFixture fx = new PostgresFixture(host, port, dbName, adminDb, user, pass, true);
    fx.executeOnAdmin("CREATE DATABASE " + dbName);
    return fx;
  }

  private static int ensureEmbeddedStarted() {
    synchronized (SERVER_LOCK) {
      if (sharedEmbedded != null) {
        return sharedPort;
      }
      try {
        int port = freePort();
        EmbeddedPostgres pg =
            EmbeddedPostgres.builder()
                .setPort(port)
                .setServerConfig("fsync", "off")
                .setServerConfig("synchronous_commit", "off")
                .setServerConfig("full_page_writes", "off")
                .setServerConfig("max_connections", "200")
                .start();
        enforcePasswordAuth(pg.getPort());
        sharedEmbedded = pg;
        sharedPort = pg.getPort();
        Runtime.getRuntime()
            .addShutdownHook(
                new Thread(
                    () -> {
                      try {
                        pg.close();
                      } catch (IOException ignored) {
                        // best effort on JVM exit
                      }
                    },
                    "fw-embedded-pg-shutdown"));
        return sharedPort;
      } catch (IOException e) {
        throw new IllegalStateException("failed to start embedded PostgreSQL 18", e);
      }
    }
  }

  private static void enforcePasswordAuth(int port) throws IOException {
    String url = "jdbc:postgresql://127.0.0.1:" + port + "/postgres";
    try (Connection c = DriverManager.getConnection(url, "postgres", "postgres");
        Statement s = c.createStatement()) {
      s.execute("ALTER ROLE postgres WITH PASSWORD 'postgres'");
      String dataDir;
      try (ResultSet rs = s.executeQuery("SHOW data_directory")) {
        rs.next();
        dataDir = rs.getString(1);
      }
      Path hba = Path.of(dataDir, "pg_hba.conf");
      Files.writeString(
          hba,
          """
          local all all trust
          host all all 127.0.0.1/32 scram-sha-256
          host all all ::1/128 scram-sha-256
          """,
          StandardCharsets.UTF_8);
      s.execute("SELECT pg_reload_conf()");
    } catch (SQLException e) {
      throw new IOException("failed to configure password authentication on embedded PostgreSQL", e);
    }
  }

  private static int freePort() throws IOException {
    for (int i = 0; i < 20; i++) {
      try (ServerSocket ss = new ServerSocket(0)) {
        int p = ss.getLocalPort();
        if (p != DEV_POSTGRES_PORT && p != DEV_HTTP_PORT) {
          return p;
        }
      }
    }
    throw new IOException("could not find a free localhost port");
  }

  /** JDBC URL of this fixture's isolated database. */
  public String jdbcUrl() {
    return jdbcUrl(database);
  }

  /** JDBC URL of another database on the same server. */
  public String jdbcUrl(String otherDatabase) {
    return "jdbc:postgresql://" + host + ":" + port + "/" + otherDatabase;
  }

  /** The user name. */
  public String username() {
    return user;
  }

  /** The password. */
  public String password() {
    return pass;
  }

  /**
   * Standard environment variables configuring the default {@code main} database instance
   * ({@code DATABASE_INSTANCES_MAIN_URL}, {@code _USERNAME}, {@code _PASSWORD}).
   */
  public java.util.Map<String, String> env() {
    return env("main");
  }

  /**
   * Environment variables configuring a named database instance ({@code
   * DATABASE_INSTANCES_<NAME>_URL}, {@code _USERNAME}, {@code _PASSWORD}).
   */
  public java.util.Map<String, String> env(String instanceName) {
    String prefix =
        "DATABASE_INSTANCES_"
            + instanceName.toUpperCase(java.util.Locale.ROOT).replace('-', '_')
            + "_";
    return java.util.Map.of(
        prefix + "URL", jdbcUrl(),
        prefix + "USERNAME", username(),
        prefix + "PASSWORD", password());
  }

  /** Runs SQL as the superuser on the fixture's database. */
  public void execute(String sql) {
    execute(jdbcUrl(), sql);
  }

  /** Runs SQL as the superuser on the named database URL. */
  public void execute(String url, String sql) {
    try (Connection c = DriverManager.getConnection(url, username(), password());
        Statement s = c.createStatement()) {
      s.execute(sql);
    } catch (SQLException e) {
      throw new IllegalStateException(e);
    }
  }

  private void executeOnAdmin(String sql) {
    execute(jdbcUrl(adminDatabase), sql);
  }

  /** Creates a database on the server. */
  public void createDatabase(String name) {
    executeOnAdmin("CREATE DATABASE " + name);
  }

  /** Empties this fixture's public schema so the next test starts clean. */
  public void reset() {
    execute("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  }

  /** Reads a single value. */
  public @Nullable String query(String sql) {
    try (Connection c = DriverManager.getConnection(jdbcUrl(), username(), password());
        Statement s = c.createStatement();
        java.sql.ResultSet rs = s.executeQuery(sql)) {
      return rs.next() ? rs.getString(1) : null;
    } catch (SQLException e) {
      throw new IllegalStateException(e);
    }
  }

  @Override
  public void close() {
    if (ownsDatabase) {
      try {
        executeOnAdmin("DROP DATABASE IF EXISTS " + database + " WITH (FORCE)");
      } catch (RuntimeException ignored) {
        // best effort cleanup; the JVM shutdown hook stops the embedded server
      } finally {
        synchronized (SERVER_LOCK) {
          ACTIVE_DATABASES.remove(database);
        }
      }
    }
  }
}
