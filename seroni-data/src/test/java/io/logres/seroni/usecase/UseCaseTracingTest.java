package io.logres.seroni.usecase;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.KeepReason;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Origin;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.SpanData;
import io.logres.seroni.trace.Status;
import io.logres.seroni.trace.Trace;
import io.logres.seroni.trace.TraceHeaders;
import io.logres.seroni.trace.TraceRig;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.Statement;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.slf4j.MDC;
import org.slf4j.TestMdc;

/**
 * A use-case run is one span beneath the active span, and the outbox rows it writes carry its
 * trace context beside the payload (tracing contract, sections 5 and 6): the port of
 * {@code go/usecase/tracing_test.go}.
 */
class UseCaseTracingTest {

  static final EventType CREATED = new EventType("things", "stock", "thing", "created");
  static final EventType CHANGED = new EventType("things", "stock", "thing", "changed");
  static final Instant NOW = Instant.parse("2026-10-08T10:15:30.123Z");

  record Cmd(String id, String name) {}

  /** What failed underneath an internal failure; its text names what a span must not carry. */
  static final class RatesDownException extends RuntimeException {
    private static final long serialVersionUID = 1L;

    RatesDownException(String host) {
      super("dial " + host + ": connection refused");
    }
  }

  static PostgresFixture pg;

  @TempDir Path dir;

  final ClientId acme = new ClientId("acme");
  final InstantSource clock = () -> NOW;
  final ThingRepository repo = new ThingRepository();
  final Context cx = Context.of(acme).withPrincipal(new PrincipalId("usr_1"));

  record Services(Database db, OutboxWriter outbox) {}

  Running<Services> app;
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
    OutboxWriter.declare(fw);
    app =
        fw.start(
            b -> new Services(Databases.build(b).defaultInstance(), OutboxWriter.create(b)));
    db = app.services().db();
    pg.execute(ThingRepository.DDL);
    useCases = new UseCases(db, app.services().outbox(), clock, d -> {});
    events = new Events(clock, app.ids());
  }

  @AfterEach
  void stop() {
    app.close();
  }

  UseCase<Cmd, ThingEvent> define(ConflictPolicy policy, Execute<Cmd, ThingEvent> execute) {
    return UseCase.named("test-thing", Cmd.class, ThingEvent.class)
        .authorize(Authorize.PUBLIC)
        .conflict(policy)
        .execute(execute);
  }

  UseCase<Cmd, ThingEvent> create() {
    return define(
        ConflictPolicy.fail(),
        (c, cmd) -> {
          Thing t = Thing.create(new ThingId(cmd.id()), c.client(), cmd.name(), "C-" + cmd.id());
          return Plan.save(t, repo, new ThingEvent(events.metadata(c, CREATED, t.id()), cmd.id(), t.name(), t.code()));
        });
  }

  /** Runs the body inside a root span of a tracer that keeps every trace, and ends the root. */
  static TraceRig tracedRun(Runnable body) {
    TraceRig rig = TraceRig.keepingAll();
    Span root = rig.tracer().root(Kind.SERVER, "POST /things", Origin.none());
    root.run(body::run);
    root.end();
    return rig;
  }

  @Test
  void aCommittedRunIsOneInternalSpan() {
    TraceRig rig =
        tracedRun(() -> assertThat(useCases.run(create(), cx, new Cmd("t1", "v1"))).isInstanceOf(UseCaseResult.Committed.class));
    SpanData s = rig.named("usecase test-thing");
    SpanData root = rig.named("POST /things");
    assertThat(s.kind()).isEqualTo(Kind.INTERNAL);
    assertThat(s.status()).isEqualTo(Status.UNSET);
    assertThat(s.parent()).isEqualTo(root.spanId());
    assertThat(s.traceId()).isEqualTo(root.traceId());
    assertThat(TraceRig.str(s, "fw.usecase.outcome")).isEqualTo("committed");
    assertThat(rig.reasons()).containsExactly(KeepReason.SHARE);
  }

  @Test
  void theRunsStatementsHangBeneathTheUseCasesSpanAndCarryNoValue() {
    Cmd command = new Cmd("thing-7f3a", "hunter2-bound-name");
    TraceRig rig =
        tracedRun(() -> assertThat(useCases.run(create(), cx, command)).isInstanceOf(UseCaseResult.Committed.class));
    SpanData run = rig.named("usecase test-thing");
    List<SpanData> statements = rig.spans().stream().filter(s -> s.name().startsWith("db ")).toList();

    // the aggregate's insert, the outbox rows as one batch, and the commit: all of the run's
    // transaction, each a CLIENT span beneath the run's span and none beneath the request's
    assertThat(statements.stream().map(SpanData::name)).contains("db INSERT").endsWith("db COMMIT");
    assertThat(statements)
        .allSatisfy(
            s -> {
              assertThat(s.parent()).as(s.name()).isEqualTo(run.spanId());
              assertThat(s.traceId()).isEqualTo(run.traceId());
              assertThat(s.kind()).isEqualTo(Kind.CLIENT);
              assertThat(s.status()).isEqualTo(Status.UNSET);
              assertThat(TraceRig.str(s, "fw.db.instance")).isEqualTo("main");
              assertThat(TraceRig.str(s, Attr.QUERY_TEXT)).isNotBlank();
            });
    SpanData outbox =
        statements.stream()
            .filter(s -> String.valueOf(TraceRig.str(s, Attr.QUERY_TEXT)).contains("outbox_messages"))
            .findFirst()
            .orElseThrow();
    assertThat(TraceRig.integer(outbox, "db.operation.batch.size")).as("the outbox rows are one batch").isPositive();

    // what was bound (the aggregate's id and name, the event's payload) is on no span
    for (SpanData s : rig.spans()) {
      for (Attr a : s.attrs()) {
        assertThat(String.valueOf(a)).as(s.name() + " " + a.key()).doesNotContain("thing-7f3a").doesNotContain("hunter2");
      }
      assertThat(s.message()).doesNotContain("thing-7f3a").doesNotContain("hunter2");
    }
  }

  @Test
  void anExpectedOutcomeIsAnAttributeAndNotAnError() {
    UseCase<Cmd, ThingEvent> refused =
        define(ConflictPolicy.fail(), (c, cmd) -> Decision.reject(UseCaseError.notFound("THING_NOT_FOUND", "There is no such thing.")));
    TraceRig rig = tracedRun(() -> {
      var _ = useCases.run(refused, cx, new Cmd("t1", "v1"));
    });
    SpanData s = rig.named("usecase test-thing");
    assertThat(s.status()).isEqualTo(Status.UNSET);
    assertThat(TraceRig.str(s, "fw.usecase.outcome")).isEqualTo("not_found");
    assertThat(TraceRig.str(s, "fw.usecase.code")).isEqualTo("THING_NOT_FOUND");

    UseCase<Cmd, ThingEvent> unchanged = define(ConflictPolicy.fail(), (c, cmd) -> Decision.noChange());
    rig = tracedRun(() -> assertThat(useCases.run(unchanged, cx, new Cmd("t1", "v1"))).isInstanceOf(UseCaseResult.Unchanged.class));
    s = rig.named("usecase test-thing");
    assertThat(s.status()).isEqualTo(Status.UNSET);
    assertThat(TraceRig.str(s, "fw.usecase.outcome")).isEqualTo("no_change");
  }

  @Test
  void anInternalFailureIsAnErrorThatKeepsThePartAndHidesItsCause() {
    List<String> traceOfTheRun = new ArrayList<>();
    UseCase<Cmd, ThingEvent> failing =
        define(
            ConflictPolicy.fail(),
            (c, cmd) -> {
              traceOfTheRun.add(String.valueOf(MDC.get("trace_id")));
              throw new RatesDownException("rates.internal");
            });
    TraceRig rig = TraceRig.create();
    Span root = rig.tracer().root(Kind.SERVER, "POST /things", Origin.none());
    root.run(
        () -> {
          UseCaseError error = RunnerTest.error(useCases.run(failing, cx, new Cmd("t1", "v1")));
          assertThat(error.kind()).isEqualTo(ErrorKind.INTERNAL);
          assertThat(error.code()).isEqualTo("EXECUTE");
        });
    root.end();
    SpanData s = rig.named("usecase test-thing");
    assertThat(rig.reasons()).containsExactly(KeepReason.ERROR);
    assertThat(s.status()).isEqualTo(Status.ERROR);
    assertThat(TraceRig.str(s, "fw.usecase.outcome")).isEqualTo("internal");
    assertThat(TraceRig.str(s, "fw.usecase.code")).isEqualTo("EXECUTE");
    assertThat(TraceRig.str(s, Attr.ERROR_TYPE))
        .as("the class of what failed underneath")
        .isEqualTo(RatesDownException.class.getName());
    assertThat(s.message()).as("the error's own text, never the cause's").startsWith("INTERNAL EXECUTE").doesNotContain("rates.internal");
    // the runner's lines are logged while the run's span is bound, so they name its trace
    assertThat(traceOfTheRun).containsExactly(s.traceId().toString());
  }

  @Test
  void aConflictRetryIsAnEventOnTheOneSpan() {
    assertThat(useCases.run(create(), cx, new Cmd("t1", "v1"))).isInstanceOf(UseCaseResult.Committed.class);
    AtomicInteger attempts = new AtomicInteger();
    UseCase<Cmd, ThingEvent> rename =
        define(
            ConflictPolicy.retry(3, Duration.ofMillis(1)),
            (c, cmd) -> {
              Optional<Thing> found = repo.find(db, c.client(), new ThingId(cmd.id()));
              Thing loaded = found.orElseThrow();
              if (attempts.incrementAndGet() <= 2) { // someone else commits between the load and the write, twice
                pg.execute("UPDATE thing SET version = version + 1 WHERE id = 't1'");
              }
              Thing changed = loaded.withName(cmd.name());
              return Plan.save(changed, repo, new ThingEvent(events.metadata(c, CHANGED, changed.id()), cmd.id(), changed.name(), changed.code()));
            });
    TraceRig rig =
        tracedRun(() -> assertThat(useCases.run(rename, cx, new Cmd("t1", "v2"))).isInstanceOf(UseCaseResult.Committed.class));
    assertThat(rig.spans().stream().filter(s -> s.name().equals("usecase test-thing"))).hasSize(1);
    SpanData s = rig.named("usecase test-thing");
    assertThat(s.events()).hasSize(2);
    assertThat(s.events().get(0).name()).isEqualTo("retry");
    assertThat(s.events().get(1).attrs()).containsExactly(Attr.integer("attempt", 2));
    assertThat(TraceRig.str(s, "fw.usecase.outcome")).isEqualTo("committed");
  }

  @Test
  void aRunWithoutATraceIsUnchanged() {
    List<String> seen = new ArrayList<>();
    UseCase<Cmd, ThingEvent> looks =
        define(
            ConflictPolicy.fail(),
            (c, cmd) -> {
              seen.add(MDC.get("trace_id") + " " + Trace.context().isPresent());
              return Decision.noChange();
            });
    assertThat(useCases.run(looks, cx, new Cmd("t1", "v1"))).isInstanceOf(UseCaseResult.Unchanged.class);
    assertThat(seen).containsExactly("null false");
  }

  @Test
  void outboxRowsCarryTheUseCasesTraceContextBesideThePayload() throws Exception {
    TraceRig rig =
        tracedRun(() -> assertThat(useCases.run(create(), cx, new Cmd("t1", "v1"))).isInstanceOf(UseCaseResult.Committed.class));
    SpanData s = rig.named("usecase test-thing");
    int seen = 0;
    try (Connection c = DriverManager.getConnection(pg.jdbcUrl(), pg.username(), pg.password());
        Statement st = c.createStatement();
        ResultSet rs =
            st.executeQuery("SELECT type, payload, headers->>'traceparent', headers->>'tracestate' FROM outbox_messages")) {
      while (rs.next()) {
        seen++;
        String type = rs.getString(1);
        assertThat(rs.getString(3)).as(type + " row: the use-case span").isEqualTo("00-" + s.traceId() + "-" + s.spanId() + "-01");
        String state = rs.getString(4);
        assertThat(state).as(type + " row: tracestate").isNotNull();
        assertThat(TraceHeaders.writtenAt(state)).as("when the row was written").contains(NOW.truncatedTo(ChronoUnit.SECONDS));
        // the payload is the batch item: an endpoint may refuse an item with a key it does not know
        assertThat(rs.getString(2)).doesNotContain("traceparent").doesNotContain("tracestate");
      }
    }
    assertThat(seen).as("the rows of one run").isPositive();

    // outside a trace the column stays NULL, as before
    assertThat(useCases.run(create(), cx, new Cmd("t2", "v2"))).isInstanceOf(UseCaseResult.Committed.class);
    try (Connection c = DriverManager.getConnection(pg.jdbcUrl(), pg.username(), pg.password());
        Statement st = c.createStatement();
        ResultSet rs = st.executeQuery("SELECT count(*) FROM outbox_messages WHERE headers IS NULL")) {
      rs.next();
      assertThat(rs.getInt(1)).isEqualTo(seen);
    }
  }
}
