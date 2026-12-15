package io.logres.seroni.clientlifecycle;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.database.Database;
import io.logres.seroni.usecase.AggregateId;
import io.logres.seroni.usecase.Repository;
import io.logres.seroni.usecase.Tx;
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

/** The registry's SQL: one row per client in {@code fw_clients}, keyed by the client's code. */
final class ClientRows {

  static final String COLUMNS =
      "client_id, platform_id, state, version, platform_entitled, platform_status, platform_revision,"
          + " platform_checked_at, first_seen_at, onboarded_at, suspended_at, resumed_at, offboarding_id,"
          + " offboarding_announced_at, offboard_date, purge_at, date_confirmed_by, exported_at, export_run_id,"
          + " latest_export_run_id, purge_forced_by, purge_started_at, key_destroyed_at, purged_at, run_id,"
          + " run_transition, pending_transition, failure_code, failure_at, failures, created_at, updated_at";

  static final String SELECT_ONE = "SELECT " + COLUMNS + " FROM fw_clients WHERE client_id = ?";
  static final String SELECT_ALL = "SELECT " + COLUMNS + " FROM fw_clients ORDER BY client_id";
  static final String SELECT_ACTIVE = "SELECT client_id FROM fw_clients WHERE state = 'ACTIVE' ORDER BY client_id";
  static final String INSERT =
      "INSERT INTO fw_clients (" + COLUMNS + ") VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
  static final String UPDATE =
      "UPDATE fw_clients SET platform_id = ?, state = ?, platform_entitled = ?, platform_status = ?, platform_revision = ?,"
          + " platform_checked_at = ?, first_seen_at = ?, onboarded_at = ?, suspended_at = ?, resumed_at = ?, offboarding_id = ?,"
          + " offboarding_announced_at = ?, offboard_date = ?, purge_at = ?, date_confirmed_by = ?, exported_at = ?,"
          + " export_run_id = ?, latest_export_run_id = ?, purge_forced_by = ?, purge_started_at = ?, key_destroyed_at = ?,"
          + " purged_at = ?, run_id = ?, run_transition = ?, pending_transition = ?, failure_code = ?, failure_at = ?,"
          + " failures = ?, created_at = ?, updated_at = ?, version = ? WHERE client_id = ? AND version = ?";

  /** The row as an aggregate of the write path. */
  static final Repository<AggregateId, Client> REPOSITORY =
      new Repository<>() {
        @Override
        public Optional<Client> find(Database db, ClientId client, AggregateId id) throws SQLException {
          if (!client.value().equals(id.value())) {
            return Optional.empty();
          }
          try (Connection c = db.dataSource().getConnection()) {
            return read(c, client, false);
          }
        }

        @Override
        public void insert(Tx tx, Client aggregate) throws SQLException {
          try (PreparedStatement ps = tx.connection().prepareStatement(INSERT)) {
            ps.setString(1, aggregate.code().value());
            ps.setString(2, aggregate.platformId());
            ps.setString(3, aggregate.state().name());
            int i = 4;
            ps.setBoolean(i++, aggregate.platformEntitled());
            ps.setString(i++, aggregate.platformStatus());
            ps.setLong(i++, aggregate.platformRevision());
            bindRest(ps, i, aggregate);
            ps.executeUpdate();
          }
        }

        @Override
        public int update(Tx tx, Client aggregate) throws SQLException {
          return ClientRows.update(tx.connection(), aggregate, aggregate.version());
        }

        @Override
        public int delete(Tx tx, Client aggregate) {
          throw new IllegalStateException("clientlifecycle: a client's row is never deleted");
        }
      };

  private ClientRows() {}

  /** Binds the columns after platform_revision, from platform_checked_at to updated_at; returns the next index. */
  private static int bindRest(PreparedStatement ps, int start, Client c) throws SQLException {
    int i = start;
    instant(ps, i++, c.platformCheckedAt());
    instant(ps, i++, c.firstSeenAt());
    instant(ps, i++, c.onboardedAt());
    instant(ps, i++, c.suspendedAt());
    instant(ps, i++, c.resumedAt());
    ps.setString(i++, c.offboardingId());
    instant(ps, i++, c.offboardingAnnouncedAt());
    instant(ps, i++, c.offboardDate());
    instant(ps, i++, c.purgeAt());
    ps.setString(i++, c.dateConfirmedBy());
    instant(ps, i++, c.exportedAt());
    ps.setString(i++, c.exportRunId());
    ps.setString(i++, c.latestExportRunId());
    ps.setString(i++, c.purgeForcedBy());
    instant(ps, i++, c.purgeStartedAt());
    instant(ps, i++, c.keyDestroyedAt());
    instant(ps, i++, c.purgedAt());
    ps.setString(i++, c.runId());
    ps.setString(i++, c.runTransition());
    ps.setString(i++, c.pendingTransition());
    ps.setString(i++, c.failureCode());
    instant(ps, i++, c.failureAt());
    ps.setInt(i++, c.failures());
    instant(ps, i++, c.createdAt());
    instant(ps, i++, c.updatedAt());
    return i;
  }

  static void instant(PreparedStatement ps, int index, @Nullable Instant value) throws SQLException {
    if (value == null) {
      ps.setNull(index, Types.TIMESTAMP_WITH_TIMEZONE);
    } else {
      ps.setObject(index, OffsetDateTime.ofInstant(value, ZoneOffset.UTC));
    }
  }

  static @Nullable Instant instant(ResultSet rs, int column) throws SQLException {
    OffsetDateTime value = rs.getObject(column, OffsetDateTime.class);
    return value == null ? null : value.toInstant();
  }

  private static Instant required(ResultSet rs, int column) throws SQLException {
    Instant value = instant(rs, column);
    if (value == null) {
      throw new SQLException("clientlifecycle: a NOT NULL column of fw_clients is null");
    }
    return value;
  }

  static Client scan(ResultSet rs) throws SQLException {
    ClientId code;
    try {
      code = new ClientId(rs.getString(1));
    } catch (IllegalArgumentException e) {
      throw new SQLException("clientlifecycle: a row of fw_clients has a client code the framework cannot hold", e);
    }
    return new Client(
        code,
        rs.getString(2),
        ClientState.valueOf(rs.getString(3)),
        rs.getBoolean(5),
        rs.getString(6),
        rs.getLong(7),
        required(rs, 8),
        required(rs, 9),
        instant(rs, 10),
        instant(rs, 11),
        instant(rs, 12),
        rs.getString(13),
        instant(rs, 14),
        instant(rs, 15),
        instant(rs, 16),
        rs.getString(17),
        instant(rs, 18),
        rs.getString(19),
        rs.getString(20),
        rs.getString(21),
        instant(rs, 22),
        instant(rs, 23),
        instant(rs, 24),
        rs.getString(25),
        rs.getString(26),
        rs.getString(27),
        rs.getString(28),
        instant(rs, 29),
        rs.getInt(30),
        required(rs, 31),
        required(rs, 32),
        rs.getLong(4));
  }

  /** Reads a client's row; empty when there is none. */
  static Optional<Client> read(Connection c, ClientId client, boolean lock) throws SQLException {
    try (PreparedStatement ps = c.prepareStatement(lock ? SELECT_ONE + " FOR UPDATE" : SELECT_ONE)) {
      ps.setString(1, client.value());
      try (ResultSet rs = ps.executeQuery()) {
        return rs.next() ? Optional.of(scan(rs)) : Optional.empty();
      }
    }
  }

  /** Reads every row, in order of code. */
  static List<Client> readAll(Connection c) throws SQLException {
    List<Client> out = new ArrayList<>();
    try (PreparedStatement ps = c.prepareStatement(SELECT_ALL);
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        out.add(scan(rs));
      }
    }
    return out;
  }

  /** The codes of the ACTIVE clients, in order. */
  static List<ClientId> active(Connection c) throws SQLException {
    List<ClientId> out = new ArrayList<>();
    try (PreparedStatement ps = c.prepareStatement(SELECT_ACTIVE);
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        out.add(new ClientId(rs.getString(1)));
      }
    }
    return out;
  }

  /**
   * Writes a row read at {@code expected}, setting the version to {@code expected + 1}; the count
   * of rows written (0 when the row changed in the meantime).
   */
  static int update(Connection c, Client row, long expected) throws SQLException {
    try (PreparedStatement ps = c.prepareStatement(UPDATE)) {
      ps.setString(1, row.platformId());
      ps.setString(2, row.state().name());
      ps.setBoolean(3, row.platformEntitled());
      ps.setString(4, row.platformStatus());
      ps.setLong(5, row.platformRevision());
      int i = bindRest(ps, 6, row);
      ps.setLong(i++, expected + 1);
      ps.setString(i++, row.code().value());
      ps.setLong(i, expected);
      return ps.executeUpdate();
    }
  }

  /**
   * Writes a row the caller read, outside a use case: what the platform said, the bookkeeping of a
   * run, a recorded failure. It bumps the version, so a use case that read the row before conflicts
   * and loads it again. False when the row changed in the meantime.
   */
  static boolean rewrite(Connection c, Client row) throws SQLException {
    return update(c, row, row.version()) == 1;
  }
}
