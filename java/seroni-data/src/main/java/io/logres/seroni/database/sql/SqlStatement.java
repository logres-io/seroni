package io.logres.seroni.database.sql;

/**
 * A named, PostgreSQL-preparable SQL statement emitted by {@code @SqlQueries} code generation for
 * schema verification via {@link SqlSchemaCheck#verify}.
 *
 * @param name the query's Java method name
 * @param sql the SQL text with positional {@code ?} placeholders and {@code -- name: <name>} header
 */
public record SqlStatement(String name, String sql) {

  /** Validates that neither {@code name} nor {@code sql} is blank. */
  public SqlStatement {
    if (name.isBlank()) {
      throw new IllegalArgumentException("SQL statement name cannot be blank");
    }
    if (sql.isBlank()) {
      throw new IllegalArgumentException("SQL statement text cannot be blank");
    }
  }
}
