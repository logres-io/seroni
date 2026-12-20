package io.logres.seroni.usecase;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.App;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Origin;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.SpanData;
import io.logres.seroni.trace.TraceRig;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Instant;
import java.time.InstantSource;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.slf4j.MDC;
import org.slf4j.TestMdc;

/**
 * Runs joined to the caller's transaction (write-path contract section 4a, amended 2026-12-20): the
 * savepoint is taken before the use case reads, the reads run on the caller's connection and take
 * no second connection, a failed read leaves the transaction usable, and the after-commit
 * functions wait for the caller's commit. The database's pool holds one connection, which is the
 * caller's, so a run that asked the pool for another would wait and fail.
 */
class JoinedRunTest {

  static final EventType CHANGED = new EventType("things", "stock", "thing", "changed");
  static final EventType CREATED = new EventType("things", "stock", "thing", "created");
  static final Instant NOW = Instant.parse("2026-12-20T10:15:30.123Z");

  record Cmd(String id, String name) {}

  /** What an execute phase does before it answers. */
  @FunctionalInterface
  interface Before {
    void run(Database db) throws Exception;
  }

  static PostgresFixture pg;

  @TempDir Path dir;

  final ClientId acme = new ClientId("acme");
  final InstantSource clock = () -> NOW;
  final ThingRepository repo = new ThingRepository();
  final RecordingSink sink = new RecordingSink();
  final Context cx = Context.of(acme).withPrincipal(new PrincipalId("usr_1"));

  Running<Databases> app;
  Database db;
  UseCases useCases;
  Events events;

  @BeforeAll
  static void startPostgres() {
    TestMdc.install();
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stopPostgres() {
    pg.close();
  }

  @BeforeEach
  void start() throws IOException {
    pg.reset();
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          instances:
            main: { url: %s, username: %s, password: %s, pool: { max: 1, min-idle: 0, connect-timeout: 250ms } }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()));
    App fw =
        App.create(
            "app",
            AppOptions.builder().configDirectory(dir).environment(Map.of()).instantSource(clock).build());
    Databases.declare(fw);
    app = fw.start(Databases::build);
    db = app.services().defaultInstance();
    pg.execute(ThingRepository.DDL);
    useCases = new UseCases(db, sink, clock, d -> {});
    events = new Events(clock, app.ids());
  }

  @AfterEach
  void stop() {
    app.close();
  }

  // ---- helpers -----------------------------------------------------------------------------

  Connection callerTransaction() throws SQLException {
    Connection c = db.dataSource().getConnection();
    c.setAutoCommit(false);
    return c;
  }

  static void insertByCaller(Connection c, String id, String code) throws SQLException {
    try (Statement st = c.createStatement()) {
      st.executeUpdate(
          "INSERT INTO thing (id, client_id, version, name, code) VALUES ('" + id + "', 'acme', 1, 'callers', '" + code + "')");
    }
  }

  String row(String id) {
    String value = pg.query("SELECT version || ':' || name || ':' || coalesce(code, '-') FROM thing WHERE id = '" + id + "'");
    return value == null ? "none" : value;
  }

  ThingEvent changed(Context c, Thing t) {
    return new ThingEvent(events.metadata(c, CHANGED, t.id()), t.id().value(), t.name(), t.code());
  }

  /** Reads the thing through the repository (the way a use case reads) and renames it. */
  UseCase<Cmd, ThingEvent> rename() {
    return define(
        "rename-thing",
        (c, cmd) -> {
          Optional<Thing> found = repo.find(db, c.client(), new ThingId(cmd.id()));
          if (found.isEmpty()) {
            return Decision.reject(UseCaseError.notFound("THING_NOT_FOUND", "no such thing"));
          }
          Thing t = found.get().withName(cmd.name());
          return Plan.save(t, repo, changed(c, t));
        });
  }

  UseCase<Cmd, ThingEvent> define(String name, Execute<Cmd, ThingEvent> execute) {
    return UseCase.named(name, Cmd.class, ThingEvent.class).authorize(Authorize.PUBLIC).execute(execute);
  }

  /** Renames the thing and puts {@code more} on the plan. */
  UseCase<Cmd, ThingEvent> renameWith(java.util.function.Function<Plan<ThingEvent>, Plan<ThingEvent>> more) {
    return define(
        "rename-thing",
        (c, cmd) -> {
          Thing t = repo.find(db, c.client(), new ThingId(cmd.id())).orElseThrow().withName(cmd.name());
          return more.apply(Plan.save(t, repo, changed(c, t)));
        });
  }

  static ThingEvent committed(UseCaseResult<ThingEvent> result) {
    assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
    return ((UseCaseResult.Committed<ThingEvent>) result).event();
  }

  static UseCaseError error(UseCaseResult<?> result) {
    assertThat(result).isInstanceOf(UseCaseResult.Failed.class);
    return ((UseCaseResult.Failed<?>) result).error();
  }

  // ---- B2, B4: reads join, and no second connection -----------------------------------------

  @Test
  void theUseCaseReadsWhatTheCallerWroteInThisTransactionOnTheOnlyConnectionThePoolHas() throws Exception {
    try (Connection c = callerTransaction()) {
      insertByCaller(c, "mine", "C-1");
      assertThat(db.poolStats().active()).as("the caller holds the pool's one connection").isEqualTo(1);

      committed(useCases.run(rename(), cx, new Cmd("mine", "washer"), Tx.of(c)));
      c.commit();
    }
    assertThat(row("mine")).isEqualTo("2:washer:C-1");
  }

  @Test
  void aSecondRunOnTheRecordTheFirstChangedIsNotStale() throws Exception {
    try (Connection c = callerTransaction()) {
      insertByCaller(c, "t1", "B-1");
      committed(useCases.run(rename(), cx, new Cmd("t1", "washer"), Tx.of(c)));
      committed(useCases.run(rename(), cx, new Cmd("t1", "nut"), Tx.of(c)));
      c.commit();
    }
    assertThat(row("t1")).isEqualTo("3:nut:B-1");
  }

  @Test
  void theUseCaseCannotEndOrChangeTheCallersTransactionThroughItsRead() throws Exception {
    List<String> refusals = new CopyOnWriteArrayList<>();
    UseCase<Cmd, ThingEvent> tries =
        define(
            "tries-to-end",
            (c, cmd) -> {
              try (Connection read = db.dataSource().getConnection()) {
                try {
                  read.commit();
                } catch (SQLException e) {
                  refusals.add(e.getMessage());
                }
                try {
                  read.rollback();
                } catch (SQLException e) {
                  refusals.add(e.getMessage());
                }
              }
              return Decision.noChange();
            });
    try (Connection c = callerTransaction()) {
      insertByCaller(c, "mine", "C-1");
      assertThat(useCases.run(tries, cx, new Cmd("mine", "x"), Tx.of(c))).isInstanceOf(UseCaseResult.Unchanged.class);
      assertThat(c.isClosed()).isFalse();
      c.commit();
    }
    assertThat(refusals).hasSize(2).allSatisfy(m -> assertThat(m).contains("caller's transaction"));
    assertThat(row("mine")).as("the caller's insert survived its commit").isEqualTo("1:callers:C-1");
  }

  // ---- B1: the savepoint comes first --------------------------------------------------------

  /** An execute that writes through its read connection, then ends as {@code how}. */
  UseCase<Cmd, ThingEvent> writesThenEnds(String how) {
    return define(
        "writes-then-ends",
        (c, cmd) -> {
          try (Connection read = db.dataSource().getConnection();
              Statement st = read.createStatement()) {
            st.executeUpdate("INSERT INTO thing (id, client_id, version, name, code) VALUES ('leak', 'acme', 1, 'leak', 'L-1')");
          }
          return switch (how) {
            case "reject" -> Decision.reject(UseCaseError.notFound("NOPE", "no"));
            case "nochange" -> Decision.noChange();
            default -> throw new IllegalStateException("boom");
          };
        });
  }

  @ParameterizedTest
  @ValueSource(strings = {"reject", "nochange", "throw"})
  void whatTheUseCaseDidBeforeItEndedWithoutAPlanIsRolledBackToTheSavepoint(String how) throws Exception {
    try (Connection c = callerTransaction()) {
      insertByCaller(c, "mine", "C-1");
      UseCaseResult<ThingEvent> result = useCases.run(writesThenEnds(how), cx, new Cmd("mine", "x"), Tx.of(c));
      switch (how) {
        case "reject" -> assertThat(error(result).code()).isEqualTo("NOPE");
        case "nochange" -> assertThat(result).isInstanceOf(UseCaseResult.Unchanged.class);
        default -> assertThat(error(result).kind()).isEqualTo(ErrorKind.INTERNAL);
      }
      c.commit();
    }
    assertThat(row("leak")).as("rolled back to the savepoint").isEqualTo("none");
    assertThat(row("mine")).as("the caller's own work stays").isEqualTo("1:callers:C-1");
  }

  @Test
  void aPlanThatFailsInTheChecksLeavesWhatExecuteWroteRolledBack() throws Exception {
    UseCase<Cmd, ThingEvent> crossClient =
        define(
            "cross-client",
            (c, cmd) -> {
              try (Connection read = db.dataSource().getConnection();
                  Statement st = read.createStatement()) {
                st.executeUpdate("INSERT INTO thing (id, client_id, version, name, code) VALUES ('leak', 'acme', 1, 'leak', 'L-1')");
              }
              Thing foreign = Thing.create(new ThingId("x"), new ClientId("other"), "n", "N-1");
              return Plan.save(foreign, repo, changed(c, foreign));
            });
    try (Connection c = callerTransaction()) {
      assertThat(error(useCases.run(crossClient, cx, new Cmd("x", "x"), Tx.of(c))).code()).isEqualTo("CROSS_CLIENT_WRITE");
      c.commit();
    }
    assertThat(row("leak")).isEqualTo("none");
  }

  // ---- B3: a failed read does not abort the caller's transaction -----------------------------

  @Test
  void aReadThatFailsInExecuteIsRolledBackToTheSavepointSoTheTransactionStaysUsable() throws Exception {
    UseCase<Cmd, ThingEvent> failingRead =
        define(
            "failing-read",
            (c, cmd) -> {
              try (Connection read = db.dataSource().getConnection();
                  Statement st = read.createStatement()) {
                st.executeQuery("SELECT * FROM no_such_table");
              }
              return Decision.noChange();
            });
    try (Connection c = callerTransaction()) {
      insertByCaller(c, "t1", "B-1");
      UseCaseError failure = error(useCases.run(failingRead, cx, new Cmd("t1", "x"), Tx.of(c)));
      assertThat(failure.kind()).isEqualTo(ErrorKind.INTERNAL);
      assertThat(failure.code()).isEqualTo("EXECUTE");
      // the transaction is not aborted: a following joined run on it succeeds
      committed(useCases.run(rename(), cx, new Cmd("t1", "washer"), Tx.of(c)));
      c.commit();
    }
    assertThat(row("t1")).isEqualTo("2:washer:B-1");
  }

  // ---- B6: a connection whose commit the framework cannot see is refused -----------------------

  @Test
  void aJoinedRunOnARawDriverConnectionIsRefused() throws Exception {
    try (Connection raw = DriverManager.getConnection(pg.jdbcUrl(), pg.username(), pg.password())) {
      raw.setAutoCommit(false);
      assertThatIllegalArgumentException()
          .isThrownBy(() -> useCases.run(rename(), cx, new Cmd("t1", "x"), Tx.of(raw)))
          .withMessageContaining("framework Database");
    }
  }

  // ---- B5: the after-commit functions wait for the caller's commit ----------------------------

  @Test
  void anAfterCommitFunctionRunsOnceInOrderAfterTheCallersCommitNotBefore() throws Exception {
    List<String> order = new CopyOnWriteArrayList<>();
    try (Connection c = callerTransaction()) {
      insertByCaller(c, "t1", "B-1");
      committed(
          useCases.run(
              renameWith(p -> p.andStep(ModuleStep.afterCommit(() -> order.add("a visible=" + pg.query("SELECT count(*) FROM thing"))))),
              cx,
              new Cmd("t1", "washer"),
              Tx.of(c)));
      committed(useCases.run(renameWith(p -> p.andStep(ModuleStep.afterCommit(() -> order.add("b")))), cx, new Cmd("t1", "nut"), Tx.of(c)));
      assertThat(order).as("not when the savepoint was released").isEmpty();
      c.commit();
      assertThat(order).containsExactly("a visible=1", "b");
    }
  }

  @Test
  void anAfterCommitFunctionNeverRunsWhenTheCallerRollsBack() throws Exception {
    List<String> ran = new CopyOnWriteArrayList<>();
    try (Connection c = callerTransaction()) {
      insertByCaller(c, "t1", "B-1");
      committed(useCases.run(renameWith(p -> p.andStep(ModuleStep.afterCommit(() -> ran.add("x")))), cx, new Cmd("t1", "washer"), Tx.of(c)));
      c.rollback();
      c.commit();
    }
    assertThat(ran).isEmpty();
  }

  @Test
  void aRunRolledBackToItsSavepointLeavesNoAfterCommitFunction() throws Exception {
    List<String> ran = new CopyOnWriteArrayList<>();
    UseCase<Cmd, ThingEvent> afterTheStepFails =
        renameWith(p -> p.andStep(ModuleStep.afterCommit(() -> ran.add("failed run"))));
    try (Connection c = callerTransaction()) {
      insertByCaller(c, "t1", "B-1");
      sink.failAudit = new IllegalStateException("audit down");
      assertThat(error(useCases.run(afterTheStepFails, cx, new Cmd("t1", "washer"), Tx.of(c))).code()).isEqualTo("AUDIT");
      sink.failAudit = null;
      committed(useCases.run(renameWith(p -> p.andStep(ModuleStep.afterCommit(() -> ran.add("good run")))), cx, new Cmd("t1", "nut"), Tx.of(c)));
      c.commit();
    }
    assertThat(ran).containsExactly("good run");
  }

  @Test
  void anAfterCommitFunctionRunsWithTheRunsSpanEvenThoughTheRunEndedBeforeTheCommit() throws Exception {
    TraceRig rig = TraceRig.keepingAll();
    List<String> seen = new CopyOnWriteArrayList<>();
    Span root = rig.tracer().root(Kind.SERVER, "POST /things", Origin.none());
    Connection c = callerTransaction();
    try {
      insertByCaller(c, "t1", "B-1");
      root.run(
          () ->
              committed(
                  useCases.run(
                      renameWith(p -> p.andStep(ModuleStep.afterCommit(() -> seen.add(MDC.get("trace_id") + " " + MDC.get("span_id"))))),
                      cx,
                      new Cmd("t1", "washer"),
                      Tx.of(c))));
      root.end();
      assertThat(MDC.get("trace_id")).as("the commit is made outside any span").isNull();
      c.commit(); // the function runs here, after the run and the root span ended
    } finally {
      c.close();
    }
    SpanData run = rig.named("usecase rename-thing");
    assertThat(seen).containsExactly(run.traceId() + " " + run.spanId());
  }
}
