package io.logres.seroni.longrun;

import io.logres.seroni.context.ClientId;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.time.OffsetDateTime;
import org.jspecify.annotations.Nullable;

/** A row of {@code fw_long_runs} as the worker and the reads see it (contract section 3). */
record RunRow(
    String id,
    String client,
    String kind,
    State state,
    String principal,
    String correlation,
    Instant createdAt,
    Instant updatedAt,
    @Nullable Instant startedAt,
    @Nullable Instant finishedAt,
    Instant deadlineAt,
    @Nullable Instant cancelAt,
    int dispatchSeq,
    int steps,
    int stepFailures,
    @Nullable Instant nextAttemptAt,
    long done,
    long total,
    @Nullable String detail,
    @Nullable Instant pushedAt,
    String params,
    @Nullable String checkpoint,
    @Nullable String result,
    @Nullable String objStore,
    @Nullable String objKey,
    @Nullable String objType,
    @Nullable String objName,
    @Nullable Long objBytes,
    @Nullable String errCode,
    @Nullable String errMessage) {

  static final String COLUMNS =
      "id, client_id, kind, state, coalesce(principal_id, ''), correlation_id, created_at, updated_at, started_at, finished_at, "
          + "deadline_at, cancel_requested_at, dispatch_seq, steps, step_failures, next_attempt_at, progress_done, progress_total, "
          + "progress_detail::text, progress_pushed_at, params::text, checkpoint::text, result::text, result_store, result_key, "
          + "result_content_type, result_filename, result_bytes, error_code, error_message";

  static final String SELECT_ONE = "SELECT " + COLUMNS + " FROM fw_long_runs WHERE id = ? AND client_id = ?";

  /** A copy in another state. */
  RunRow withState(State value) {
    return new RunRow(id, client, kind, value, principal, correlation, createdAt, updatedAt, startedAt, finishedAt, deadlineAt,
        cancelAt, dispatchSeq, steps, stepFailures, nextAttemptAt, done, total, detail, pushedAt, params, checkpoint, result,
        objStore, objKey, objType, objName, objBytes, errCode, errMessage);
  }

  /** A copy with other counts of steps and progress. */
  RunRow withSteps(int stepsValue, long doneValue, long totalValue) {
    return new RunRow(id, client, kind, state, principal, correlation, createdAt, updatedAt, startedAt, finishedAt, deadlineAt,
        cancelAt, dispatchSeq, stepsValue, stepFailures, nextAttemptAt, doneValue, totalValue, detail, pushedAt, params,
        checkpoint, result, objStore, objKey, objType, objName, objBytes, errCode, errMessage);
  }

  /** The client, as the context names it. */
  ClientId clientId() {
    return new ClientId(client);
  }

  /** Reads one run of a client; null when there is none. */
  static @Nullable RunRow read(Connection connection, String id, ClientId client) throws SQLException {
    try (PreparedStatement ps = connection.prepareStatement(SELECT_ONE)) {
      ps.setString(1, id);
      ps.setString(2, client.value());
      try (ResultSet rs = ps.executeQuery()) {
        return rs.next() ? of(rs) : null;
      }
    }
  }

  /** The row at the result set's cursor, read as {@link #COLUMNS} lists the columns. */
  static RunRow of(ResultSet rs) throws SQLException {
    long objBytes = rs.getLong(28);
    Long bytes = rs.wasNull() ? null : objBytes;
    return new RunRow(
        rs.getString(1),
        rs.getString(2),
        rs.getString(3),
        State.valueOf(rs.getString(4)),
        rs.getString(5),
        rs.getString(6),
        instant(rs, 7),
        instant(rs, 8),
        optionalInstant(rs, 9),
        optionalInstant(rs, 10),
        instant(rs, 11),
        optionalInstant(rs, 12),
        rs.getInt(13),
        rs.getInt(14),
        rs.getInt(15),
        optionalInstant(rs, 16),
        rs.getLong(17),
        rs.getLong(18),
        rs.getString(19),
        optionalInstant(rs, 20),
        rs.getString(21),
        rs.getString(22),
        rs.getString(23),
        rs.getString(24),
        rs.getString(25),
        rs.getString(26),
        rs.getString(27),
        bytes,
        rs.getString(29),
        rs.getString(30));
  }

  private static Instant instant(ResultSet rs, int column) throws SQLException {
    Instant value = optionalInstant(rs, column);
    if (value == null) {
      throw new SQLException("column " + column + " of fw_long_runs is null");
    }
    return value;
  }

  private static @Nullable Instant optionalInstant(ResultSet rs, int column) throws SQLException {
    OffsetDateTime value = rs.getObject(column, OffsetDateTime.class);
    return value == null ? null : value.toInstant();
  }

  /** The run as {@link LongRuns#read} answers it. */
  Run run() {
    ResultObject object = null;
    if (objStore != null && objKey != null) {
      object = new ResultObject(objStore, objKey, objType, objName, objBytes == null ? 0 : objBytes);
    }
    return new Run(
        id,
        clientId(),
        kind,
        state,
        principal.isEmpty() ? null : principal,
        createdAt,
        updatedAt,
        startedAt,
        finishedAt,
        deadlineAt,
        cancelAt,
        steps,
        stepFailures,
        nextAttemptAt,
        done,
        total,
        detail == null ? null : LongRunJson.compact(detail),
        LongRunJson.compact(params),
        result == null ? null : LongRunJson.compact(result),
        object,
        errCode,
        errMessage);
  }
}
