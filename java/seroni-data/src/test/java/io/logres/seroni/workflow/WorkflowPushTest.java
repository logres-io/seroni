package io.logres.seroni.workflow;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.App;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Retention;
import io.logres.seroni.push.Pushes;
import io.logres.seroni.usecase.Authorize;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.OutboxTesting;
import io.logres.seroni.usecase.OutboxTesting.OutboxPush;
import io.logres.seroni.usecase.OutboxWriter;
import io.logres.seroni.usecase.Plan;
import io.logres.seroni.usecase.UseCase;
import io.logres.seroni.usecase.UseCases;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * A workflow's progress is published as {@code PUSH} rows of the outbox, in the transaction of each
 * advance, to the topic {@code {application}:workflow:{id}}; a workflow with no pushes module
 * publishes nothing (push contract section 18: a service has no hub).
 */
class WorkflowPushTest {

  record In(String id) {}

  record Data(String id) {}

  record Out(String status) {}

  record Started(EventMetadata metadata, String ref) implements DomainEvent {}

  static PostgresFixture pg;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stop() {
    pg.close();
  }

  /** Runs one workflow to completion; returns its id and the PUSH rows. */
  private record Result(String runId, List<OutboxPush> pushes) {}

  private Result run(Path dir, boolean withPushes) throws Exception {
    Instant now = Instant.parse("2026-12-11T09:00:00Z");
    WorkflowKind<In, Data, Out> kind =
        WorkflowKind.builder("ping", In.class, Data.class, Out.class).initialState("go").build();
    return run(
        dir,
        withPushes,
        Map.of(),
        () -> now,
        kind,
        WorkflowSpec.define(kind, in -> new Data(in.id()))
            .txState(
                "go",
                ctx -> Transition.complete(new Out("DONE"), ctx.data()),
                StateOptions.builder().label("Go").terminal().build()),
        new In("p1"));
  }

  /** Runs one workflow to its end on {@code clock}, with {@code env} added to the settings. */
  private Result run(
      Path dir,
      boolean withPushes,
      Map<String, String> env,
      InstantSource clock,
      WorkflowKind<In, Data, Out> kind,
      WorkflowSpec<In, Data, Out> spec,
      In input)
      throws Exception {
    return run(dir, withPushes, env, clock, kind, spec, input, null);
  }

  /** Does something with the engine after the run has been driven as far as it goes. */
  interface After {
    void run(Workflows wf, Context cx, String runId) throws Exception;
  }

  private Result run(
      Path dir,
      boolean withPushes,
      Map<String, String> env,
      InstantSource clock,
      WorkflowKind<In, Data, Out> kind,
      WorkflowSpec<In, Data, Out> spec,
      In input,
      After after)
      throws Exception {
    pg.reset();
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          default: main
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()));
    Map<String, String> settings = new java.util.HashMap<>(Map.of(
        "APP_ENV", "test",
        "WORKFLOW_REPAIR_INTERVAL", "0s",
        "PUSH_TICKET_KEY", "test-2026-a:5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc"));
    settings.putAll(env);
    App app =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .instantSource(clock)
                .environment(settings)
                .shutdownHook(false)
                .build());
    Databases.declare(app);
    UseCases.declare(app);
    Partitions.declare(app);
    Pushes.declare(app);
    Workflows.Declared wfDecl = Workflows.declare(app);

    record Services(Database db, Workflows wf, UseCases uc, Events events) {}
    try (Running<Services> running =
        app.start(
            boot -> {
              Databases dbs = Databases.build(boot);
              Database db = dbs.defaultInstance();
              Partitions.Builder pb = Partitions.builder(boot, dbs);
              for (var tbl : Workflows.tables(Retention.dropAfter(Duration.ofDays(90)))) {
                pb.table(tbl);
              }
              Pushes pushes =
                  Pushes.builder(boot, db)
                      .application(new ApplicationCode("orders"))
                      .topic("orders:workflow:{id}", "orders:workflow:view")
                      .build();
              Workflows.Builder wb = Workflows.builder(boot, wfDecl, db, pb.build()).outbox(OutboxWriter.create(boot));
              if (withPushes) {
                wb.pushes(pushes);
              }
              Workflows wf = wb.build();
              wf.register(spec);
              wf.deliverTo("orders", URI.create("https://orders.example.com/fc/dispatch/workflows"));
              return new Services(db, wf, UseCases.build(boot, db), Events.create(boot));
            })) {
      Services s = running.services();
      Context cx = Context.of(new ClientId("acme")).withPrincipal(new PrincipalId("usr_ann"));
      AtomicReference<String> id = new AtomicReference<>();
      UseCase<In, Started> start =
          UseCase.named("start-ping", In.class, Started.class)
              .authorize(Authorize.PUBLIC)
              .execute(
                  (c, cmd) -> {
                    WorkflowOptions.Started started = s.wf().start(c, kind, cmd, WorkflowOptions.StartOptions.create().unique(cmd.id()));
                    id.set(started.id());
                    EventMetadata meta = s.events().metadata(c, new EventType("orders", "pings", "ping", "started"), started::id);
                    return Plan.emit(new Started(meta, started.id())).andStep(started.step());
                  });
      var _ = s.uc().run(start, cx, input);
      WorkflowTestPlatform.of(s.wf(), clock).run();
      if (after != null) {
        after.run(s.wf(), cx, id.get());
      }
      return new Result(id.get(), OutboxTesting.pushes(s.db()));
    }
  }

  @Test
  void eachAdvanceIsAPushRowInTheAdvancesTransactionToTheRunsTopic(@TempDir Path dir) throws Exception {
    Result r = run(dir, true);
    assertThat(r.pushes()).isNotEmpty();
    assertThat(r.pushes()).allSatisfy(p -> {
      assertThat(p.topic()).isEqualTo("orders:workflow:" + r.runId());
      assertThat(p.clientId()).isEqualTo("acme");
      assertThat(p.data().path("id").asString()).isEqualTo(r.runId());
      assertThat(p.data().path("workflow").asString()).isEqualTo("ping");
    });
    assertThat(r.pushes().getLast().data().path("state").asString()).isEqualTo("COMPLETED");
  }

  @Test
  void withNoPushesModuleNoRowIsWritten(@TempDir Path dir) throws Exception {
    assertThat(run(dir, false).pushes()).isEmpty();
  }

  // ---- the contract's push: data, throttle, always ------------------------------------------

  private static final Instant T0 = Instant.parse("2026-12-11T09:00:00Z");
  private static final String SECRET = "SECRET-TEXT-4711";

  /** A run of four states: go, b, c, d (terminal, in stage "Done"); each handler moves the clock first. */
  private Result chain(Path dir, Map<String, String> env, Duration[] steps, String[] errorOnD) throws Exception {
    AtomicReference<Instant> clock = new AtomicReference<>(T0);
    WorkflowKind<In, Data, Out> kind =
        WorkflowKind.builder("ping", In.class, Data.class, Out.class).initialState("go").build();
    WorkflowSpec<In, Data, Out> spec =
        WorkflowSpec.define(kind, in -> new Data(in.id()))
            .txState(
                "go",
                ctx -> {
                  clock.updateAndGet(t -> t.plus(steps[0]));
                  return Transition.goTo("b", ctx.data());
                },
                StateOptions.builder().label("Go").transitionsTo("b").build())
            .txState(
                "b",
                ctx -> {
                  clock.updateAndGet(t -> t.plus(steps[1]));
                  return Transition.goTo("c", ctx.data());
                },
                StateOptions.builder().label("B").transitionsTo("c").build())
            .txState(
                "c",
                ctx -> {
                  clock.updateAndGet(t -> t.plus(steps[2]));
                  return Transition.goTo("d", ctx.data());
                },
                StateOptions.builder().label("C").transitionsTo("d").build())
            .txState(
                "d",
                ctx ->
                    errorOnD == null
                        ? Transition.complete(new Out(SECRET), ctx.data())
                        : Transition.fail("BOOM", errorOnD[0], ctx.data()),
                StateOptions.builder().label("D").stage("Done").terminal().build());
    return run(dir, true, env, clock::get, kind, spec, new In(SECRET));
  }

  /** The data as the push stores it (members sorted by name, as in Go's {@code pushrow.Encode}). */
  private static String data(String id, String state, String current, String stage, int transitions) {
    return "{\"currentState\":\"" + current + "\",\"id\":\"" + id + "\""
        + (stage == null ? "" : ",\"stage\":\"" + stage + "\"")
        + ",\"state\":\"" + state + "\",\"transitions\":" + transitions + ",\"workflow\":\"ping\"}";
  }

  private static final Duration[] SPREAD = {Duration.ofMillis(100), Duration.ofMillis(400), Duration.ofSeconds(2)};

  @Test
  void anAdvancingRunsPushCarriesStateCurrentStateStageAndTransitionsInThatOrder(@TempDir Path dir) throws Exception {
    Result r = chain(dir, Map.of(), SPREAD, null);
    // The start push (QUEUED to RUNNING) is always pushed. go -> b (100 ms in) and b -> c (500 ms in)
    // are inside the 1 s interval of that push and are skipped (the shared ledger vector fixes
    // this: the first transition of a run is throttled like the rest); c -> d (2.5 s in) is pushed;
    // the terminal state is always pushed.
    assertThat(r.pushes()).extracting(p -> p.data().toString()).containsExactly(
        data(r.runId(), "RUNNING", "go", null, 0),
        data(r.runId(), "RUNNING", "d", "Done", 3),
        data(r.runId(), "COMPLETED", "d", "Done", 4));
  }

  @Test
  void twoThrottledTransitionsInsideTheIntervalWriteOnePushAndOneAfterItWritesAnother(@TempDir Path dir) throws Exception {
    Result inside = chain(dir, Map.of(), new Duration[] {Duration.ofMillis(100), Duration.ofMillis(100), Duration.ofMillis(100)}, null);
    assertThat(inside.pushes()).extracting(p -> p.data().path("currentState").asString() + ":" + p.data().path("state").asString())
        .as("start, then terminal; the three goto transitions are inside the interval of the start push")
        .containsExactly("go:RUNNING", "d:COMPLETED");
    Result after = chain(dir, Map.of(), new Duration[] {Duration.ofMillis(100), Duration.ofMillis(100), Duration.ofSeconds(1)}, null);
    assertThat(after.pushes()).extracting(p -> p.data().path("currentState").asString() + ":" + p.data().path("state").asString())
        .as("the third transition lands more than a second after the push of the first")
        .containsExactly("go:RUNNING", "d:RUNNING", "d:COMPLETED");
  }

  @Test
  void aZeroIntervalPushesEveryTransition(@TempDir Path dir) throws Exception {
    Result r = chain(dir, Map.of("WORKFLOW_PROGRESS_INTERVAL", "0s"), new Duration[] {Duration.ZERO, Duration.ZERO, Duration.ZERO}, null);
    assertThat(r.pushes()).hasSize(5);
  }

  @Test
  void theTerminalTransitionIsPushedEvenWhenItIsInsideTheInterval(@TempDir Path dir) throws Exception {
    Result r = chain(dir, Map.of("WORKFLOW_PROGRESS_INTERVAL", "1m"), new Duration[] {Duration.ZERO, Duration.ZERO, Duration.ZERO}, null);
    assertThat(r.pushes()).extracting(p -> p.data().path("state").asString()).containsExactly("RUNNING", "COMPLETED");
  }

  @Test
  void everyPublishedPushSetsProgressPushedAtFromTheApplicationClock(@TempDir Path dir) throws Exception {
    Result r = chain(dir, Map.of(), SPREAD, null);
    try (var conn = java.sql.DriverManager.getConnection(pg.jdbcUrl(), pg.username(), pg.password());
        var ps = conn.prepareStatement("SELECT progress_pushed_at FROM fw_workflow_runs WHERE id = ?")) {
      ps.setString(1, r.runId());
      try (var rs = ps.executeQuery()) {
        assertThat(rs.next()).isTrue();
        assertThat(rs.getTimestamp(1).toInstant()).isEqualTo(T0.plus(Duration.ofMillis(2500)));
      }
    }
  }

  @Test
  void noPushesHandleMeansNoRowAndNoProgressPushedAt(@TempDir Path dir) throws Exception {
    assertThat(run(dir, false).pushes()).isEmpty();
    try (var conn = java.sql.DriverManager.getConnection(pg.jdbcUrl(), pg.username(), pg.password());
        var ps = conn.prepareStatement("SELECT count(*) FROM fw_workflow_runs WHERE progress_pushed_at IS NOT NULL");
        var rs = ps.executeQuery()) {
      rs.next();
      assertThat(rs.getInt(1)).isZero();
    }
  }

  @Test
  void theInputDataOutputAndErrorTextNeverAppearInAPush(@TempDir Path dir) throws Exception {
    Result ok = chain(dir, Map.of(), SPREAD, null);
    assertThat(ok.pushes()).isNotEmpty().allSatisfy(p -> assertThat(p.payloadText()).doesNotContain(SECRET));
    Result failed = chain(dir, Map.of(), SPREAD, new String[] {SECRET});
    assertThat(failed.pushes().getLast().data().path("state").asString()).isEqualTo("FAILED");
    assertThat(failed.pushes()).allSatisfy(p -> assertThat(p.payloadText()).doesNotContain(SECRET));
  }

  @Test
  void aProgressIntervalOutsideZeroToOneMinuteIsRefusedAtStartUp(@TempDir Path dir) {
    assertThatThrownBy(() -> chain(dir, Map.of("WORKFLOW_PROGRESS_INTERVAL", "2m"), SPREAD, null))
        .isInstanceOf(io.logres.seroni.core.StartupException.class)
        .hasMessageContaining("workflow.progress-interval");
  }

  @Test
  void aSleepIsPushedEvenInsideTheProgressInterval(@TempDir Path dir) throws Exception {
    AtomicReference<Instant> clock = new AtomicReference<>(T0);
    WorkflowKind<In, Data, Out> kind =
        WorkflowKind.builder("ping", In.class, Data.class, Out.class).initialState("go").build();
    WorkflowSpec<In, Data, Out> spec =
        WorkflowSpec.define(kind, in -> new Data(in.id()))
            .txState(
                "go",
                ctx -> {
                  clock.updateAndGet(t -> t.plus(Duration.ofMillis(100)));
                  return Transition.goTo("b", ctx.data());
                },
                StateOptions.builder().label("Go").transitionsTo("b").build())
            .txState(
                "b",
                ctx -> {
                  clock.updateAndGet(t -> t.plus(Duration.ofMillis(100)));
                  return Transition.sleep(Duration.ofHours(1), "c", ctx.data());
                },
                StateOptions.builder().label("B").transitionsTo("c").build())
            .txState("c", ctx -> Transition.complete(new Out("DONE"), ctx.data()), StateOptions.builder().label("C").terminal().build());
    Result r = run(dir, true, Map.of(), clock::get, kind, spec, new In("p1"));
    // go -> b is inside the interval of the start push and is skipped; b -> c, a sleep 100 ms later,
    // is inside it too and is pushed all the same.
    assertThat(r.pushes()).extracting(p -> p.data().toString()).containsExactly(
        data(r.runId(), "RUNNING", "go", null, 0),
        data(r.runId(), "SLEEPING", "c", null, 2));
  }

  @Test
  void aRunThatMovesToAStateWithNoStageHasNoStageStoredAndNoStageInThePush(@TempDir Path dir) throws Exception {
    WorkflowKind<In, Data, Out> kind =
        WorkflowKind.builder("ping", In.class, Data.class, Out.class)
            .initialState("go")
            .stages(new Stage("one", "One"))
            .build();
    WorkflowSpec<In, Data, Out> spec =
        WorkflowSpec.define(kind, in -> new Data(in.id()))
            .txState("go", ctx -> Transition.goTo("b", ctx.data()), StateOptions.builder().label("Go").stage("one").transitionsTo("b").build())
            .txState("b", ctx -> Transition.complete(new Out("DONE"), ctx.data()), StateOptions.builder().label("B").terminal().build());
    Result r = run(dir, true, Map.of("WORKFLOW_PROGRESS_INTERVAL", "0s"), () -> T0, kind, spec, new In("p1"));
    assertThat(r.pushes()).extracting(p -> p.data().toString()).containsExactly(
        data(r.runId(), "RUNNING", "go", "one", 0),
        data(r.runId(), "RUNNING", "b", null, 1),
        data(r.runId(), "COMPLETED", "b", null, 2));
    try (var conn = java.sql.DriverManager.getConnection(pg.jdbcUrl(), pg.username(), pg.password());
        var ps = conn.prepareStatement("SELECT stage FROM fw_workflow_runs WHERE id = ?")) {
      ps.setString(1, r.runId());
      try (var rs = ps.executeQuery()) {
        assertThat(rs.next()).isTrue();
        assertThat(rs.getString(1)).isNull();
      }
    }
  }

  @Test
  void aCancelledRunsTerminalPushCountsTheCancelRow(@TempDir Path dir) throws Exception {
    WorkflowKind<In, Data, Out> kind =
        WorkflowKind.builder("ping", In.class, Data.class, Out.class).initialState("w").build();
    Token<String> sig = Token.of("sig", String.class);
    WorkflowSpec<In, Data, Out> spec =
        WorkflowSpec.define(kind, in -> new Data(in.id()))
            .waitState(
                "w",
                (meta, data) ->
                    WaitSpec.<Data>create().onSignal(sig.forKey(meta.id()), (sc, payload) -> Transition.complete(new Out("DONE"), sc.data()), WaitMeta.forRole("r", "L")),
                StateOptions.builder().label("W").terminal().build());
    Result r = run(dir, true, Map.of("WORKFLOW_PROGRESS_INTERVAL", "0s"), () -> T0, kind, spec, new In("p1"), (wf, cx, id) -> {
          wf.cancelDirect(cx, id, "stop");
          WorkflowTestPlatform.of(wf, () -> T0).run();
        });
    // start (0), parked in the wait (1: the wait entry is a transition), cancelled (2) at the next turn
    assertThat(r.pushes()).extracting(p -> p.data().toString()).containsExactly(
        data(r.runId(), "RUNNING", "w", null, 0),
        data(r.runId(), "WAITING", "w", null, 1),
        data(r.runId(), "CANCELLED", "w", null, 2));
  }
}
