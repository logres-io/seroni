package io.logres.seroni.http.idempotency.database;

import io.logres.seroni.config.Config;
import io.logres.seroni.config.Setting;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.core.LoopOptions;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.idempotency.Idempotency;
import io.logres.seroni.http.idempotency.IdempotencyRecord;
import io.logres.seroni.http.idempotency.IdempotencyScope;
import io.logres.seroni.http.idempotency.IdempotencyStore;
import io.logres.seroni.http.idempotency.StoredAnswer;
import io.logres.seroni.pipeline.Middleware;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.Optional;
import javax.sql.DataSource;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Idempotency keys in PostgreSQL ({@code fw_idempotency_keys}, the migration set of module {@code
 * http-idempotency}, the same table as the Go framework's), shared by every instance. Each statement
 * runs in autocommit; {@link #reserve} is one {@code INSERT ... ON CONFLICT DO UPDATE ... WHERE}, so
 * of two concurrent reservations (or takeovers) exactly one wins.
 */
public final class DatabaseIdempotencyStore implements IdempotencyStore {

  /** The module id; the migration history is keyed by it (the Go framework's is the same). */
  public static final String ID = "http-idempotency";

  /** {@code idempotency.retention}: how long a key and its answer are kept. */
  public static final Setting<Duration> RETENTION =
      Setting.duration("idempotency.retention")
          .withDefault(Idempotency.DEFAULT_RETENTION)
          .describedAs("How long an Idempotency-Key and its answer are kept; a repeat after that runs again.");

  /** {@code idempotency.wait}: how long a repeat waits for the first request with its key. */
  public static final Setting<Duration> WAIT =
      Setting.duration("idempotency.wait")
          .withDefault(Idempotency.DEFAULT_WAIT)
          .describedAs(
              "How long a repeat that arrives while the first request with its Idempotency-Key runs waits for"
                  + " its answer; then 409 IDEMPOTENCY_IN_PROGRESS.");

  /** {@code idempotency.in-flight-timeout}: how long an unfinished reservation holds its key. */
  public static final Setting<Duration> IN_FLIGHT_TIMEOUT =
      Setting.duration("idempotency.in-flight-timeout")
          .withDefault(Idempotency.DEFAULT_IN_FLIGHT_TIMEOUT)
          .describedAs(
              "How long a request that took an Idempotency-Key and has not finished holds it (its process may"
                  + " have stopped); after it another request takes the key over.");

  static final int PRUNE_BATCH = 1000;

  private static final Logger LOG = LoggerFactory.getLogger(DatabaseIdempotencyStore.class);

  /** Built idempotency store, validated options, and ready-to-mount middleware. */
  public record Built(
      DatabaseIdempotencyStore store,
      Idempotency.Options options,
      Middleware<Request, Response> middleware) {}

  /** Declares {@code idempotency.*} settings and the {@code fw_idempotency_keys} migration. */
  public static void declare(App app) {
    Declarer d = app.module(ID);
    d.claimComponent("idempotency");
    d.declare(RETENTION);
    d.declare(WAIT);
    d.declare(IN_FLIGHT_TIMEOUT);
    MigrationSet.contribute(d, DatabaseIdempotencyStore.class, "db/migration/http-idempotency");
  }

  /** Builds the store, validated options, middleware, and registers the hourly prune loop. */
  public static Built build(Boot boot, Database database) {
    Config config = boot.config();
    Idempotency.Options options =
        new Idempotency.Options(
            config.get(RETENTION),
            config.get(WAIT),
            config.get(IN_FLIGHT_TIMEOUT));
    DatabaseIdempotencyStore store = new DatabaseIdempotencyStore(database.pooledDataSource());
    Duration retention = options.retention();
    InstantSource clock = boot.clock();
    boot.background()
        .loop(
            "http-idempotency-prune",
            LoopOptions.every(Duration.ofHours(1)),
            tick -> {
              int total = 0;
              int deleted;
              do {
                deleted = store.prune(clock.instant().minus(retention), PRUNE_BATCH);
                total += deleted;
              } while (deleted == PRUNE_BATCH && !tick.stopping());
              if (total > 0) {
                LOG.debug("forgot {} idempotency keys older than {}", total, retention);
              }
            });
    Middleware<Request, Response> mw = Idempotency.middleware(store, clock, options);
    return new Built(store, options, mw);
  }

  static final String RESERVE =
      """
      INSERT INTO fw_idempotency_keys (client_id, principal_id, idempotency_key, request_hash, token, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (client_id, principal_id, idempotency_key) DO UPDATE
         SET request_hash = EXCLUDED.request_hash, token = EXCLUDED.token, status = NULL, content_type = NULL,
             response_body = NULL, created_at = EXCLUDED.created_at, completed_at = NULL
       WHERE fw_idempotency_keys.created_at < ?
          OR (fw_idempotency_keys.status IS NULL AND fw_idempotency_keys.created_at < ?)""";

  static final String FIND =
      """
      SELECT request_hash, status, content_type, response_body FROM fw_idempotency_keys
       WHERE client_id = ? AND principal_id = ? AND idempotency_key = ?""";

  static final String COMPLETE =
      """
      UPDATE fw_idempotency_keys
         SET status = ?, content_type = ?, response_body = ?, completed_at = ?
       WHERE client_id = ? AND principal_id = ? AND idempotency_key = ? AND token = ? AND status IS NULL""";

  static final String RELEASE =
      """
      DELETE FROM fw_idempotency_keys
       WHERE client_id = ? AND principal_id = ? AND idempotency_key = ? AND token = ? AND status IS NULL""";

  static final String PRUNE =
      """
      DELETE FROM fw_idempotency_keys
       WHERE ctid IN (SELECT ctid FROM fw_idempotency_keys WHERE created_at < ? LIMIT ?)""";

  private final DataSource dataSource;

  /**
   * Creates the store.
   *
   * @param dataSource a pooled data source on a database with the {@code fw_idempotency_keys} table
   */
  public DatabaseIdempotencyStore(DataSource dataSource) {
    this.dataSource = dataSource;
  }

  @Override
  public boolean reserve(
      IdempotencyScope scope, String requestHash, String token, Instant now, Instant expiredBefore, Instant unfinishedBefore) {
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(RESERVE)) {
      bind(ps, 1, scope);
      ps.setString(4, requestHash);
      ps.setString(5, token);
      ps.setTimestamp(6, Timestamp.from(now));
      ps.setTimestamp(7, Timestamp.from(expiredBefore));
      ps.setTimestamp(8, Timestamp.from(unfinishedBefore));
      return ps.executeUpdate() == 1;
    } catch (SQLException e) {
      throw failed("reserve", e);
    }
  }

  @Override
  public Optional<IdempotencyRecord> find(IdempotencyScope scope) {
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(FIND)) {
      bind(ps, 1, scope);
      try (ResultSet rs = ps.executeQuery()) {
        if (!rs.next()) {
          return Optional.empty();
        }
        String hash = rs.getString(1);
        int status = rs.getInt(2);
        if (rs.wasNull()) {
          return Optional.of(new IdempotencyRecord(hash, null));
        }
        String contentType = rs.getString(3);
        byte[] body = rs.getBytes(4);
        return Optional.of(
            new IdempotencyRecord(
                hash,
                new StoredAnswer(status, contentType == null || contentType.isEmpty() ? null : contentType, body == null ? new byte[0] : body)));
      }
    } catch (SQLException e) {
      throw failed("read", e);
    }
  }

  @Override
  public void complete(IdempotencyScope scope, String token, StoredAnswer answer, Instant now) {
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(COMPLETE)) {
      ps.setInt(1, answer.status());
      ps.setString(2, answer.contentType());
      ps.setBytes(3, answer.body());
      ps.setTimestamp(4, Timestamp.from(now));
      bind(ps, 5, scope);
      ps.setString(8, token);
      ps.executeUpdate();
    } catch (SQLException e) {
      throw failed("complete", e);
    }
  }

  @Override
  public void release(IdempotencyScope scope, String token) {
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(RELEASE)) {
      bind(ps, 1, scope);
      ps.setString(4, token);
      ps.executeUpdate();
    } catch (SQLException e) {
      throw failed("release", e);
    }
  }

  /**
   * Forgets up to {@code limit} keys taken before a time.
   *
   * @param before the cut-off
   * @param limit the most rows to delete
   * @return how many were deleted
   */
  public int prune(Instant before, int limit) {
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(PRUNE)) {
      ps.setTimestamp(1, Timestamp.from(before));
      ps.setInt(2, limit);
      return ps.executeUpdate();
    } catch (SQLException e) {
      throw failed("prune", e);
    }
  }

  private static void bind(PreparedStatement ps, int first, IdempotencyScope scope) throws SQLException {
    ps.setString(first, scope.clientId());
    ps.setString(first + 1, scope.principalId());
    ps.setString(first + 2, scope.key());
  }

  private static IllegalStateException failed(String what, SQLException e) {
    return new IllegalStateException("idempotency key " + what + " failed: " + e.getMessage(), e);
  }
}
