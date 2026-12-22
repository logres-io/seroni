// Generated from src/main/sql/com/example/samplegroup/SampleItemSql.sql. Do not edit.
package com.example.samplegroup;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Types;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import org.jspecify.annotations.Nullable;

/** Typed queries of src/main/sql/com/example/samplegroup/SampleItemSql.sql. Generated; do not edit. */
public final class SampleItemSql {

  private SampleItemSql() {}

  /** One row of {@link #findById}. */
  public record FindByIdRow(
      long version,
      String title,
      com.example.samplegroup.SampleItemStatus status,
      Instant createdAt,
      Instant updatedAt) {}

  /** The text of {@link #findById}, as executed. */
  // src/main/sql/com/example/samplegroup/SampleItemSql.sql:9
  public static final String FIND_BY_ID_SQL =
      """
      -- name: findById :one
      SELECT version, title, status, created_at, updated_at
        FROM sample_items
       WHERE id = ? AND client_id = ?""";

  /**
   * One sample item row, for its client only.
   *
   * <p>From src/main/sql/com/example/samplegroup/SampleItemSql.sql:4.
   *
   * @param connection the connection, for example a transaction's
   * @param id :id
   * @param clientId :client_id
   * @return the row, or empty when there is none
   * @throws SQLException on a database error
   */
  public static Optional<FindByIdRow> findById(
      Connection connection,
      com.example.samplegroup.SampleItemId id,
      io.logres.seroni.context.ClientId clientId)
      throws SQLException {
    try (PreparedStatement ps = connection.prepareStatement(FIND_BY_ID_SQL)) {
      ps.setString(1, id.value());
      ps.setString(2, clientId.value());
      try (ResultSet rs = ps.executeQuery()) {
        if (!rs.next()) {
          return Optional.empty();
        }
        FindByIdRow row = readFindByIdRow(rs);
        if (rs.next()) {
          throw new IllegalStateException(
              "findById: expected at most one row, got more");
        }
        return Optional.of(row);
      }
    }
  }

  private static FindByIdRow readFindByIdRow(ResultSet rs) throws SQLException {
    long v0 = rs.getLong(1);
    String v1 = rs.getString(2);
    com.example.samplegroup.SampleItemStatus v2 = com.example.samplegroup.SampleItemStatus.valueOf(rs.getString(3));
    Instant v3 = rs.getObject(4, OffsetDateTime.class).toInstant();
    Instant v4 = rs.getObject(5, OffsetDateTime.class).toInstant();
    return new FindByIdRow(v0, v1, v2, v3, v4);
  }

  /** One row of {@link #listPage}. */
  public record ListPageRow(
      com.example.samplegroup.SampleItemId id,
      long version,
      String title,
      com.example.samplegroup.SampleItemStatus status,
      Instant createdAt,
      Instant updatedAt) {}

  /** The text of {@link #listPage}, as executed. */
  // src/main/sql/com/example/samplegroup/SampleItemSql.sql:21
  public static final String LIST_PAGE_SQL =
      """
      -- name: listPage :many
      SELECT id, version, title, status, created_at, updated_at
        FROM sample_items
       WHERE client_id = ?
         AND (?::text IS NULL OR status = ?::text)
         AND (?::text IS NULL OR id < ?::text)
       ORDER BY id DESC
       LIMIT ?""";

  /**
   * One page of a client's sample items, newest first (id descending). The status filter and the
   * cursor are optional (null means any); the cursor is the id of the last item of the previous page.
   *
   * <p>From src/main/sql/com/example/samplegroup/SampleItemSql.sql:13.
   *
   * @param connection the connection, for example a transaction's
   * @param clientId :client_id
   * @param status :status
   * @param after :after
   * @param pageSize :page_size
   * @return the rows, in the order the database returned them
   * @throws SQLException on a database error
   */
  public static List<ListPageRow> listPage(
      Connection connection,
      io.logres.seroni.context.ClientId clientId,
      com.example.samplegroup.@Nullable SampleItemStatus status,
      @Nullable String after,
      long pageSize)
      throws SQLException {
    try (PreparedStatement ps = connection.prepareStatement(LIST_PAGE_SQL)) {
      ps.setString(1, clientId.value());
      if (status == null) {
        ps.setNull(2, Types.VARCHAR);
      } else {
        ps.setString(2, status.name());
      }
      if (status == null) {
        ps.setNull(3, Types.VARCHAR);
      } else {
        ps.setString(3, status.name());
      }
      if (after == null) {
        ps.setNull(4, Types.VARCHAR);
      } else {
        ps.setString(4, after);
      }
      if (after == null) {
        ps.setNull(5, Types.VARCHAR);
      } else {
        ps.setString(5, after);
      }
      ps.setLong(6, pageSize);
      try (ResultSet rs = ps.executeQuery()) {
        List<ListPageRow> list = new ArrayList<>();
        while (rs.next()) {
          list.add(readListPageRow(rs));
        }
        return list;
      }
    }
  }

  private static ListPageRow readListPageRow(ResultSet rs) throws SQLException {
    com.example.samplegroup.SampleItemId v0 = new com.example.samplegroup.SampleItemId(rs.getString(1));
    long v1 = rs.getLong(2);
    String v2 = rs.getString(3);
    com.example.samplegroup.SampleItemStatus v3 = com.example.samplegroup.SampleItemStatus.valueOf(rs.getString(4));
    Instant v4 = rs.getObject(5, OffsetDateTime.class).toInstant();
    Instant v5 = rs.getObject(6, OffsetDateTime.class).toInstant();
    return new ListPageRow(v0, v1, v2, v3, v4, v5);
  }

  /** One row of {@link #countByStatus}. */
  public record CountByStatusRow(
      com.example.samplegroup.SampleItemStatus status,
      long total) {}

  /** The text of {@link #countByStatus}, as executed. */
  // src/main/sql/com/example/samplegroup/SampleItemSql.sql:34
  public static final String COUNT_BY_STATUS_SQL =
      """
      -- name: countByStatus :many
      SELECT status, count(*) AS total
        FROM sample_items
       WHERE client_id = ?
       GROUP BY status""";

  /**
   * How many sample items a client has in each status it has any in.
   *
   * <p>From src/main/sql/com/example/samplegroup/SampleItemSql.sql:29.
   *
   * @param connection the connection, for example a transaction's
   * @param clientId :client_id
   * @return the rows, in the order the database returned them
   * @throws SQLException on a database error
   */
  public static List<CountByStatusRow> countByStatus(
      Connection connection,
      io.logres.seroni.context.ClientId clientId)
      throws SQLException {
    try (PreparedStatement ps = connection.prepareStatement(COUNT_BY_STATUS_SQL)) {
      ps.setString(1, clientId.value());
      try (ResultSet rs = ps.executeQuery()) {
        List<CountByStatusRow> list = new ArrayList<>();
        while (rs.next()) {
          list.add(readCountByStatusRow(rs));
        }
        return list;
      }
    }
  }

  private static CountByStatusRow readCountByStatusRow(ResultSet rs) throws SQLException {
    com.example.samplegroup.SampleItemStatus v0 = com.example.samplegroup.SampleItemStatus.valueOf(rs.getString(1));
    long r1 = rs.getLong(2);
    if (rs.wasNull()) {
      throw nullRead("countByStatus", "total");
    }
    long v1 = r1;
    return new CountByStatusRow(v0, v1);
  }

  /** The text of {@link #insertRow}, as executed. */
  // src/main/sql/com/example/samplegroup/SampleItemSql.sql:43
  public static final String INSERT_ROW_SQL =
      """
      -- name: insertRow :exec
      INSERT INTO sample_items (id, client_id, version, title, status, created_at, updated_at)
      VALUES (?, ?, 1, ?, ?, ?, ?)""";

  /**
   * The {@code insertRow} query.
   *
   * <p>From src/main/sql/com/example/samplegroup/SampleItemSql.sql:39.
   *
   * @param connection the connection, for example a transaction's
   * @param id :id
   * @param clientId :client_id
   * @param title :title
   * @param status :status
   * @param createdAt :created_at
   * @param updatedAt :updated_at
   * @return the number of rows affected
   * @throws SQLException on a database error
   */
  public static int insertRow(
      Connection connection,
      com.example.samplegroup.SampleItemId id,
      io.logres.seroni.context.ClientId clientId,
      String title,
      com.example.samplegroup.SampleItemStatus status,
      Instant createdAt,
      Instant updatedAt)
      throws SQLException {
    try (PreparedStatement ps = connection.prepareStatement(INSERT_ROW_SQL)) {
      ps.setString(1, id.value());
      ps.setString(2, clientId.value());
      ps.setString(3, title);
      ps.setString(4, status.name());
      ps.setObject(5, OffsetDateTime.ofInstant(createdAt, ZoneOffset.UTC));
      ps.setObject(6, OffsetDateTime.ofInstant(updatedAt, ZoneOffset.UTC));
      return ps.executeUpdate();
    }
  }

  /** The text of {@link #updateRow}, as executed. */
  // src/main/sql/com/example/samplegroup/SampleItemSql.sql:51
  public static final String UPDATE_ROW_SQL =
      """
      -- name: updateRow :exec
      UPDATE sample_items
         SET version = ?, title = ?, status = ?, updated_at = ?
       WHERE id = ? AND client_id = ? AND version = ?""";

  /**
   * Optimistic-locking update: the row count says whether the version still matched.
   *
   * <p>From src/main/sql/com/example/samplegroup/SampleItemSql.sql:46.
   *
   * @param connection the connection, for example a transaction's
   * @param newVersion :new_version
   * @param title :title
   * @param status :status
   * @param updatedAt :updated_at
   * @param id :id
   * @param clientId :client_id
   * @param version :version
   * @return the number of rows affected
   * @throws SQLException on a database error
   */
  public static int updateRow(
      Connection connection,
      long newVersion,
      String title,
      com.example.samplegroup.SampleItemStatus status,
      Instant updatedAt,
      com.example.samplegroup.SampleItemId id,
      io.logres.seroni.context.ClientId clientId,
      long version)
      throws SQLException {
    try (PreparedStatement ps = connection.prepareStatement(UPDATE_ROW_SQL)) {
      ps.setLong(1, newVersion);
      ps.setString(2, title);
      ps.setString(3, status.name());
      ps.setObject(4, OffsetDateTime.ofInstant(updatedAt, ZoneOffset.UTC));
      ps.setString(5, id.value());
      ps.setString(6, clientId.value());
      ps.setLong(7, version);
      return ps.executeUpdate();
    }
  }

  /** The text of {@link #deleteRow}, as executed. */
  // src/main/sql/com/example/samplegroup/SampleItemSql.sql:58
  public static final String DELETE_ROW_SQL =
      """
      -- name: deleteRow :exec
      DELETE FROM sample_items
       WHERE id = ? AND client_id = ? AND version = ?""";

  /**
   * The {@code deleteRow} query.
   *
   * <p>From src/main/sql/com/example/samplegroup/SampleItemSql.sql:55.
   *
   * @param connection the connection, for example a transaction's
   * @param id :id
   * @param clientId :client_id
   * @param version :version
   * @return the number of rows affected
   * @throws SQLException on a database error
   */
  public static int deleteRow(
      Connection connection,
      com.example.samplegroup.SampleItemId id,
      io.logres.seroni.context.ClientId clientId,
      long version)
      throws SQLException {
    try (PreparedStatement ps = connection.prepareStatement(DELETE_ROW_SQL)) {
      ps.setString(1, id.value());
      ps.setString(2, clientId.value());
      ps.setLong(3, version);
      return ps.executeUpdate();
    }
  }

  private static IllegalStateException nullRead(String query, String column) {
    return new IllegalStateException(
        "query " + query + ": column " + column
            + " was NULL but is declared non-null with '!'");
  }
}
