package io.logres.seroni.database;

import java.io.InputStream;
import java.io.Reader;
import java.math.BigDecimal;
import java.net.URL;
import java.sql.Array;
import java.sql.Blob;
import java.sql.Clob;
import java.sql.Connection;
import java.sql.Date;
import java.sql.NClob;
import java.sql.ParameterMetaData;
import java.sql.PreparedStatement;
import java.sql.Ref;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.RowId;
import java.sql.SQLException;
import java.sql.SQLType;
import java.sql.SQLWarning;
import java.sql.SQLXML;
import java.sql.Time;
import java.sql.Timestamp;
import java.util.Calendar;
import org.jspecify.annotations.Nullable;

/**
 * Logical {@link PreparedStatement} handle backed by a cached physical statement in {@link
 * ConnectionStatementCache}.
 *
 * <p>Calling {@link #close()} marks this logical handle closed, closes any unclosed {@link
 * ResultSet}, clears bound parameters (and batch if used), and returns the underlying statement to
 * the connection's LRU cache. Any execution failure, cancellation, or non-default statement
 * configuration (such as {@code setFetchSize}, {@code setMaxRows}, {@code setQueryTimeout}, or
 * {@code closeOnCompletion}) poisons this checkout so the underlying statement is closed and
 * evicted on {@link #close()} instead of being reused.
 */
final class CachedPreparedStatement implements PreparedStatement {

  private final PooledJdbcConnection connection;
  private final ConnectionStatementCache cache;
  private final ConnectionStatementCache.StatementSlot slot;
  private final PreparedStatement delegate;
  private final VirtualConnectionPool pool;

  private boolean closed;
  private volatile boolean poisoned;
  private boolean batchUsed;
  private boolean hadExecuteResultSet;
  private @Nullable ResultSet lastResultSet;

  CachedPreparedStatement(
      PooledJdbcConnection connection,
      ConnectionStatementCache cache,
      ConnectionStatementCache.StatementSlot slot,
      VirtualConnectionPool pool) {
    this.connection = connection;
    this.cache = cache;
    this.slot = slot;
    this.delegate = slot.statement;
    this.pool = pool;
  }

  private void ensureOpen() throws SQLException {
    if (closed) {
      throw new SQLException("Statement is closed");
    }
  }

  @Override
  public void close() throws SQLException {
    if (closed) {
      return;
    }
    closed = true;
    boolean healthy = !poisoned;
    ResultSet rs = lastResultSet;
    lastResultSet = null;
    if (rs != null) {
      try {
        if (!rs.isClosed()) {
          rs.close();
        }
      } catch (SQLException | RuntimeException e) {
        healthy = false;
      }
    }
    if (hadExecuteResultSet) {
      hadExecuteResultSet = false;
      try {
        ResultSet current = delegate.getResultSet();
        if (current != null && !current.isClosed()) {
          current.close();
        }
      } catch (SQLException | RuntimeException e) {
        healthy = false;
      }
    }
    try {
      cache.release(slot, healthy, batchUsed, pool.statementCacheEpoch());
    } finally {
      connection.onStatementClosed(this);
    }
  }

  @Override
  public boolean isClosed() throws SQLException {
    return closed || delegate.isClosed();
  }

  @Override
  public Connection getConnection() throws SQLException {
    ensureOpen();
    return connection;
  }

  @Override
  public <T> T unwrap(Class<T> iface) throws SQLException {
    if (iface.isInstance(this)) {
      return iface.cast(this);
    }
    return delegate.unwrap(iface);
  }

  @Override
  public boolean isWrapperFor(Class<?> iface) throws SQLException {
    return iface.isInstance(this) || delegate.isWrapperFor(iface);
  }

  // ---- PreparedStatement executions -----------------------------------------------------------

  @Override
  public boolean execute() throws SQLException {
    ensureOpen();
    try {
      boolean hasResult = delegate.execute();
      if (hasResult) {
        hadExecuteResultSet = true;
      }
      return hasResult;
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public ResultSet executeQuery() throws SQLException {
    ensureOpen();
    try {
      ResultSet rs = delegate.executeQuery();
      lastResultSet = rs;
      return rs;
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public int executeUpdate() throws SQLException {
    ensureOpen();
    try {
      return delegate.executeUpdate();
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public long executeLargeUpdate() throws SQLException {
    ensureOpen();
    try {
      return delegate.executeLargeUpdate();
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public void addBatch() throws SQLException {
    ensureOpen();
    batchUsed = true;
    delegate.addBatch();
  }

  @Override
  public int[] executeBatch() throws SQLException {
    ensureOpen();
    try {
      return delegate.executeBatch();
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public long[] executeLargeBatch() throws SQLException {
    ensureOpen();
    try {
      return delegate.executeLargeBatch();
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public void clearBatch() throws SQLException {
    ensureOpen();
    batchUsed = false;
    delegate.clearBatch();
  }

  @Override
  public void cancel() throws SQLException {
    poisoned = true;
    delegate.cancel();
  }

  // ---- Statement SQL executions (disallowed by JDBC on PreparedStatement; delegate faithfully) -

  @Override
  public boolean execute(String sql) throws SQLException {
    ensureOpen();
    try {
      return delegate.execute(sql);
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public boolean execute(String sql, int autoGeneratedKeys) throws SQLException {
    ensureOpen();
    try {
      return delegate.execute(sql, autoGeneratedKeys);
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public boolean execute(String sql, int[] columnIndexes) throws SQLException {
    ensureOpen();
    try {
      return delegate.execute(sql, columnIndexes);
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public boolean execute(String sql, String[] columnNames) throws SQLException {
    ensureOpen();
    try {
      return delegate.execute(sql, columnNames);
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public ResultSet executeQuery(String sql) throws SQLException {
    ensureOpen();
    try {
      return delegate.executeQuery(sql);
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public int executeUpdate(String sql) throws SQLException {
    ensureOpen();
    try {
      return delegate.executeUpdate(sql);
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public int executeUpdate(String sql, int autoGeneratedKeys) throws SQLException {
    ensureOpen();
    try {
      return delegate.executeUpdate(sql, autoGeneratedKeys);
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public int executeUpdate(String sql, int[] columnIndexes) throws SQLException {
    ensureOpen();
    try {
      return delegate.executeUpdate(sql, columnIndexes);
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public int executeUpdate(String sql, String[] columnNames) throws SQLException {
    ensureOpen();
    try {
      return delegate.executeUpdate(sql, columnNames);
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public long executeLargeUpdate(String sql) throws SQLException {
    ensureOpen();
    try {
      return delegate.executeLargeUpdate(sql);
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public long executeLargeUpdate(String sql, int autoGeneratedKeys) throws SQLException {
    ensureOpen();
    try {
      return delegate.executeLargeUpdate(sql, autoGeneratedKeys);
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public long executeLargeUpdate(String sql, int[] columnIndexes) throws SQLException {
    ensureOpen();
    try {
      return delegate.executeLargeUpdate(sql, columnIndexes);
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public long executeLargeUpdate(String sql, String[] columnNames) throws SQLException {
    ensureOpen();
    try {
      return delegate.executeLargeUpdate(sql, columnNames);
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  @Override
  public void addBatch(String sql) throws SQLException {
    ensureOpen();
    batchUsed = true;
    try {
      delegate.addBatch(sql);
    } catch (SQLException | RuntimeException e) {
      poisoned = true;
      throw e;
    }
  }

  // ---- mutating statement configuration (evicts on close so defaults stay clean) --------------

  @Override
  public void closeOnCompletion() throws SQLException {
    ensureOpen();
    poisoned = true;
    delegate.closeOnCompletion();
  }

  @Override
  public void setCursorName(String name) throws SQLException {
    ensureOpen();
    poisoned = true;
    delegate.setCursorName(name);
  }

  @Override
  public void setEscapeProcessing(boolean enable) throws SQLException {
    ensureOpen();
    poisoned = true;
    delegate.setEscapeProcessing(enable);
  }

  @Override
  public void setFetchDirection(int direction) throws SQLException {
    ensureOpen();
    poisoned = true;
    delegate.setFetchDirection(direction);
  }

  @Override
  public void setFetchSize(int rows) throws SQLException {
    ensureOpen();
    poisoned = true;
    delegate.setFetchSize(rows);
  }

  @Override
  public void setLargeMaxRows(long max) throws SQLException {
    ensureOpen();
    poisoned = true;
    delegate.setLargeMaxRows(max);
  }

  @Override
  public void setMaxFieldSize(int max) throws SQLException {
    ensureOpen();
    poisoned = true;
    delegate.setMaxFieldSize(max);
  }

  @Override
  public void setMaxRows(int max) throws SQLException {
    ensureOpen();
    poisoned = true;
    delegate.setMaxRows(max);
  }

  @Override
  public void setPoolable(boolean poolable) throws SQLException {
    ensureOpen();
    if (!poolable) {
      poisoned = true;
    }
    delegate.setPoolable(poolable);
  }

  @Override
  public void setQueryTimeout(int seconds) throws SQLException {
    ensureOpen();
    poisoned = true;
    delegate.setQueryTimeout(seconds);
  }

  // ---- remaining Statement methods ------------------------------------------------------------

  @Override
  public void clearWarnings() throws SQLException {
    ensureOpen();
    delegate.clearWarnings();
  }

  @Override
  public String enquoteIdentifier(String identifier, boolean alwaysQuote) throws SQLException {
    ensureOpen();
    return delegate.enquoteIdentifier(identifier, alwaysQuote);
  }

  @Override
  public String enquoteLiteral(String val) throws SQLException {
    ensureOpen();
    return delegate.enquoteLiteral(val);
  }

  @Override
  public String enquoteNCharLiteral(String val) throws SQLException {
    ensureOpen();
    return delegate.enquoteNCharLiteral(val);
  }

  @Override
  public int getFetchDirection() throws SQLException {
    ensureOpen();
    return delegate.getFetchDirection();
  }

  @Override
  public int getFetchSize() throws SQLException {
    ensureOpen();
    return delegate.getFetchSize();
  }

  @Override
  public ResultSet getGeneratedKeys() throws SQLException {
    ensureOpen();
    return delegate.getGeneratedKeys();
  }

  @Override
  public long getLargeMaxRows() throws SQLException {
    ensureOpen();
    return delegate.getLargeMaxRows();
  }

  @Override
  public long getLargeUpdateCount() throws SQLException {
    ensureOpen();
    return delegate.getLargeUpdateCount();
  }

  @Override
  public int getMaxFieldSize() throws SQLException {
    ensureOpen();
    return delegate.getMaxFieldSize();
  }

  @Override
  public int getMaxRows() throws SQLException {
    ensureOpen();
    return delegate.getMaxRows();
  }

  @Override
  public boolean getMoreResults() throws SQLException {
    ensureOpen();
    return delegate.getMoreResults();
  }

  @Override
  public boolean getMoreResults(int current) throws SQLException {
    ensureOpen();
    return delegate.getMoreResults(current);
  }

  @Override
  public int getQueryTimeout() throws SQLException {
    ensureOpen();
    return delegate.getQueryTimeout();
  }

  @Override
  public @Nullable ResultSet getResultSet() throws SQLException {
    ensureOpen();
    return delegate.getResultSet();
  }

  @Override
  public int getResultSetConcurrency() throws SQLException {
    ensureOpen();
    return delegate.getResultSetConcurrency();
  }

  @Override
  public int getResultSetHoldability() throws SQLException {
    ensureOpen();
    return delegate.getResultSetHoldability();
  }

  @Override
  public int getResultSetType() throws SQLException {
    ensureOpen();
    return delegate.getResultSetType();
  }

  @Override
  public int getUpdateCount() throws SQLException {
    ensureOpen();
    return delegate.getUpdateCount();
  }

  @Override
  public @Nullable SQLWarning getWarnings() throws SQLException {
    ensureOpen();
    return delegate.getWarnings();
  }

  @Override
  public boolean isCloseOnCompletion() throws SQLException {
    ensureOpen();
    return delegate.isCloseOnCompletion();
  }

  @Override
  public boolean isPoolable() throws SQLException {
    ensureOpen();
    return delegate.isPoolable();
  }

  @Override
  public boolean isSimpleIdentifier(String identifier) throws SQLException {
    ensureOpen();
    return delegate.isSimpleIdentifier(identifier);
  }

  // ---- PreparedStatement setters and metadata -------------------------------------------------

  @Override
  public void clearParameters() throws SQLException {
    ensureOpen();
    delegate.clearParameters();
  }

  @Override
  public @Nullable ResultSetMetaData getMetaData() throws SQLException {
    ensureOpen();
    return delegate.getMetaData();
  }

  @Override
  public ParameterMetaData getParameterMetaData() throws SQLException {
    ensureOpen();
    return delegate.getParameterMetaData();
  }

  @Override
  public void setArray(int parameterIndex, @Nullable Array x) throws SQLException {
    ensureOpen();
    delegate.setArray(parameterIndex, x);
  }

  @Override
  public void setAsciiStream(int parameterIndex, @Nullable InputStream x) throws SQLException {
    ensureOpen();
    delegate.setAsciiStream(parameterIndex, x);
  }

  @Override
  public void setAsciiStream(int parameterIndex, @Nullable InputStream x, int length)
      throws SQLException {
    ensureOpen();
    delegate.setAsciiStream(parameterIndex, x, length);
  }

  @Override
  public void setAsciiStream(int parameterIndex, @Nullable InputStream x, long length)
      throws SQLException {
    ensureOpen();
    delegate.setAsciiStream(parameterIndex, x, length);
  }

  @Override
  public void setBigDecimal(int parameterIndex, @Nullable BigDecimal x) throws SQLException {
    ensureOpen();
    delegate.setBigDecimal(parameterIndex, x);
  }

  @Override
  public void setBinaryStream(int parameterIndex, @Nullable InputStream x) throws SQLException {
    ensureOpen();
    delegate.setBinaryStream(parameterIndex, x);
  }

  @Override
  public void setBinaryStream(int parameterIndex, @Nullable InputStream x, int length)
      throws SQLException {
    ensureOpen();
    delegate.setBinaryStream(parameterIndex, x, length);
  }

  @Override
  public void setBinaryStream(int parameterIndex, @Nullable InputStream x, long length)
      throws SQLException {
    ensureOpen();
    delegate.setBinaryStream(parameterIndex, x, length);
  }

  @Override
  public void setBlob(int parameterIndex, @Nullable Blob x) throws SQLException {
    ensureOpen();
    delegate.setBlob(parameterIndex, x);
  }

  @Override
  public void setBlob(int parameterIndex, @Nullable InputStream inputStream) throws SQLException {
    ensureOpen();
    delegate.setBlob(parameterIndex, inputStream);
  }

  @Override
  public void setBlob(int parameterIndex, @Nullable InputStream inputStream, long length)
      throws SQLException {
    ensureOpen();
    delegate.setBlob(parameterIndex, inputStream, length);
  }

  @Override
  public void setBoolean(int parameterIndex, boolean x) throws SQLException {
    ensureOpen();
    delegate.setBoolean(parameterIndex, x);
  }

  @Override
  public void setByte(int parameterIndex, byte x) throws SQLException {
    ensureOpen();
    delegate.setByte(parameterIndex, x);
  }

  @Override
  public void setBytes(int parameterIndex, byte @Nullable [] x) throws SQLException {
    ensureOpen();
    delegate.setBytes(parameterIndex, x);
  }

  @Override
  public void setCharacterStream(int parameterIndex, @Nullable Reader reader) throws SQLException {
    ensureOpen();
    delegate.setCharacterStream(parameterIndex, reader);
  }

  @Override
  public void setCharacterStream(int parameterIndex, @Nullable Reader reader, int length)
      throws SQLException {
    ensureOpen();
    delegate.setCharacterStream(parameterIndex, reader, length);
  }

  @Override
  public void setCharacterStream(int parameterIndex, @Nullable Reader reader, long length)
      throws SQLException {
    ensureOpen();
    delegate.setCharacterStream(parameterIndex, reader, length);
  }

  @Override
  public void setClob(int parameterIndex, @Nullable Clob x) throws SQLException {
    ensureOpen();
    delegate.setClob(parameterIndex, x);
  }

  @Override
  public void setClob(int parameterIndex, @Nullable Reader reader) throws SQLException {
    ensureOpen();
    delegate.setClob(parameterIndex, reader);
  }

  @Override
  public void setClob(int parameterIndex, @Nullable Reader reader, long length)
      throws SQLException {
    ensureOpen();
    delegate.setClob(parameterIndex, reader, length);
  }

  @Override
  public void setDate(int parameterIndex, @Nullable Date x) throws SQLException {
    ensureOpen();
    delegate.setDate(parameterIndex, x);
  }

  @Override
  public void setDate(int parameterIndex, @Nullable Date x, @Nullable Calendar cal)
      throws SQLException {
    ensureOpen();
    delegate.setDate(parameterIndex, x, cal);
  }

  @Override
  public void setDouble(int parameterIndex, double x) throws SQLException {
    ensureOpen();
    delegate.setDouble(parameterIndex, x);
  }

  @Override
  public void setFloat(int parameterIndex, float x) throws SQLException {
    ensureOpen();
    delegate.setFloat(parameterIndex, x);
  }

  @Override
  public void setInt(int parameterIndex, int x) throws SQLException {
    ensureOpen();
    delegate.setInt(parameterIndex, x);
  }

  @Override
  public void setLong(int parameterIndex, long x) throws SQLException {
    ensureOpen();
    delegate.setLong(parameterIndex, x);
  }

  @Override
  public void setNCharacterStream(int parameterIndex, @Nullable Reader value) throws SQLException {
    ensureOpen();
    delegate.setNCharacterStream(parameterIndex, value);
  }

  @Override
  public void setNCharacterStream(int parameterIndex, @Nullable Reader value, long length)
      throws SQLException {
    ensureOpen();
    delegate.setNCharacterStream(parameterIndex, value, length);
  }

  @Override
  public void setNClob(int parameterIndex, @Nullable NClob value) throws SQLException {
    ensureOpen();
    delegate.setNClob(parameterIndex, value);
  }

  @Override
  public void setNClob(int parameterIndex, @Nullable Reader reader) throws SQLException {
    ensureOpen();
    delegate.setNClob(parameterIndex, reader);
  }

  @Override
  public void setNClob(int parameterIndex, @Nullable Reader reader, long length)
      throws SQLException {
    ensureOpen();
    delegate.setNClob(parameterIndex, reader, length);
  }

  @Override
  public void setNString(int parameterIndex, @Nullable String value) throws SQLException {
    ensureOpen();
    delegate.setNString(parameterIndex, value);
  }

  @Override
  public void setNull(int parameterIndex, int sqlType) throws SQLException {
    ensureOpen();
    delegate.setNull(parameterIndex, sqlType);
  }

  @Override
  public void setNull(int parameterIndex, int sqlType, @Nullable String typeName)
      throws SQLException {
    ensureOpen();
    delegate.setNull(parameterIndex, sqlType, typeName);
  }

  @Override
  public void setObject(int parameterIndex, @Nullable Object x) throws SQLException {
    ensureOpen();
    delegate.setObject(parameterIndex, x);
  }

  @Override
  public void setObject(int parameterIndex, @Nullable Object x, SQLType targetSqlType)
      throws SQLException {
    ensureOpen();
    delegate.setObject(parameterIndex, x, targetSqlType);
  }

  @Override
  public void setObject(
      int parameterIndex, @Nullable Object x, SQLType targetSqlType, int scaleOrLength)
      throws SQLException {
    ensureOpen();
    delegate.setObject(parameterIndex, x, targetSqlType, scaleOrLength);
  }

  @Override
  public void setObject(int parameterIndex, @Nullable Object x, int targetSqlType)
      throws SQLException {
    ensureOpen();
    delegate.setObject(parameterIndex, x, targetSqlType);
  }

  @Override
  public void setObject(
      int parameterIndex, @Nullable Object x, int targetSqlType, int scaleOrLength)
      throws SQLException {
    ensureOpen();
    delegate.setObject(parameterIndex, x, targetSqlType, scaleOrLength);
  }

  @Override
  public void setRef(int parameterIndex, @Nullable Ref x) throws SQLException {
    ensureOpen();
    delegate.setRef(parameterIndex, x);
  }

  @Override
  public void setRowId(int parameterIndex, @Nullable RowId x) throws SQLException {
    ensureOpen();
    delegate.setRowId(parameterIndex, x);
  }

  @Override
  public void setSQLXML(int parameterIndex, @Nullable SQLXML xmlObject) throws SQLException {
    ensureOpen();
    delegate.setSQLXML(parameterIndex, xmlObject);
  }

  @Override
  public void setShort(int parameterIndex, short x) throws SQLException {
    ensureOpen();
    delegate.setShort(parameterIndex, x);
  }

  @Override
  public void setString(int parameterIndex, @Nullable String x) throws SQLException {
    ensureOpen();
    delegate.setString(parameterIndex, x);
  }

  @Override
  public void setTime(int parameterIndex, @Nullable Time x) throws SQLException {
    ensureOpen();
    delegate.setTime(parameterIndex, x);
  }

  @Override
  public void setTime(int parameterIndex, @Nullable Time x, @Nullable Calendar cal)
      throws SQLException {
    ensureOpen();
    delegate.setTime(parameterIndex, x, cal);
  }

  @Override
  public void setTimestamp(int parameterIndex, @Nullable Timestamp x) throws SQLException {
    ensureOpen();
    delegate.setTimestamp(parameterIndex, x);
  }

  @Override
  public void setTimestamp(int parameterIndex, @Nullable Timestamp x, @Nullable Calendar cal)
      throws SQLException {
    ensureOpen();
    delegate.setTimestamp(parameterIndex, x, cal);
  }

  @Override
  public void setURL(int parameterIndex, @Nullable URL x) throws SQLException {
    ensureOpen();
    delegate.setURL(parameterIndex, x);
  }

  @Deprecated
  @SuppressWarnings("deprecation")
  @Override
  public void setUnicodeStream(int parameterIndex, @Nullable InputStream x, int length)
      throws SQLException {
    ensureOpen();
    delegate.setUnicodeStream(parameterIndex, x, length);
  }
}
