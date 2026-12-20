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
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.Map;
import java.util.function.Function;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * The audit row's subject (write-path contract section 7, "the audit subject", amended 2026-12-20;
 * Go's {@code audit_subject_test.go}): the first aggregate step wherever it sits, else the subject a
 * module's statement names ({@link ModuleStep#statementNaming}), else the first event's subject.
 */
class AuditSubjectTest {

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

  /** A module's statement that names a subject and writes nothing. */
  static ModuleStep naming(Context c, String type, String id) {
    return ModuleStep.statementNaming(c, type, id, tx -> {});
  }

  /** A module's statement that names no subject and writes nothing. */
  static ModuleStep silent(Context c) {
    return ModuleStep.statement(c, tx -> {});
  }

  /** The entity of the one audit row, as {@code type:id}. */
  String audited() {
    return pg.query(
        "SELECT payload::jsonb->>'entityType' || ':' || (payload::jsonb->>'entityId') FROM outbox_messages WHERE type = 'AUDIT_LOG'");
  }

  UseCase<Create, ThingEvent> deciding(Function<Context, Plan<ThingEvent>> plan) {
    return UseCase.named("statement-thing", Create.class, ThingEvent.class)
        .authorize(Authorize.PUBLIC)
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
  void anAggregateIsTheSubjectWhetherTheNamingStepIsWrittenBeforeOrAfterIt() {
    UseCase<Create, ThingEvent> before =
        deciding(
            c ->
                Plan.emit(created(c, "thg_ev"))
                    .andStep(naming(c, "LongRun", "run_1"))
                    .andSave(Thing.create(new ThingId("thg_a"), c.client(), "a", "c1"), repo, created(c, "thg_a")));
    assertThat(useCases.run(before, ctx(), new Create("x"))).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(audited()).isEqualTo("Thing:thg_a");

    pg.execute("DELETE FROM outbox_messages");
    UseCase<Create, ThingEvent> after =
        deciding(
            c ->
                Plan.save(Thing.create(new ThingId("thg_b"), c.client(), "b", "c2"), repo, created(c, "thg_b"))
                    .andStep(naming(c, "LongRun", "run_2")));
    assertThat(useCases.run(after, ctx(), new Create("x"))).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(audited()).isEqualTo("Thing:thg_b");
  }

  @Test
  void withoutAnAggregateTheSubjectIsTheOneAModulesStepNames() {
    UseCase<Create, ThingEvent> uc =
        deciding(c -> Plan.emit(created(c, "thg_ev")).andStep(silent(c)).andStep(naming(c, "LongRun", "run_3")).andStep(naming(c, "Other", "x_9")));
    assertThat(useCases.run(uc, ctx(), new Create("x"))).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(audited()).as("the first naming step").isEqualTo("LongRun:run_3");
  }

  @Test
  void withNeitherAnAggregateNorANamingStepTheSubjectIsTheFirstEventsSubject() {
    UseCase<Create, ThingEvent> uc = deciding(c -> Plan.emit(created(c, "thg_ev")).andStep(silent(c)));
    assertThat(useCases.run(uc, ctx(), new Create("x"))).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(audited()).isEqualTo("thing:thg_ev");
  }

  @Test
  void anAppendBesideANamingStepIsAllowedAndTheNamedSubjectIsAudited() {
    UseCase<Create, ThingEvent> uc =
        deciding(c -> Plan.emit(created(c, "thg_ev")).andAppend("row", (tx, row) -> {}).andStep(naming(c, "LongRun", "run_4")));
    assertThat(useCases.run(uc, ctx(), new Create("x"))).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(audited()).isEqualTo("LongRun:run_4");
  }

  @Test
  void aNamingStepWithABlankTypeOrIdFailsTheRunAsInvalidStatementAndWritesNothing() {
    for (String[] blank : new String[][] {{"", "run_5"}, {"LongRun", ""}, {" ", "run_5"}, {"LongRun", "  "}}) {
      UseCase<Create, ThingEvent> uc =
          deciding(c -> Plan.emit(created(c, "thg_ev")).andStep(naming(c, blank[0], blank[1])));
      UseCaseError error = error(useCases.run(uc, ctx(), new Create("x")));
      assertThat(error.kind()).isEqualTo(ErrorKind.INTERNAL);
      assertThat(error.code()).isEqualTo("INVALID_STATEMENT");
    }
    assertThat(count("SELECT count(*) FROM outbox_messages")).isZero();
  }
}
