package io.logres.seroni.push;

import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.database.Migrations;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.metrics.Metrics;
import java.io.IOException;
import java.sql.Connection;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Instant;
import java.time.InstantSource;
import java.util.List;
import javax.sql.DataSource;
import org.postgresql.ds.PGSimpleDataSource;

/**
 * The push tables on a database, and a relay and log on it without an application around them. The
 * tables are made by the module's migration files through the framework's migration runner, as an
 * application's are, and the backend adds what its log needs ({@link LogBackend#prepare}: A1's
 * partitions).
 */
final class BareDb {

  final PGSimpleDataSource dataSource;
  final Log log;
  final PushMetrics metrics = new PushMetrics(Metrics.memory(100, () -> 0));

  BareDb(PostgresFixture pg) throws IOException {
    this(pg, new PostgresBackend());
  }

  BareDb(PostgresFixture pg, LogBackend backend) throws IOException {
    dataSource = dataSource(pg);
    migrate(dataSource);
    backend.prepare(pg);
    this.log = backend.bare(dataSource);
  }

  /** A data source without a pool on the fixture's database: every connection is its own session. */
  static PGSimpleDataSource dataSource(PostgresFixture pg) {
    PGSimpleDataSource ds = new PGSimpleDataSource();
    ds.setUrl(pg.jdbcUrl());
    ds.setUser(pg.username());
    ds.setPassword(pg.password());
    return ds;
  }

  /** The push module's migration set, as the module contributes it. */
  static MigrationSet migrations() {
    return new MigrationSet(Pushes.ID, Pushes.class.getClassLoader(), "db/migration/push");
  }

  /** Applies the push module's migrations with the framework's runner; what is applied stays. */
  static void migrate(DataSource dataSource) {
    Migrations.apply("main", dataSource, List.of(migrations()));
  }

  /** A relay that stamps {@link TestNode#BEGIN}, the day {@link LogBackend#prepare} made partitions for. */
  Relay relay(int batch) {
    return relay(batch, () -> TestNode.BEGIN);
  }

  /** A relay on a clock of the test's. */
  Relay relay(int batch, InstantSource clock) {
    return new Relay(dataSource, log, clock, metrics, batch, 1000);
  }

  /** Writes a push of client acme to the outbox in the transaction. */
  static void insertPush(Connection tx, String note) throws SQLException {
    try (Statement s = tx.createStatement()) {
      s.execute(
          "INSERT INTO fw_push_outbox (topic, type, client, data, created_at) VALUES ('test:order:1', 'order.updated', 'acme', '{\"note\":\""
              + note
              + "\"}', '"
              + Instant.parse("2026-11-08T12:00:00Z")
              + "')");
    }
  }

  long count(String table) throws SQLException {
    try (Connection c = dataSource.getConnection();
        Statement s = c.createStatement();
        var rs = s.executeQuery("SELECT count(*) FROM " + table)) {
      rs.next();
      return rs.getLong(1);
    }
  }
}
