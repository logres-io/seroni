package io.logres.seroni.usecase;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;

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
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Function;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * A framework module's plan steps (write-path contract section 7, amendments 2026-12-04): an
 * outbox item written in plan order, a function run after the commit, a group of steps, and {@link
 * OutboxWriter#writeItem} in the caller's transaction.
 */
class ModuleStepTest {

  static final EventType CREATED = new EventType("things", "stock", "thing", "created");
  static final Instant NOW = Instant.parse("2026-12-04T10:15:30.123Z");

  record Create(String id) {}

  static PostgresFixture pg;

  @TempDir Path dir;

  final ClientId acme = new ClientId("acme");
  final InstantSource clock = () -> NOW;
  final ThingRepository repo = new ThingRepository();

  record Services(Database db, UseCases useCases, Events events) {}

  Running<Services> app;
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
    UseCases.declare(fw);
    app =
        fw.start(
            b -> {
              Database d = Databases.build(b).defaultInstance();
              return new Services(d, UseCases.build(b, d), Events.create(b));
            });
    db = app.services().db();
    pg.execute(ThingRepository.DDL);
    useCases = app.services().useCases();
    events = app.services().events();
  }

  @AfterEach
  void stop() {
    app.close();
  }

  Context ctx() {
    return Context.of(acme).withPrincipal(new PrincipalId("usr_1"));
  }

  ThingEvent created(Context c, String id) {
    return new ThingEvent(events.metadata(c, CREATED, new ThingId(id)), id, "n", id);
  }

  /** A use case that only emits its event, with the steps {@code more} adds. */
  UseCase<Create, ThingEvent> emitting(Function<Plan<ThingEvent>, Plan<ThingEvent>> more) {
    return UseCase.named("emit-thing", Create.class, ThingEvent.class)
        .authorize(Authorize.PUBLIC)
        .execute((c, cmd) -> more.apply(Plan.emit(created(c, cmd.id()))));
  }

  static UseCaseError error(UseCaseResult<?> result) {
    assertThat(result).isInstanceOf(UseCaseResult.Failed.class);
    return ((UseCaseResult.Failed<?>) result).error();
  }

  int rows(String where) {
    return Integer.parseInt(pg.query("SELECT count(*) FROM outbox_messages WHERE " + where));
  }

  // ---- items -------------------------------------------------------------------------------

  @Test
  void anOutboxItemIsWrittenInPlanOrderForTheContextsClient() {
    AtomicInteger written = new AtomicInteger();
    OutboxItem item = new OutboxItem(OutboxItem.Type.USAGE, "0ABCDEFGHJKMT", "{\"id\":\"0ABCDEFGHJKMT\"}");
    // no aggregate step: an item is neither an aggregate nor an append, and the plan has its event
    UseCaseResult<ThingEvent> result =
        useCases.run(emitting(p -> p.andStep(ModuleStep.item(item, written::incrementAndGet))), ctx(), new Create("thg_item"));

    assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(pg.query("SELECT type || '|' || coalesce(message_group, '<null>') || '|' || client_id || '|' || payload || '|' || status FROM outbox_messages WHERE id = '0ABCDEFGHJKMT'"))
        .isEqualTo("USAGE|<null>|acme|{\"id\":\"0ABCDEFGHJKMT\"}|0");
    assertThat(written).hasValue(1);
    assertThat(rows("type = 'AUDIT_LOG' AND payload LIKE '%\"entityId\":\"thg_item\"%'"))
        .as("the audit row names the event's subject")
        .isEqualTo(1);
    assertThat(rows("type = 'EVENT'")).isEqualTo(1);
  }

  @Test
  void aMalformedOutboxItemFailsTheRunBeforeAnythingIsWritten() {
    for (OutboxItem item :
        List.of(
            new OutboxItem(OutboxItem.Type.USAGE, "", "{}"),
            new OutboxItem(OutboxItem.Type.USAGE, "a".repeat(27), "{}"),
            new OutboxItem(OutboxItem.Type.MAIL, "a", ""))) {
      UseCaseError error = error(useCases.run(emitting(p -> p.andStep(ModuleStep.item(item))), ctx(), new Create("thg_bad")));
      assertThat(error.kind()).isEqualTo(ErrorKind.INTERNAL);
      assertThat(error.code()).isEqualTo("INVALID_OUTBOX_ITEM");
    }
    assertThat(rows("true")).isZero();
  }

  @Test
  void twoOutboxItemsWithOneIdAreAUniqueViolation() {
    OutboxItem item = new OutboxItem(OutboxItem.Type.USAGE, "dup", "{}");
    UseCaseError error =
        error(useCases.run(emitting(p -> p.andStep(ModuleStep.item(item)).andStep(ModuleStep.item(item))), ctx(), new Create("thg_dup")));
    assertThat(error.kind()).isEqualTo(ErrorKind.CONFLICT);
    assertThat(error.code()).isEqualTo("UNIQUE_VIOLATION");
    assertThat(rows("true")).isZero();
  }

  @Test
  void anItemIsWrittenAfterTheStepItFollowsAndItsAppends() throws Exception {
    pg.execute("CREATE TABLE seen (n bigint NOT NULL)");
    // the append counts the outbox rows visible to the attempt: the item added before it is not yet written
    Appender<String> count =
        (tx, row) -> {
          try (var st = tx.connection().prepareStatement("INSERT INTO seen (n) SELECT count(*) FROM outbox_messages")) {
            st.executeUpdate();
          }
        };
    UseCase<Create, ThingEvent> uc =
        UseCase.named("ordered", Create.class, ThingEvent.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (c, cmd) -> {
                  Thing a = Thing.create(new ThingId("ta"), c.client(), "a", "a");
                  Thing b = Thing.create(new ThingId("tb"), c.client(), "b", "b");
                  return Plan.save(a, repo, created(c, "ta"))
                      .andStep(ModuleStep.item(new OutboxItem(OutboxItem.Type.MAIL, "m1", "{}")))
                      .andAppend("first", count)
                      .andSave(b, repo, created(c, "tb"))
                      .andAppend("second", count);
                });
    assertThat(useCases.run(uc, ctx(), new Create("x"))).isInstanceOf(UseCaseResult.Committed.class);
    // after step 1: its append (sees 0 rows), then the item; after step 2: the append sees the item
    assertThat(pg.query("SELECT string_agg(n::text, ',' ORDER BY n) FROM seen")).isEqualTo("0,1");
  }

  @Test
  void aSinkThatDoesNotWriteItemsFailsTheAttemptAtOutbox() {
    RecordingSink sink = new RecordingSink();
    UseCases plain = new UseCases(db, sink, clock, d -> {});
    UseCaseError error =
        error(plain.run(emitting(p -> p.andStep(ModuleStep.item(new OutboxItem(OutboxItem.Type.USAGE, "u1", "{}")))), ctx(), new Create("t")));
    assertThat(error.kind()).isEqualTo(ErrorKind.INTERNAL);
    assertThat(error.code()).isEqualTo("OUTBOX");
    assertThat(sink.events).isEmpty();
  }

  // ---- after commit ------------------------------------------------------------------------

  @Test
  void anAfterCommitFunctionRunsOnceAfterTheCommitInPlanOrder() {
    List<String> order = new CopyOnWriteArrayList<>();
    UseCaseResult<ThingEvent> result =
        useCases.run(
            emitting(
                p ->
                    p.andStep(
                            ModuleStep.afterCommit(
                                // committed: another connection sees the run's rows
                                () -> order.add("a:" + rows("type = 'EVENT'"))))
                        .andStep(ModuleStep.afterCommit(() -> order.add("b")))),
            ctx(),
            new Create("t1"));
    assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(order).containsExactly("a:1", "b");
  }

  @Test
  void anAfterCommitFunctionDoesNotRunWhenTheRunFails() {
    AtomicInteger ran = new AtomicInteger();
    Appender<String> fails =
        (tx, row) -> {
          throw new SQLException("boom");
        };
    UseCaseError error =
        error(useCases.run(emitting(p -> p.andStep(ModuleStep.afterCommit(ran::incrementAndGet)).andAppend("x", fails)), ctx(), new Create("t1")));
    assertThat(error.code()).isEqualTo("PERSIST");
    assertThat(ran).hasValue(0);
  }

  @Test
  void anAfterCommitFunctionRunsOnceAcrossAConflictRetry() {
    AtomicInteger attempts = new AtomicInteger();
    AtomicInteger ran = new AtomicInteger();
    AtomicInteger written = new AtomicInteger();
    // the first attempt meets a serialization failure after its item is written; the second commits
    Appender<String> conflictOnce =
        (tx, row) -> {
          if (attempts.incrementAndGet() == 1) {
            throw new SQLException("could not serialize access", "40001");
          }
        };
    UseCaseResult<ThingEvent> result =
        useCases.run(
            emitting(
                p ->
                    p.andStep(
                            ModuleStep.steps(
                                ModuleStep.item(new OutboxItem(OutboxItem.Type.USAGE, "u-retry", "{}"), written::incrementAndGet),
                                ModuleStep.afterCommit(ran::incrementAndGet)))
                        .andEmit(created(ctx(), "t2"))
                        .andAppend("x", conflictOnce)),
            ctx(),
            new Create("t1"),
            ConflictPolicy.retry(3, Duration.ofMillis(1)));
    assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(attempts).hasValue(2);
    assertThat(written).as("written in each attempt's transaction").hasValue(2);
    assertThat(ran).as("run for the attempt that committed only").hasValue(1);
    assertThat(rows("id = 'u-retry'")).isEqualTo(1);
  }

  @Test
  void anExceptionInAnAfterCommitFunctionIsLoggedAndTheRunStaysCommitted() {
    AtomicInteger later = new AtomicInteger();
    UseCaseResult<ThingEvent> result =
        useCases.run(
            emitting(
                p ->
                    p.andStep(
                            ModuleStep.afterCommit(
                                () -> {
                                  throw new IllegalStateException("after-commit failure");
                                }))
                        .andStep(ModuleStep.afterCommit(later::incrementAndGet))),
            ctx(),
            new Create("t1"));
    assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(later).as("the next function still runs").hasValue(1);
    assertThat(rows("type = 'EVENT'")).isEqualTo(1);
  }

  @Test
  void inAJoinedRunAnAfterCommitFunctionRunsAfterTheCallersCommitNotWhenTheSavepointIsReleased() throws Exception {
    List<String> seen = new CopyOnWriteArrayList<>();
    try (Connection c = db.dataSource().getConnection()) {
      c.setAutoCommit(false);
      UseCaseResult<ThingEvent> result =
          useCases.run(
              emitting(p -> p.andStep(ModuleStep.afterCommit(() -> seen.add("events visible outside: " + rows("type = 'EVENT'"))))),
              ctx(),
              new Create("t1"),
              Tx.of(c));
      assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
      // it waits for the caller's commit: the caller's transaction may still roll back
      assertThat(seen).isEmpty();
      c.commit();
      assertThat(seen).containsExactly("events visible outside: 1");
    }
  }

  @Test
  void inAJoinedRunAnAfterCommitFunctionDoesNotRunWhenTheCallerRollsBack() throws Exception {
    AtomicInteger ran = new AtomicInteger();
    try (Connection c = db.dataSource().getConnection()) {
      c.setAutoCommit(false);
      UseCaseResult<ThingEvent> result =
          useCases.run(emitting(p -> p.andStep(ModuleStep.afterCommit(ran::incrementAndGet))), ctx(), new Create("t1"), Tx.of(c));
      assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
      c.rollback();
    }
    assertThat(ran).hasValue(0);
    assertThat(rows("true")).isZero();
  }

  // ---- groups ------------------------------------------------------------------------------

  @Test
  void aGroupOfStepsIsPutInItsPlaceInOrder() {
    List<String> order = new CopyOnWriteArrayList<>();
    UseCaseResult<ThingEvent> result =
        useCases.run(
            emitting(
                p ->
                    p.andStep(ModuleStep.afterCommit(() -> order.add("a")))
                        .andStep(
                            ModuleStep.steps(
                                ModuleStep.item(new OutboxItem(OutboxItem.Type.MAIL, "0ABCDEFGHJKMM", "{}")),
                                ModuleStep.steps(ModuleStep.afterCommit(() -> order.add("b")), ModuleStep.afterCommit(() -> order.add("c")))))
                        .andStep(ModuleStep.afterCommit(() -> order.add("d")))),
            ctx(),
            new Create("thg_group"));
    assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(order).containsExactly("a", "b", "c", "d");
    assertThat(rows("type = 'MAIL' AND id = '0ABCDEFGHJKMM' AND client_id = 'acme'")).isEqualTo(1);
  }

  @Test
  void aPlanHoldsNoGroupAndANullStepIsRefused() {
    Context c = ctx();
    Plan<ThingEvent> plan =
        Plan.emit(created(c, "t"))
            .andStep(ModuleStep.steps(ModuleStep.afterCommit(() -> {}), ModuleStep.steps(ModuleStep.afterCommit(() -> {}))));
    assertThat(plan.moduleSteps()).hasSize(2).allSatisfy(p -> assertThat(p.step()).isInstanceOf(ModuleStep.AfterCommit.class));
    assertThat(plan.moduleSteps()).extracting(Plan.Placed::after).containsExactly(1, 1);
    assertThatIllegalArgumentException().isThrownBy(() -> new Plan.Placed(1, ModuleStep.steps()));
    org.assertj.core.api.Assertions.assertThatNullPointerException().isThrownBy(() -> ModuleStep.steps((ModuleStep) null));
  }

  // ---- writeItem ---------------------------------------------------------------------------

  @Test
  void writeItemWritesTheRowOfAnItemInTheCallersTransaction() throws Exception {
    OutboxWriter writer = new OutboxWriter(app.ids(), clock);
    OutboxItem item = new OutboxItem(OutboxItem.Type.MAIL, "0ABCDEFGHJKMW", "{\"id\":\"0ABCDEFGHJKMW\"}");
    try (Connection c = db.dataSource().getConnection()) {
      c.setAutoCommit(false);
      writer.writeItem(Tx.of(c), ctx(), item);
      assertThat(rows("true")).as("not committed yet").isZero();
      c.commit();
    }
    assertThat(pg.query("SELECT type || '|' || coalesce(message_group, '<null>') || '|' || client_id || '|' || payload || '|' || (created_at = '2026-12-04T10:15:30.123Z'::timestamptz) FROM outbox_messages"))
        .isEqualTo("MAIL|<null>|acme|{\"id\":\"0ABCDEFGHJKMW\"}|true");

    try (Connection c = db.dataSource().getConnection()) {
      c.setAutoCommit(false);
      assertThatIllegalArgumentException()
          .isThrownBy(() -> writer.writeItem(Tx.of(c), ctx(), new OutboxItem(OutboxItem.Type.MAIL, "x", "")))
          .withMessageContaining("without a payload");
      c.commit();
    }
    assertThat(rows("true")).isEqualTo(1);
  }
}
