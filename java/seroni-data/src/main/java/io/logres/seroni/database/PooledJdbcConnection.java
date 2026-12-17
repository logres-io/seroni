package io.logres.seroni.database;

import java.sql.Array;
import java.sql.Blob;
import java.sql.CallableStatement;
import java.sql.Clob;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.NClob;
import java.sql.PreparedStatement;
import java.sql.SQLClientInfoException;
import java.sql.SQLException;
import java.sql.SQLWarning;
import java.sql.SQLXML;
import java.sql.Savepoint;
import java.sql.ShardingKey;
import java.sql.Statement;
import java.sql.Struct;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.concurrent.Executor;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Logical JDBC {@link Connection} handle representing one checkout from {@link
 * VirtualConnectionPool}.
 *
 * <p>Closing this handle closes any unclosed statements created through it, resets any modified
 * connection state (rolling back an open transaction and restoring auto-commit, read-only,
 * isolation, holdability, catalog, or schema), and returns the underlying physical connection to
 * the pool. If the physical connection is closed or reset fails, it is discarded instead.
 *
 * <p>Optimized for the common one-statement-per-borrow case: the first opened statement sits in a
 * direct field so zero collections are allocated unless a caller opens multiple statements on the
 * same borrowed connection.
 */
final class PooledJdbcConnection implements Connection {

  private static final Logger LOG = LoggerFactory.getLogger(VirtualConnectionPool.class);

  private static final int DIRTY_READ_ONLY = 1;
  private static final int DIRTY_ISOLATION = 1 << 1;
  private static final int DIRTY_HOLDABILITY = 1 << 2;
  private static final int DIRTY_CATALOG = 1 << 3;
  private static final int DIRTY_SCHEMA = 1 << 4;

  private final VirtualConnectionPool pool;
  private final VirtualConnectionPool.PooledEntry entry;
  private final Connection raw;

  private boolean closed;
  private int dirtyBits;
  private boolean originalReadOnly;
  private int originalIsolation;
  private int originalHoldability;
  private @Nullable String originalCatalog;
  private @Nullable String originalSchema;

  private @Nullable Statement firstStatement;
  private @Nullable List<Statement> extraStatements;

  PooledJdbcConnection(VirtualConnectionPool pool, VirtualConnectionPool.PooledEntry entry) {
    this.pool = pool;
    this.entry = entry;
    this.raw = entry.connection;
  }

  private void ensureOpen() throws SQLException {
    if (closed) {
      throw new SQLException("Connection is closed");
    }
  }

  private <S extends Statement> S track(S statement) {
    if (firstStatement == null) {
      firstStatement = statement;
    } else {
      if (extraStatements == null) {
        extraStatements = new ArrayList<>(4);
      }
      extraStatements.add(statement);
    }
    return statement;
  }

  void onStatementClosed(Statement statement) {
    if (firstStatement == statement) {
      firstStatement = null;
    } else if (extraStatements != null) {
      extraStatements.remove(statement);
    }
  }

  private void invalidateIfSchemaChange(@Nullable String sql) {
    if (entry.statementCache != null && sql != null && ConnectionStatementCache.mayChangeSchema(sql)) {
      pool.invalidateStatementCaches();
    }
  }

  private void closeOpenStatements() {
    Statement first = firstStatement;
    firstStatement = null;
    if (first != null) {
      closeQuietly(first);
    }
    List<Statement> extras = extraStatements;
    extraStatements = null;
    if (extras != null) {
      for (Statement st : extras) {
        closeQuietly(st);
      }
    }
  }

  private static void closeQuietly(Statement statement) {
    try {
      if (!statement.isClosed()) {
        statement.close();
      }
    } catch (SQLException e) {
      LOG.debug("Ignoring error closing statement during pooled connection return", e);
    }
  }

  @Override
  public void close() throws SQLException {
    if (closed) {
      return;
    }
    closed = true;
    closeOpenStatements();

    boolean healthy = true;
    try {
      if (raw.isClosed()) {
        healthy = false;
      } else {
        if (!raw.getAutoCommit()) {
          raw.rollback();
          raw.setAutoCommit(true);
        }
        int dirty = dirtyBits;
        if (dirty != 0) {
          if ((dirty & DIRTY_READ_ONLY) != 0) {
            raw.setReadOnly(originalReadOnly);
          }
          if ((dirty & DIRTY_ISOLATION) != 0) {
            raw.setTransactionIsolation(originalIsolation);
          }
          if ((dirty & DIRTY_HOLDABILITY) != 0) {
            raw.setHoldability(originalHoldability);
          }
          if ((dirty & DIRTY_CATALOG) != 0 && originalCatalog != null) {
            raw.setCatalog(originalCatalog);
          }
          if ((dirty & DIRTY_SCHEMA) != 0 && originalSchema != null) {
            raw.setSchema(originalSchema);
          }
        }
      }
    } catch (SQLException | RuntimeException e) {
      healthy = false;
      LOG.debug("Discarding pooled connection whose state could not be reset", e);
    }

    if (healthy) {
      pool.release(entry);
    } else {
      pool.discard(entry);
    }
  }

  @Override
  public boolean isClosed() throws SQLException {
    return closed || raw.isClosed();
  }

  @Override
  public void abort(Executor executor) throws SQLException {
    if (closed) {
      return;
    }
    closed = true;
    closeOpenStatements();
    try {
      raw.abort(executor);
    } finally {
      pool.discard(entry);
    }
  }

  // ---- statements -----------------------------------------------------------------------------

  @Override
  public Statement createStatement() throws SQLException {
    ensureOpen();
    return track(new PooledStatement(raw.createStatement(), this, pool));
  }

  @Override
  public Statement createStatement(int resultSetType, int resultSetConcurrency) throws SQLException {
    ensureOpen();
    return track(
        new PooledStatement(raw.createStatement(resultSetType, resultSetConcurrency), this, pool));
  }

  @Override
  public Statement createStatement(
      int resultSetType, int resultSetConcurrency, int resultSetHoldability) throws SQLException {
    ensureOpen();
    return track(
        new PooledStatement(
            raw.createStatement(resultSetType, resultSetConcurrency, resultSetHoldability),
            this,
            pool));
  }

  @Override
  public PreparedStatement prepareStatement(String sql) throws SQLException {
    ensureOpen();
    ConnectionStatementCache cache = entry.statementCache;
    if (cache != null && sql != null) {
      if ((dirtyBits & (DIRTY_SCHEMA | DIRTY_CATALOG)) == 0
          && ConnectionStatementCache.isCacheable(sql)) {
        ConnectionStatementCache.StatementSlot slot =
            cache.borrow(sql, pool.statementCacheEpoch());
        if (slot != null) {
          return track(new CachedPreparedStatement(this, cache, slot, pool));
        }
      } else if (ConnectionStatementCache.mayChangeSchema(sql)) {
        pool.invalidateStatementCaches();
      }
    }
    return track(raw.prepareStatement(sql));
  }

  @Override
  public PreparedStatement prepareStatement(String sql, int autoGeneratedKeys)
      throws SQLException {
    ensureOpen();
    invalidateIfSchemaChange(sql);
    return track(raw.prepareStatement(sql, autoGeneratedKeys));
  }

  @Override
  public PreparedStatement prepareStatement(String sql, int[] columnIndexes) throws SQLException {
    ensureOpen();
    invalidateIfSchemaChange(sql);
    return track(raw.prepareStatement(sql, columnIndexes));
  }

  @Override
  public PreparedStatement prepareStatement(String sql, String[] columnNames) throws SQLException {
    ensureOpen();
    invalidateIfSchemaChange(sql);
    return track(raw.prepareStatement(sql, columnNames));
  }

  @Override
  public PreparedStatement prepareStatement(
      String sql, int resultSetType, int resultSetConcurrency) throws SQLException {
    ensureOpen();
    invalidateIfSchemaChange(sql);
    return track(raw.prepareStatement(sql, resultSetType, resultSetConcurrency));
  }

  @Override
  public PreparedStatement prepareStatement(
      String sql, int resultSetType, int resultSetConcurrency, int resultSetHoldability)
      throws SQLException {
    ensureOpen();
    invalidateIfSchemaChange(sql);
    return track(
        raw.prepareStatement(sql, resultSetType, resultSetConcurrency, resultSetHoldability));
  }

  @Override
  public CallableStatement prepareCall(String sql) throws SQLException {
    ensureOpen();
    return track(raw.prepareCall(sql));
  }

  @Override
  public CallableStatement prepareCall(String sql, int resultSetType, int resultSetConcurrency)
      throws SQLException {
    ensureOpen();
    return track(raw.prepareCall(sql, resultSetType, resultSetConcurrency));
  }

  @Override
  public CallableStatement prepareCall(
      String sql, int resultSetType, int resultSetConcurrency, int resultSetHoldability)
      throws SQLException {
    ensureOpen();
    return track(raw.prepareCall(sql, resultSetType, resultSetConcurrency, resultSetHoldability));
  }

  // ---- mutating session state (tracked for clean reset on close) ------------------------------

  @Override
  public void setReadOnly(boolean readOnly) throws SQLException {
    ensureOpen();
    if ((dirtyBits & DIRTY_READ_ONLY) == 0) {
      originalReadOnly = raw.isReadOnly();
      dirtyBits |= DIRTY_READ_ONLY;
    }
    raw.setReadOnly(readOnly);
  }

  @Override
  public void setTransactionIsolation(int level) throws SQLException {
    ensureOpen();
    if ((dirtyBits & DIRTY_ISOLATION) == 0) {
      originalIsolation = raw.getTransactionIsolation();
      dirtyBits |= DIRTY_ISOLATION;
    }
    raw.setTransactionIsolation(level);
  }

  @Override
  public void setHoldability(int holdability) throws SQLException {
    ensureOpen();
    if ((dirtyBits & DIRTY_HOLDABILITY) == 0) {
      originalHoldability = raw.getHoldability();
      dirtyBits |= DIRTY_HOLDABILITY;
    }
    raw.setHoldability(holdability);
  }

  @Override
  public void setCatalog(String catalog) throws SQLException {
    ensureOpen();
    if ((dirtyBits & DIRTY_CATALOG) == 0) {
      originalCatalog = raw.getCatalog();
      dirtyBits |= DIRTY_CATALOG;
    }
    raw.setCatalog(catalog);
    if (entry.statementCache != null) {
      entry.statementCache.evictIdle();
    }
  }

  @Override
  public void setSchema(String schema) throws SQLException {
    ensureOpen();
    if ((dirtyBits & DIRTY_SCHEMA) == 0) {
      originalSchema = raw.getSchema();
      dirtyBits |= DIRTY_SCHEMA;
    }
    raw.setSchema(schema);
    if (entry.statementCache != null) {
      entry.statementCache.evictIdle();
    }
  }

  // ---- wrapper --------------------------------------------------------------------------------

  @Override
  public <T> T unwrap(Class<T> iface) throws SQLException {
    if (iface.isInstance(this)) {
      return iface.cast(this);
    }
    return raw.unwrap(iface);
  }

  @Override
  public boolean isWrapperFor(Class<?> iface) throws SQLException {
    return iface.isInstance(this) || raw.isWrapperFor(iface);
  }

  // ---- remaining Connection methods -----------------------------------------------------------

  @Override
  public String nativeSQL(String sql) throws SQLException {
    ensureOpen();
    return raw.nativeSQL(sql);
  }

  @Override
  public void setAutoCommit(boolean autoCommit) throws SQLException {
    ensureOpen();
    raw.setAutoCommit(autoCommit);
  }

  @Override
  public boolean getAutoCommit() throws SQLException {
    ensureOpen();
    return raw.getAutoCommit();
  }

  @Override
  public void commit() throws SQLException {
    ensureOpen();
    raw.commit();
  }

  @Override
  public void rollback() throws SQLException {
    ensureOpen();
    raw.rollback();
  }

  @Override
  public DatabaseMetaData getMetaData() throws SQLException {
    ensureOpen();
    return raw.getMetaData();
  }

  @Override
  public boolean isReadOnly() throws SQLException {
    ensureOpen();
    return raw.isReadOnly();
  }

  @Override
  public @Nullable String getCatalog() throws SQLException {
    ensureOpen();
    return raw.getCatalog();
  }

  @Override
  public int getTransactionIsolation() throws SQLException {
    ensureOpen();
    return raw.getTransactionIsolation();
  }

  @Override
  public @Nullable SQLWarning getWarnings() throws SQLException {
    ensureOpen();
    return raw.getWarnings();
  }

  @Override
  public void clearWarnings() throws SQLException {
    ensureOpen();
    raw.clearWarnings();
  }

  @Override
  public Map<String, Class<?>> getTypeMap() throws SQLException {
    ensureOpen();
    return raw.getTypeMap();
  }

  @Override
  public void setTypeMap(Map<String, Class<?>> map) throws SQLException {
    ensureOpen();
    raw.setTypeMap(map);
  }

  @Override
  public int getHoldability() throws SQLException {
    ensureOpen();
    return raw.getHoldability();
  }

  @Override
  public Savepoint setSavepoint() throws SQLException {
    ensureOpen();
    return raw.setSavepoint();
  }

  @Override
  public Savepoint setSavepoint(String name) throws SQLException {
    ensureOpen();
    return raw.setSavepoint(name);
  }

  @Override
  public void rollback(Savepoint savepoint) throws SQLException {
    ensureOpen();
    raw.rollback(savepoint);
  }

  @Override
  public void releaseSavepoint(Savepoint savepoint) throws SQLException {
    ensureOpen();
    raw.releaseSavepoint(savepoint);
  }

  @Override
  public Clob createClob() throws SQLException {
    ensureOpen();
    return raw.createClob();
  }

  @Override
  public Blob createBlob() throws SQLException {
    ensureOpen();
    return raw.createBlob();
  }

  @Override
  public NClob createNClob() throws SQLException {
    ensureOpen();
    return raw.createNClob();
  }

  @Override
  public SQLXML createSQLXML() throws SQLException {
    ensureOpen();
    return raw.createSQLXML();
  }

  @Override
  public boolean isValid(int timeout) throws SQLException {
    if (closed) {
      return false;
    }
    return raw.isValid(timeout);
  }

  @Override
  public void setClientInfo(String name, @Nullable String value) throws SQLClientInfoException {
    if (closed) {
      throw new SQLClientInfoException("Connection is closed", Map.of());
    }
    raw.setClientInfo(name, value);
  }

  @Override
  public void setClientInfo(Properties properties) throws SQLClientInfoException {
    if (closed) {
      throw new SQLClientInfoException("Connection is closed", Map.of());
    }
    raw.setClientInfo(properties);
  }

  @Override
  public @Nullable String getClientInfo(String name) throws SQLException {
    ensureOpen();
    return raw.getClientInfo(name);
  }

  @Override
  public Properties getClientInfo() throws SQLException {
    ensureOpen();
    return raw.getClientInfo();
  }

  @Override
  public Array createArrayOf(String typeName, Object[] elements) throws SQLException {
    ensureOpen();
    return raw.createArrayOf(typeName, elements);
  }

  @Override
  public Struct createStruct(String typeName, Object[] attributes) throws SQLException {
    ensureOpen();
    return raw.createStruct(typeName, attributes);
  }

  @Override
  public @Nullable String getSchema() throws SQLException {
    ensureOpen();
    return raw.getSchema();
  }

  @Override
  public void setNetworkTimeout(Executor executor, int milliseconds) throws SQLException {
    ensureOpen();
    raw.setNetworkTimeout(executor, milliseconds);
  }

  @Override
  public int getNetworkTimeout() throws SQLException {
    ensureOpen();
    return raw.getNetworkTimeout();
  }

  @Override
  public void beginRequest() throws SQLException {
    ensureOpen();
    raw.beginRequest();
  }

  @Override
  public void endRequest() throws SQLException {
    ensureOpen();
    raw.endRequest();
  }

  @Override
  public boolean setShardingKeyIfValid(
      ShardingKey shardingKey, ShardingKey superShardingKey, int timeout) throws SQLException {
    ensureOpen();
    return raw.setShardingKeyIfValid(shardingKey, superShardingKey, timeout);
  }

  @Override
  public boolean setShardingKeyIfValid(ShardingKey shardingKey, int timeout) throws SQLException {
    ensureOpen();
    return raw.setShardingKeyIfValid(shardingKey, timeout);
  }

  @Override
  public void setShardingKey(ShardingKey shardingKey, ShardingKey superShardingKey)
      throws SQLException {
    ensureOpen();
    raw.setShardingKey(shardingKey, superShardingKey);
  }

  @Override
  public void setShardingKey(ShardingKey shardingKey) throws SQLException {
    ensureOpen();
    raw.setShardingKey(shardingKey);
  }
}
