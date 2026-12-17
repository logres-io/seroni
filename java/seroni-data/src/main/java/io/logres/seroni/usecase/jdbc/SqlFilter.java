package io.logres.seroni.usecase.jdbc;

import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import java.util.Objects;
import org.jspecify.annotations.Nullable;

/**
 * Accumulates parameterized {@code WHERE} predicates for dynamic list queries, mirroring Go's
 * {@code database.Filter}.
 *
 * <p>Values are always bound as {@code ?} parameters (using every type supported by {@link Jdbc});
 * column names and SQL fragments must be constants in source, never user input.
 *
 * <pre>{@code
 * SqlFilter filter = SqlFilter.create()
 *     .eq("o.client_id", client)
 *     .optionalEq("o.status", status)
 *     .optionalIn("o.status", statuses)
 *     .optionalIlike("o.customer", search == null ? null : "%" + SqlFilter.escapeLike(search) + "%");
 *
 * List<OrderRow> rows = SqlBuilder.named("listOrders", "SELECT o.id, o.customer, o.status FROM orders o")
 *     .where(filter)
 *     .orderBy(sort, ALLOWED_SORTS, "o.id DESC")
 *     .limit(size)
 *     .query(db.dataSource(), ORDER_ROW_MAPPER);
 * }</pre>
 */
public final class SqlFilter {

  private final List<String> conditions = new ArrayList<>();
  private final List<Object> params = new ArrayList<>();

  private SqlFilter() {}

  /**
   * Starts an empty filter.
   *
   * @return a new filter
   */
  public static SqlFilter create() {
    return new SqlFilter();
  }

  /**
   * Escapes {@code \}, {@code %}, and {@code _} in a literal string for use inside a PostgreSQL
   * {@code LIKE} or {@code ILIKE} pattern (with the default backslash escape character).
   *
   * @param literal the raw search text
   * @return the escaped text, safe to wrap in {@code "%"} wildcards
   */
  public static String escapeLike(String literal) {
    Objects.requireNonNull(literal, "literal");
    StringBuilder out = new StringBuilder(literal.length());
    for (int i = 0; i < literal.length(); i++) {
      char c = literal.charAt(i);
      if (c == '\\' || c == '%' || c == '_') {
        out.append('\\');
      }
      out.append(c);
    }
    return out.toString();
  }

  /**
   * Appends {@code column = ?}.
   *
   * @param column a constant SQL column expression
   * @param value the bound value
   * @return this filter
   */
  public SqlFilter eq(String column, Object value) {
    return compare(column, "=", value);
  }

  /**
   * Appends {@code column = ?} when {@code value} is non-null; otherwise does nothing.
   *
   * @param column a constant SQL column expression
   * @param value the optional bound value
   * @return this filter
   */
  public SqlFilter optionalEq(String column, @Nullable Object value) {
    return value == null ? this : eq(column, value);
  }

  /**
   * Appends {@code column <> ?}.
   *
   * @param column a constant SQL column expression
   * @param value the bound value
   * @return this filter
   */
  public SqlFilter ne(String column, Object value) {
    return compare(column, "<>", value);
  }

  /**
   * Appends {@code column <> ?} when {@code value} is non-null; otherwise does nothing.
   *
   * @param column a constant SQL column expression
   * @param value the optional bound value
   * @return this filter
   */
  public SqlFilter optionalNe(String column, @Nullable Object value) {
    return value == null ? this : ne(column, value);
  }

  /**
   * Appends {@code column > ?}.
   *
   * @param column a constant SQL column expression
   * @param value the bound value
   * @return this filter
   */
  public SqlFilter gt(String column, Object value) {
    return compare(column, ">", value);
  }

  /**
   * Appends {@code column > ?} when {@code value} is non-null; otherwise does nothing.
   *
   * @param column a constant SQL column expression
   * @param value the optional bound value
   * @return this filter
   */
  public SqlFilter optionalGt(String column, @Nullable Object value) {
    return value == null ? this : gt(column, value);
  }

  /**
   * Appends {@code column >= ?}.
   *
   * @param column a constant SQL column expression
   * @param value the bound value
   * @return this filter
   */
  public SqlFilter gte(String column, Object value) {
    return compare(column, ">=", value);
  }

  /**
   * Appends {@code column >= ?} when {@code value} is non-null; otherwise does nothing.
   *
   * @param column a constant SQL column expression
   * @param value the optional bound value
   * @return this filter
   */
  public SqlFilter optionalGte(String column, @Nullable Object value) {
    return value == null ? this : gte(column, value);
  }

  /**
   * Appends {@code column < ?}.
   *
   * @param column a constant SQL column expression
   * @param value the bound value
   * @return this filter
   */
  public SqlFilter lt(String column, Object value) {
    return compare(column, "<", value);
  }

  /**
   * Appends {@code column < ?} when {@code value} is non-null; otherwise does nothing.
   *
   * @param column a constant SQL column expression
   * @param value the optional bound value
   * @return this filter
   */
  public SqlFilter optionalLt(String column, @Nullable Object value) {
    return value == null ? this : lt(column, value);
  }

  /**
   * Appends {@code column <= ?}.
   *
   * @param column a constant SQL column expression
   * @param value the bound value
   * @return this filter
   */
  public SqlFilter lte(String column, Object value) {
    return compare(column, "<=", value);
  }

  /**
   * Appends {@code column <= ?} when {@code value} is non-null; otherwise does nothing.
   *
   * @param column a constant SQL column expression
   * @param value the optional bound value
   * @return this filter
   */
  public SqlFilter optionalLte(String column, @Nullable Object value) {
    return value == null ? this : lte(column, value);
  }

  /**
   * Appends {@code column LIKE ?}. Escape raw user text with {@link #escapeLike(String)} before
   * adding wildcards.
   *
   * @param column a constant SQL column expression
   * @param pattern the LIKE pattern
   * @return this filter
   */
  public SqlFilter like(String column, String pattern) {
    return compare(column, "LIKE", pattern);
  }

  /**
   * Appends {@code column LIKE ?} when {@code pattern} is non-null; otherwise does nothing.
   *
   * @param column a constant SQL column expression
   * @param pattern the optional LIKE pattern
   * @return this filter
   */
  public SqlFilter optionalLike(String column, @Nullable String pattern) {
    return pattern == null ? this : like(column, pattern);
  }

  /**
   * Appends {@code column ILIKE ?} (PostgreSQL case-insensitive match). Escape raw user text with
   * {@link #escapeLike(String)} before adding wildcards.
   *
   * @param column a constant SQL column expression
   * @param pattern the ILIKE pattern
   * @return this filter
   */
  public SqlFilter ilike(String column, String pattern) {
    return compare(column, "ILIKE", pattern);
  }

  /**
   * Appends {@code column ILIKE ?} when {@code pattern} is non-null; otherwise does nothing.
   *
   * @param column a constant SQL column expression
   * @param pattern the optional ILIKE pattern
   * @return this filter
   */
  public SqlFilter optionalIlike(String column, @Nullable String pattern) {
    return pattern == null ? this : ilike(column, pattern);
  }

  /**
   * Appends {@code column IN (?, ?, ...)} for a required set of values.
   *
   * <p>When {@code values} is empty, appends {@code FALSE} (fail-closed) rather than dropping the
   * predicate, so an empty allowlist never matches every row. For an optional UI multi-select
   * filter where an empty collection means "do not filter", use
   * {@link #optionalIn(String, Collection)}.
   *
   * @param column a constant SQL column expression
   * @param values the allowed values
   * @return this filter
   */
  public SqlFilter in(String column, Collection<?> values) {
    requireSqlFragment(column, "column");
    Objects.requireNonNull(values, "values");
    if (values.isEmpty()) {
      conditions.add("FALSE");
      return this;
    }
    StringBuilder placeholders = new StringBuilder(values.size() * 3);
    int i = 0;
    for (Object value : values) {
      Objects.requireNonNull(value, "in value at index " + i);
      if (i > 0) {
        placeholders.append(", ");
      }
      placeholders.append('?');
      params.add(value);
      i++;
    }
    conditions.add(column + " IN (" + placeholders + ")");
    return this;
  }

  /**
   * Appends {@code column IN (?, ?, ...)} when {@code values} is non-null and non-empty; otherwise
   * does nothing.
   *
   * @param column a constant SQL column expression
   * @param values the optional values
   * @return this filter
   */
  public SqlFilter optionalIn(String column, @Nullable Collection<?> values) {
    return (values == null || values.isEmpty()) ? this : in(column, values);
  }

  /**
   * Appends {@code column IS NULL}.
   *
   * @param column a constant SQL column expression
   * @return this filter
   */
  public SqlFilter isNull(String column) {
    requireSqlFragment(column, "column");
    conditions.add(column + " IS NULL");
    return this;
  }

  /**
   * Appends {@code column IS NOT NULL}.
   *
   * @param column a constant SQL column expression
   * @return this filter
   */
  public SqlFilter isNotNull(String column) {
    requireSqlFragment(column, "column");
    conditions.add(column + " IS NOT NULL");
    return this;
  }

  /**
   * Appends a custom SQL predicate with bound {@code ?} parameters, for example
   * {@code filter.clause("total_cents BETWEEN ? AND ?", min, max)}.
   *
   * @param sql a constant SQL predicate containing {@code ?} placeholders
   * @param clauseParams the parameter values in placeholder order
   * @return this filter
   */
  public SqlFilter clause(String sql, Object... clauseParams) {
    requireSqlFragment(sql, "sql");
    Objects.requireNonNull(clauseParams, "clauseParams");
    for (int i = 0; i < clauseParams.length; i++) {
      Objects.requireNonNull(
          clauseParams[i],
          "clause parameter at index " + i + " is null; use Jdbc.nullOf(...) for SQL NULL");
      params.add(clauseParams[i]);
    }
    conditions.add(sql);
    return this;
  }

  /**
   * Appends a parameterless SQL predicate, for example {@code filter.cond("deleted_at IS NULL")}.
   *
   * @param sql a constant SQL predicate
   * @return this filter
   */
  public SqlFilter cond(String sql) {
    requireSqlFragment(sql, "sql");
    conditions.add(sql);
    return this;
  }

  /**
   * Whether no predicates have been added.
   *
   * @return true when empty
   */
  public boolean isEmpty() {
    return conditions.isEmpty();
  }

  /**
   * Renders {@code ""} when empty, otherwise {@code " WHERE c1 AND c2 ..."} with a leading space.
   *
   * @return the WHERE clause fragment
   */
  public String where() {
    if (conditions.isEmpty()) {
      return "";
    }
    return " WHERE " + String.join(" AND ", conditions);
  }

  /**
   * Renders {@code ""} when empty, otherwise {@code " AND c1 AND c2 ..."} with a leading space,
   * for appending to a query that already has a {@code WHERE} clause.
   *
   * @return the AND clause fragment
   */
  public String andClause() {
    if (conditions.isEmpty()) {
      return "";
    }
    return " AND " + String.join(" AND ", conditions);
  }

  /**
   * Returns a snapshot of the accumulated bound parameters in placeholder order.
   *
   * @return the parameters
   */
  public Object[] params() {
    return params.toArray();
  }

  List<Object> paramList() {
    return params;
  }

  private SqlFilter compare(String column, String operator, Object value) {
    requireSqlFragment(column, "column");
    Objects.requireNonNull(value, "value for " + column + " is null; use Jdbc.nullOf(...) for SQL NULL");
    conditions.add(column + " " + operator + " ?");
    params.add(value);
    return this;
  }

  private static void requireSqlFragment(String value, String name) {
    Objects.requireNonNull(value, name);
    if (value.isBlank()) {
      throw new IllegalArgumentException(name + " must not be blank");
    }
  }
}
