package io.logres.seroni.database;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import javax.sql.DataSource;

/**
 * One named database instance: a virtual-thread {@link VirtualConnectionPool} over the PostgreSQL
 * JDBC driver.
 *
 * <p>Every statement run through {@link #dataSource()} is timed ({@code
 * fw_db_query_duration_seconds}, {@code fw_db_query_errors_total}) and, inside a trace and with
 * {@code tracing.database} on, is a {@code CLIENT} span beneath the active span, named {@code db
 * {query}} (tracing contract, sections 6.4 and 10). The span carries the statement text as it was
 * written, with its placeholders, and never a value bound to one.
 */
public final class Database implements AutoCloseable {

  private final String name;
  private final VirtualConnectionPool pool;
  private final DataSource dataSource;
  private final boolean migrate;

  Database(String name, VirtualConnectionPool pool, boolean migrate, StatementTracer tracer) {
    this.name = name;
    this.pool = pool;
    this.dataSource = new TracedDataSource(pool, tracer);
    this.migrate = migrate;
  }

  /**
   * The instance name.
   *
   * @return the name used in configuration
   */
  public String name() {
    return name;
  }

  /**
   * The pooled data source. Connections must be closed to return them to the pool.
   *
   * <p>It is the pool behind a wrapper that times and traces what is run: the connections and
   * statements it gives are wrappers too, and each passes every call on to the pool's own object.
   * The driver and the pool are reached the JDBC way, {@code connection.unwrap(PGConnection.class)}
   * and {@code dataSource.unwrap(VirtualConnectionPool.class)}; what is run on an unwrapped object
   * is not seen. A {@code ResultSet} is not wrapped.
   *
   * @return the data source
   */
  public DataSource dataSource() {
    return dataSource;
  }

  /**
   * Live O(1) snapshot of the underlying connection pool's occupancy and lifetime counters.
   *
   * @return the pool stats snapshot
   */
  public PoolStats poolStats() {
    return pool.stats();
  }

  /**
   * Whether migrations may run on this instance (when it is the default instance).
   *
   * @return the {@code migrate} setting
   */
  public boolean migrates() {
    return migrate;
  }

  /**
   * Checks that the database answers.
   *
   * @throws SQLException when it does not
   */
  public void ping() throws SQLException {
    try (Connection c = dataSource.getConnection();
        Statement s = c.createStatement()) {
      s.execute("SELECT 1");
    }
  }

  /**
   * Whether a table (or other relation) exists.
   *
   * @param qualifiedName the table name, optionally schema-qualified
   * @return true when it exists
   * @throws SQLException on a database error
   */
  public boolean tableExists(String qualifiedName) throws SQLException {
    try (Connection c = dataSource.getConnection();
        PreparedStatement s = c.prepareStatement("SELECT to_regclass(?) IS NOT NULL")) {
      s.setString(1, qualifiedName);
      try (ResultSet rs = s.executeQuery()) {
        return rs.next() && rs.getBoolean(1);
      }
    }
  }

  /**
   * Fails start-up unless a table exists. For modules whose code needs a table on a database
   * instance that is not the default one, where migrations do not run.
   *
   * @param qualifiedName the table name
   * @param needer a description of who needs it, for the message
   * @throws IllegalStateException when the table is missing, or the check fails
   */
  public void requireTable(String qualifiedName, String needer) {
    try {
      if (!tableExists(qualifiedName)) {
        throw new IllegalStateException(
            needer
                + " needs table '"
                + qualifiedName
                + "' in database instance '"
                + name
                + "', but it does not exist; migrations do not run on this instance, "
                + "so create the table yourself or use the default database instance");
      }
    } catch (SQLException e) {
      throw new IllegalStateException(
          "cannot check for table '" + qualifiedName + "' in database instance '" + name + "'", e);
    }
  }

  /** Closes the pool. */
  @Override
  public void close() {
    pool.close();
  }
}
