package io.logres.seroni.push;

import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Table;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.util.List;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Assertions;

/**
 * The A1 backend: the table {@code fw_push_log}, partitioned by day, registered with the partition
 * manager of the node (push contract, amendment 18 of section 17). The partition manager has the
 * node's clock, the clock the relay stamps with.
 */
final class PostgresBackend implements LogBackend {

  /** The tables of the node's partition manager; null for a node without one. */
  private final @Nullable List<Table> tables;

  /** A node whose partition manager holds the log's table, as an application's must. */
  PostgresBackend() {
    this(List.of(Pushes.logTable()));
  }

  private PostgresBackend(@Nullable List<Table> tables) {
    this.tables = tables;
  }

  /** A node that lists no partition manager: start-up refuses the postgres driver. */
  static PostgresBackend withoutPartitionManager() {
    return new PostgresBackend(null);
  }

  /** A node whose partition manager holds these tables only. */
  static PostgresBackend withTables(Table... tables) {
    return new PostgresBackend(List.of(tables));
  }

  @Override
  public void declare(App app) {
    if (tables != null) {
      Partitions.declare(app);
    }
  }

  @Override
  public @Nullable Partitions build(Boot boot, Databases dbs, Pushes.Builder builder) {
    List<Table> declared = tables;
    if (declared == null) {
      return null;
    }
    Partitions.Builder partitions = Partitions.builder(boot, dbs);
    declared.forEach(partitions::table);
    Partitions built = partitions.build();
    builder.partitions(built);
    return built;
  }

  /** The partition manager's start-up pass, on the clock of {@link BareDb}'s relays. */
  @Override
  public void prepare(PostgresFixture pg) {
    LogParts.start(pg, new TestClock(TestNode.BEGIN)).close();
  }

  @Override
  public Log bare(DataSource database) {
    return new PostgresLog(database);
  }

  @Override
  public boolean contiguousIds() {
    return true;
  }

  @Override
  public String platformClientStored() {
    return "<null>";
  }

  @Override
  public List<String> storedClients(TestNode node) {
    return node.query("SELECT coalesce(client, '<null>') FROM fw_push_log ORDER BY id");
  }

  /** Moves the retention edge: the rows stay until their partition is dropped, and no read returns them. */
  @Override
  public void deleteUpTo(TestNode node, long id) {
    node.execute("UPDATE fw_push_log_head SET trimmed_id = GREATEST(trimmed_id, " + id + ")");
  }

  @Override
  public void load(TestNode node, List<Entry> entries, long trimmed) {
    long highest = 0;
    Timestamp at = Timestamp.from(node.clock.instant());
    for (Entry e : entries) {
      try (Connection conn = node.dataSource.getConnection();
          PreparedStatement ps = conn.prepareStatement("INSERT INTO fw_push_log (id, topic, type, client, data, logged_at) VALUES (?, ?, ?, ?, ?, ?)")) {
        ps.setLong(1, e.id());
        ps.setString(2, e.topic());
        ps.setString(3, e.type());
        ps.setString(4, e.client().isEmpty() ? null : e.client());
        ps.setString(5, e.data());
        ps.setTimestamp(6, at);
        ps.executeUpdate();
      } catch (SQLException ex) {
        Assertions.fail("load the log", ex);
      }
      highest = Math.max(highest, e.id());
    }
    node.execute("UPDATE fw_push_log_head SET last_id = GREATEST(last_id, " + highest + ")");
  }
}
