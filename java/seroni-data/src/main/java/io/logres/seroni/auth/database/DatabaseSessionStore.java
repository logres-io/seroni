package io.logres.seroni.auth.database;

import io.logres.seroni.auth.SessionHandles;
import io.logres.seroni.auth.SessionStore;
import io.logres.seroni.auth.SessionStoreException;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.core.LoopOptions;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.MigrationSet;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.Optional;
import javax.sql.DataSource;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Sessions in PostgreSQL, table {@code fw_session} (contract section 6.3). Only the SHA-256 of a
 * handle is stored. Expiry is decided by the application's clock, passed to every read, so it
 * agrees with the session code's own checks.
 */
public final class DatabaseSessionStore implements SessionStore {

  /** The module id; the migration history is keyed by it. */
  public static final String ID = "auth-database";

  static final int PURGE_BATCH = 1000;

  static final String CREATE = "INSERT INTO fw_session (id_hash, kind, data, expires_at) VALUES (?, ?, ?::jsonb, ?)";
  static final String READ = "SELECT data::text FROM fw_session WHERE id_hash = ? AND kind = ? AND expires_at > ?";
  static final String TAKE = "DELETE FROM fw_session WHERE id_hash = ? AND kind = ? RETURNING data::text, expires_at";
  static final String UPDATE =
      "UPDATE fw_session SET data = ?::jsonb, expires_at = ? WHERE id_hash = ? AND kind = ? AND expires_at > ?";
  static final String DELETE = "DELETE FROM fw_session WHERE id_hash = ? AND kind = ?";
  static final String PURGE =
      "DELETE FROM fw_session WHERE id_hash IN (SELECT id_hash FROM fw_session WHERE expires_at <= ? LIMIT ?)";

  private static final Logger LOG = LoggerFactory.getLogger(DatabaseSessionStore.class);

  private final DataSource dataSource;
  private final InstantSource clock;

  private DatabaseSessionStore(DataSource dataSource, InstantSource clock) {
    this.dataSource = dataSource;
    this.clock = clock;
  }

  /** Declares the {@code fw_session} migration on an application for linear assembly. */
  public static void declare(App app) {
    MigrationSet.contribute(app.module(ID), DatabaseSessionStore.class, "db/migration/auth");
  }

  /** Creates a PostgreSQL-backed session store and registers the 10-minute expired-session purge loop. */
  public static DatabaseSessionStore build(Boot boot, Database database) {
    DatabaseSessionStore store = create(database.pooledDataSource(), boot.clock());
    boot.background()
        .loop(
            "auth-session-purge",
            LoopOptions.every(Duration.ofMinutes(10)),
            tick -> {
              int total = 0;
              int deleted;
              do {
                deleted = store.purge(PURGE_BATCH);
                total += deleted;
              } while (deleted == PURGE_BATCH && !tick.stopping());
              if (total > 0) {
                LOG.debug("purged {} expired sessions and login records", total);
              }
            });
    return store;
  }

  /**
   * Creates the store.
   *
   * @param dataSource a database with the {@code fw_session} table
   * @param clock the application's clock
   * @return the store
   */
  public static DatabaseSessionStore create(DataSource dataSource, InstantSource clock) {
    return new DatabaseSessionStore(dataSource, clock);
  }

  @Override
  public String create(String kind, String json, Instant expiresAt) {
    String handle = SessionHandles.newHandle();
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(CREATE)) {
      ps.setString(1, SessionHandles.hash(handle));
      ps.setString(2, kind);
      ps.setString(3, json);
      ps.setObject(4, at(expiresAt));
      ps.executeUpdate();
      return handle;
    } catch (SQLException e) {
      throw failed("create", e);
    }
  }

  @Override
  public Optional<String> read(String kind, String handle) {
    if (!SessionHandles.isWellFormed(handle)) {
      return Optional.empty();
    }
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(READ)) {
      ps.setString(1, SessionHandles.hash(handle));
      ps.setString(2, kind);
      ps.setObject(3, at(clock.instant()));
      try (ResultSet rs = ps.executeQuery()) {
        return rs.next() ? Optional.of(rs.getString(1)) : Optional.empty();
      }
    } catch (SQLException e) {
      throw failed("read", e);
    }
  }

  @Override
  public Optional<String> take(String kind, String handle) {
    if (!SessionHandles.isWellFormed(handle)) {
      return Optional.empty();
    }
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(TAKE)) {
      ps.setString(1, SessionHandles.hash(handle));
      ps.setString(2, kind);
      try (ResultSet rs = ps.executeQuery()) {
        if (!rs.next()) {
          return Optional.empty();
        }
        String json = rs.getString(1);
        Instant expiresAt = rs.getObject(2, OffsetDateTime.class).toInstant();
        return clock.instant().isBefore(expiresAt) ? Optional.of(json) : Optional.empty();
      }
    } catch (SQLException e) {
      throw failed("take", e);
    }
  }

  @Override
  public String update(String kind, String handle, String json, Instant expiresAt) {
    if (!SessionHandles.isWellFormed(handle)) {
      return handle;
    }
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(UPDATE)) {
      ps.setString(1, json);
      ps.setObject(2, at(expiresAt));
      ps.setString(3, SessionHandles.hash(handle));
      ps.setString(4, kind);
      ps.setObject(5, at(clock.instant()));
      ps.executeUpdate();
      return handle;
    } catch (SQLException e) {
      throw failed("update", e);
    }
  }

  @Override
  public void delete(String kind, String handle) {
    if (!SessionHandles.isWellFormed(handle)) {
      return;
    }
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(DELETE)) {
      ps.setString(1, SessionHandles.hash(handle));
      ps.setString(2, kind);
      ps.executeUpdate();
    } catch (SQLException e) {
      throw failed("delete", e);
    }
  }

  /**
   * Deletes expired records, at most {@code limit} of them.
   *
   * @param limit the batch size
   * @return how many were deleted
   */
  public int purge(int limit) {
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(PURGE)) {
      ps.setObject(1, at(clock.instant()));
      ps.setInt(2, limit);
      return ps.executeUpdate();
    } catch (SQLException e) {
      throw failed("purge", e);
    }
  }

  private static OffsetDateTime at(Instant instant) {
    return OffsetDateTime.ofInstant(instant, ZoneOffset.UTC);
  }

  private static SessionStoreException failed(String what, SQLException e) {
    return new SessionStoreException("the session store could not " + what + " (" + e.getSQLState() + ")", e);
  }
}
