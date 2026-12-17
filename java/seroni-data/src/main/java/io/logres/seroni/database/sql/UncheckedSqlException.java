package io.logres.seroni.database.sql;

import java.sql.SQLException;

/**
 * Unchecked wrapper for a {@link SQLException}, thrown by {@link SqlQueries} methods that do not
 * declare {@code throws SQLException} and by {@link SqlSchemaCheck} on connection setup failures.
 */
public final class UncheckedSqlException extends RuntimeException {

  private static final long serialVersionUID = 1L;

  private final SQLException sqlCause;

  /**
   * Wraps a {@link SQLException}.
   *
   * @param cause the database exception
   */
  public UncheckedSqlException(SQLException cause) {
    super(cause.getMessage(), cause);
    this.sqlCause = cause;
  }

  /**
   * Wraps a {@link SQLException} with context.
   *
   * @param message additional context
   * @param cause the database exception
   */
  public UncheckedSqlException(String message, SQLException cause) {
    super(message, cause);
    this.sqlCause = cause;
  }

  /**
   * The underlying {@link SQLException}.
   *
   * @return the cause
   */
  public SQLException sqlException() {
    return sqlCause;
  }
}
