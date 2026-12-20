package io.logres.seroni.database;

import java.io.PrintWriter;
import java.sql.Connection;
import java.sql.ConnectionBuilder;
import java.sql.SQLException;
import java.sql.SQLFeatureNotSupportedException;
import java.sql.ShardingKeyBuilder;
import java.util.logging.Logger;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;

/**
 * The data source an instance hands out: the pool, with every connection it gives wrapped so that
 * the statements run on it are timed and traced ({@link StatementTracer}). A hand-written delegate:
 * every method of {@link DataSource} is passed to the pool as it is.
 *
 * <p>{@link #unwrap} follows the JDBC rule: asked for an interface this object implements it
 * returns itself, and for anything else it asks the pool, so {@code
 * unwrap(VirtualConnectionPool.class)} still reaches the pool.
 */
final class TracedDataSource implements DataSource {

  private final DataSource pool;
  private final StatementTracer tracer;
  private final boolean honoursCaller;

  TracedDataSource(DataSource pool, StatementTracer tracer) {
    this(pool, tracer, false);
  }

  /**
   * Creates the data source.
   *
   * @param pool the pool
   * @param tracer times and traces the statements
   * @param honoursCaller whether {@link Database#onConnection} binds a caller's connection here
   */
  TracedDataSource(DataSource pool, StatementTracer tracer, boolean honoursCaller) {
    this.pool = pool;
    this.tracer = tracer;
    this.honoursCaller = honoursCaller;
  }

  @Override
  public Connection getConnection() throws SQLException {
    if (honoursCaller) {
      Connection callers = CallersBinding.of(this);
      if (callers != null) {
        return new CallersConnection(callers);
      }
    }
    long start = tracer.now();
    Connection taken;
    try {
      taken = pool.getConnection();
    } finally {
      tracer.waited(start);
    }
    return new TracedConnection(taken, tracer);
  }

  @Override
  public Connection getConnection(String username, String password) throws SQLException {
    long start = tracer.now();
    Connection taken;
    try {
      taken = pool.getConnection(username, password);
    } finally {
      tracer.waited(start);
    }
    return new TracedConnection(taken, tracer);
  }

  @Override
  public @Nullable PrintWriter getLogWriter() throws SQLException {
    return pool.getLogWriter();
  }

  @Override
  public void setLogWriter(@Nullable PrintWriter out) throws SQLException {
    pool.setLogWriter(out);
  }

  @Override
  public void setLoginTimeout(int seconds) throws SQLException {
    pool.setLoginTimeout(seconds);
  }

  @Override
  public int getLoginTimeout() throws SQLException {
    return pool.getLoginTimeout();
  }

  @Override
  public Logger getParentLogger() throws SQLFeatureNotSupportedException {
    return pool.getParentLogger();
  }

  @Override
  public ConnectionBuilder createConnectionBuilder() throws SQLException {
    return pool.createConnectionBuilder();
  }

  @Override
  public ShardingKeyBuilder createShardingKeyBuilder() throws SQLException {
    return pool.createShardingKeyBuilder();
  }

  @Override
  public <T> T unwrap(Class<T> iface) throws SQLException {
    if (iface.isInstance(this)) {
      return iface.cast(this);
    }
    return pool.unwrap(iface);
  }

  @Override
  public boolean isWrapperFor(Class<?> iface) throws SQLException {
    return iface.isInstance(this) || pool.isWrapperFor(iface);
  }
}
