package io.logres.seroni.database;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.concurrent.Callable;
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
  private final DataSource pooledDataSource;
  private final boolean migrate;

  Database(String name, VirtualConnectionPool pool, boolean migrate, StatementTracer tracer) {
    this.name = name;
    this.pool = pool;
    this.dataSource = new TracedDataSource(pool, tracer, true);
    this.pooledDataSource = new TracedDataSource(pool, tracer, false);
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
   * <p>While {@link #onConnection} is running on the thread, {@code getConnection()} answers with a
   * view of the caller's connection instead of one of the pool: this is how a use case's reads
   * ({@code Repository.find}) see the caller's transaction in a joined run. Anything that begins a
   * transaction of its own must use {@link #pooledDataSource()} instead.
   *
   * @return the data source
   */
  public DataSource dataSource() {
    return dataSource;
  }

  /**
   * The same pool as {@link #dataSource()}, timed and traced the same way, but whose connections
   * are always of the pool, whatever {@link #onConnection} is running on the thread: a connection
   * of the pool, whatever transaction the caller is in. For framework code that begins a
   * transaction of its own (a worker, a migration, the runner's own commit) or reads state that is
   * not part of a use case's transaction (a feature flag, a lock, a session). For framework use.
   *
   * @return the data source
   */
  public DataSource pooledDataSource() {
    return pooledDataSource;
  }

  /**
   * Runs {@code work} so that, on this thread, {@code dataSource().getConnection()} of this
   * instance answers with a view of {@code callers}, the caller's connection in its transaction.
   * The runner calls it around the load and execute phases of a joined run, so that a use case's
   * reads run in the caller's transaction and take no second connection from the pool. For
   * framework use.
   *
   * <p>The view passes every call on to {@code callers}, so what is run through it is timed and
   * traced as on the caller's connection. {@code close()} does nothing to {@code callers}.
   * {@code commit()}, {@code rollback()}, {@code rollback(Savepoint)}, {@code setAutoCommit(true)},
   * {@code abort} and a change of the isolation level throw {@link SQLException}: the transaction
   * is the caller's. {@code setAutoCommit(false)} does nothing. Another {@code Database} instance
   * is not affected, and neither is {@link #pooledDataSource()}.
   *
   * <p>The binding lasts as long as {@code work} and covers threads forked inside it, which inherit
   * it: such a thread shares the one connection, and a connection is not safe to use from two
   * threads at once, so do not read in parallel inside the phase.
   *
   * @param <T> what the work returns
   * @param callers the caller's connection, in a transaction
   * @param work the work
   * @return what the work returns
   * @throws Exception whatever the work throws
   */
  public <T> T onConnection(Connection callers, Callable<T> work) throws Exception {
    CallersBinding binding = new CallersBinding(dataSource, callers, CallersBinding.current());
    return ScopedValue.where(CallersBinding.BOUND, binding).call(work::call);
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
    try (Connection c = pooledDataSource.getConnection();
        Statement s = c.createStatement()) {
      s.execute("SELECT 1");
    }
  }

  /**
   * Whether a table (or other relation) exists. In a joined run ({@link #onConnection}) it asks
   * on the caller's connection, so it sees a table the caller's transaction created.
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
