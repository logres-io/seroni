package io.logres.seroni.push;

import static io.logres.seroni.push.TestNode.ACME;
import static io.logres.seroni.push.TestNode.BEGIN;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.conformance.Conformance;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.database.Migrations;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.partitions.Interval;
import io.logres.seroni.partitions.Key;
import io.logres.seroni.partitions.Retention;
import io.logres.seroni.partitions.Table;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.stream.Stream;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.postgresql.ds.PGSimpleDataSource;
import org.postgresql.util.PSQLException;

/**
 * The A1 log as a partitioned table (push contract, amendment 18 of section 17): the ids come from
 * the row of {@code fw_push_log_head}, retention moves an edge and the partition manager drops the
 * partitions. The Go build's tests of the same name are in {@code go/push/pglog_test.go}; the
 * driver contract tests of section 14 are {@link DeliveryTest} and {@link HardeningTest}.
 */
class PostgresLogTest {

  /** The constraint of {@code V0002} that refuses an insert of the previous version's relay. */
  static final String CHECK = "fw_push_log_id_after_migration";

  static PostgresFixture pg;

  @TempDir Path dir;
  final List<AutoCloseable> open = new ArrayList<>();

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stop() {
    pg.close();
  }

  @BeforeEach
  void clean() {
    pg.reset();
  }

  @AfterEach
  void closeAll() throws Exception {
    for (int i = open.size() - 1; i >= 0; i--) {
      open.get(i).close();
    }
  }

  static Instant at(int day, int hour) {
    return Instant.parse("2026-11-%02dT%02d:00:00Z".formatted(day, hour));
  }

  /** n rows to append, their data {@code {"note":"<note><i>"}}. */
  static List<OutboxRow> rows(String note, int n) {
    List<OutboxRow> out = new ArrayList<>();
    for (int i = 0; i < n; i++) {
      out.add(new OutboxRow(i + 1, "test:order:1", "order.updated", "acme", "{\"note\":\"" + note + i + "\"}", BEGIN));
    }
    return out;
  }

  static long number(String sql) {
    return Long.parseLong(pg.query(sql));
  }

  /** How many sessions of the database wait for a lock. */
  static long waitingOnALock() {
    return number("SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
  }

  /** The partitions attached to fw_push_log, sorted. */
  static List<String> partitionNames() throws SQLException {
    try (Connection c = DriverManager.getConnection(pg.jdbcUrl(), pg.username(), pg.password());
        Statement s = c.createStatement();
        ResultSet rs =
            s.executeQuery(
                "SELECT c.relname::text FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = 'fw_push_log'::regclass ORDER BY 1")) {
      List<String> out = new ArrayList<>();
      while (rs.next()) {
        out.add(rs.getString(1));
      }
      return out;
    }
  }

  static String checkDefinition() {
    return pg.query("SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = '" + CHECK + "' AND conrelid = 'fw_push_log'::regclass");
  }

  /**
   * A {@link PostgresLog} on the database, with the partition manager on the test's clock. The push
   * migrations are applied by the framework's runner (what the database already has stays).
   */
  final class PgLog {
    final PGSimpleDataSource dataSource = BareDb.dataSource(pg);
    final PostgresLog log = new PostgresLog(dataSource);
    final TestClock clock = new TestClock(BEGIN);
    final LogParts parts;

    PgLog() {
      BareDb.migrate(dataSource);
      parts = LogParts.start(pg, clock);
      open.add(parts);
    }

    /** Logs n rows in a transaction of its own, stamped with the clock. */
    void append(String note, int n) {
      try (Connection tx = dataSource.getConnection()) {
        tx.setAutoCommit(false);
        log.append(tx, rows(note, n), clock.instant());
        tx.commit();
      } catch (SQLException e) {
        throw new IllegalStateException(e);
      }
    }

    /** The ids {@code readAfter} gives after an id. */
    List<Long> ids(long after) {
      return log.readAfter(after, 1000).stream().map(Entry::id).toList();
    }

    List<Long> newest() {
      return log.newest(10).stream().map(Entry::id).toList();
    }
  }

  // ---- the declaration ------------------------------------------------------------------------

  /**
   * The declaration the application registers: by day on logged_at, three days ahead, a partition
   * dropped once its day ended 24 hours ago. The partition manager accepts it and creates the day of
   * the clock and the three after it.
   */
  @Test
  void theLogTableIsPartitionedByDayAndTheManagerCreatesItsPartitions() throws Exception {
    Table table = Pushes.logTable();
    assertThat(table.name()).isEqualTo("fw_push_log");
    assertThat(table.database()).as("the default instance").isEmpty();
    assertThat(table.by()).isEqualTo(Key.byColumn("logged_at"));
    assertThat(table.interval()).isEqualTo(Interval.DAY);
    assertThat(table.ahead()).isEqualTo(3);
    assertThat(table.retention()).isEqualTo(Retention.dropAfter(Duration.ofHours(24)));

    PgLog l = new PgLog();
    assertThat(partitionNames()).containsExactly("fw_push_log_p20261108", "fw_push_log_p20261109", "fw_push_log_p20261110", "fw_push_log_p20261111");
    assertThat(l.parts.partitions.tables()).contains("fw_push_log");
    // a new database's check reads id > 0, and the head starts at 0
    assertThat(checkDefinition()).isEqualTo("CHECK ((id > 0))");
    assertThat(l.log.latest()).isZero();
    assertThat(l.log.trimmed()).isZero();
  }

  // ---- the same as Go's -----------------------------------------------------------------------

  /** A JDBC statement with Go's numbered placeholders: each {@code ?} becomes the next of {@code numbers}. */
  private static String numbered(String sql, int... numbers) {
    StringBuilder out = new StringBuilder();
    int next = 0;
    for (char ch : sql.toCharArray()) {
      if (ch == '?') {
        out.append('$').append(numbers[next++]);
      } else {
        out.append(ch);
      }
    }
    assertThat(next).as("placeholders of %s", sql).isEqualTo(numbers.length);
    return out.toString();
  }

  /**
   * A drift guard: a Go host and a Java host share the tables, so the statements are looked up, as
   * source text, in the Go driver that sits in the same repository ({@code go/push/pglog.go}), and
   * the migration files are the same bytes (the checksum in {@code fw_schema_history} is shared, and
   * the two hosts apply a file once). If Go changes a statement or a file, this fails and Java
   * changes with it.
   */
  @Test
  void theStatementsAndTheMigrationsAreGos() throws Exception {
    Path go = Conformance.root().getParent().resolve("go/push");
    String driver = Files.readString(go.resolve("pglog.go"), StandardCharsets.UTF_8);
    assertThat(driver)
        .contains("takeIDsSQL = `" + numbered(PostgresLog.TAKE_IDS_SQL, 1) + "`")
        .contains("appendSQL = `" + numbered(PostgresLog.APPEND_SQL, 6, 1, 2, 3, 4, 5) + "`")
        .contains("readAfterSQL = `" + numbered(PostgresLog.READ_AFTER_SQL, 1, 2) + "`")
        .contains("newestSQL = `" + numbered(PostgresLog.NEWEST_SQL, 1) + "`")
        .contains("latestSQL = `" + PostgresLog.LATEST_SQL + "`")
        .contains("trimmedSQL = `" + PostgresLog.TRIMMED_SQL + "`")
        .contains("pruneSQL = `" + numbered(PostgresLog.PRUNE_SQL, 1, 1) + "`");

    List<String> files;
    try (Stream<Path> listed = Files.list(go.resolve("migrations"))) {
      files = listed.map(p -> p.getFileName().toString()).sorted().toList();
    }
    assertThat(files).containsExactly("V0001__create_push_tables.sql", "V0002__partition_push_log.sql");
    for (String file : files) {
      try (InputStream in = Pushes.class.getResourceAsStream("/db/migration/push/" + file)) {
        assertThat(in).as(file).isNotNull();
        assertThat(in.readAllBytes()).as(file).isEqualTo(Files.readAllBytes(go.resolve("migrations").resolve(file)));
      }
    }
  }

  // ---- the ids --------------------------------------------------------------------------------

  /**
   * Two relays that append at once: the second waits on the head row until the first commits, then
   * takes the next ids. The ids are distinct, have no gap and follow the commit order.
   */
  @Test
  void twoRelaysAppendingAtOnceGetDistinctGaplessIdsInCommitOrder() throws Exception {
    PgLog l = new PgLog();
    AtomicReference<Throwable> secondFailure = new AtomicReference<>();
    Thread second;
    try (Connection first = l.dataSource.getConnection()) {
      first.setAutoCommit(false);
      l.log.append(first, rows("a", 2), l.clock.instant());
      second =
          Thread.ofVirtual()
              .start(
                  () -> {
                    try {
                      l.append("b", 3);
                    } catch (RuntimeException e) {
                      secondFailure.set(e);
                    }
                  });
      TestNode.await("the second relay to wait on the head row", () -> waitingOnALock() == 1);
      assertThat(second.isAlive()).as("the second relay waits for the first").isTrue();
      assertThat(l.ids(0)).as("nothing is committed yet").isEmpty();
      first.commit();
    }
    second.join();
    assertThat(secondFailure.get()).isNull();
    List<Entry> entries = l.log.readAfter(0, 100);
    assertThat(entries).extracting(Entry::id).containsExactly(1L, 2L, 3L, 4L, 5L);
    assertThat(entries)
        .extracting(Entry::data)
        .as("the first relay's rows before the second's")
        .containsExactly("{\"note\":\"a0\"}", "{\"note\":\"a1\"}", "{\"note\":\"b0\"}", "{\"note\":\"b1\"}", "{\"note\":\"b2\"}");
    assertThat(l.log.latest()).isEqualTo(5);
  }

  /**
   * A relay that rolls back gives its ids back (the counter is part of its transaction), so the next
   * one leaves no gap; and many relays at once still give 1..n, each batch's ids together.
   */
  @Test
  void relayIdsHaveNoGapAfterARollbackAndUnderManyRelays() throws Exception {
    PgLog l = new PgLog();
    try (Connection tx = l.dataSource.getConnection()) {
      tx.setAutoCommit(false);
      l.log.append(tx, rows("lost", 4), l.clock.instant());
      tx.rollback();
    }
    assertThat(l.log.latest()).as("latest after a rollback").isZero();
    int relays = 8;
    int batch = 5;
    List<Throwable> failures = java.util.Collections.synchronizedList(new ArrayList<>());
    List<Thread> threads = new ArrayList<>();
    for (int i = 0; i < relays; i++) {
      int relay = i;
      threads.add(
          Thread.ofVirtual()
              .start(
                  () -> {
                    try {
                      for (int j = 0; j < 3; j++) {
                        l.append("r" + relay + "." + j + ".", batch);
                      }
                    } catch (RuntimeException e) {
                      failures.add(e);
                    }
                  }));
    }
    for (Thread t : threads) {
      t.join();
    }
    assertThat(failures).isEmpty();
    List<Entry> entries = l.log.readAfter(0, 1000);
    assertThat(entries).hasSize(relays * 3 * batch);
    assertThat(l.log.latest()).isEqualTo(entries.size());
    for (int i = 0; i < entries.size(); i++) {
      Entry e = entries.get(i);
      assertThat(e.id()).as("entry %d: the ids have a gap or repeat", i).isEqualTo(i + 1);
      // a batch's rows are together and in their order: the note ends with the row's place
      assertThat(e.data()).as("entry %d: a batch was interleaved with another", i).endsWith("." + (i % batch) + "\"}");
    }
  }

  // ---- retention ------------------------------------------------------------------------------

  /**
   * Prune moves the edge: the rows logged before it are hidden from every read, the newest row
   * stays, the edge never moves back, and no row is deleted.
   */
  @Test
  void pruneMovesTheEdgeHidesRowsKeepsTheNewestAndDeletesNothing() {
    PgLog l = new PgLog();
    l.append("a", 2); // ids 1, 2 at 12:00
    l.clock.advance(Duration.ofHours(1));
    l.append("b", 2); // ids 3, 4 at 13:00
    l.clock.advance(Duration.ofHours(1));
    l.append("c", 1); // id 5 at 14:00

    // logged_at < before: a row logged at the edge stays
    assertThat(l.log.prune(BEGIN)).as("nothing before the first row").isZero();
    assertThat(l.log.trimmed()).isZero();
    assertThat(l.log.prune(BEGIN.plus(Duration.ofMinutes(30)))).as("the 2 rows of 12:00").isEqualTo(2);
    assertThat(l.log.trimmed()).isEqualTo(2);
    assertThat(l.log.latest()).isEqualTo(5);
    for (long after : new long[] {0, 1, 2}) { // a removed row is not read, wherever the read starts
      assertThat(l.ids(after)).as("after %d", after).containsExactly(3L, 4L, 5L);
    }
    assertThat(l.newest()).containsExactly(3L, 4L, 5L);
    assertThat(l.log.prune(BEGIN.plus(Duration.ofMinutes(30)))).as("the same edge again").isZero();
    // every row is older than the edge: the newest stays
    assertThat(l.log.prune(BEGIN.plus(Duration.ofHours(10)))).as("ids 3 and 4; the newest stays").isEqualTo(2);
    assertThat(l.ids(0)).containsExactly(5L);
    assertThat(l.log.trimmed()).isEqualTo(4);
    assertThat(l.newest()).containsExactly(5L);
    // an earlier edge moves nothing back
    assertThat(l.log.prune(BEGIN.minus(Duration.ofHours(1)))).as("an earlier edge").isZero();
    assertThat(l.log.trimmed()).isEqualTo(4);
    assertThat(number("SELECT count(*) FROM fw_push_log")).as("prune deletes nothing").isEqualTo(5);
    // the next push is above every id, and with it the row that was the newest can go
    l.append("d", 1);
    assertThat(l.ids(0)).containsExactly(5L, 6L);
    assertThat(l.log.prune(BEGIN.plus(Duration.ofHours(10)))).isEqualTo(1);
    assertThat(l.log.trimmed()).isEqualTo(5);
  }

  /**
   * Instances prune at the same time (every instance runs the loop): no removed push is counted
   * twice, and the counts of all the prunes add up to the pushes removed. The prunes here all start
   * while a relay holds the head row (as it does while it appends), so each has taken its snapshot
   * before the relay committed and waits for the row. None of them passes the newest row it could
   * see (the relay's row is not in its snapshot, although the counter it then reads counts it); the
   * prune after the commit removes that row.
   */
  @Test
  void prunesAtOnceCountEachRemovedPushOnce() throws Exception {
    PgLog l = new PgLog();
    l.append("a", 40);
    l.clock.advance(Duration.ofHours(1));
    int prunes = 6;
    Instant edge = BEGIN.plus(Duration.ofMinutes(1)); // the 40 rows of 12:00 are older, the relay's row is not
    AtomicLong total = new AtomicLong();
    List<Throwable> failures = java.util.Collections.synchronizedList(new ArrayList<>());
    List<Thread> threads = new ArrayList<>();
    try (Connection relay = l.dataSource.getConnection()) {
      relay.setAutoCommit(false);
      l.log.append(relay, rows("b", 1), l.clock.instant());
      for (int i = 0; i < prunes; i++) {
        threads.add(
            Thread.ofVirtual()
                .start(
                    () -> {
                      try {
                        total.addAndGet(l.log.prune(edge));
                      } catch (RuntimeException e) {
                        failures.add(e);
                      }
                    }));
      }
      TestNode.await("every prune to wait for the relay", () -> waitingOnALock() == prunes);
      relay.commit();
    }
    for (Thread t : threads) {
      t.join();
    }
    assertThat(failures).isEmpty();
    assertThat(total.get()).as("a push was counted twice or not at all").isEqualTo(l.log.trimmed());
    assertThat(l.log.trimmed()).as("the newest row a prune could see stays").isEqualTo(39);
    assertThat(l.ids(0)).containsExactly(40L, 41L);
    total.addAndGet(l.log.prune(edge));
    assertThat(total.get()).as("with one more prune").isEqualTo(40);
    assertThat(l.log.trimmed()).isEqualTo(40);
    assertThat(l.ids(0)).containsExactly(41L);
    assertThat(number("SELECT count(*) FROM fw_push_log")).as("prune deletes nothing").isEqualTo(41);
  }

  /**
   * Stamps out of id order (two relay instances whose clocks differ), inside the day the edge falls
   * in: the rows above the edge are removed in id order up to the first one that is not old yet. A
   * row with a young stamp and a low id stops the run, and the older rows above it stay readable
   * until it has aged.
   */
  @Test
  void pruneStopsAtAYoungRowAmongOldOnes() {
    PgLog l = new PgLog(); // the clock is at the 8th, 12:00
    l.append("day8.", 2); // ids 1, 2 on the 8th
    record Row(String note, Instant at) {}
    for (Row row :
        List.of(
            new Row("old", at(9, 1)), // id 3
            new Row("young", at(9, 10)), // id 4: a relay whose clock is ahead
            new Row("old", at(9, 2)), // id 5
            new Row("old", at(9, 2)), // id 6
            new Row("newest", at(9, 11)))) { // id 7
      l.clock.now.set(row.at());
      l.append(row.note(), 1);
    }
    // the edge at 06:00 on the 9th: the 8th goes whole, then id 3; id 4 is young and stops the run
    assertThat(l.log.prune(at(9, 6))).isEqualTo(3);
    assertThat(l.log.trimmed()).isEqualTo(3);
    assertThat(l.ids(0)).as("the old rows above the young one stay readable").containsExactly(4L, 5L, 6L, 7L);
    assertThat(l.log.prune(at(9, 6))).as("the same edge again").isZero();
    // once id 4 has aged, the run goes on to the newest row, which stays
    assertThat(l.log.prune(at(9, 10).plus(Duration.ofMinutes(1)))).isEqualTo(3);
    assertThat(l.log.trimmed()).isEqualTo(6);
    assertThat(l.ids(0)).containsExactly(7L);
  }

  /**
   * Across midnight the rows of earlier days are removed whole, whatever their ids, because a
   * partition drop takes them whole: a young row below them goes with them, and its reader gets a
   * reset, never a gap.
   */
  @Test
  void pruneRemovesEarlierDaysWholeWithAYoungRowBelowThem() {
    PgLog l = new PgLog();
    l.clock.now.set(at(9, 5));
    l.append("young", 1); // id 1, stamped on the 9th by a relay whose clock is ahead
    l.clock.now.set(at(8, 23));
    l.append("day8.", 2); // ids 2, 3 on the 8th
    l.clock.now.set(at(9, 8));
    l.append("newest", 1); // id 4
    // the edge at 01:00 on the 9th: the 8th goes whole (ids 2, 3), and id 1 below it with it
    assertThat(l.log.prune(at(9, 1))).isEqualTo(3);
    assertThat(l.log.trimmed()).isEqualTo(3);
    assertThat(l.ids(0)).containsExactly(4L);
  }

  // ---- dropped partitions ---------------------------------------------------------------------

  /**
   * The partition manager drops every partition that holds a row (the log was idle for days). The
   * table is empty, yet the ids go on: latest is still the last id, trimmed says everything up to it
   * is gone, and the next push gets the next id.
   */
  @Test
  void idsDoNotRestartAfterEveryPartitionIsDropped() throws Exception {
    PgLog l = new PgLog();
    l.append("a", 3);
    assertThat(l.log.prune(l.clock.instant().minus(Duration.ofHours(24)))).isZero();
    assertThat(l.log.trimmed()).as("before anything is old").isZero();
    l.clock.advance(Duration.ofDays(3)); // 2026-11-11 12:00: the days 8 and 9 ended more than 24 hours ago
    l.parts.partitions.pass();
    assertThat(partitionNames())
        .as("the 8th and 9th dropped, the 10th to the 14th there")
        .doesNotContain("fw_push_log_p20261108", "fw_push_log_p20261109")
        .contains("fw_push_log_p20261110", "fw_push_log_p20261114");
    assertThat(number("SELECT count(*) FROM fw_push_log")).isZero();
    assertThat(l.log.latest()).as("the last id stays when its row is gone").isEqualTo(3);
    assertThat(l.log.trimmed()).as("with no row left everything up to the last id is gone").isEqualTo(3);
    assertThat(l.newest()).isEmpty();
    assertThat(l.ids(0)).isEmpty();
    // the retention loop on the empty table moves nothing and fails nothing
    assertThat(l.log.prune(l.clock.instant().minus(Duration.ofHours(24)))).as("on an empty table").isZero();
    l.append("b", 2);
    assertThat(l.ids(0)).as("the next ids after the drop").containsExactly(4L, 5L);
    assertThat(l.log.latest()).isEqualTo(5);
    assertThat(l.log.trimmed()).isEqualTo(3);
  }

  /**
   * A partition is dropped while later ones hold rows: trimmed is the id below the oldest row left,
   * whatever the edge says, so a reader after an id in the dropped partition gets its reset.
   */
  @Test
  void trimmedFollowsADroppedPartitionWhenTheEdgeIsBehind() throws Exception {
    PgLog l = new PgLog();
    l.append("a", 3); // the 8th
    l.clock.advance(Duration.ofDays(2)); // the 10th, 12:00
    l.parts.partitions.ensure("fw_push_log", l.clock.instant(), l.clock.instant());
    l.append("b", 2);
    l.clock.advance(Duration.ofHours(12)); // the 11th, 00:00: the 8th ended 48 hours ago, the 9th 24
    l.parts.partitions.pass();
    assertThat(partitionNames()).doesNotContain("fw_push_log_p20261108");
    assertThat(number("SELECT trimmed_id FROM fw_push_log_head")).as("the retention loop did not run in this test").isZero();
    assertThat(l.log.trimmed()).isEqualTo(3);
    assertThat(l.log.latest()).isEqualTo(5);
    assertThat(l.ids(0)).containsExactly(4L, 5L);
  }

  /**
   * An append whose instant has no partition fails with SQLSTATE 23514, which is also the code of
   * the migration's check: the two are told apart by the constraint's name, which this one does not
   * carry. The relay's run rolls back and the pushes wait in the outbox for a run that finds its
   * partition.
   */
  @Test
  void aRelayWhoseInstantHasNoPartitionRollsBackAndThePushesWait() throws Exception {
    BareDb db = new BareDb(pg); // partitions for the 8th to the 11th
    try (Connection tx = db.dataSource.getConnection()) {
      tx.setAutoCommit(false);
      BareDb.insertPush(tx, "a");
      tx.commit();
    }
    Relay ahead = db.relay(500, () -> at(20, 12)); // a clock the partition manager does not have
    Throwable e = catchThrowable(ahead::once);
    assertThat(e).isInstanceOf(LogException.class).hasCauseInstanceOf(PSQLException.class);
    PSQLException cause = (PSQLException) e.getCause();
    assertThat(cause.getSQLState()).isEqualTo("23514");
    assertThat(cause.getServerErrorMessage().getConstraint()).as("not the migration's check").isNotEqualTo(CHECK);
    assertThat(cause.getMessage()).contains("no partition of relation \"fw_push_log\"");
    assertThat(db.count("fw_push_outbox")).as("the push waits").isEqualTo(1);
    assertThat(db.log.latest()).as("the ids went back with the transaction").isZero();
    assertThat(db.relay(500).once()).as("a relay on the partition manager's clock").isEqualTo(1);
    assertThat(db.log.readAfter(0, 10)).extracting(Entry::id).containsExactly(1L);
  }

  // ---- the reads ------------------------------------------------------------------------------

  /** What PostgreSQL does for a read when it may not scan a partition whole (the table is tiny). */
  private static String plan(PgLog l, String sql, long... parameters) throws SQLException {
    try (Connection tx = l.dataSource.getConnection()) {
      tx.setAutoCommit(false);
      try (Statement s = tx.createStatement()) {
        s.execute("SET LOCAL enable_seqscan = off");
        s.execute("SET LOCAL enable_bitmapscan = off");
      }
      List<String> lines = new ArrayList<>();
      try (PreparedStatement ps = tx.prepareStatement("EXPLAIN (COSTS OFF) " + sql)) {
        for (int i = 0; i < parameters.length; i++) {
          ps.setLong(i + 1, parameters[i]);
        }
        try (ResultSet rs = ps.executeQuery()) {
          while (rs.next()) {
            lines.add(rs.getString(1));
          }
        }
      }
      tx.rollback();
      return String.join("\n", lines);
    }
  }

  /**
   * The reads are ordered index scans on each partition's primary key: no sort for readAfter, no
   * other index and no scan of a whole partition.
   */
  @Test
  void readsUseThePrimaryKeyOfEachPartition() throws Exception {
    PgLog l = new PgLog();
    l.append("a", 200);
    String readAfter = plan(l, PostgresLog.READ_AFTER_SQL, 10, 100);
    String newest = plan(l, PostgresLog.NEWEST_SQL, 100);
    for (String explained : List.of(readAfter, newest)) {
      for (String partition : partitionNames()) {
        assertThat(explained).contains("using " + partition + "_pkey on " + partition);
      }
      assertThat(explained).doesNotContain("Seq Scan on fw_push_log_p").contains("Merge Append");
    }
    // readAfter needs no sort at all; newest sorts only the rows it returns
    assertThat(readAfter).doesNotContain("Sort\n").doesNotContain("Sort (");
  }

  // ---- start-up -------------------------------------------------------------------------------

  private static Optional<Problem> logTableProblem(Throwable e) {
    assertThat(e).isInstanceOf(StartupException.class);
    return ((StartupException) e)
        .problems().stream().filter(p -> Pushes.ID.equals(p.module()) && "fw_push_log".equals(p.key())).findFirst();
  }

  /**
   * Start-up refuses the postgres driver when the log's table is not registered with the partition
   * manager, and says what to add.
   */
  @Test
  void startupRefusesThePostgresDriverWithoutTheRegisteredTable() {
    record Case(String name, String directory, PostgresBackend backend) {}
    for (Case c :
        List.of(
            new Case("no partition manager", "none", PostgresBackend.withoutPartitionManager()),
            new Case("a partition manager without the table", "elsewhere", PostgresBackend.withTables()))) {
      pg.reset();
      Throwable e = catchThrowable(() -> open.add(TestNode.start(pg, dir.resolve(c.directory()), TestNode.Config.defaults().withBackend(c.backend()))));
      Optional<Problem> problem = logTableProblem(e);
      assertThat(problem).as("%s: a problem of module push keyed fw_push_log in %s", c.name(), e).isPresent();
      assertThat(problem.get().message())
          .as(c.name())
          .contains("the table fw_push_log is not registered with the partition manager")
          .contains("Pushes.logTable()");
      assertThat(((StartupException) e).problems()).as("%s: the one problem", c.name()).hasSize(1);
    }
  }

  /**
   * A driver that keeps no partitioned table starts without the partition manager: a log given to
   * the builder is not checked (nor is the redis driver, whose whole suite in
   * {@code framework-push-redis} lists no partition manager).
   */
  @Test
  void aDriverOfTheApplicationsOwnStartsWithoutThePartitionManager() throws Exception {
    MemLog memory = new MemLog().fill(3, 1, false);
    TestNode n =
        TestNode.start(pg, dir, TestNode.Config.defaults().withBackend(PostgresBackend.withoutPartitionManager()).withPush(b -> b.log(memory)));
    open.add(n);
    assertThat(n.app.services().partitions()).isNull();
    assertThat(n.pushes.log()).isSameAs(memory);
    assertThat(n.pushes.hub().lastId()).isEqualTo(3);
  }

  // ---- a node ---------------------------------------------------------------------------------

  /** Pushes logged on both sides of midnight are in different partitions and are read in id order. */
  @Test
  void pushesAcrossMidnightAreReadInOrder() throws Exception {
    TestClock clock = new TestClock(Instant.parse("2026-11-08T23:59:59Z"));
    TestNode n = TestNode.start(pg, dir, TestNode.Config.defaults().withClock(clock));
    open.add(n);
    Sse c = n.open("acme", List.of("test:order:1"));
    n.publish(ACME, "test:order:1", "order.updated", Map.of("n", 1));
    long first = Sse.idOf(c.next());
    clock.advance(Duration.ofSeconds(2));
    n.publish(ACME, "test:order:1", "order.updated", Map.of("n", 2));
    long second = Sse.idOf(c.next());
    assertThat(List.of(first, second)).containsExactly(1L, 2L);
    assertThat(n.query("SELECT tableoid::regclass::text FROM fw_push_log ORDER BY id"))
        .as("the two pushes are in two partitions")
        .containsExactly("fw_push_log_p20261108", "fw_push_log_p20261109");
    Sse resumed = n.open("acme", List.of("test:order:1"), "0");
    assertThat(resumed.ids(2)).containsExactly(1L, 2L);
  }

  // ---- the migration --------------------------------------------------------------------------

  /** The module's migration set as it was before V0002: the file of V0001 alone, byte for byte. */
  private MigrationSet versionOne() throws IOException {
    String name = "V0001__create_push_tables.sql";
    Path root = dir.resolve("version-one");
    Path location = root.resolve("db/migration/push");
    Files.createDirectories(location);
    try (InputStream in = Pushes.class.getResourceAsStream("/db/migration/push/" + name)) {
      Files.write(location.resolve(name), in.readAllBytes());
    }
    URLClassLoader loader = new URLClassLoader(new URL[] {root.toUri().toURL()}, null);
    open.add(loader);
    return new MigrationSet(Pushes.ID, loader, "db/migration/push");
  }

  /** The previous version's append: max(id) + 1, without the counter. */
  private static final String OLD_APPEND =
      """
      INSERT INTO fw_push_log (id, topic, type, client, data, logged_at)
      SELECT coalesce(max(id), 0) + 1, 'test:order:1', 'order.updated', 'acme', '{"old":true}', '2026-11-08T12:00:00Z'::timestamptz FROM fw_push_log""";

  private static void execute(PgLog l, String sql) throws SQLException {
    try (Connection c = l.dataSource.getConnection();
        Statement s = c.createStatement()) {
      s.execute(sql);
    }
  }

  /**
   * The migration, applied by the framework's runner to a database that holds V0001's rows: the ids
   * go on from the old table's highest, the old rows are gone and reported as trimmed, an insert of
   * the previous version's relay (max(id) + 1 on the emptied table) is refused by the check, and
   * once the table holds rows again the counter catches up with a row the previous version wrote. A
   * client that resumes from an old id gets a reset; one that had the newest push does not.
   */
  @Test
  void theMigrationFromTheUnpartitionedLogKeepsTheIdsGoing() throws Exception {
    // a database of the previous version: only V0001, and its history row
    Migrations.apply("main", BareDb.dataSource(pg), List.of(versionOne()));
    assertThat(pg.query("SELECT string_agg(version::text, ',' ORDER BY version) FROM fw_schema_history WHERE module = 'push'")).isEqualTo("1");
    for (int i = 0; i < 7; i++) {
      pg.execute(OLD_APPEND);
    }
    pg.execute("DELETE FROM fw_push_log WHERE id <= 4"); // the previous version's retention

    PgLog l = new PgLog(); // the runner applies V0002 on top
    assertThat(pg.query("SELECT string_agg(version::text, ',' ORDER BY version) FROM fw_schema_history WHERE module = 'push'")).isEqualTo("1,2");
    assertThat(number("SELECT last_id FROM fw_push_log_head")).as("last_id carried over").isEqualTo(7);
    assertThat(number("SELECT trimmed_id FROM fw_push_log_head")).isZero();
    assertThat(number("SELECT count(*) FROM fw_push_log")).as("the old rows are not copied").isZero();
    assertThat(number("SELECT count(*) FROM fw_push_log_head")).isEqualTo(1);
    assertThat(l.log.latest()).isEqualTo(7);
    assertThat(l.log.trimmed()).isEqualTo(7);
    assertThat(l.ids(0)).isEmpty();
    assertThat(checkDefinition()).isEqualTo("CHECK ((id > 7))");
    // a relay of the previous version computes id 1 on the emptied table: refused, by the check
    Throwable refused = catchThrowable(() -> execute(l, OLD_APPEND));
    assertThat(refused).isInstanceOf(PSQLException.class);
    assertThat(((PSQLException) refused).getSQLState()).isEqualTo("23514");
    assertThat(((PSQLException) refused).getServerErrorMessage().getConstraint()).isEqualTo(CHECK);
    // a head row cannot be added or doubled
    assertThat(catchThrowable(() -> execute(l, "INSERT INTO fw_push_log_head (last_id) VALUES (0)"))).as("a second head row").isInstanceOf(SQLException.class);

    // a client that resumes from an id of the old table is told to reset; one that had the newest
    // push is not, and both get the next push under the next id
    TestNode n = TestNode.start(pg, dir.resolve("node"), TestNode.Config.defaults());
    open.add(n);
    Sse behind = n.open("acme", List.of("test:order:1"), "5");
    Sse upToDate = n.open("acme", List.of("test:order:1"), "7");
    assertThat(behind.next()).as("resuming from 5").isEqualTo("id: 7\nevent: reset\ndata: {\"reason\":\"retention\",\"latest\":7}\n\n");
    n.publish(ACME, "test:order:1", "order.updated", Map.of("new", true));
    assertThat(Sse.idOf(behind.next())).as("behind: the first push after the upgrade").isEqualTo(8);
    assertThat(Sse.idOf(upToDate.next())).as("up to date: the first push after the upgrade, and no reset before it").isEqualTo(8);
    assertThat(l.log.trimmed()).isEqualTo(7);
    // with rows in the table the previous version's insert passes the check (9 > 7) without moving
    // the counter; the next append continues above it
    execute(l, OLD_APPEND);
    assertThat(number("SELECT last_id FROM fw_push_log_head")).as("the counter is still at 8").isEqualTo(8);
    assertThat(number("SELECT max(id) FROM fw_push_log")).as("the previous version's row").isEqualTo(9);
    l.append("next", 2);
    assertThat(l.ids(7)).containsExactly(8L, 9L, 10L, 11L);
    assertThat(l.log.latest()).isEqualTo(11);
  }
}
