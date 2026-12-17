package io.logres.seroni.usecase.jdbc;

import io.logres.seroni.usecase.Tx;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.function.Function;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;

/**
 * Composable, zero-dependency builder for dynamic parameterized SQL statements, mirroring Rust's
 * {@code sqlx::QueryBuilder} and pairing with {@link SqlFilter} and {@link Jdbc}.
 *
 * <p>Use {@code @SqlQueries} for static queries verified against PostgreSQL 18 at test time. Use
 * {@code SqlBuilder} only for queries whose shape varies at runtime (optional filters, allowlisted
 * dynamic sort orders, or variable-length multi-row {@code INSERT ... VALUES} batches).
 *
 * <p>Start with {@link #named(String, String)} so Seroni's {@code StatementTracer} labels spans
 * {@code db <queryName>} and database metrics with {@code query=<queryName>}.
 */
public final class SqlBuilder {

  private static final int MAX_QUERY_NAME_LENGTH = 100;

  private final StringBuilder sql;
  private final List<Object> params = new ArrayList<>();

  private SqlBuilder(String initialSql) {
    Objects.requireNonNull(initialSql, "initialSql");
    this.sql = new StringBuilder(initialSql);
  }

  /**
   * Starts a builder with an unnamed SQL fragment. Prefer {@link #named(String, String)} in
   * production code so traces and metrics identify the query by name.
   *
   * @param initialSql the initial SQL text
   * @return a new builder
   */
  public static SqlBuilder of(String initialSql) {
    return new SqlBuilder(initialSql);
  }

  /**
   * Starts a builder prefixed with {@code -- name: <queryName>\n} so Seroni's statement tracer
   * labels spans {@code db <queryName>} and database metrics with {@code query=<queryName>}.
   *
   * @param queryName letters, digits, and underscores only, 1..100 characters
   * @param initialSql the initial SQL text
   * @return a new builder
   */
  public static SqlBuilder named(String queryName, String initialSql) {
    validateQueryName(queryName);
    Objects.requireNonNull(initialSql, "initialSql");
    return new SqlBuilder("-- name: " + queryName + "\n" + initialSql);
  }

  /**
   * Appends a fixed SQL fragment without parameters.
   *
   * @param fragment constant SQL text
   * @return this builder
   */
  public SqlBuilder append(String fragment) {
    Objects.requireNonNull(fragment, "fragment");
    sql.append(fragment);
    return this;
  }

  /**
   * Appends a fixed SQL fragment and binds its {@code ?} parameters in order.
   *
   * @param fragment constant SQL text containing {@code ?} placeholders
   * @param fragmentParams the parameter values
   * @return this builder
   */
  public SqlBuilder append(String fragment, Object... fragmentParams) {
    Objects.requireNonNull(fragment, "fragment");
    Objects.requireNonNull(fragmentParams, "fragmentParams");
    sql.append(fragment);
    for (int i = 0; i < fragmentParams.length; i++) {
      bindValue(fragmentParams[i], "parameter at index " + i);
    }
    return this;
  }

  /**
   * Appends a single {@code ?} placeholder and binds {@code value}.
   *
   * @param value the bound value (use {@link Jdbc#nullOf(int)} for SQL NULL)
   * @return this builder
   */
  public SqlBuilder bind(Object value) {
    bindValue(value, "value");
    sql.append('?');
    return this;
  }

  /**
   * Appends {@link SqlFilter#where()} and binds all of its accumulated parameters. Does nothing
   * when {@code filter} is empty.
   *
   * @param filter the accumulated predicates
   * @return this builder
   */
  public SqlBuilder where(SqlFilter filter) {
    Objects.requireNonNull(filter, "filter");
    if (!filter.isEmpty()) {
      sql.append(filter.where());
      params.addAll(filter.paramList());
    }
    return this;
  }

  /**
   * Appends {@link SqlFilter#andClause()} and binds all of its accumulated parameters, for a query
   * that already has a {@code WHERE} clause. Does nothing when {@code filter} is empty.
   *
   * @param filter the accumulated predicates
   * @return this builder
   */
  public SqlBuilder and(SqlFilter filter) {
    Objects.requireNonNull(filter, "filter");
    if (!filter.isEmpty()) {
      sql.append(filter.andClause());
      params.addAll(filter.paramList());
    }
    return this;
  }

  /**
   * Appends a parenthesized placeholder list {@code (?, ?, ...)} and binds each element.
   *
   * @param values a non-empty collection of values
   * @return this builder
   * @throws IllegalArgumentException when {@code values} is empty
   */
  public SqlBuilder appendIn(Collection<?> values) {
    Objects.requireNonNull(values, "values");
    if (values.isEmpty()) {
      throw new IllegalArgumentException(
          "appendIn requires at least one value; use SqlFilter.in(...) or SqlFilter.optionalIn(...) for dynamic lists");
    }
    sql.append('(');
    int i = 0;
    for (Object value : values) {
      bindValue(value, "in value at index " + i);
      if (i > 0) {
        sql.append(", ");
      }
      sql.append('?');
      i++;
    }
    sql.append(')');
    return this;
  }

  /**
   * Appends comma-separated value tuples {@code (?, ?), (?, ?)} for variable-length multi-row
   * {@code INSERT ... VALUES} statements.
   *
   * <pre>{@code
   * SqlBuilder.named("insertOrderLines",
   *         "INSERT INTO order_lines (order_id, position, sku, quantity) VALUES ")
   *     .appendTuples(lines, line -> List.of(orderId, line.position(), line.sku(), line.quantity()))
   *     .update(tx);
   * }</pre>
   *
   * @param <T> the item type
   * @param items a non-empty collection of rows to insert
   * @param rowValues extracts the ordered column values for one row (every row must have the same
   *     non-zero column count)
   * @return this builder
   * @throws IllegalArgumentException when {@code items} is empty or row lengths are zero or uneven
   */
  public <T> SqlBuilder appendTuples(Collection<T> items, Function<T, List<?>> rowValues) {
    Objects.requireNonNull(items, "items");
    Objects.requireNonNull(rowValues, "rowValues");
    if (items.isEmpty()) {
      throw new IllegalArgumentException("appendTuples requires at least one item");
    }
    int expectedWidth = -1;
    int rowIndex = 0;
    for (T item : items) {
      List<?> values = Objects.requireNonNull(rowValues.apply(item), "rowValues returned null at row " + rowIndex);
      if (values.isEmpty()) {
        throw new IllegalArgumentException("rowValues returned empty list at row " + rowIndex);
      }
      if (expectedWidth == -1) {
        expectedWidth = values.size();
      } else if (values.size() != expectedWidth) {
        throw new IllegalArgumentException(
            "rowValues returned "
                + values.size()
                + " values at row "
                + rowIndex
                + ", expected "
                + expectedWidth);
      }
      if (rowIndex > 0) {
        sql.append(", ");
      }
      sql.append('(');
      for (int col = 0; col < values.size(); col++) {
        bindValue(values.get(col), "tuple value at row " + rowIndex + ", column " + col);
        if (col > 0) {
          sql.append(", ");
        }
        sql.append('?');
      }
      sql.append(')');
      rowIndex++;
    }
    return this;
  }

  /**
   * Appends {@code " ORDER BY <clause>"} using a caller-supplied allowlist so user-provided sort
   * keys can never inject SQL.
   *
   * <p>When {@code sortKey} is {@code null} or blank, {@code defaultOrderBy} is used. Otherwise
   * {@code sortKey} must exist in {@code allowedOrderBys}; an unknown key throws
   * {@link IllegalArgumentException}.
   *
   * @param sortKey the requested sort key, or null/blank for the default
   * @param allowedOrderBys map from sort key to constant SQL ORDER BY expression (without {@code ORDER BY})
   * @param defaultOrderBy constant SQL ORDER BY expression used when {@code sortKey} is null or blank
   * @return this builder
   * @throws IllegalArgumentException when {@code sortKey} is not in {@code allowedOrderBys}
   */
  public SqlBuilder orderBy(
      @Nullable String sortKey, Map<String, String> allowedOrderBys, String defaultOrderBy) {
    Objects.requireNonNull(allowedOrderBys, "allowedOrderBys");
    Objects.requireNonNull(defaultOrderBy, "defaultOrderBy");
    if (defaultOrderBy.isBlank()) {
      throw new IllegalArgumentException("defaultOrderBy must not be blank");
    }
    String clause;
    if (sortKey == null || sortKey.isBlank()) {
      clause = defaultOrderBy;
    } else {
      clause = allowedOrderBys.get(sortKey);
      if (clause == null || clause.isBlank()) {
        throw new IllegalArgumentException("unsupported sort key: " + sortKey);
      }
    }
    sql.append(" ORDER BY ").append(clause);
    return this;
  }

  /**
   * Appends {@code " LIMIT ?"} with a non-negative bound integer.
   *
   * @param limit the maximum number of rows ({@code >= 0})
   * @return this builder
   */
  public SqlBuilder limit(int limit) {
    if (limit < 0) {
      throw new IllegalArgumentException("limit must be >= 0, got " + limit);
    }
    sql.append(" LIMIT ?");
    params.add(limit);
    return this;
  }

  /**
   * Appends {@code " OFFSET ?"} with a non-negative bound integer.
   *
   * @param offset the number of rows to skip ({@code >= 0})
   * @return this builder
   */
  public SqlBuilder offset(int offset) {
    if (offset < 0) {
      throw new IllegalArgumentException("offset must be >= 0, got " + offset);
    }
    sql.append(" OFFSET ?");
    params.add(offset);
    return this;
  }

  /**
   * Returns the built SQL string.
   *
   * @return the SQL with {@code ?} placeholders
   */
  public String sql() {
    return sql.toString();
  }

  /**
   * Returns a snapshot of the bound parameters in placeholder order.
   *
   * @return the parameters
   */
  public Object[] params() {
    return params.toArray();
  }

  /**
   * Runs the built query against {@code dataSource} and maps every row.
   *
   * @param <T> the row type
   * @param dataSource where to run it
   * @param mapper maps one row
   * @return the rows, in order
   * @throws SQLException on a database error
   */
  public <T> List<T> query(DataSource dataSource, RowMapper<T> mapper) throws SQLException {
    return Jdbc.query(dataSource, sql(), mapper, params());
  }

  /**
   * Runs the built query on {@code connection} and maps every row.
   *
   * @param <T> the row type
   * @param connection the connection
   * @param mapper maps one row
   * @return the rows, in order
   * @throws SQLException on a database error
   */
  public <T> List<T> query(Connection connection, RowMapper<T> mapper) throws SQLException {
    return Jdbc.query(connection, sql(), mapper, params());
  }

  /**
   * Runs the built query inside {@code tx} and maps every row.
   *
   * @param <T> the row type
   * @param tx the active transaction
   * @param mapper maps one row
   * @return the rows, in order
   * @throws SQLException on a database error
   */
  public <T> List<T> query(Tx tx, RowMapper<T> mapper) throws SQLException {
    return Jdbc.query(tx.connection(), sql(), mapper, params());
  }

  /**
   * Runs the built query against {@code dataSource}, expecting at most one row.
   *
   * @param <T> the row type
   * @param dataSource where to run it
   * @param mapper maps the row
   * @return the row, or empty
   * @throws SQLException on a database error
   * @throws IllegalStateException when more than one row is returned
   */
  public <T> Optional<T> queryOne(DataSource dataSource, RowMapper<T> mapper) throws SQLException {
    return Jdbc.queryOne(dataSource, sql(), mapper, params());
  }

  /**
   * Runs the built query on {@code connection}, expecting at most one row.
   *
   * @param <T> the row type
   * @param connection the connection
   * @param mapper maps the row
   * @return the row, or empty
   * @throws SQLException on a database error
   * @throws IllegalStateException when more than one row is returned
   */
  public <T> Optional<T> queryOne(Connection connection, RowMapper<T> mapper) throws SQLException {
    return Jdbc.queryOne(connection, sql(), mapper, params());
  }

  /**
   * Runs the built query inside {@code tx}, expecting at most one row.
   *
   * @param <T> the row type
   * @param tx the active transaction
   * @param mapper maps the row
   * @return the row, or empty
   * @throws SQLException on a database error
   * @throws IllegalStateException when more than one row is returned
   */
  public <T> Optional<T> queryOne(Tx tx, RowMapper<T> mapper) throws SQLException {
    return Jdbc.queryOne(tx.connection(), sql(), mapper, params());
  }

  /**
   * Runs the built INSERT, UPDATE, or DELETE against {@code dataSource}.
   *
   * @param dataSource where to run it
   * @return the number of rows affected
   * @throws SQLException on a database error
   */
  public int update(DataSource dataSource) throws SQLException {
    return Jdbc.update(dataSource, sql(), params());
  }

  /**
   * Runs the built INSERT, UPDATE, or DELETE on {@code connection}.
   *
   * @param connection the connection
   * @return the number of rows affected
   * @throws SQLException on a database error
   */
  public int update(Connection connection) throws SQLException {
    return Jdbc.update(connection, sql(), params());
  }

  /**
   * Runs the built INSERT, UPDATE, or DELETE inside {@code tx}.
   *
   * @param tx the active transaction
   * @return the number of rows affected
   * @throws SQLException on a database error
   */
  public int update(Tx tx) throws SQLException {
    return Jdbc.update(tx.connection(), sql(), params());
  }

  private void bindValue(@Nullable Object value, String label) {
    Objects.requireNonNull(value, label + " is null; use Jdbc.nullOf(...) for SQL NULL");
    params.add(value);
  }

  private static void validateQueryName(String queryName) {
    Objects.requireNonNull(queryName, "queryName");
    if (queryName.isEmpty() || queryName.length() > MAX_QUERY_NAME_LENGTH) {
      throw new IllegalArgumentException(
          "queryName must be 1.." + MAX_QUERY_NAME_LENGTH + " characters, got " + queryName.length());
    }
    for (int i = 0; i < queryName.length(); i++) {
      char c = queryName.charAt(i);
      boolean ok =
          (c >= 'a' && c <= 'z')
              || (c >= 'A' && c <= 'Z')
              || (c >= '0' && c <= '9')
              || c == '_';
      if (!ok) {
        throw new IllegalArgumentException(
            "queryName must contain only letters, digits, and underscores: " + queryName);
      }
    }
  }
}
