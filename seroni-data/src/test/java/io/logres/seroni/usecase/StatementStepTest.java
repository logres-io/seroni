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
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Function;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * {@link ModuleStep.Statement} (write-path contract section 7, amendment 2026-12-04; Go's {@code
 * usecase.Statement}, whose {@code statement_test.go} these follow): a framework module's own
 * statement as a plan step, written in plan order in the attempt's transaction.
 */
class StatementStepTest {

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

  /** A statement that renames a thing of the context's client and records how many rows it saw. */
  static ModuleStep rename(Context c, String id, String name, AtomicInteger seen) {
    return ModuleStep.statement(
        c,
        tx -> {
          try (PreparedStatement ps = tx.connection().prepareStatement("UPDATE thing SET name = ? WHERE id = ? AND client_id = ?")) {
            ps.setString(1, name);
            ps.setString(2, id);
            ps.setString(3, c.client().value());
            seen.set(ps.executeUpdate());
          }
        });
  }

  UseCase<Create, ThingEvent> deciding(Function<Context, Plan<ThingEvent>> plan) {
    return UseCase.named("statement-thing", Create.class, ThingEvent.class)
        .authorize(Authorize.PUBLIC)
        .conflict(ConflictPolicy.retry(3, Duration.ofMillis(1)))
        .execute((c, cmd) -> plan.apply(c));
  }

  static UseCaseError error(UseCaseResult<?> result) {
    assertThat(result).isInstanceOf(UseCaseResult.Failed.class);
    return ((UseCaseResult.Failed<?>) result).error();
  }

  int count(String sql) {
    return Integer.parseInt(pg.query(sql));
  }

  @Test
  void aStatementIsWrittenInPlanOrderAndCommitsWithTheChange() {
    AtomicInteger before = new AtomicInteger(-1);
    AtomicInteger after = new AtomicInteger(-1);
    // the first statement follows the event alone, before the save: the row does not exist yet
    UseCase<Create, ThingEvent> uc =
        deciding(
            c ->
                Plan.emit(created(c, "thg_first"))
                    .andStep(rename(c, "thg_stmt", "too-early", before))
                    .andSave(Thing.create(new ThingId("thg_stmt"), c.client(), "first", "c1"), repo, created(c, "thg_stmt"))
                    .andStep(rename(c, "thg_stmt", "renamed", after)));
    assertThat(useCases.run(uc, ctx(), new Create("x"))).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(before).as("rows the first statement saw").hasValue(0);
    assertThat(after).as("rows the second statement saw").hasValue(1);
    assertThat(count("SELECT count(*) FROM thing WHERE id = 'thg_stmt' AND name = 'renamed'")).isEqualTo(1);
    // the audit row names the aggregate, not the statement
    assertThat(count("SELECT count(*) FROM outbox_messages WHERE type = 'AUDIT_LOG' AND payload LIKE '%thg_stmt%'")).isEqualTo(1);
  }

  @Test
  void aPlanOfAnEventAndAStatementIsAllowed() {
    pg.execute("INSERT INTO thing (id, client_id, version, name) VALUES ('thg_old', 'acme', 1, 'old')");
    AtomicInteger seen = new AtomicInteger(-1);
    UseCase<Create, ThingEvent> uc = deciding(c -> Plan.emit(created(c, "thg_old")).andStep(rename(c, "thg_old", "new", seen)));
    assertThat(useCases.run(uc, ctx(), new Create("x"))).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(seen).hasValue(1);
    assertThat(count("SELECT count(*) FROM thing WHERE name = 'new'")).isEqualTo(1);
  }

  @Test
  @SuppressWarnings("NullAway") // a statement without a function, as only unchecked code can make one
  void aMalformedStatementFailsTheRunAndWritesNothing() {
    AtomicBoolean ran = new AtomicBoolean();
    ModuleStep.Write marks = tx -> ran.set(true);
    Map<String, Function<Context, ModuleStep>> cases =
        Map.of(
            "CROSS_CLIENT_WRITE", c -> ModuleStep.statement(Context.of(new ClientId("other")), marks),
            "INVALID_STATEMENT", c -> new ModuleStep.Statement(c.client(), null));
    cases.forEach(
        (code, step) -> {
          UseCase<Create, ThingEvent> uc =
              deciding(
                  c ->
                      Plan.save(Thing.create(new ThingId("thg_bad"), c.client(), code, "c"), repo, created(c, "thg_bad"))
                          .andStep(step.apply(c)));
          UseCaseError error = error(useCases.run(uc, ctx(), new Create("x")));
          assertThat(error.kind()).as(code).isEqualTo(ErrorKind.INTERNAL);
          assertThat(error.code()).as(code).isEqualTo(code);
        });
    assertThat(ran).as("a malformed statement's function ran").isFalse();
    assertThat(count("SELECT count(*) FROM thing")).isZero();
    assertThat(count("SELECT count(*) FROM outbox_messages")).isZero();
  }

  @Test
  void aStatementsFailureIsClassifiedAndRollsTheRunBack() {
    AtomicInteger n = new AtomicInteger();
    // the statement is given the id of the thing the plan saves before it
    Function<Function<String, ModuleStep.Write>, UseCaseError> run =
        write ->
            error(
                useCases.run(
                    deciding(
                        c -> {
                          String id = "thg_" + n.incrementAndGet();
                          return Plan.save(Thing.create(new ThingId(id), c.client(), "x", id), repo, created(c, id))
                              .andStep(ModuleStep.statement(c, write.apply(id)));
                        }),
                    ctx(),
                    new Create("x")));
    UseCaseError failed =
        run.apply(
            id ->
                tx -> {
                  throw new SQLException("the module's statement failed");
                });
    assertThat(failed.kind()).isEqualTo(ErrorKind.INTERNAL);
    assertThat(failed.code()).isEqualTo("PERSIST");
    UseCaseError duplicate =
        run.apply(
            id ->
                tx -> {
                  try (PreparedStatement ps =
                      tx.connection().prepareStatement("INSERT INTO thing (id, client_id, version, name) VALUES (?, 'acme', 1, 'x')")) {
                    ps.setString(1, id);
                    ps.executeUpdate();
                  }
                });
    assertThat(duplicate.kind()).isEqualTo(ErrorKind.CONFLICT);
    assertThat(duplicate.code()).isEqualTo("UNIQUE_VIOLATION");
    assertThat(count("SELECT count(*) FROM thing")).as("rows after two failed runs").isZero();
  }

  @Test
  void aSerializationFailureRunsTheAttemptAgainExecuteIncluded() {
    AtomicInteger attempts = new AtomicInteger();
    AtomicInteger written = new AtomicInteger();
    UseCase<Create, ThingEvent> uc =
        deciding(
            c -> {
              int attempt = attempts.incrementAndGet();
              return Plan.emit(created(c, "thg_retry"))
                  .andStep(
                      ModuleStep.statement(
                          c,
                          tx -> {
                            written.incrementAndGet();
                            if (attempt == 1) {
                              throw new SQLException("could not serialize access", "40001");
                            }
                          }));
            });
    assertThat(useCases.run(uc, ctx(), new Create("x"))).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(attempts).as("execute ran again").hasValue(2);
    assertThat(written).hasValue(2);
    assertThat(count("SELECT count(*) FROM outbox_messages WHERE type = 'EVENT'")).isEqualTo(1);
  }

  @Test
  void inAJoinedRunAStatementIsWrittenUnderTheSavepoint() throws Exception {
    AtomicInteger seen = new AtomicInteger(-1);
    UseCase<Create, ThingEvent> uc =
        deciding(
            c ->
                Plan.save(Thing.create(new ThingId("thg_joined"), c.client(), "joined", "j"), repo, created(c, "thg_joined"))
                    .andStep(rename(c, "thg_joined", "joined-renamed", seen)));
    try (Connection c = db.dataSource().getConnection()) {
      c.setAutoCommit(false);
      assertThat(useCases.run(uc, ctx(), new Create("x"), Tx.of(c))).isInstanceOf(UseCaseResult.Committed.class);
      assertThat(seen).hasValue(1);
      assertThat(count("SELECT count(*) FROM thing")).as("another connection before the caller commits").isZero();
      c.commit();
    }
    assertThat(count("SELECT count(*) FROM thing WHERE name = 'joined-renamed'")).isEqualTo(1);
  }
}
