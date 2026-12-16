package io.logres.seroni.usecase;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

/** The runner against a real PostgreSQL, with a recording sink standing in for the outbox. */
class RunnerTest {

  static final EventType THING_CREATED = new EventType("things", "stock", "thing", "created");
  static final EventType THING_CHANGED = new EventType("things", "stock", "thing", "changed");
  static final EventType THING_REMOVED = new EventType("things", "stock", "thing", "removed");
  static final Instant NOW = Instant.parse("2026-10-08T10:15:30.123Z");

  record CreateThing(String id, String name, String code) {}

  record Edit(String id, String name, String code) {}

  record Remove(String id) {}

  record Audited(String id, String secretToLeaveOut) implements AuditData {
    @Override
    public Map<String, Object> auditData() {
      return Map.of("id", id);
    }
  }

  static PostgresFixture pg;

  @TempDir Path dir;

  final ClientId acme = new ClientId("acme");
  final ClientId other = new ClientId("other");
  final InstantSource clock = () -> NOW;
  final List<Duration> sleeps = Collections.synchronizedList(new ArrayList<>());
  final RecordingSink sink = new RecordingSink();
  final ThingRepository repo = new ThingRepository();
  final AtomicInteger runs = new AtomicInteger();
  final ExecutorService threads = Executors.newVirtualThreadPerTaskExecutor();

  Running<Databases> app;
  Database db;
  UseCases useCases;
  Events events;

  @BeforeAll
  static void startPostgres() {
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
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()));
    App fw =
        App.create(
            "app",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(Map.of())
                .instantSource(clock)
                .build());
    Databases.declare(fw);
    app = fw.start(Databases::build);
    db = app.services().defaultInstance();
    pg.execute(ThingRepository.DDL);
    useCases = new UseCases(db, sink, clock, sleeps::add);
    events = new Events(clock, app.ids());
  }

  @AfterEach
  void stop() {
    threads.close();
    app.close();
  }

  // ---- helpers -----------------------------------------------------------------------------

  Context ctx(ClientId client) {
    return Context.of(client).withPrincipal(new PrincipalId("usr_1"));
  }

  ThingEvent eventFor(Context c, EventType type, Thing t) {
    return new ThingEvent(events.metadata(c, type, t.id()), t.id().value(), t.name(), t.code());
  }

  UseCase<CreateThing, ThingEvent> create(ConflictPolicy policy) {
    return UseCase.named("create-thing", CreateThing.class, ThingEvent.class)
        .authorize(Authorize.PUBLIC)
        .execute(
            (c, cmd) -> {
              runs.incrementAndGet();
              Thing t = Thing.create(new ThingId(cmd.id()), c.client(), cmd.name(), cmd.code());
              return Plan.save(t, repo, eventFor(c, THING_CREATED, t));
            });
  }

  /** Loads the thing, runs {@code afterLoad}, applies the changes. */
  UseCase<Edit, ThingEvent> edit(ConflictPolicy policy, Gate afterLoad) {
    return UseCase.named("edit-thing", Edit.class, ThingEvent.class)
        .authorize(Authorize.PUBLIC)
        .execute(
            (c, cmd) -> {
              runs.incrementAndGet();
              Optional<Thing> found = repo.find(db, c.client(), new ThingId(cmd.id()));
              if (found.isEmpty()) {
                return Decision.reject(UseCaseError.notFound("THING_NOT_FOUND", "no such thing"));
              }
              Thing t = found.get();
              afterLoad.reached();
              if (cmd.name() != null) {
                t = t.withName(cmd.name());
              }
              if (cmd.code() != null) {
                t = t.withCode(cmd.code());
              }
              return Plan.save(t, repo, eventFor(c, THING_CHANGED, t));
            });
  }

  UseCase<Remove, ThingEvent> remove(ConflictPolicy policy, Gate afterLoad) {
    return UseCase.named("remove-thing", Remove.class, ThingEvent.class)
        .authorize(Authorize.PUBLIC)
        .execute(
            (c, cmd) -> {
              runs.incrementAndGet();
              Optional<Thing> found = repo.find(db, c.client(), new ThingId(cmd.id()));
              if (found.isEmpty()) {
                return Decision.reject(UseCaseError.notFound("THING_NOT_FOUND", "no such thing"));
              }
              afterLoad.reached();
              return Plan.delete(found.get(), repo, eventFor(c, THING_REMOVED, found.get()));
            });
  }

  /** Something an execute phase does after it has loaded. */
  @FunctionalInterface
  interface Gate {
    Gate NONE = () -> {};

    void reached() throws Exception;
  }

  /** Holds the first attempt after its load until the test lets it go. */
  static final class Interleave implements Gate {
    final CountDownLatch loaded = new CountDownLatch(1);
    final CountDownLatch proceed = new CountDownLatch(1);
    final AtomicBoolean first = new AtomicBoolean(true);

    @Override
    public void reached() throws Exception {
      if (first.getAndSet(false)) {
        loaded.countDown();
        if (!proceed.await(20, TimeUnit.SECONDS)) {
          throw new IllegalStateException("test never released the first attempt");
        }
      }
    }

    void awaitLoaded() throws InterruptedException {
      assertThat(loaded.await(20, TimeUnit.SECONDS)).isTrue();
    }

    void release() {
      proceed.countDown();
    }
  }

  void seed(String id, String name, String code) {
    UseCaseResult<ThingEvent> r =
        useCases.run(create(ConflictPolicy.fail()), ctx(acme), new CreateThing(id, name, code));
    assertThat(r).isInstanceOf(UseCaseResult.Committed.class);
    runs.set(0);
    sink.events.clear();
    sink.audits.clear();
  }

  String row(String id) {
    return pg.query(
        "SELECT version || ':' || name || ':' || coalesce(code, '-') FROM thing WHERE id = '"
            + id
            + "'");
  }

  int thingCount() {
    return Integer.parseInt(pg.query("SELECT count(*) FROM thing"));
  }

  static UseCaseError error(UseCaseResult<?> result) {
    assertThat(result).isInstanceOf(UseCaseResult.Failed.class);
    return ((UseCaseResult.Failed<?>) result).error();
  }

  static ThingEvent committed(UseCaseResult<ThingEvent> result) {
    assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
    return ((UseCaseResult.Committed<ThingEvent>) result).event();
  }

  // ---- the happy path ----------------------------------------------------------------------

  @Test
  void aCreateStoresVersionOneAndReturnsTheEvent() {
    UseCaseResult<ThingEvent> result =
        useCases.run(create(ConflictPolicy.fail()), ctx(acme), new CreateThing("t1", "bolt", "B-1"));

    ThingEvent event = committed(result);
    assertThat(event.thingId()).isEqualTo("t1");
    assertThat(row("t1")).isEqualTo("1:bolt:B-1");
    assertThat(sink.events).containsExactly(event);
    assertThat(sink.audits).hasSize(1);
  }

  @Test
  void eventMetadataComesFromTheContextAndTheInjectedClock() {
    Context c =
        ctx(acme)
            .withApplication(new ApplicationCode("things"))
            .withCausationId("evt_cause")
            .withExecutionId("job_9");
    ThingEvent event =
        committed(useCases.run(create(ConflictPolicy.fail()), c, new CreateThing("t1", "n", "c")));

    EventMetadata m = event.metadata();
    assertThat(m.eventId()).matches("[0-9A-HJKMNP-TV-Z]{13}");
    assertThat(m.specVersion()).isEqualTo("1.0");
    assertThat(m.type()).isEqualTo("things:stock:thing:created");
    assertThat(m.source()).isEqualTo("things:stock");
    assertThat(m.subject()).isEqualTo("stock.thing.t1");
    assertThat(m.messageGroup()).isEqualTo("stock:thing:t1");
    assertThat(m.time()).isEqualTo(NOW);
    assertThat(m.correlationId()).isEqualTo(c.correlationId().value());
    assertThat(m.principalId()).isEqualTo("usr_1");
    assertThat(m.causationId()).isEqualTo("evt_cause");
    assertThat(m.executionId()).isEqualTo("job_9");
  }

  @Test
  void anEventTwoStepsCarryIsWrittenOnceAndADifferentOneIsWrittenToo() {
    UseCase<CreateThing, ThingEvent> useCase =
        UseCase.named("create-two", CreateThing.class, ThingEvent.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (cx, cmd) -> {
                  Thing a = Thing.create(new ThingId(cmd.id()), cx.client(), cmd.name(), cmd.code());
                  Thing b = Thing.create(new ThingId(cmd.id() + "b"), cx.client(), cmd.name(), cmd.code() + "b");
                  ThingEvent first = eventFor(cx, THING_CREATED, a);
                  ThingEvent second = eventFor(cx, THING_CREATED, b);
                  // the second save carries the first save's event (as the start of a long run does)
                  return Plan.save(a, repo, first).andSave(b, repo, first).andEmit(second);
                });

    ThingEvent event = committed(useCases.run(useCase, ctx(acme), new CreateThing("t1", "bolt", "B-1")));

    assertThat(row("t1")).isEqualTo("1:bolt:B-1");
    assertThat(row("t1b")).isEqualTo("1:bolt:B-1b");
    assertThat(sink.events).hasSize(2);
    assertThat(sink.events.getFirst()).isSameAs(event);
    assertThat(sink.events.get(1)).isNotSameAs(event);
  }

  @Test
  void theAuditEntryNamesTheAggregateTheOperationAndTheContext() {
    Context c = ctx(acme).withApplication(new ApplicationCode("things"));
    UseCase<Audited, ThingEvent> useCase =
        UseCase.named("audited-create", Audited.class, ThingEvent.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (cx, cmd) -> {
                  Thing t = Thing.create(new ThingId(cmd.id()), cx.client(), "n", "c");
                  return Plan.save(t, repo, eventFor(cx, THING_CREATED, t));
                });

    var _ = useCases.run(useCase, c, new Audited("t1", "hunter2"));

    AuditEntry audit = sink.audits.getFirst();
    assertThat(audit.entityType()).isEqualTo("Thing");
    assertThat(audit.entityId()).isEqualTo("t1");
    assertThat(audit.operation()).isEqualTo("audited-create");
    assertThat(audit.data()).isEqualTo(Map.of("id", "t1"));
    assertThat(audit.principalId()).isEqualTo("usr_1");
    assertThat(audit.performedAt()).isEqualTo(NOW);
    assertThat(audit.source()).isEqualTo("things:stock");
    assertThat(audit.correlationId()).isEqualTo(c.correlationId().value());
    assertThat(audit.applicationCode()).isEqualTo("things");
    assertThat(audit.client()).isEqualTo(acme);
  }

  @Test
  void commandsThatAreNotAuditDataRecordNoData() {
    var _ = useCases.run(create(ConflictPolicy.fail()), ctx(acme), new CreateThing("t1", "n", "c"));
    assertThat(sink.audits.getFirst().data()).isNull();
  }

  @Test
  void aPlanWithOnlyAnEventWritesNoAggregateAndTakesTheEntityFromTheSubject() {
    UseCase<Remove, ThingEvent> ping =
        UseCase.named("ping-thing", Remove.class, ThingEvent.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (c, cmd) -> {
                  Thing t = Thing.create(new ThingId(cmd.id()), c.client(), "n", "c");
                  return Plan.emit(eventFor(c, THING_CHANGED, t));
                });

    committed(useCases.run(ping, ctx(acme), new Remove("t.9")));

    assertThat(thingCount()).isZero();
    AuditEntry audit = sink.audits.getFirst();
    assertThat(audit.entityType()).isEqualTo("thing");
    assertThat(audit.entityId()).isEqualTo("t.9");
  }

  @Test
  void aPlanCanSaveSeveralAggregatesAndWritesEveryEventInOrder() {
    UseCase<CreateThing, ThingEvent> two =
        UseCase.named("create-two", CreateThing.class, ThingEvent.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (c, cmd) -> {
                  Thing a = Thing.create(new ThingId(cmd.id() + "a"), c.client(), "a", "a");
                  Thing b = Thing.create(new ThingId(cmd.id() + "b"), c.client(), "b", "b");
                  return Plan.save(a, repo, eventFor(c, THING_CREATED, a))
                      .andSave(b, repo, eventFor(c, THING_CREATED, b));
                });

    ThingEvent result = committed(useCases.run(two, ctx(acme), new CreateThing("t", "", "")));

    assertThat(result.thingId()).isEqualTo("ta");
    assertThat(sink.events).extracting(e -> ((ThingEvent) e).thingId()).containsExactly("ta", "tb");
    assertThat(thingCount()).isEqualTo(2);
  }

  // ---- appends -----------------------------------------------------------------------------

  /** An append-only row: the thing it is about, a note, and how many things existed when written. */
  record LogLine(String thingId, String note) {}

  static final String LOG_DDL =
      "CREATE TABLE thing_log (seq bigserial PRIMARY KEY, thing_id text NOT NULL REFERENCES thing (id),"
          + " note text NOT NULL UNIQUE, things_then bigint NOT NULL)";

  /** Writes the line with the number of things visible in the attempt's transaction at that moment. */
  static final Appender<LogLine> LOG =
      (tx, line) -> {
        try (var st =
            tx.connection()
                .prepareStatement(
                    "INSERT INTO thing_log (thing_id, note, things_then) SELECT ?, ?, count(*) FROM thing")) {
          st.setString(1, line.thingId());
          st.setString(2, line.note());
          st.executeUpdate();
        }
      };

  List<String> logLines() {
    String rows = pg.query("SELECT coalesce(string_agg(thing_id || '/' || note || '/' || things_then, ',' ORDER BY seq), '') FROM thing_log");
    return rows.isEmpty() ? List.of() : List.of(rows.split(","));
  }

  UseCase<CreateThing, ThingEvent> createTwoWithLog() {
    return UseCase.named("create-two-logged", CreateThing.class, ThingEvent.class)
        .authorize(Authorize.PUBLIC)
        .execute(
            (c, cmd) -> {
              Thing a = Thing.create(new ThingId(cmd.id() + "a"), c.client(), "a", cmd.code() + "a");
              Thing b = Thing.create(new ThingId(cmd.id() + "b"), c.client(), "b", cmd.code() + "b");
              return Plan.save(a, repo, eventFor(c, THING_CREATED, a))
                  .andAppend(new LogLine(a.id().value(), cmd.name() + "-a"), LOG)
                  .andSave(b, repo, eventFor(c, THING_CREATED, b))
                  .andAppend(new LogLine(b.id().value(), cmd.name() + "-b"), LOG);
            });
  }

  @Test
  void appendsAreWrittenInTheTransactionInPlanOrderAndAreNeverTheAuditSubject() {
    pg.execute(LOG_DDL);

    committed(useCases.run(createTwoWithLog(), ctx(acme), new CreateThing("t", "log", "k")));

    // each line after the save it follows (its foreign key holds) and before the next save
    assertThat(logLines()).containsExactly("ta/log-a/1", "tb/log-b/2");
    assertThat(sink.events).hasSize(2); // an append makes no event
    AuditEntry audit = sink.audits.getFirst();
    assertThat(audit.entityType()).isEqualTo("Thing");
    assertThat(audit.entityId()).isEqualTo("ta");
  }

  @Test
  void aFailedAttemptRollsTheAppendsBackWithEverythingElse() {
    pg.execute(LOG_DDL);
    committed(useCases.run(createTwoWithLog(), ctx(acme), new CreateThing("t", "log", "k")));

    // the second append's note is taken: the attempt fails after a save, an append and a save
    pg.execute("INSERT INTO thing_log (thing_id, note, things_then) VALUES ('ta', 'clash-b', 0)");
    UseCaseResult<ThingEvent> clash = useCases.run(createTwoWithLog(), ctx(acme), new CreateThing("v", "clash", "y"));

    assertThat(error(clash).code()).isEqualTo("UNIQUE_VIOLATION");
    assertThat(logLines()).containsExactly("ta/log-a/1", "tb/log-b/2", "ta/clash-b/0");
    assertThat(thingCount()).isEqualTo(2);
  }

  @Test
  void aPlanOfAnEventAndAnAppendTakesTheAuditSubjectFromTheEvent() {
    pg.execute(LOG_DDL);
    seed("t1", "n", "c");
    UseCase<Remove, ThingEvent> note =
        UseCase.named("note-thing", Remove.class, ThingEvent.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (c, cmd) -> {
                  Thing t = Thing.create(new ThingId(cmd.id()), c.client(), "n", "c");
                  return Plan.emit(eventFor(c, THING_CHANGED, t)).andAppend(new LogLine(cmd.id(), "noted"), LOG);
                });

    committed(useCases.run(note, ctx(acme), new Remove("t1")));

    assertThat(logLines()).containsExactly("t1/noted/1");
    AuditEntry audit = sink.audits.getFirst();
    assertThat(audit.entityType()).isEqualTo("thing");
    assertThat(audit.entityId()).isEqualTo("t1");
  }

  // ---- phases ------------------------------------------------------------------------------

  @Test
  void aValidationErrorIsTheResultAndNothingElseRuns() {
    AtomicInteger later = new AtomicInteger();
    UseCase<CreateThing, ThingEvent> useCase =
        UseCase.named("create-thing", CreateThing.class, ThingEvent.class)
            .validate((c, cmd) -> Optional.of(UseCaseError.validation("NAME_REQUIRED", "name?")))
            .authorize(
                (c, cmd) -> {
                  later.incrementAndGet();
                  return Optional.empty();
                })
            .execute(
                (c, cmd) -> {
                  later.incrementAndGet();
                  return Decision.reject(UseCaseError.internal("X"));
                });

    UseCaseError error = error(useCases.run(useCase, ctx(acme), new CreateThing("t", "", "")));

    assertThat(error.kind()).isEqualTo(ErrorKind.VALIDATION);
    assertThat(error.code()).isEqualTo("NAME_REQUIRED");
    assertThat(later).hasValue(0);
    assertThat(sink.events).isEmpty();
  }

  @Test
  void anAuthorizationErrorStopsBeforeExecute() {
    UseCase<CreateThing, ThingEvent> useCase =
        UseCase.named("create-thing", CreateThing.class, ThingEvent.class)
            .authorize((c, cmd) -> Optional.of(UseCaseError.authorization("FORBIDDEN", "no")))
            .execute(
                (c, cmd) -> {
                  runs.incrementAndGet();
                  return Decision.reject(UseCaseError.internal("X"));
                });

    UseCaseError error = error(useCases.run(useCase, ctx(acme), new CreateThing("t", "", "")));

    assertThat(error.kind()).isEqualTo(ErrorKind.AUTHORIZATION);
    assertThat(runs).hasValue(0);
  }

  @Test
  void aRejectedDecisionIsTheResultAndWritesNothing() {
    UseCaseError error =
        error(
            useCases.run(
                edit(ConflictPolicy.fail(), Gate.NONE), ctx(acme), new Edit("missing", "x", null)));

    assertThat(error.kind()).isEqualTo(ErrorKind.NOT_FOUND);
    assertThat(error.code()).isEqualTo("THING_NOT_FOUND");
    assertThat(sink.events).isEmpty();
    assertThat(sink.audits).isEmpty();
  }

  @Test
  void aWriteThatRefusesTheRunIsTheResultAndRollsTheAttemptBack() {
    pg.execute(LOG_DDL);
    AtomicInteger attempts = new AtomicInteger();
    Appender<LogLine> refusing =
        (tx, line) -> {
          attempts.incrementAndGet();
          throw new RefusedWriteException(
              UseCaseError.businessRule("TOO_MANY", "Too many are in progress.").withDetails(Map.of("limit", "2")));
        };
    UseCase<CreateThing, ThingEvent> useCase =
        UseCase.named("create-thing", CreateThing.class, ThingEvent.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (c, cmd) -> {
                  Thing t = Thing.create(new ThingId(cmd.id()), c.client(), cmd.name(), cmd.code());
                  return Plan.save(t, repo, eventFor(c, THING_CREATED, t)).andAppend(new LogLine(cmd.id(), "refused"), refusing);
                });

    UseCaseError error = error(useCases.run(useCase, ctx(acme), new CreateThing("t1", "n", "c"), ConflictPolicy.retry(3, Duration.ofMillis(1))));

    // the error as the write gave it, not INTERNAL; the save before it is rolled back; no retry
    assertThat(error.kind()).isEqualTo(ErrorKind.BUSINESS_RULE);
    assertThat(error.code()).isEqualTo("TOO_MANY");
    assertThat(error.details()).containsEntry("limit", "2");
    assertThat(thingCount()).isZero();
    assertThat(sink.events).isEmpty();
    assertThat(sink.audits).isEmpty();
    assertThat(attempts).hasValue(1);
  }

  @Test
  void aThrowingPhaseIsInternalAndNeverLeaksTheCauseMessage() {
    for (String phase : new String[] {"VALIDATE", "AUTHORIZE", "EXECUTE"}) {
      UseCase.Builder<CreateThing, ThingEvent> b =
          UseCase.named("create-thing", CreateThing.class, ThingEvent.class);
      if (phase.equals("VALIDATE")) {
        b.validate(
            (c, cmd) -> {
              throw new IllegalStateException("password=hunter2");
            });
      }
      b.authorize(
          (c, cmd) -> {
            if (phase.equals("AUTHORIZE")) {
              throw new IllegalStateException("password=hunter2");
            }
            return Optional.empty();
          });
      UseCase<CreateThing, ThingEvent> useCase =
          b.execute(
              (c, cmd) -> {
                throw new SQLException("password=hunter2 at 10.0.0.5", "XX000");
              });

      UseCaseError error = error(useCases.run(useCase, ctx(acme), new CreateThing("t", "", "")));

      assertThat(error.kind()).as(phase).isEqualTo(ErrorKind.INTERNAL);
      assertThat(error.code()).as(phase).isEqualTo(phase);
      assertThat(error.message()).doesNotContain("hunter2").doesNotContain("10.0.0.5");
      assertThat(error.details()).isEmpty();
    }
  }

  // ---- running inside the caller's transaction ---------------------------------------------

  /** A connection in a transaction, as a caller that owns the transaction would hold it. */
  java.sql.Connection callerTransaction() throws SQLException {
    java.sql.Connection c = db.dataSource().getConnection();
    c.setAutoCommit(false);
    return c;
  }

  @Test
  void aJoinedRunWritesInTheCallersTransactionAndIsCommittedByTheCaller() throws Exception {
    try (java.sql.Connection c = callerTransaction()) {
      UseCaseResult<ThingEvent> result =
          useCases.run(create(ConflictPolicy.fail()), ctx(acme), new CreateThing("t1", "bolt", "B-1"), Tx.of(c));

      committed(result);
      assertThat(thingCount()).as("not visible to others before the caller commits").isZero();
      c.commit();
    }
    assertThat(row("t1")).isEqualTo("1:bolt:B-1");
    assertThat(sink.events).hasSize(1);
    assertThat(sink.audits).hasSize(1);
  }

  @Test
  void whenTheCallerRollsBackTheJoinedRunsWritesGoToo() throws Exception {
    try (java.sql.Connection c = callerTransaction()) {
      committed(
          useCases.run(create(ConflictPolicy.fail()), ctx(acme), new CreateThing("t1", "bolt", "B-1"), Tx.of(c)));
      c.rollback();
    }
    assertThat(thingCount()).isZero();
  }

  @Test
  void aFailedJoinedRunLeavesTheCallersEarlierWorkAndTheTransactionUsable() throws Exception {
    seed("t0", "first", "DUP");
    try (java.sql.Connection c = callerTransaction()) {
      try (var st = c.createStatement()) {
        st.executeUpdate("INSERT INTO thing (id, client_id, version, name, code) VALUES ('mine', 'acme', 1, 'callers', 'C-1')");
      }
      // A unique violation on the use case's insert: a failure, rolled back to the savepoint.
      UseCaseError error =
          error(useCases.run(create(ConflictPolicy.fail()), ctx(acme), new CreateThing("t1", "bolt", "DUP"), Tx.of(c)));
      assertThat(error.code()).isEqualTo("UNIQUE_VIOLATION");
      // The same transaction goes on: a second, good run and the caller's own row commit together.
      committed(
          useCases.run(create(ConflictPolicy.fail()), ctx(acme), new CreateThing("t2", "washer", "W-1"), Tx.of(c)));
      c.commit();
    }
    assertThat(row("mine")).isEqualTo("1:callers:C-1");
    assertThat(row("t2")).isEqualTo("1:washer:W-1");
    assertThat(pg.query("SELECT count(*) FROM thing WHERE id = 't1'")).isEqualTo("0");
  }

  @Test
  void aRejectedJoinedRunWritesNothingAndKeepsTheTransaction() throws Exception {
    try (java.sql.Connection c = callerTransaction()) {
      UseCaseError error =
          error(useCases.run(edit(ConflictPolicy.fail(), Gate.NONE), ctx(acme), new Edit("missing", "x", null), Tx.of(c)));
      assertThat(error.kind()).isEqualTo(ErrorKind.NOT_FOUND);
      assertThat(c.isClosed()).isFalse();
      c.commit();
    }
    assertThat(sink.events).isEmpty();
  }

  @Test
  void aConflictInAJoinedRunIsRetriedUnderThePolicyOnTheSameTransaction() throws Exception {
    seed("t1", "bolt", "B-1");
    // After the first attempt loaded the thing, someone else changes it: the first attempt is stale.
    Gate other =
        new Gate() {
          boolean first = true;

          @Override
          public void reached() {
            if (first) {
              first = false;
              pg.execute("UPDATE thing SET version = version + 1, code = 'B-2' WHERE id = 't1'");
            }
          }
        };
    try (java.sql.Connection c = callerTransaction()) {
      committed(
          useCases.run(
              edit(ConflictPolicy.retry(2, Duration.ofMillis(5)), other),
              ctx(acme),
              new Edit("t1", "washer", null),
              Tx.of(c),
              ConflictPolicy.retry(2, Duration.ofMillis(5))));
      c.commit();
    }
    assertThat(runs).hasValue(2);
    assertThat(row("t1")).isEqualTo("3:washer:B-2");
  }

  @Test
  void aJoinedRunNeedsAConnectionInATransaction() throws Exception {
    try (java.sql.Connection c = db.dataSource().getConnection()) {
      org.assertj.core.api.Assertions.assertThatIllegalArgumentException()
          .isThrownBy(
              () ->
                  useCases.run(create(ConflictPolicy.fail()), ctx(acme), new CreateThing("t1", "bolt", "B-1"), Tx.of(c)))
          .withMessageContaining("auto-commit");
    }
    assertThat(thingCount()).isZero();
  }

  // ---- the load phase and the record-level check -------------------------------------------

  /** Loads the thing; the check refuses a thing named "locked"; execute renames it. */
  UseCase<Edit, ThingEvent> loadedEdit(
      ConflictPolicy policy, List<String> trace, Gate afterLoad, boolean throwInLoad, boolean throwInCheck) {
    return UseCase.named("edit-loaded-thing", Edit.class, ThingEvent.class)
        .validate(
            (c, cmd) -> {
              trace.add("validate");
              return Optional.empty();
            })
        .authorize(
            (c, cmd) -> {
              trace.add("authorize");
              return Optional.empty();
            })
        .load(
            (c, cmd) -> {
              trace.add("load");
              if (throwInLoad) {
                throw new SQLException("password=hunter2", "XX000");
              }
              return repo.find(db, c.client(), new ThingId(cmd.id()));
            },
            UseCaseError.notFound("THING_NOT_FOUND", "no such thing"))
        .authorizeLoaded(
            (c, cmd, thing) -> {
              trace.add("authorize-loaded");
              if (throwInCheck) {
                throw new IllegalStateException("password=hunter2");
              }
              return thing.name().equals("locked")
                  ? Optional.of(UseCaseError.authorization("LOCKED", "that thing is locked"))
                  : Optional.empty();
            })
        .execute(
            (c, cmd, thing) -> {
              trace.add("execute");
              runs.incrementAndGet();
              afterLoad.reached();
              Thing renamed = thing.withName(cmd.name());
              return Plan.save(renamed, repo, eventFor(c, THING_CHANGED, renamed));
            });
  }

  @Test
  void theRecordLevelCheckRunsAfterTheLoadAndBeforeExecuteAndExecuteGetsTheLoadedRecord() {
    seed("t1", "bolt", "B-1");
    List<String> trace = new ArrayList<>();

    committed(
        useCases.run(
            loadedEdit(ConflictPolicy.fail(), trace, Gate.NONE, false, false),
            ctx(acme),
            new Edit("t1", "washer", null)));

    assertThat(trace).containsExactly("validate", "authorize", "load", "authorize-loaded", "execute");
    assertThat(row("t1")).isEqualTo("2:washer:B-1");
  }

  @Test
  void aRecordLevelDenialIsTheResultAndExecuteNeverRunsAndNothingIsWritten() {
    seed("t1", "locked", "B-1");
    List<String> trace = new ArrayList<>();

    UseCaseError error =
        error(
            useCases.run(
                loadedEdit(ConflictPolicy.fail(), trace, Gate.NONE, false, false),
                ctx(acme),
                new Edit("t1", "washer", null)));

    assertThat(error.kind()).isEqualTo(ErrorKind.AUTHORIZATION);
    assertThat(error.code()).isEqualTo("LOCKED");
    assertThat(trace).containsExactly("validate", "authorize", "load", "authorize-loaded");
    assertThat(runs).hasValue(0);
    assertThat(row("t1")).isEqualTo("1:locked:B-1");
    assertThat(sink.events).isEmpty();
    assertThat(sink.audits).isEmpty();
  }

  @Test
  void aMissingRecordIsTheDeclaredErrorAndNeitherTheCheckNorExecuteRun() {
    List<String> trace = new ArrayList<>();

    UseCaseError error =
        error(
            useCases.run(
                loadedEdit(ConflictPolicy.fail(), trace, Gate.NONE, false, false),
                ctx(acme),
                new Edit("missing", "washer", null)));

    assertThat(error.kind()).isEqualTo(ErrorKind.NOT_FOUND);
    assertThat(error.code()).isEqualTo("THING_NOT_FOUND");
    assertThat(trace).containsExactly("validate", "authorize", "load");
  }

  @Test
  void theLoadIsScopedToTheClientSoAnotherClientsRecordIsMissing() {
    seed("t1", "bolt", "B-1");
    List<String> trace = new ArrayList<>();

    UseCaseError error =
        error(
            useCases.run(
                loadedEdit(ConflictPolicy.fail(), trace, Gate.NONE, false, false),
                ctx(other),
                new Edit("t1", "washer", null)));

    assertThat(error.code()).isEqualTo("THING_NOT_FOUND");
    assertThat(row("t1")).isEqualTo("1:bolt:B-1");
  }

  @Test
  void aThrowingLoadIsInternalLoadAndAThrowingRecordCheckIsInternalAuthorizeAndNeitherLeaksTheCause() {
    seed("t1", "bolt", "B-1");

    UseCaseError load =
        error(
            useCases.run(
                loadedEdit(ConflictPolicy.fail(), new ArrayList<>(), Gate.NONE, true, false),
                ctx(acme),
                new Edit("t1", "washer", null)));
    UseCaseError check =
        error(
            useCases.run(
                loadedEdit(ConflictPolicy.fail(), new ArrayList<>(), Gate.NONE, false, true),
                ctx(acme),
                new Edit("t1", "washer", null)));

    assertThat(load.kind()).isEqualTo(ErrorKind.INTERNAL);
    assertThat(load.code()).isEqualTo("LOAD");
    assertThat(check.kind()).isEqualTo(ErrorKind.INTERNAL);
    assertThat(check.code()).isEqualTo("AUTHORIZE");
    assertThat(load.message()).doesNotContain("hunter2");
    assertThat(check.message()).doesNotContain("hunter2");
    assertThat(runs).hasValue(0);
  }

  @Test
  void aConflictRunsTheWholeAttemptAgainSoTheRecordIsLoadedAndCheckedAgain() throws Exception {
    seed("t1", "bolt", "B-1");
    Interleave gate = new Interleave();
    List<String> trace = Collections.synchronizedList(new ArrayList<>());
    ConflictPolicy retry = ConflictPolicy.retry(3, Duration.ofMillis(10));

    Future<UseCaseResult<ThingEvent>> a =
        threads.submit(
            () -> useCases.run(loadedEdit(retry, trace, gate, false, false), ctx(acme), new Edit("t1", "washer", null), retry));
    gate.awaitLoaded();
    committed(
        useCases.run(edit(ConflictPolicy.fail(), Gate.NONE), ctx(acme), new Edit("t1", null, "B-2")));
    gate.release();

    committed(a.get(20, TimeUnit.SECONDS));
    assertThat(trace.stream().filter("load"::equals).count()).isEqualTo(2);
    assertThat(trace.stream().filter("authorize-loaded"::equals).count()).isEqualTo(2);
    assertThat(row("t1")).isEqualTo("3:washer:B-2");
  }

  // ---- client scoping ----------------------------------------------------------------------

  @Test
  void aPlanWithAnotherClientsAggregateFailsAndWritesNothing() {
    UseCase<CreateThing, ThingEvent> useCase =
        UseCase.named("create-crossing", CreateThing.class, ThingEvent.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (c, cmd) -> {
                  Thing mine = Thing.create(new ThingId("mine"), c.client(), "m", "m");
                  Thing theirs = Thing.create(new ThingId("theirs"), other, "t", "t");
                  return Plan.save(mine, repo, eventFor(c, THING_CREATED, mine))
                      .andSave(theirs, repo, eventFor(c, THING_CREATED, theirs));
                });

    UseCaseError error = error(useCases.run(useCase, ctx(acme), new CreateThing("x", "", "")));

    assertThat(error.kind()).isEqualTo(ErrorKind.INTERNAL);
    assertThat(error.code()).isEqualTo("CROSS_CLIENT_WRITE");
    assertThat(thingCount()).isZero();
    assertThat(sink.events).isEmpty();
    assertThat(sink.audits).isEmpty();
  }

  @Test
  void aCrossClientDeleteIsAlsoRefused() {
    seed("t1", "bolt", "B-1");
    // load as acme, then try to delete it while acting as another client
    Thing mine = repo_find("t1");
    UseCase<Remove, ThingEvent> useCase =
        UseCase.named("remove-foreign", Remove.class, ThingEvent.class)
            .authorize(Authorize.PUBLIC)
            .execute((c, cmd) -> Plan.delete(mine, repo, eventFor(c, THING_REMOVED, mine)));

    UseCaseError error = error(useCases.run(useCase, ctx(other), new Remove("t1")));

    assertThat(error.code()).isEqualTo("CROSS_CLIENT_WRITE");
    assertThat(row("t1")).isEqualTo("1:bolt:B-1");
  }

  @Test
  void findFiltersByClient() throws Exception {
    seed("t1", "bolt", "B-1");
    assertThat(repo.find(db, other, new ThingId("t1"))).isEmpty();
    assertThat(repo.find(db, acme, new ThingId("t1"))).isPresent();
  }

  Thing repo_find(String id) {
    try {
      return repo.find(db, acme, new ThingId(id)).orElseThrow();
    } catch (SQLException e) {
      throw new IllegalStateException(e);
    }
  }

  // ---- optimistic locking ------------------------------------------------------------------

  @Test
  void aStaleUpdateFailsUnderFailPolicy() throws Exception {
    seed("t1", "bolt", "B-1");
    Interleave gate = new Interleave();

    Future<UseCaseResult<ThingEvent>> a =
        threads.submit(
            () ->
                useCases.run(
                    edit(ConflictPolicy.fail(), gate), ctx(acme), new Edit("t1", "washer", null)));
    gate.awaitLoaded();
    committed(
        useCases.run(edit(ConflictPolicy.fail(), Gate.NONE), ctx(acme), new Edit("t1", null, "B-2")));
    gate.release();

    UseCaseError error = error(a.get(20, TimeUnit.SECONDS));
    assertThat(error.kind()).isEqualTo(ErrorKind.CONFLICT);
    assertThat(error.code()).isEqualTo("STALE_AGGREGATE");
    assertThat(row("t1")).isEqualTo("2:bolt:B-2");
    assertThat(sink.events).hasSize(1);
    assertThat(sleeps).isEmpty();
  }

  @Test
  void aStaleUpdateUnderRetryRunsAgainFromTheStartAndCommitsOnTopOfTheOtherChange()
      throws Exception {
    seed("t1", "bolt", "B-1");
    Interleave gate = new Interleave();
    ConflictPolicy retry = ConflictPolicy.retry(3, Duration.ofMillis(100));

    Future<UseCaseResult<ThingEvent>> a =
        threads.submit(
            () -> useCases.run(edit(retry, gate), ctx(acme), new Edit("t1", "washer", null), retry));
    gate.awaitLoaded();
    committed(
        useCases.run(edit(ConflictPolicy.fail(), Gate.NONE), ctx(acme), new Edit("t1", null, "B-2")));
    gate.release();

    committed(a.get(20, TimeUnit.SECONDS));
    assertThat(row("t1")).isEqualTo("3:washer:B-2");
    assertThat(runs).hasValue(3); // A twice, B once
    assertThat(sleeps).hasSize(1);
    assertThat(sleeps.getFirst()).isBetween(Duration.ofMillis(50), Duration.ofMillis(150));
    assertThat(sink.events).hasSize(2); // B's and A's second attempt: the failed attempt wrote none
  }

  @Test
  void aStaleDeleteFailsUnderFailPolicyAndLeavesTheRow() throws Exception {
    seed("t1", "bolt", "B-1");
    Interleave gate = new Interleave();

    Future<UseCaseResult<ThingEvent>> a =
        threads.submit(
            () ->
                useCases.run(remove(ConflictPolicy.fail(), gate), ctx(acme), new Remove("t1")));
    gate.awaitLoaded();
    committed(
        useCases.run(edit(ConflictPolicy.fail(), Gate.NONE), ctx(acme), new Edit("t1", "x", null)));
    gate.release();

    assertThat(error(a.get(20, TimeUnit.SECONDS)).code()).isEqualTo("STALE_AGGREGATE");
    assertThat(row("t1")).isEqualTo("2:x:B-1");
  }

  @Test
  void aStaleDeleteUnderRetryReloadsAndThenDeletes() throws Exception {
    seed("t1", "bolt", "B-1");
    Interleave gate = new Interleave();

    Future<UseCaseResult<ThingEvent>> a =
        threads.submit(
            () ->
                useCases.run(
                    remove(ConflictPolicy.retry(2, Duration.ZERO), gate),
                    ctx(acme),
                    new Remove("t1"),
                    ConflictPolicy.retry(2, Duration.ZERO)));
    gate.awaitLoaded();
    committed(
        useCases.run(edit(ConflictPolicy.fail(), Gate.NONE), ctx(acme), new Edit("t1", "x", null)));
    gate.release();

    committed(a.get(20, TimeUnit.SECONDS));
    assertThat(thingCount()).isZero();
  }

  @Test
  void aRetriedDeleteWhoseRowIsGoneIsRejectedNotFoundOnTheSecondAttempt() throws Exception {
    seed("t1", "bolt", "B-1");
    Interleave gate = new Interleave();

    Future<UseCaseResult<ThingEvent>> a =
        threads.submit(
            () ->
                useCases.run(
                    remove(ConflictPolicy.retry(2, Duration.ZERO), gate),
                    ctx(acme),
                    new Remove("t1"),
                    ConflictPolicy.retry(2, Duration.ZERO)));
    gate.awaitLoaded();
    committed(useCases.run(remove(ConflictPolicy.fail(), Gate.NONE), ctx(acme), new Remove("t1")));
    gate.release();

    assertThat(error(a.get(20, TimeUnit.SECONDS)).code()).isEqualTo("THING_NOT_FOUND");
  }

  @Test
  void exhaustedRetriesEndAsStaleAggregate() {
    seed("t1", "bolt", "B-1");
    // Every attempt is overtaken: after loading, a direct write bumps the version.
    Gate overtaken = () -> pg.execute("UPDATE thing SET version = version + 1 WHERE id = 't1'");

    UseCaseError error =
        error(
            useCases.run(
                edit(ConflictPolicy.retry(3, Duration.ofMillis(10)), overtaken),
                ctx(acme),
                new Edit("t1", "washer", null),
                ConflictPolicy.retry(3, Duration.ofMillis(10))));

    assertThat(error.kind()).isEqualTo(ErrorKind.CONFLICT);
    assertThat(error.code()).isEqualTo("STALE_AGGREGATE");
    assertThat(runs).hasValue(3);
    assertThat(sleeps).hasSize(2);
    assertThat(row("t1")).isEqualTo("4:bolt:B-1");
    assertThat(sink.events).isEmpty();
  }

  @ParameterizedTest
  @ValueSource(strings = {"40001", "40P01"})
  void serializationFailuresAndDeadlocksAreConflictsHandledByThePolicy(String sqlState) {
    seed("t1", "bolt", "B-1");
    AtomicInteger calls = new AtomicInteger();
    repo.beforeUpdate =
        thing -> {
          if (calls.incrementAndGet() == 1) {
            throw new SQLException("simulated", sqlState);
          }
        };

    UseCaseError failing =
        error(
            useCases.run(
                edit(ConflictPolicy.fail(), Gate.NONE), ctx(acme), new Edit("t1", "washer", null)));
    assertThat(failing.kind()).isEqualTo(ErrorKind.CONFLICT);
    assertThat(failing.code()).isEqualTo("STALE_AGGREGATE");
    assertThat(row("t1")).isEqualTo("1:bolt:B-1");

    calls.set(0);
    committed(
        useCases.run(
            edit(ConflictPolicy.retry(2, Duration.ZERO), Gate.NONE),
            ctx(acme),
            new Edit("t1", "washer", null),
            ConflictPolicy.retry(2, Duration.ZERO)));
    assertThat(calls).hasValue(2);
    assertThat(row("t1")).isEqualTo("2:washer:B-1");
  }

  @Test
  void aRealDeadlockIsRetriedAndBothUseCasesCommit() throws Exception {
    seed("x", "x", "X");
    seed("y", "y", "Y");
    CountDownLatch bothHoldTheirFirstRow = new CountDownLatch(2);
    repo.afterUpdate =
        thing -> {
          bothHoldTheirFirstRow.countDown();
          try {
            bothHoldTheirFirstRow.await(20, TimeUnit.SECONDS);
          } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
          }
        };
    ConflictPolicy retry = ConflictPolicy.retry(3, Duration.ZERO);
    UseCase<Edit, ThingEvent> xThenY = twoThings("x-then-y", "x", "y", retry);
    UseCase<Edit, ThingEvent> yThenX = twoThings("y-then-x", "y", "x", retry);

    Future<UseCaseResult<ThingEvent>> a =
        threads.submit(() -> useCases.run(xThenY, ctx(acme), new Edit("-", "n1", null), retry));
    Future<UseCaseResult<ThingEvent>> b =
        threads.submit(() -> useCases.run(yThenX, ctx(acme), new Edit("-", "n2", null), retry));

    committed(a.get(60, TimeUnit.SECONDS));
    committed(b.get(60, TimeUnit.SECONDS));
    // One of them was the deadlock victim and ran at least twice. If the victim reloads before
    // the survivor has committed, its first retry is a stale update and it runs a third time.
    assertThat(runs.get()).isBetween(3, 4);
    assertThat(pg.query("SELECT version FROM thing WHERE id = 'x'")).isEqualTo("3");
    assertThat(pg.query("SELECT version FROM thing WHERE id = 'y'")).isEqualTo("3");
  }

  UseCase<Edit, ThingEvent> twoThings(String name, String first, String second, ConflictPolicy p) {
    return UseCase.named(name, Edit.class, ThingEvent.class)
        .authorize(Authorize.PUBLIC)
        .execute(
            (c, cmd) -> {
              runs.incrementAndGet();
              Thing a = repo.find(db, c.client(), new ThingId(first)).orElseThrow();
              Thing b = repo.find(db, c.client(), new ThingId(second)).orElseThrow();
              Thing a2 = a.withName(cmd.name());
              Thing b2 = b.withName(cmd.name());
              return Plan.save(a2, repo, eventFor(c, THING_CHANGED, a2))
                  .andSave(b2, repo, eventFor(c, THING_CHANGED, b2));
            });
  }

  // ---- unique violations -------------------------------------------------------------------

  @Test
  void aUniqueViolationNamesTheConstraintAndIsNotRetried() {
    seed("t1", "bolt", "B-1");

    UseCaseError error =
        error(
            useCases.run(
                create(ConflictPolicy.retry(5, Duration.ZERO)),
                ctx(acme),
                new CreateThing("t2", "nut", "B-1"),
                ConflictPolicy.retry(5, Duration.ZERO)));

    assertThat(error.kind()).isEqualTo(ErrorKind.CONFLICT);
    assertThat(error.code()).isEqualTo("UNIQUE_VIOLATION");
    assertThat(error.details()).containsEntry("constraint", "thing_code_key");
    assertThat(error.message()).doesNotContain("B-1");
    assertThat(runs).hasValue(1);
    assertThat(sleeps).isEmpty();
    assertThat(thingCount()).isEqualTo(1);
  }

  // ---- rollback ----------------------------------------------------------------------------

  @Test
  void aFailureAfterTheFirstWriteRollsTheFirstWriteBack() {
    seed("t1", "bolt", "B-1");
    UseCase<CreateThing, ThingEvent> useCase =
        UseCase.named("create-then-clash", CreateThing.class, ThingEvent.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (c, cmd) -> {
                  Thing fine = Thing.create(new ThingId("fine"), c.client(), "f", "F");
                  Thing clash = Thing.create(new ThingId("clash"), c.client(), "c", "B-1");
                  return Plan.save(fine, repo, eventFor(c, THING_CREATED, fine))
                      .andSave(clash, repo, eventFor(c, THING_CREATED, clash));
                });

    UseCaseError error = error(useCases.run(useCase, ctx(acme), new CreateThing("-", "", "")));

    assertThat(error.code()).isEqualTo("UNIQUE_VIOLATION");
    assertThat(thingCount()).isEqualTo(1);
    assertThat(sink.events).isEmpty();
  }

  @Test
  void anEventWriteFailureRollsEverythingBackAndIsReportedAsOutbox() {
    sink.failEvents = new IllegalStateException("disk full at /var/secret");

    UseCaseError error =
        error(
            useCases.run(
                create(ConflictPolicy.fail()), ctx(acme), new CreateThing("t1", "bolt", "B-1")));

    assertThat(error.kind()).isEqualTo(ErrorKind.INTERNAL);
    assertThat(error.code()).isEqualTo("OUTBOX");
    assertThat(error.message()).doesNotContain("secret");
    assertThat(thingCount()).isZero();
  }

  @Test
  void anAuditWriteFailureRollsEverythingBackAndIsReportedAsAudit() {
    sink.failAudit = new IllegalStateException("nope");

    UseCaseError error =
        error(
            useCases.run(
                create(ConflictPolicy.fail()), ctx(acme), new CreateThing("t1", "bolt", "B-1")));

    assertThat(error.code()).isEqualTo("AUDIT");
    assertThat(thingCount()).isZero();
  }

  @Test
  void anAuditDataMethodThatThrowsFailsTheAuditStep() {
    record Boom(String id) implements AuditData {
      @Override
      public Map<String, Object> auditData() {
        throw new IllegalStateException("secret");
      }
    }
    UseCase<Boom, ThingEvent> boom =
        UseCase.named("boom", Boom.class, ThingEvent.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (cx, cmd) -> {
                  Thing t = Thing.create(new ThingId(cmd.id()), cx.client(), "n", "c");
                  return Plan.save(t, repo, eventFor(cx, THING_CREATED, t));
                });

    UseCaseError error = error(useCases.run(boom, ctx(acme), new Boom("t1")));

    assertThat(error.code()).isEqualTo("AUDIT");
    assertThat(thingCount()).isZero();
  }

  @Test
  void aRepositoryThatTouchesMoreThanOneRowIsABug() {
    seed("t1", "bolt", "B-1");
    repo.updateCount = thing -> 2;

    UseCaseError error =
        error(
            useCases.run(
                edit(ConflictPolicy.retry(3, Duration.ZERO), Gate.NONE),
                ctx(acme),
                new Edit("t1", "washer", null),
                ConflictPolicy.retry(3, Duration.ZERO)));

    assertThat(error.kind()).isEqualTo(ErrorKind.INTERNAL);
    assertThat(error.code()).isEqualTo("PERSIST");
    assertThat(runs).hasValue(1); // not retried
    assertThat(row("t1")).isEqualTo("1:bolt:B-1");
  }

  @Test
  void deletingAnAggregateThatWasNeverStoredIsABug() {
    UseCase<Remove, ThingEvent> useCase =
        UseCase.named("remove-new", Remove.class, ThingEvent.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (c, cmd) -> {
                  Thing t = Thing.create(new ThingId("n"), c.client(), "n", "n");
                  return Plan.delete(t, repo, eventFor(c, THING_REMOVED, t));
                });

    assertThat(error(useCases.run(useCase, ctx(acme), new Remove("n"))).code()).isEqualTo("PERSIST");
  }

  @Test
  void anInterruptedWaitBetweenAttemptsEndsTheRun() {
    seed("t1", "bolt", "B-1");
    UseCases interrupted =
        new UseCases(
            db,
            sink,
            clock,
            d -> {
              throw new InterruptedException();
            });
    Gate overtaken = () -> pg.execute("UPDATE thing SET version = version + 1 WHERE id = 't1'");

    UseCaseError error =
        error(
            interrupted.run(
                edit(ConflictPolicy.retry(3, Duration.ofMillis(10)), overtaken),
                ctx(acme),
                new Edit("t1", "washer", null),
                ConflictPolicy.retry(3, Duration.ofMillis(10))));

    assertThat(error.code()).isEqualTo("INTERRUPTED");
    assertThat(Thread.interrupted()).isTrue(); // the flag was restored; clear it for later tests
  }
}
