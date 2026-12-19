package io.logres.seroni.database;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.metrics.MetricsSnapshot;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.CollectingExporter;
import io.logres.seroni.trace.Event;
import io.logres.seroni.trace.KeepReason;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Origin;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.SpanData;
import io.logres.seroni.trace.Status;
import io.logres.seroni.trace.Trace;
import io.logres.seroni.trace.TraceRig;
import java.io.IOException;
import java.io.StringReader;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.BatchUpdateException;
import java.sql.CallableStatement;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Savepoint;
import java.sql.Statement;
import java.sql.Types;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.sql.DataSource;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.postgresql.PGConnection;
import org.postgresql.PGNotification;
import org.postgresql.PGStatement;

/**
 * Every statement run through an instance's data source is timed and, inside a trace, a {@code
 * CLIENT} span (tracing contract, sections 6.4, 10 and 15): the port of {@code
 * go/database/tracer_test.go}, and what JDBC adds to it (batches, the transaction's calls, {@code
 * cancel}, callable statements, {@code unwrap}).
 */
class StatementTracingTest {

  static final String BOUND = "hunter2-bound-value";

  static PostgresFixture pg;

  @TempDir Path dir;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stopPostgres() {
    pg.close();
  }

  @BeforeEach
  void reset() throws IOException {
    pg.reset();
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()));
  }

  private Running<Databases> start(Map<String, String> env) {
    App app =
        App.create("app", AppOptions.builder().configDirectory(dir).environment(env).build());
    Databases.declare(app);
    return app.start(Databases::build);
  }

  private static DataSource dataSource(Running<Databases> app) {
    return app.services().defaultInstance().dataSource();
  }

  /** A body that runs statements. */
  @FunctionalInterface
  interface Sql {
    void run() throws Exception;
  }

  /** Runs the body inside a root span of the rig's tracer, and ends the root. */
  private static SpanData traced(TraceRig rig, Sql body) throws Exception {
    Span root = rig.tracer().root(Kind.SERVER, "GET /things", Origin.none());
    try {
      root.run(body::run);
    } finally {
      root.end();
    }
    return rig.named("GET /things");
  }

  private static Optional<MetricsSnapshot.Sample> series(
      Running<Databases> app, String family, String... labels) {
    for (MetricsSnapshot.Family f : app.metrics().snapshot().families()) {
      if (f.name().equals(family)) {
        return f.samples().stream().filter(s -> s.labelValues().equals(List.of(labels))).findFirst();
      }
    }
    return Optional.empty();
  }

  private static long timed(Running<Databases> app, String query) {
    return series(app, StatementTracer.DURATION, "main", query).map(MetricsSnapshot.Sample::count).orElse(0L);
  }

  private static double errors(Running<Databases> app, String query) {
    return series(app, StatementTracer.ERRORS, "main", query).map(MetricsSnapshot.Sample::value).orElse(0d);
  }

  private static double connections(Running<Databases> app, String state) {
    return series(app, StatementTracer.CONNECTIONS, "main", state).orElseThrow().value();
  }

  private static List<SpanData> statements(TraceRig rig) {
    return rig.spans().stream().filter(s -> s.name().startsWith("db ")).toList();
  }

  private static List<String> names(List<SpanData> spans) {
    return spans.stream().map(SpanData::name).toList();
  }

  /** Everything a span says, as text: its name, its message, its attributes and its events. */
  private static List<String> said(SpanData span) {
    List<String> out = new ArrayList<>(List.of(span.name(), span.message()));
    for (Attr a : span.attrs()) {
      out.add(a.key());
      out.add(JdbcDelegationTest.text(a));
    }
    for (Event e : span.events()) {
      out.add(e.name());
      for (Attr a : e.attrs()) {
        out.add(a.key());
        out.add(JdbcDelegationTest.text(a));
      }
    }
    return out;
  }

  private static void assertNoBoundValue(List<SpanData> spans, String... values) {
    for (SpanData span : spans) {
      for (String text : said(span)) {
        for (String value : values) {
          assertThat(text.toLowerCase(Locale.ROOT))
              .as("span %s carries a bound value", span.name())
              .doesNotContain(value.toLowerCase(Locale.ROOT));
        }
      }
    }
  }

  // ---- the port of go/database/tracer_test.go --------------------------------------------------

  @Test
  void aStatementIsASpanWithItsTextAndNeverItsValues() throws Exception {
    String named = "-- name: EchoSecret :one\nSELECT ?::text";
    try (Running<Databases> app = start(Map.of())) {
      DataSource ds = dataSource(app);
      TraceRig rig = TraceRig.keepingAll();
      SpanData root =
          traced(
              rig,
              () -> {
                try (Connection c = ds.getConnection()) {
                  assertThat(connections(app, "in_use")).as("while the connection is out").isEqualTo(1);
                  try (PreparedStatement ps = c.prepareStatement(named)) {
                    ps.setString(1, BOUND);
                    try (ResultSet rs = ps.executeQuery()) {
                      assertThat(rs.next()).isTrue();
                      assertThat(rs.getString(1)).isEqualTo(BOUND);
                    }
                  }
                  try (PreparedStatement ps = c.prepareStatement("SELECT ?::int")) {
                    ps.setInt(1, 424_242);
                    assertThat(ps.execute()).isTrue();
                  }
                }
              });

      SpanData s = rig.named("db EchoSecret");
      assertThat(s.kind()).isEqualTo(Kind.CLIENT);
      assertThat(s.status()).isEqualTo(Status.UNSET);
      assertThat(s.parent()).isEqualTo(root.spanId());
      assertThat(s.traceId()).isEqualTo(root.traceId());
      assertThat(TraceRig.str(s, Attr.QUERY_TEXT)).isEqualTo(named);
      assertThat(TraceRig.str(s, "db.system.name")).isEqualTo("postgresql");
      assertThat(TraceRig.str(s, "fw.db.instance")).isEqualTo("main");
      assertThat(TraceRig.str(s, "db.namespace")).isEqualTo(URI.create(pg.jdbcUrl().substring("jdbc:".length())).getPath().substring(1));
      assertThat(TraceRig.str(s, "server.address")).isEqualTo(URI.create(pg.jdbcUrl().substring("jdbc:".length())).getHost());
      assertThat(s.attrs()).as("nothing but these five").hasSize(5);

      SpanData unnamed = rig.named("db SELECT");
      assertThat(TraceRig.str(unnamed, Attr.QUERY_TEXT)).isEqualTo("SELECT ?::int");
      assertThat(names(statements(rig))).containsExactly("db EchoSecret", "db SELECT");
      assertNoBoundValue(rig.spans(), "hunter2", "424242");

      assertThat(timed(app, "EchoSecret")).isEqualTo(1);
      assertThat(connections(app, "max")).isEqualTo(10);
      assertThat(connections(app, "in_use")).as("after the connection went back").isZero();
      assertThat(connections(app, "idle")).isGreaterThanOrEqualTo(1);
      assertThat(series(app, StatementTracer.WAIT, "main").orElseThrow().count()).isPositive();
    }
  }

  @Test
  void aFailedStatementSaysItsSqlStateAndNotTheServersMessage() throws Exception {
    try (Running<Databases> app = start(Map.of())) {
      DataSource ds = dataSource(app);
      TraceRig rig = TraceRig.create(); // a share of zero: only the failure keeps the part
      traced(
          rig,
          () -> {
            try (Connection c = ds.getConnection();
                PreparedStatement ps = c.prepareStatement("-- name: BadCast :exec\nSELECT ?::uuid")) {
              ps.setString(1, "not-a-uuid-secret");
              Throwable thrown = catchThrowable(ps::execute);
              assertThat(thrown).isInstanceOf(SQLException.class);
              assertThat(thrown.getMessage()).as("the server's message repeats the value").contains("not-a-uuid-secret");
            }
          });

      assertThat(rig.reasons()).containsExactly(KeepReason.ERROR);
      SpanData s = rig.named("db BadCast");
      assertThat(s.status()).isEqualTo(Status.ERROR);
      assertThat(s.message()).isEqualTo("SQLSTATE 22P02");
      assertThat(TraceRig.str(s, "db.response.status_code")).isEqualTo("22P02");
      assertThat(TraceRig.str(s, Attr.ERROR_TYPE)).isEqualTo("org.postgresql.util.PSQLException");
      assertNoBoundValue(rig.spans(), "not-a-uuid");
      assertThat(errors(app, "BadCast")).isEqualTo(1);
      assertThat(timed(app, "BadCast")).isEqualTo(1);
    }
  }

  @Test
  void aConstraintViolationIsAnOutcomeNotAnError() throws Exception {
    pg.execute("CREATE TABLE once (id text PRIMARY KEY)");
    String insert = "-- name: InsertOnce :exec\nINSERT INTO once (id) VALUES (?)";
    try (Running<Databases> app = start(Map.of())) {
      DataSource ds = dataSource(app);
      TraceRig rig = TraceRig.keepingAll();
      traced(
          rig,
          () -> {
            try (Connection c = ds.getConnection();
                PreparedStatement ps = c.prepareStatement(insert)) {
              ps.setString(1, "a");
              assertThat(ps.executeUpdate()).isEqualTo(1);
              assertThat(catchThrowable(ps::executeUpdate)).isInstanceOf(SQLException.class);
            }
          });

      List<SpanData> inserts = rig.spans().stream().filter(s -> s.name().equals("db InsertOnce")).toList();
      assertThat(inserts).hasSize(2);
      assertThat(inserts).allSatisfy(s -> assertThat(s.status()).isEqualTo(Status.UNSET));
      assertThat(TraceRig.str(inserts.get(0), "db.response.status_code")).isNull();
      assertThat(TraceRig.str(inserts.get(1), "db.response.status_code")).isEqualTo("23505");
      assertThat(TraceRig.str(inserts.get(1), Attr.ERROR_TYPE)).isNull();
      assertThat(errors(app, "InsertOnce")).as("a constraint is the caller's to decide on").isZero();
      assertThat(timed(app, "InsertOnce")).isEqualTo(2);
    }
  }

  @Test
  void statementSpansCanBeTurnedOffAndTheTimingsStay() throws Exception {
    CollectingExporter exporter = new CollectingExporter();
    App fw =
        App.create(
            "db-demo",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(Map.of("TRACING_DATABASE", "false", "TRACING_SAMPLE_RATIO", "1"))
                .traceExporter(exporter)
                .build());
    Databases.declare(fw);
    Running<Databases> app = fw.start(Databases::build);
    try {
      DataSource ds = dataSource(app);
      Span root = app.tracer().root(Kind.SERVER, "GET /things", Origin.none());
      root.run(
          () -> {
            try (Connection c = ds.getConnection();
                Statement st = c.createStatement()) {
              st.execute("-- name: Quiet :exec\nSELECT 1");
            }
          });
      root.end();
      assertThat(timed(app, "Quiet")).as("the timing stays").isEqualTo(1);
    } finally {
      app.close();
    }
    assertThat(exporter.names()).as("the root was exported, and no statement").containsExactly("GET /things");
  }

  // ---- the application's own tracer -----------------------------------------------------------

  @Test
  void theApplicationsTracerExportsAStatementBeneathItsRoot() throws Exception {
    CollectingExporter exporter = new CollectingExporter();
    App fw =
        App.create(
            "db-demo",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(Map.of("TRACING_SAMPLE_RATIO", "1"))
                .traceExporter(exporter)
                .build());
    Databases.declare(fw);
    Running<Databases> app = fw.start(Databases::build);
    Span root = app.tracer().root(Kind.SERVER, "GET /things", Origin.none());
    try {
      DataSource ds = dataSource(app);
      root.run(
          () -> {
            try (Connection c = ds.getConnection();
                PreparedStatement ps = c.prepareStatement("-- name: Loud :one\nSELECT ?::text")) {
              ps.setString(1, BOUND);
              ps.executeQuery().close();
            }
          });
      root.end();
    } finally {
      app.close();
    }
    assertThat(exporter.names()).containsExactly("db Loud", "GET /things");
    SpanData statement = exporter.spans().get(0);
    assertThat(statement.parent()).isEqualTo(root.context().orElseThrow().spanId());
    assertThat(statement.kind()).isEqualTo(Kind.CLIENT);
    assertNoBoundValue(exporter.spans(), "hunter2");
  }

  @Test
  void aStatementOutsideATraceMakesNoSpanAndIsStillTimed() throws Exception {
    try (Running<Databases> app = start(Map.of())) {
      DataSource ds = dataSource(app);
      TraceRig rig = TraceRig.keepingAll();
      Span root = rig.tracer().root(Kind.SERVER, "GET /things", Origin.none());
      // the root is not bound: this thread is in no trace
      assertThat(Trace.current()).isSameAs(Span.none());
      try (Connection c = ds.getConnection();
          PreparedStatement ps = c.prepareStatement("-- name: Untraced :one\nSELECT ?::text")) {
        ps.setString(1, BOUND);
        ps.executeQuery().close();
        assertThat(catchThrowable(() -> c.createStatement().execute("-- name: UntracedBad :exec\nSELECT 1/0")))
            .isInstanceOf(SQLException.class);
      }
      root.end();
      assertThat(names(rig.spans())).containsExactly("GET /things");
      assertThat(timed(app, "Untraced")).isEqualTo(1);
      assertThat(errors(app, "UntracedBad")).as("a failure outside a trace is still counted").isEqualTo(1);
    }
  }

  // ---- what JDBC adds -------------------------------------------------------------------------

  @Test
  void aBatchIsOneSpanForTheWholeBatch() throws Exception {
    pg.execute("CREATE TABLE batched (id text PRIMARY KEY, secret text NOT NULL)");
    String insert = "INSERT INTO batched (id, secret) VALUES (?, ?)";
    try (Running<Databases> app = start(Map.of())) {
      DataSource ds = dataSource(app);
      long before = timed(app, "INSERT");
      TraceRig rig = TraceRig.keepingAll();
      traced(
          rig,
          () -> {
            try (Connection c = ds.getConnection();
                PreparedStatement ps = c.prepareStatement(insert)) {
              for (String id : List.of("a", "b", "c")) {
                ps.setString(1, id);
                ps.setString(2, BOUND + "-" + id);
                ps.addBatch();
              }
              assertThat(ps.executeBatch()).containsExactly(1, 1, 1);
              assertThat(ps.executeBatch()).as("an empty batch runs nothing").isEmpty();
            }
          });

      List<SpanData> spans = statements(rig);
      assertThat(names(spans)).as("one span, not three, and none for the empty batch").containsExactly("db INSERT");
      SpanData s = spans.get(0);
      assertThat(s.kind()).isEqualTo(Kind.CLIENT);
      assertThat(TraceRig.str(s, Attr.QUERY_TEXT)).isEqualTo(insert);
      assertThat(TraceRig.integer(s, StatementTracer.BATCH_SIZE)).isEqualTo(3L);
      assertNoBoundValue(rig.spans(), "hunter2");
      assertThat(timed(app, "INSERT") - before).as("one timing for the batch").isEqualTo(1);
      assertThat(pg.query("SELECT count(*) FROM batched")).isEqualTo("3");
    }
  }

  @Test
  void aBatchThatBreaksAConstraintIsAnOutcomeAndOneThatFailsIsAnError() throws Exception {
    pg.execute("CREATE TABLE batched (id text PRIMARY KEY, n int NOT NULL)");
    try (Running<Databases> app = start(Map.of())) {
      DataSource ds = dataSource(app);
      TraceRig rig = TraceRig.keepingAll();
      traced(
          rig,
          () -> {
            try (Connection c = ds.getConnection()) {
              try (PreparedStatement ps = c.prepareStatement("-- name: InsertTwice :exec\nINSERT INTO batched (id, n) VALUES (?, 1)")) {
                ps.setString(1, BOUND);
                ps.addBatch();
                ps.addBatch();
                assertThat(catchThrowable(ps::executeBatch)).isInstanceOf(BatchUpdateException.class);
              }
              try (PreparedStatement ps = c.prepareStatement("-- name: InsertBad :exec\nINSERT INTO batched (id, n) VALUES (?, ?::int)")) {
                ps.setString(1, "x");
                ps.setString(2, BOUND);
                ps.addBatch();
                Throwable thrown = catchThrowable(ps::executeBatch);
                assertThat(thrown).isInstanceOf(BatchUpdateException.class);
                assertThat(thrown.getMessage()).as("the driver's message repeats the value").contains(BOUND);
              }
            }
          });

      SpanData twice = rig.named("db InsertTwice");
      assertThat(twice.status()).isEqualTo(Status.UNSET);
      assertThat(TraceRig.str(twice, "db.response.status_code")).isEqualTo("23505");
      assertThat(errors(app, "InsertTwice")).isZero();

      SpanData bad = rig.named("db InsertBad");
      assertThat(bad.status()).isEqualTo(Status.ERROR);
      assertThat(bad.message()).isEqualTo("SQLSTATE 22P02");
      assertThat(TraceRig.str(bad, Attr.ERROR_TYPE)).isEqualTo("java.sql.BatchUpdateException");
      assertThat(errors(app, "InsertBad")).isEqualTo(1);
      assertNoBoundValue(rig.spans(), "hunter2");
    }
  }

  @Test
  void aBatchOfDifferentStatementsIsOneSpanNamedForWhatTheyShare() throws Exception {
    pg.execute("CREATE TABLE mixed (id text PRIMARY KEY, n int NOT NULL)");
    try (Running<Databases> app = start(Map.of())) {
      DataSource ds = dataSource(app);
      TraceRig rig = TraceRig.keepingAll();
      traced(
          rig,
          () -> {
            try (Connection c = ds.getConnection();
                Statement st = c.createStatement()) {
              st.addBatch("INSERT INTO mixed (id, n) VALUES ('a', 1)");
              st.addBatch("INSERT INTO mixed (id, n) VALUES ('b', 1)");
              assertThat(st.executeBatch()).containsExactly(1, 1);

              st.addBatch("INSERT INTO mixed (id, n) VALUES ('c', 1)");
              st.addBatch("UPDATE mixed SET n = n + 1");
              assertThat(st.executeBatch()).containsExactly(1, 3);

              st.addBatch("DELETE FROM mixed");
              st.clearBatch();
              assertThat(st.executeBatch()).as("a cleared batch runs nothing").isEmpty();
            }
          });

      List<SpanData> spans = statements(rig);
      assertThat(names(spans)).containsExactly("db INSERT", "db OTHER");
      assertThat(TraceRig.str(spans.get(0), Attr.QUERY_TEXT))
          .isEqualTo("INSERT INTO mixed (id, n) VALUES (?, ?); INSERT INTO mixed (id, n) VALUES (?, ?)");
      assertThat(TraceRig.integer(spans.get(0), StatementTracer.BATCH_SIZE)).isEqualTo(2L);
      assertThat(TraceRig.str(spans.get(1), Attr.QUERY_TEXT))
          .isEqualTo("INSERT INTO mixed (id, n) VALUES (?, ?); UPDATE mixed SET n = n + ?");
      assertThat(pg.query("SELECT count(*) FROM mixed")).isEqualTo("3");
    }
  }

  @Test
  void theTransactionsCallsAreStatementsBeneathTheActiveSpan() throws Exception {
    pg.execute("CREATE TABLE kept (id text PRIMARY KEY)");
    String insert = "INSERT INTO kept (id) VALUES (?)";
    try (Running<Databases> app = start(Map.of())) {
      DataSource ds = dataSource(app);
      TraceRig rig = TraceRig.keepingAll();
      SpanData root =
          traced(
              rig,
              () -> {
                try (Connection c = ds.getConnection()) {
                  c.setAutoCommit(false);
                  insert(c, insert, "a");
                  Savepoint savepoint = c.setSavepoint();
                  insert(c, insert, "b");
                  c.rollback(savepoint);
                  c.releaseSavepoint(savepoint);
                  c.commit();
                  insert(c, insert, "c");
                  c.rollback();
                }
              });

      List<SpanData> spans = statements(rig);
      assertThat(names(spans))
          .containsExactly(
              "db INSERT", "db SAVEPOINT", "db INSERT", "db ROLLBACK", "db RELEASE", "db COMMIT", "db INSERT", "db ROLLBACK");
      assertThat(spans).allSatisfy(s -> assertThat(s.parent()).isEqualTo(root.spanId()));
      assertThat(spans).allSatisfy(s -> assertThat(s.kind()).isEqualTo(Kind.CLIENT));
      assertThat(spans.stream().map(s -> TraceRig.str(s, Attr.QUERY_TEXT)))
          .containsExactly(insert, "SAVEPOINT", insert, "ROLLBACK TO SAVEPOINT", "RELEASE SAVEPOINT", "COMMIT", insert, "ROLLBACK");
      assertThat(timed(app, "COMMIT")).isEqualTo(1);
      assertThat(timed(app, "ROLLBACK")).isEqualTo(2);
      assertThat(pg.query("SELECT string_agg(id, ',') FROM kept")).isEqualTo("a");
    }
  }

  private static void insert(Connection c, String sql, String id) throws SQLException {
    try (PreparedStatement ps = c.prepareStatement(sql)) {
      ps.setString(1, id);
      ps.executeUpdate();
    }
  }

  @Test
  void aStatementTheCallerCancelledIsAnOutcomeAndOneTheServerTimedOutIsAnError() throws Exception {
    try (Running<Databases> app = start(Map.of())) {
      DataSource ds = dataSource(app);
      TraceRig rig = TraceRig.keepingAll();
      traced(
          rig,
          () -> {
            try (Connection c = ds.getConnection();
                Statement st = c.createStatement()) {
              AtomicBoolean done = new AtomicBoolean();
              Thread canceller =
                  Thread.ofPlatform()
                      .start(
                          () -> {
                            while (!done.get()) {
                              try {
                                st.cancel(); // does nothing until the statement is running
                                Thread.sleep(20);
                              } catch (SQLException | InterruptedException e) {
                                return;
                              }
                            }
                          });
              try {
                Throwable thrown = catchThrowable(() -> st.execute("-- name: Sleeps :exec\nSELECT pg_sleep(60)"));
                assertThat(thrown).isInstanceOf(SQLException.class);
                assertThat(((SQLException) thrown).getSQLState()).isEqualTo("57014");
              } finally {
                done.set(true);
                canceller.join();
              }

              st.execute("SET statement_timeout = 50");
              Throwable thrown = catchThrowable(() -> st.execute("-- name: TimesOut :exec\nSELECT pg_sleep(60)"));
              assertThat(thrown).isInstanceOf(SQLException.class);
              assertThat(((SQLException) thrown).getSQLState()).isEqualTo("57014");
              st.execute("RESET statement_timeout");
            }
          });

      SpanData cancelled = rig.named("db Sleeps");
      assertThat(cancelled.status()).as("the caller's own cancel").isEqualTo(Status.UNSET);
      assertThat(TraceRig.str(cancelled, "db.response.status_code")).isEqualTo("57014");
      assertThat(errors(app, "Sleeps")).isZero();

      SpanData timedOut = rig.named("db TimesOut");
      assertThat(timedOut.status()).as("nobody cancelled this one").isEqualTo(Status.ERROR);
      assertThat(timedOut.message()).isEqualTo("SQLSTATE 57014");
      assertThat(errors(app, "TimesOut")).isEqualTo(1);
    }
  }

  @Test
  void aCallableStatementIsTracedAndItsValuesAreNot() throws Exception {
    try (Running<Databases> app = start(Map.of())) {
      DataSource ds = dataSource(app);
      TraceRig rig = TraceRig.keepingAll();
      String call = "{? = call upper(?)}";
      traced(
          rig,
          () -> {
            try (Connection c = ds.getConnection();
                CallableStatement cs = c.prepareCall(call)) {
              cs.registerOutParameter(1, Types.VARCHAR);
              cs.setString(2, BOUND);
              cs.execute();
              assertThat(cs.getString(1)).isEqualTo(BOUND.toUpperCase(Locale.ROOT));
              assertThat(cs.getConnection()).isSameAs(c);
            }
          });
      SpanData s = rig.named("db CALL");
      assertThat(TraceRig.str(s, Attr.QUERY_TEXT)).isEqualTo(call);
      assertThat(names(statements(rig))).containsExactly("db CALL");
      assertNoBoundValue(rig.spans(), "hunter2");
    }
  }

  @Test
  void aStatementGivenItsTextWhenItRunsIsNamedFromThatText() throws Exception {
    try (Running<Databases> app = start(Map.of())) {
      DataSource ds = dataSource(app);
      TraceRig rig = TraceRig.keepingAll();
      traced(
          rig,
          () -> {
            try (Connection c = ds.getConnection();
                Statement st = c.createStatement()) {
              assertThat(st.execute("CREATE TABLE made (id serial PRIMARY KEY, name text)")).isFalse();
              assertThat(st.executeUpdate("INSERT INTO made (name) VALUES ('a')", Statement.RETURN_GENERATED_KEYS)).isEqualTo(1);
              try (ResultSet keys = st.getGeneratedKeys()) {
                assertThat(keys.next()).isTrue();
              }
              assertThat(st.executeLargeUpdate("update made set name = 'b'")).isEqualTo(1L);
              try (ResultSet rs = st.executeQuery("  select count(*) from made")) {
                assertThat(rs.next()).isTrue();
                assertThat(rs.getInt(1)).isEqualTo(1);
              }
              assertThat(st.execute("(SELECT 1) UNION (SELECT 2)")).isTrue();
            }
          });
      assertThat(names(statements(rig))).containsExactly("db CREATE", "db INSERT", "db UPDATE", "db SELECT", "db OTHER");
      assertThat(timed(app, "CREATE")).isEqualTo(1);
      assertThat(timed(app, "OTHER")).isEqualTo(1);
    }
  }

  // ---- the driver and the pool are still reached ----------------------------------------------

  @Test
  void unwrapStillReachesTheDriverAndThePool() throws Exception {
    pg.execute("CREATE TABLE copied (id text PRIMARY KEY)");
    try (Running<Databases> app = start(Map.of())) {
      DataSource ds = dataSource(app);
      assertThat(ds).isInstanceOf(TracedDataSource.class);
      assertThat(ds.isWrapperFor(VirtualConnectionPool.class)).isTrue();
      assertThat(ds.unwrap(VirtualConnectionPool.class).poolName()).isEqualTo("fw-db-main");
      assertThat(ds.unwrap(DataSource.class)).as("asked for what it is, the wrapper answers").isSameAs(ds);
      assertThat(ds.isWrapperFor(Runnable.class)).isFalse();
      assertThat(catchThrowable(() -> ds.unwrap(Runnable.class))).isInstanceOf(SQLException.class);

      TraceRig rig = TraceRig.keepingAll();
      traced(
          rig,
          () -> {
            try (Connection listening = ds.getConnection();
                Connection other = ds.getConnection()) {
              assertThat(listening).isInstanceOf(TracedConnection.class);
              assertThat(listening.unwrap(Connection.class)).isSameAs(listening);
              assertThat(listening.isWrapperFor(PGConnection.class)).isTrue();
              assertThat(listening.isWrapperFor(Runnable.class)).isFalse();
              assertThat(catchThrowable(() -> listening.unwrap(Runnable.class))).isInstanceOf(SQLException.class);
              PGConnection driver = listening.unwrap(PGConnection.class);

              // LISTEN and NOTIFY, as the push listener and the flag store use them
              try (Statement st = listening.createStatement()) {
                assertThat(st.getConnection()).as("the wrapper, not the pool's connection").isSameAs(listening);
                assertThat(st.isWrapperFor(PGStatement.class)).isTrue();
                assertThat(st.unwrap(PGStatement.class)).isNotNull();
                assertThat(st.unwrap(Statement.class)).isSameAs(st);
                st.execute("LISTEN traced_channel");
              }
              try (PreparedStatement ps = other.prepareStatement("SELECT pg_notify('traced_channel', ?)")) {
                assertThat(ps.getConnection()).isSameAs(other);
                assertThat(ps.unwrap(PGStatement.class)).isNotNull();
                ps.setString(1, "hello");
                ps.execute();
              }
              PGNotification[] arrived = driver.getNotifications(10_000);
              assertThat(arrived).hasSize(1);
              assertThat(arrived[0].getName()).isEqualTo("traced_channel");
              assertThat(arrived[0].getParameter()).isEqualTo("hello");

              // COPY, through the driver's own API
              long rows = driver.getCopyAPI().copyIn("COPY copied (id) FROM STDIN", new StringReader("a\nb\n"));
              assertThat(rows).isEqualTo(2);
            }
          });
      assertThat(pg.query("SELECT count(*) FROM copied")).isEqualTo("2");
      // what ran through the wrappers is seen; what ran on the unwrapped driver is not
      assertThat(names(statements(rig))).containsExactly("db LISTEN", "db SELECT");
    }
  }

  @Test
  void closingAStatementOrAConnectionIsUnchanged() throws Exception {
    try (Running<Databases> app = start(Map.of())) {
      DataSource ds = dataSource(app);
      Connection c = ds.getConnection();
      Statement st = c.createStatement();
      PreparedStatement ps = c.prepareStatement("SELECT 1");
      ps.close();
      assertThat(ps.isClosed()).isTrue();
      ps.close(); // a second close does nothing, as JDBC says
      assertThat(st.isClosed()).isFalse();
      c.close();
      assertThat(c.isClosed()).isTrue();
      assertThat(st.isClosed()).as("closing the connection closes its statements").isTrue();
      c.close();
      assertThat(catchThrowable(() -> c.prepareStatement("SELECT 1"))).isInstanceOf(SQLException.class);
      assertThat(connections(app, "in_use")).isZero();
    }
  }
}
