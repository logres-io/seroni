package io.logres.seroni.push;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.function.BooleanSupplier;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.postgresql.PGNotification;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The A1 log driver (push contract, section 4 and amendment 18 of section 17): the table
 * {@code fw_push_log} on the default database instance, partitioned by day on {@code logged_at},
 * and the one row of {@code fw_push_log_head}, which holds the highest id ever logged
 * ({@code last_id}) and the highest id retention has removed ({@code trimmed_id}).
 *
 * <p>The relay takes its ids from {@code last_id} inside its transaction, with an {@code UPDATE}
 * whose row lock makes a second relay wait for the first, so the ids are unique, have no gaps,
 * follow commit order and never start again, also when every partition was dropped. Retention
 * ({@link #prune}) deletes nothing: it moves {@code trimmed_id}, which hides the rows at or below
 * it from every read, and the partition manager drops their partition once its day ended 24 hours
 * ago. Followers are woken by {@code pg_notify('fw_push_log', <highest id>)}.
 *
 * <p>A row is written to the partition of the day it is logged in, so the table must be registered
 * with the partition manager: {@link PushModule#logTable()} given to
 * {@code PartitionsModule.builder().table(...)}. {@link PushModule} refuses to start the
 * {@code postgres} driver without it. The partition manager must run on the clock the relay stamps
 * {@code logged_at} with (the application's {@code InstantSource}, which both get from the
 * application): an append whose instant has no partition fails with SQLSTATE {@code 23514}, the
 * relay's run rolls back and the pushes wait in {@code fw_push_outbox}.
 *
 * <p>The statements are the contract's, with JDBC's {@code ?} for its {@code $n}; a statement that
 * finds no head row fails (the migration creates the row, the driver never does).
 */
public final class PostgresLog implements Log {

  /**
   * The log's table, and the name it is registered under with the partition manager
   * ({@link PushModule#logTable()}).
   */
  static final String TABLE = "fw_push_log";

  /** A push was written (the relay listens). */
  static final String CHANNEL_OUTBOX = "fw_push_outbox";

  /** The relay logged pushes; the payload is the highest id. */
  static final String CHANNEL_LOG = "fw_push_log";

  /** End the streams of a holder; the payload is its JSON. */
  static final String CHANNEL_END = "fw_push_end";

  private static final Logger LOG = LoggerFactory.getLogger(PostgresLog.class);

  // The statements of the A1 log, as the push contract's amendment 18 gives them to every port (the
  // Go framework's are in go/push/pglog.go; a test compares the two texts).

  /**
   * Moves {@code last_id} on by the parameter (the size of the batch) and returns it: the batch's
   * ids are the ids that end at it. The row lock is held until the relay's transaction ends, so a
   * second relay waits here and, when the first commits, continues from the first one's last id (in
   * READ COMMITTED the waiting {@code UPDATE} is evaluated again on the committed row). A relay that
   * rolls back gives its ids back. {@code GREATEST} with {@code max(id)} keeps the counter from
   * falling behind the table: during a rolling deploy a relay of the previous version still writes
   * {@code max(id) + 1} without the counter.
   */
  static final String TAKE_IDS_SQL =
      """
      UPDATE fw_push_log_head
      SET last_id = GREATEST(last_id, (SELECT coalesce(max(id), 0) FROM fw_push_log)) + ?
      RETURNING last_id""";

  /** Inserts the batch under its ids, every row stamped with the first parameter. */
  static final String APPEND_SQL =
      """
      INSERT INTO fw_push_log (id, topic, type, client, data, logged_at)
      SELECT r.id, r.topic, r.type, r.client, r.data, ?
      FROM unnest(?::bigint[], ?::text[], ?::text[], ?::text[], ?::text[]) AS r(id, topic, type, client, data)""";

  /** A row at or below {@code trimmed_id} was removed by retention: no read returns it. */
  static final String READ_AFTER_SQL =
      """
      SELECT id, topic, type, coalesce(client, ''), data, logged_at FROM fw_push_log
      WHERE id > GREATEST(?::bigint, (SELECT trimmed_id FROM fw_push_log_head)) ORDER BY id LIMIT ?""";

  /** The newest rows above {@code trimmed_id}, oldest first. */
  static final String NEWEST_SQL =
      """
      SELECT id, topic, type, client, data, logged_at FROM (
      SELECT id, topic, type, coalesce(client, '') AS client, data, logged_at FROM fw_push_log
      WHERE id > (SELECT trimmed_id FROM fw_push_log_head) ORDER BY id DESC LIMIT ?
      ) newest ORDER BY id""";

  /** The counter, which stays when its row is gone. */
  static final String LATEST_SQL = "SELECT last_id FROM fw_push_log_head";

  /**
   * The ids have no gaps, so everything below the oldest row kept is gone; with no row at all
   * (every partition dropped, or the table just migrated) everything up to {@code last_id} is.
   */
  static final String TRIMMED_SQL =
      """
      SELECT GREATEST(trimmed_id, coalesce((SELECT min(id) FROM fw_push_log) - 1, last_id))
      FROM fw_push_log_head""";

  /**
   * Moves {@code trimmed_id}, never back and never to the newest row, and returns how far it moved.
   * It removes every row of the UTC days before the day the cut-off falls in, whatever its id (so
   * whatever a partition drop takes is already removed), and within that day the rows above the
   * edge in id order, up to the first one logged at or after the cut-off: a row with a young stamp
   * stops the run, and the older rows above it stay until it has aged. The head row is locked
   * first, so {@code trimmed_id} is read as committed and the difference is exact when instances
   * prune at once. The newest row is the newest of the statement's snapshot, not {@code last_id}:
   * the locked {@code last_id} may count rows a relay committed after the snapshot, which the other
   * subqueries cannot see, and the edge would pass them. The cost is an index probe per partition
   * and the rows that became old since the last prune. Both parameters are the cut-off.
   */
  static final String PRUNE_SQL =
      """
      WITH head AS (SELECT trimmed_id FROM fw_push_log_head FOR UPDATE),
           newest AS (SELECT coalesce(max(id), 0) AS id FROM fw_push_log)
      UPDATE fw_push_log_head h
      SET trimmed_id = GREATEST(head.trimmed_id, LEAST(newest.id - 1, GREATEST(
          coalesce((SELECT max(l.id) FROM fw_push_log l
                    WHERE l.logged_at < date_trunc('day', ?::timestamptz, 'UTC')), 0),
          coalesce((SELECT min(l.id) FROM fw_push_log l
                    WHERE l.id > head.trimmed_id AND l.logged_at >= ?), newest.id) - 1)))
      FROM head, newest
      RETURNING h.trimmed_id - head.trimmed_id""";

  private final DataSource dataSource;

  /**
   * The A1 driver on a database. The partitions of {@code fw_push_log} must exist for the instants
   * given to {@link #append}: the partition manager creates them for a table registered as
   * {@link PushModule#logTable()}.
   *
   * @param dataSource the database the push migrations ran on
   */
  public PostgresLog(DataSource dataSource) {
    this.dataSource = dataSource;
  }

  /**
   * Inside the relay's transaction: takes the next {@code rows.size()} ids of
   * {@code fw_push_log_head} (waiting there for a relay that holds the row), inserts the rows under
   * them in their order, every row stamped {@code at}, and notifies the followers of the highest
   * id.
   */
  @Override
  public void append(Connection tx, List<OutboxRow> rows, Instant at) {
    if (rows.isEmpty()) {
      return;
    }
    int n = rows.size();
    long last;
    try (PreparedStatement statement = tx.prepareStatement(TAKE_IDS_SQL)) {
      statement.setLong(1, n);
      try (ResultSet rs = statement.executeQuery()) {
        if (!rs.next()) {
          throw new LogException("push: take the log's next ids from fw_push_log_head: the table has no row");
        }
        last = rs.getLong(1);
      }
    } catch (SQLException e) {
      throw new LogException("push: take the log's next ids from fw_push_log_head", e);
    }
    try {
      long first = last - n + 1;
      Object[] ids = new Object[n];
      Object[] topics = new Object[n];
      Object[] types = new Object[n];
      @Nullable Object[] clients = new Object[n];
      Object[] data = new Object[n];
      for (int i = 0; i < n; i++) {
        OutboxRow r = rows.get(i);
        ids[i] = first + i;
        topics[i] = r.topic();
        types[i] = r.type();
        clients[i] = r.client().isEmpty() ? null : r.client();
        data[i] = r.data();
      }
      try (PreparedStatement statement = tx.prepareStatement(APPEND_SQL)) {
        statement.setTimestamp(1, Timestamp.from(at));
        statement.setArray(2, tx.createArrayOf("bigint", ids));
        statement.setArray(3, tx.createArrayOf("text", topics));
        statement.setArray(4, tx.createArrayOf("text", types));
        statement.setArray(5, tx.createArrayOf("text", clients));
        statement.setArray(6, tx.createArrayOf("text", data));
        statement.executeUpdate();
      }
      try (PreparedStatement statement = tx.prepareStatement("SELECT pg_notify(?, ?)")) {
        statement.setString(1, CHANNEL_LOG);
        statement.setString(2, Long.toString(last));
        statement.execute();
      }
    } catch (SQLException e) {
      throw new LogException("push: append to the log", e);
    }
  }

  /** By the primary key of each partition, never a row retention has removed. */
  @Override
  public List<Entry> readAfter(long after, int limit) {
    return read(READ_AFTER_SQL, after, limit);
  }

  /** The newest rows by the primary key, returned oldest first, never a row retention has removed. */
  @Override
  public List<Entry> newest(int limit) {
    return read(NEWEST_SQL, limit);
  }

  private List<Entry> read(String sql, long... parameters) {
    try (Connection c = dataSource.getConnection();
        PreparedStatement statement = c.prepareStatement(sql)) {
      for (int i = 0; i < parameters.length; i++) {
        statement.setLong(i + 1, parameters[i]);
      }
      try (ResultSet rs = statement.executeQuery()) {
        List<Entry> out = new ArrayList<>();
        while (rs.next()) {
          out.add(
              new Entry(
                  rs.getLong(1), rs.getString(2), rs.getString(3), rs.getString(4), rs.getString(5), rs.getTimestamp(6).toInstant()));
        }
        return out;
      }
    } catch (SQLException e) {
      throw new LogException("push: read the log", e);
    }
  }

  /** {@code last_id}, which stays when the rows are gone. */
  @Override
  public long latest() {
    return head(LATEST_SQL, "push: read the log's last id");
  }

  /**
   * The higher of {@code trimmed_id} (removed by retention) and the id below the oldest row the
   * table still holds (removed with a partition); with an empty table, {@code last_id}.
   */
  @Override
  public long trimmed() {
    return head(TRIMMED_SQL, "push: read the log's first id");
  }

  /** Reads one number off the head row; no row is a failure. */
  private long head(String sql, String what) {
    try (Connection c = dataSource.getConnection();
        Statement statement = c.createStatement();
        ResultSet rs = statement.executeQuery(sql)) {
      if (!rs.next()) {
        throw new LogException(what + ": fw_push_log_head has no row");
      }
      return rs.getLong(1);
    } catch (SQLException e) {
      throw new LogException(what, e);
    }
  }

  /**
   * Deletes nothing: it moves {@code trimmed_id}, which hides the rows from every read as a delete
   * did, and the partition manager drops their partition once its day ended 24 hours ago. The
   * newest row stays visible. The count is how far {@code trimmed_id} moved (the ids have no gaps).
   * Where stamps are out of id order inside the day of {@code before} (relays whose clocks differ),
   * a row older than {@code before} stays readable until every row below it is older too.
   */
  @Override
  public long prune(Instant before) {
    try (Connection c = dataSource.getConnection();
        PreparedStatement statement = c.prepareStatement(PRUNE_SQL)) {
      Timestamp cutOff = Timestamp.from(before);
      statement.setTimestamp(1, cutOff);
      statement.setTimestamp(2, cutOff);
      try (ResultSet rs = statement.executeQuery()) {
        if (!rs.next()) {
          throw new LogException("push: prune the log: fw_push_log_head has no row");
        }
        return rs.getLong(1);
      }
    } catch (SQLException e) {
      throw new LogException("push: prune the log", e);
    }
  }

  @Override
  public void follow(Follower follower, BooleanSupplier stopping) {
    try (PgListener listener = new PgListener(dataSource, List.of(CHANNEL_LOG, CHANNEL_END))) {
      follower.grown();
      while (!stopping.getAsBoolean()) {
        for (PGNotification n : listener.await(250)) {
          switch (n.getName()) {
            case CHANNEL_LOG -> follower.grown();
            case CHANNEL_END -> {
              Holder holder = Holder.fromJson(n.getParameter());
              if (!holder.isEmpty()) {
                follower.end(holder);
              }
            }
            default -> LOG.debug("push: a notification on {} is not ours", n.getName());
          }
        }
      }
    } catch (SQLException e) {
      throw new LogException("push: follow the log", e);
    }
  }

  @Override
  public void end(Holder holder) {
    try (Connection c = dataSource.getConnection();
        PreparedStatement statement = c.prepareStatement("SELECT pg_notify(?, ?)")) {
      statement.setString(1, CHANNEL_END);
      statement.setString(2, holder.toJson());
      statement.execute();
    } catch (SQLException e) {
      throw new LogException("push: notify the end of streams", e);
    }
  }

  @Override
  public void ping() {
    try (Connection c = dataSource.getConnection();
        Statement statement = c.createStatement()) {
      statement.execute("SELECT 1");
    } catch (SQLException e) {
      throw new LogException("push: ping the log", e);
    }
  }
}
