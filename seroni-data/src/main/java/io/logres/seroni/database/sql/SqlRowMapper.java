package io.logres.seroni.database.sql;

import java.sql.ResultSet;
import java.sql.SQLException;

/**
 * Maps one row of a {@link ResultSet} to a value of type {@code T}.
 *
 * <p>Record mappers override {@link #bind(ResultSet)} to resolve column indices once per result set
 * before iterating rows.
 *
 * @param <T> the mapped row type
 */
@FunctionalInterface
public interface SqlRowMapper<T> {

  /**
   * Maps the current row of {@code rs}.
   *
   * @param rs the result set, positioned on a valid row
   * @return the mapped value
   * @throws SQLException on a JDBC error
   */
  T map(ResultSet rs) throws SQLException;

  /**
   * Resolves column metadata once for a result set and returns a mapper bound to those column
   * indices.
   *
   * @param rs the result set, positioned on its first row
   * @return a mapper bound to {@code rs}
   * @throws SQLException on a metadata or missing-column error
   */
  default SqlRowMapper<T> bind(ResultSet rs) throws SQLException {
    return this;
  }
}
