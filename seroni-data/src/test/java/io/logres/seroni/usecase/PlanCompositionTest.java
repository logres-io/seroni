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
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.PreparedStatement;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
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

/**
 * Tests for {@link Plan#andPlan}, {@link Plan#andDecision}, {@link UseCases#plan}, and {@link
 * UseCases#planAuthorized}.
 */
class PlanCompositionTest {

  private static final EventType FIRST_CREATED = new EventType("test", "compose", "first", "created");
  private static final EventType SECOND_CREATED = new EventType("test", "compose", "second", "created");
  private static final Instant NOW = Instant.parse("2026-04-06T12:00:00Z");

  private static final String LOG_DDL =
      """
      CREATE TABLE thing_log (
          seq        serial PRIMARY KEY,
          thing_id   text NOT NULL,
          note       text NOT NULL,
          things_now integer NOT NULL
      )
      """;

  record ItemCmd(String id, String name) {}

  record PairCmd(String firstId, String firstName, String secondId, String secondName) {}

  record LogRow(String thingId, String note) {}

  record Services(Database db, UseCases useCases, Events events) {}

  static PostgresFixture pg;

  @TempDir Path dir;

  private final ClientId acme = new ClientId("acme");
  private final InstantSource clock = () -> NOW;
  private final ThingRepository repo = new ThingRepository();

  private Running<Services> app;
  private Database db;
  private UseCases useCases;
  private Events events;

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
            "compose-test",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(Map.of())
                .instantSource(clock)
                .build());
    Databases.declare(fw);
    UseCases.declare(fw);
    app =
        fw.start(
            b -> {
              Database d = Databases.build(b).defaultInstance();
              return new Services(d, UseCases.build(b, d), Events.create(b));
            });
    db = app.services().db();
    pg.execute(ThingRepository.DDL);
    pg.execute(LOG_DDL);
    useCases = app.services().useCases();
    events = app.services().events();
  }

  @AfterEach
  void stop() {
    app.close();
  }

  private Context ctx() {
    return Context.of(acme).withPrincipal(new PrincipalId("usr_1"));
  }

  private static final Appender<LogRow> LOG_APPENDER =
      (tx, row) -> {
        try (PreparedStatement ps =
            tx.connection()
                .prepareStatement(
                    "INSERT INTO thing_log (thing_id, note, things_now) SELECT ?, ?, count(*) FROM thing")) {
          ps.setString(1, row.thingId());
          ps.setString(2, row.note());
          ps.executeUpdate();
        }
      };

  @Test
  void compositeCommandPlansAndMergesTwoUseCasesAtomicallyWithAppendOrdering() throws Exception {
    UseCase<ItemCmd, ThingEvent> createFirst =
        UseCase.named("create-first", ItemCmd.class, ThingEvent.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (cx, cmd) -> {
                  Thing t = Thing.create(new ThingId(cmd.id()), cx.client(), cmd.name(), "C-" + cmd.id());
                  return Plan.save(t, repo, new ThingEvent(events.metadata(cx, FIRST_CREATED, t.id()), t.id().value(), t.name(), t.code()))
                      .andAppend(new LogRow(t.id().value(), "after-first"), LOG_APPENDER);
                });

    // Requires a standalone permission the caller does NOT have, verifying outer command owns
    // coarse authorization when calling useCases.plan(...)
    UseCase<ItemCmd, ThingEvent> createSecond =
        UseCase.named("create-second", ItemCmd.class, ThingEvent.class)
            .validate(
                (cx, cmd) ->
                    cmd.name().isBlank()
                        ? Optional.of(UseCaseError.validation("NAME_REQUIRED", "name required"))
                        : Optional.empty())
            .authorize(
                (cx, cmd) ->
                    cx.hasPermission("test:second:write")
                        ? Optional.empty()
                        : Optional.of(UseCaseError.authorization("PERMISSION_REQUIRED", "need permission")))
            .execute(
                (cx, cmd) -> {
                  if (cmd.name().equals("skip")) {
                    return Decision.noChange("skipped");
                  }
                  Thing t = Thing.create(new ThingId(cmd.id()), cx.client(), cmd.name(), "C-" + cmd.id());
                  return Plan.save(t, repo, new ThingEvent(events.metadata(cx, SECOND_CREATED, t.id()), t.id().value(), t.name(), t.code()))
                      .andAppend(new LogRow(t.id().value(), "after-second"), LOG_APPENDER);
                });

    UseCase<PairCmd, ThingEvent> createPair =
        UseCase.named("create-pair", PairCmd.class, ThingEvent.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (cx, cmd) -> {
                  Decision<ThingEvent> d1 = useCases.plan(createFirst, cx, new ItemCmd(cmd.firstId(), cmd.firstName()));
                  if (!(d1 instanceof Plan<ThingEvent> p1)) {
                    return d1;
                  }
                  // Enrich step 2's name from step 1's planned event before any transaction opens
                  String secondName = cmd.secondName().equals("from-first") ? p1.result().name() + "-child" : cmd.secondName();
                  Decision<ThingEvent> d2 = useCases.plan(createSecond, cx, new ItemCmd(cmd.secondId(), secondName));
                  if (d2 instanceof Rejected<ThingEvent> r) {
                    return Decision.reject(r.error());
                  }
                  return p1.andDecision(d2);
                });

    UseCaseResult<ThingEvent> res = useCases.run(createPair, ctx(), new PairCmd("t1", "alpha", "t2", "from-first"));
    assertThat(res).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(((UseCaseResult.Committed<ThingEvent>) res).event().thingId()).isEqualTo("t1");

    // Both rows persisted, both appends ran right after their own aggregate step (1 then 2)
    assertThat(pg.query("SELECT name FROM thing WHERE id = 't1'")).isEqualTo("alpha");
    assertThat(pg.query("SELECT name FROM thing WHERE id = 't2'")).isEqualTo("alpha-child");
    assertThat(pg.query("SELECT string_agg(note || ':' || things_now, ',' ORDER BY seq) FROM thing_log"))
        .isEqualTo("after-first:1,after-second:2");

    // Both events emitted, and ONE audit row for the outer command
    OutboxTesting.assertEmitted(db, FIRST_CREATED, ThingEvent.class);
    OutboxTesting.assertEmitted(db, SECOND_CREATED, ThingEvent.class);
    List<OutboxTesting.OutboxAuditLog> audits = OutboxTesting.auditLogs(db);
    assertThat(audits).hasSize(1);
    assertThat(audits.getFirst().operation()).isEqualTo("create-pair");

    // NoChange in step 2 merges cleanly without writing step 2
    UseCaseResult<ThingEvent> withSkip = useCases.run(createPair, ctx(), new PairCmd("t3", "solo", "t4", "skip"));
    assertThat(withSkip).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(pg.query("SELECT count(*) FROM thing WHERE id = 't4'")).isEqualTo("0");

    // planAuthorized enforces the sub-use-case's own authorize check without touching the DB
    Decision<ThingEvent> denied = useCases.planAuthorized(createSecond, ctx(), new ItemCmd("t5", "ok"));
    assertThat(denied).isInstanceOf(Rejected.class);
    assertThat(((Rejected<ThingEvent>) denied).error().code()).isEqualTo("PERMISSION_REQUIRED");
    assertThat(pg.query("SELECT count(*) FROM thing WHERE id = 't5'")).isEqualTo("0");

    // andDecision refuses merging a Rejected decision
    Plan<ThingEvent> sample =
        Plan.emit(new ThingEvent(events.metadata(ctx(), FIRST_CREATED, new ThingId("x")), "x", "x", "x"));
    assertThatIllegalArgumentException().isThrownBy(() -> sample.andDecision(denied));
  }

  @Test
  void compositeCommandRollsBackBothAndRetriesWholeCommandOnConflict() {
    Thing seed = Thing.create(new ThingId("t2"), acme, "initial", "C-t2");
    UseCase<ItemCmd, ThingEvent> seeder =
        UseCase.named("seed", ItemCmd.class, ThingEvent.class)
            .authorize(Authorize.PUBLIC)
            .execute((cx, cmd) -> Plan.save(seed, repo, new ThingEvent(events.metadata(cx, FIRST_CREATED, seed.id()), "t2", "initial", "C-t2")));
    assertThat(useCases.run(seeder, ctx(), new ItemCmd("t2", "initial"))).isInstanceOf(UseCaseResult.Committed.class);

    AtomicInteger attempts = new AtomicInteger();
    UseCase<PairCmd, ThingEvent> composite =
        UseCase.named("insert-and-update", PairCmd.class, ThingEvent.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (cx, cmd) -> {
                  int n = attempts.incrementAndGet();
                  Thing t1 = Thing.create(new ThingId("t1"), cx.client(), "inserted", "C-t1");
                  Plan<ThingEvent> p1 =
                      Plan.save(t1, repo, new ThingEvent(events.metadata(cx, FIRST_CREATED, t1.id()), "t1", "inserted", "C-t1"));

                  Thing loaded = repo.find(db, cx.client(), new ThingId("t2")).orElseThrow();
                  if (n == 1) {
                    // Simulate concurrent writer bumping t2 between load and commit
                    pg.execute("UPDATE thing SET version = version + 1 WHERE id = 't2'");
                  }
                  Thing updated = loaded.withName("updated");
                  Plan<ThingEvent> p2 =
                      Plan.save(updated, repo, new ThingEvent(events.metadata(cx, SECOND_CREATED, updated.id()), "t2", "updated", "C-t2"));
                  return p1.andPlan(p2);
                });

    UseCaseResult<ThingEvent> res =
        useCases.run(composite, ctx(), new PairCmd("t1", "x", "t2", "y"), ConflictPolicy.retry(3, Duration.ofMillis(1)));
    assertThat(res).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(attempts).hasValue(2);
    assertThat(pg.query("SELECT name FROM thing WHERE id = 't1'")).isEqualTo("inserted");
    assertThat(pg.query("SELECT name FROM thing WHERE id = 't2'")).isEqualTo("updated");
  }
}
