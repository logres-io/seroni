package io.logres.seroni.database.sql;

import io.logres.seroni.database.Database;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Savepoint;
import java.util.ArrayList;
import java.util.List;
import javax.sql.DataSource;

/**
 * Verifies {@link SqlStatement}s against a live migrated PostgreSQL database by server-side
 * preparing and describing every statement without executing it.
 *
 * <p>All statements are checked before throwing so a single test run surfaces every broken table,
 * renamed column, type mismatch, or syntax error at once.
 */
public final class SqlSchemaCheck {

  private SqlSchemaCheck() {}

  /**
   * One statement that PostgreSQL rejected during prepare/describe.
   *
   * @param name the query name
   * @param sql the SQL text that failed
   * @param message the PostgreSQL error message
   */
  public record Failure(String name, String sql, String message) {}

  /** Thrown by {@link #verify} when one or more SQL statements fail PostgreSQL preparation. */
  public static final class SchemaCheckException extends RuntimeException {

    private static final long serialVersionUID = 1L;

    private final List<Failure> failures;

    /**
     * Builds the combined failure report.
     *
     * @param failures non-empty list of statement failures
     */
    public SchemaCheckException(List<Failure> failures) {
      super(formatMessage(failures));
      this.failures = List.copyOf(failures);
    }

    /**
     * Every failing statement in declaration order.
     *
     * @return immutable list of failures
     */
    public List<Failure> failures() {
      return failures;
    }

    private static String formatMessage(List<Failure> failures) {
      StringBuilder sb = new StringBuilder(128 * failures.size());
      sb.append("SQL schema verification failed for ")
          .append(failures.size())
          .append(failures.size() == 1 ? " query:" : " queries:");
      for (Failure f : failures) {
        sb.append("\n  - ").append(f.name()).append(": ").append(f.message());
      }
      return sb.toString();
    }
  }

  /**
   * Prepares every statement against {@code database} without executing it.
   *
   * @param database a migrated database instance
   * @param statements the statements to verify (for example {@code OrderSqlImpl.QUERIES})
   * @throws SchemaCheckException if any statement fails PostgreSQL preparation
   */
  public static void verify(Database database, List<SqlStatement> statements) {
    verify(database.pooledDataSource(), statements);
  }

  /**
   * Prepares every statement against a connection from {@code dataSource} without executing it.
   *
   * @param dataSource a data source pointing at a migrated PostgreSQL database
   * @param statements the statements to verify (for example {@code OrderSqlImpl.QUERIES})
   * @throws SchemaCheckException if any statement fails PostgreSQL preparation
   */
  public static void verify(DataSource dataSource, List<SqlStatement> statements) {
    try (Connection conn = dataSource.getConnection()) {
      verify(conn, statements);
    } catch (SQLException e) {
      throw new UncheckedSqlException("Failed to obtain connection for SQL schema verification", e);
    }
  }

  /**
   * Prepares every statement on {@code connection} without executing it, collecting every failure.
   *
   * @param connection a connection to a migrated PostgreSQL database
   * @param statements the statements to verify (for example {@code OrderSqlImpl.QUERIES})
   * @throws SchemaCheckException if any statement fails PostgreSQL preparation
   */
  public static void verify(Connection connection, List<SqlStatement> statements) {
    List<Failure> failures = new ArrayList<>();
    boolean transactional;
    try {
      transactional = !connection.getAutoCommit();
    } catch (SQLException e) {
      throw new UncheckedSqlException("Failed to inspect connection auto-commit state", e);
    }

    for (SqlStatement statement : statements) {
      Savepoint savepoint = null;
      if (transactional) {
        try {
          savepoint = connection.setSavepoint();
        } catch (SQLException e) {
          throw new UncheckedSqlException("Failed to create savepoint for SQL schema check", e);
        }
      }

      try (PreparedStatement ps = connection.prepareStatement(statement.sql())) {
        // Both calls force PostgreSQL wire-protocol Parse + Describe without executing.
        ps.getParameterMetaData();
        ps.getMetaData();
        if (savepoint != null) {
          connection.releaseSavepoint(savepoint);
        }
      } catch (SQLException e) {
        if (savepoint != null) {
          try {
            connection.rollback(savepoint);
            connection.releaseSavepoint(savepoint);
          } catch (SQLException rollbackError) {
            e.addSuppressed(rollbackError);
          }
        }
        String msg = e.getMessage() == null ? e.toString() : e.getMessage().strip().replace('\n', ' ');
        failures.add(new Failure(statement.name(), statement.sql(), msg));
      }
    }

    if (!failures.isEmpty()) {
      throw new SchemaCheckException(failures);
    }
  }
}
