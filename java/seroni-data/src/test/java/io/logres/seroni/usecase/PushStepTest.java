package io.logres.seroni.usecase;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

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
import java.time.Instant;
import java.time.InstantSource;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * {@code Plan.andPush} (push contract sections 2 and 18): a {@code PUSH} row of {@code
 * outbox_messages} written by the runner in the run's transaction.
 */
class PushStepTest {

  static final EventType CREATED = new EventType("things", "stock", "thing", "created");
  static final Instant NOW = Instant.parse("2026-10-08T10:15:30.123Z");

  record Create(String id, String name) {}

  record Services(Database db, UseCases useCases, Events events) {}

  static PostgresFixture pg;

  @TempDir Path dir;

  final InstantSource clock = () -> NOW;
  final ThingRepository repo = new ThingRepository();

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

  Context ctx(ClientId client) {
    return Context.of(client).withPrincipal(new PrincipalId("usr_1"));
  }

  UseCase<Create, ThingEvent> create(java.util.function.BiFunction<Plan<ThingEvent>, Create, Plan<ThingEvent>> more) {
    return UseCase.named("create-thing", Create.class, ThingEvent.class)
        .authorize(Authorize.PUBLIC)
        .execute(
            (c, cmd) -> {
              Thing t = Thing.create(new ThingId(cmd.id()), c.client(), cmd.name(), cmd.id());
              Plan<ThingEvent> plan = Plan.save(t, repo, new ThingEvent(events.metadata(c, CREATED, t.id()), cmd.id(), cmd.name(), ""));
              return more.apply(plan, cmd);
            });
  }

  List<OutboxTesting.OutboxPush> pushes() throws Exception {
    return OutboxTesting.pushes(db);
  }

  static UseCaseError error(UseCaseResult<?> result) {
    assertThat(result).isInstanceOf(UseCaseResult.Failed.class);
    return ((UseCaseResult.Failed<?>) result).error();
  }

  @Test
  void aPushIsWrittenInPlanOrderForTheContextsClientAndIsNotAnEvent() throws Exception {
    UseCaseResult<ThingEvent> result =
        useCases.run(
            create(
                (plan, cmd) ->
                    plan.andPush(Push.of("test:thing:" + cmd.id(), "thing.creating", Map.of("z", 1, "a", "x")))
                        .andPush(Push.ofJson("test:thing:" + cmd.id(), "thing.created", "{ \"id\" : \"" + cmd.id() + "\" }"))),
            ctx(new ClientId("acme")),
            new Create("t1", "bolt"));
    assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
    List<OutboxTesting.OutboxPush> rows = pushes();
    assertThat(rows).extracting(OutboxTesting.OutboxPush::type).containsExactly("thing.creating", "thing.created");
    assertThat(rows.get(0).payloadText())
        .isEqualTo(
            "{\"topic\":\"test:thing:t1\",\"type\":\"thing.creating\",\"data\":{\"a\":\"x\",\"z\":1},\"clientCode\":\"acme\",\"pushId\":\""
                + rows.get(0).id()
                + "\"}");
    assertThat(rows.get(0).messageGroup()).as("by default the topic").isEqualTo("test:thing:t1");
    assertThat(rows.get(0).clientId()).isEqualTo("acme");
    assertThat(rows.get(1).data().path("id").asString()).isEqualTo("t1");
    assertThat(pg.query("SELECT count(*) FROM outbox_messages WHERE type = 'EVENT'")).as("a push is not an event").isEqualTo("1");
    assertThat(pg.query("SELECT bool_and(created_at = '2026-10-08T10:15:30.123Z'::timestamptz AND status = 0) FROM outbox_messages WHERE type = 'PUSH'"))
        .isEqualTo("t");
  }

  @Test
  void aPushWrittenBetweenStepsFollowsTheStepItWasAddedAfter() throws Exception {
    UseCaseResult<ThingEvent> result =
        useCases.run(
            create(
                (plan, cmd) -> {
                  Thing b = Thing.create(new ThingId(cmd.id() + "b"), new ClientId("acme"), "b", cmd.id() + "b");
                  return plan.andPush(Push.of("test:thing:a", "after.first", Map.of()))
                      .andSave(b, repo, new ThingEvent(events.metadata(ctx(new ClientId("acme")), CREATED, b.id()), b.id().value(), "b", ""))
                      .andPush(Push.of("test:thing:b", "after.second", Map.of()));
                }),
            ctx(new ClientId("acme")),
            new Create("t1", "bolt"));
    assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(pushes()).extracting(OutboxTesting.OutboxPush::type).containsExactly("after.first", "after.second");
  }

  @Test
  void aPushOfTheRolledBackAttemptIsNeverWritten() {
    pg.execute("ALTER TABLE outbox_messages ADD CONSTRAINT no_audit CHECK (type <> 'AUDIT_LOG')");
    UseCaseError error =
        error(
            useCases.run(
                create((plan, cmd) -> plan.andPush(Push.of("test:thing:t1", "thing.created", Map.of()))), // written first, then the audit row fails
                ctx(new ClientId("acme")),
                new Create("t1", "bolt")));
    assertThat(error.kind()).isEqualTo(ErrorKind.INTERNAL);
    assertThat(pg.query("SELECT count(*) FROM outbox_messages")).isEqualTo("0");
    assertThat(pg.query("SELECT count(*) FROM thing")).isEqualTo("0");
  }

  @Test
  void aPushForThePlatformClientNamesNoClient() throws Exception {
    var _ = useCases.run(
        create((plan, cmd) -> plan.andPush(Push.of("test:announcements", "news", Map.of("n", 1)))),
        ctx(ClientId.PLATFORM),
        new Create("t1", "bolt"));
    OutboxTesting.OutboxPush row = pushes().getFirst();
    assertThat(row.clientCode()).isNull();
    assertThat(row.clientId()).isEqualTo(ClientId.PLATFORM.value());
    assertThat(row.payloadText()).doesNotContain("clientCode");
  }

  @Test
  void theFourOptionsChangeTheRow() throws Exception {
    var _ =
        useCases.run(
            create(
                (plan, cmd) ->
                    plan.andPush(Push.of("test:thing:t1", "plain", Map.of()))
                        .andPush(Push.of("test:thing:t1", "ungrouped", Map.of()).withoutMessageGroup())
                        .andPush(Push.of("test:thing:t1", "grouped", Map.of()).withMessageGroup("test:custom"))
                        .andPush(Push.of("test:thing:t1", "own-id", Map.of()).withId("PUSH_0001"))
                        .andPush(Push.of("test:thing:t1", "other-client", Map.of()).withClientCode("globex"))),
            ctx(new ClientId("acme")),
            new Create("t1", "bolt"));
    List<OutboxTesting.OutboxPush> rows = pushes();
    assertThat(rows).extracting(OutboxTesting.OutboxPush::type).containsExactly("plain", "ungrouped", "grouped", "own-id", "other-client");
    assertThat(rows.get(0).messageGroup()).isEqualTo("test:thing:t1");
    assertThat(rows.get(1).messageGroup()).as("no message group").isNull();
    assertThat(rows.get(2).messageGroup()).isEqualTo("test:custom");
    assertThat(rows.get(3).id()).isEqualTo("PUSH_0001");
    assertThat(rows.get(3).payloadText()).endsWith("\"pushId\":\"PUSH_0001\"}");
    assertThat(rows.get(4).clientCode()).isEqualTo("globex");
    assertThat(rows.get(4).clientId()).as("the row's client stays the context's").isEqualTo("acme");
  }

  @Test
  void anInvalidPushFailsTheRunAsInvalidPush() {
    // refused when it is built: the exception is thrown inside the execute phase
    UseCaseError built =
        error(
            useCases.run(
                create((plan, cmd) -> plan.andPush(Push.of("Test:thing", "thing.created", Map.of()))),
                ctx(new ClientId("acme")),
                new Create("t1", "bolt")));
    assertThat(built.kind()).isEqualTo(ErrorKind.INTERNAL);
    assertThat(built.code()).isEqualTo("INVALID_PUSH");
    // over push.max-data-bytes, checked by the runner before it writes anything
    useCases.pushMaxDataBytes(12);
    UseCaseError big =
        error(
            useCases.run(
                create((plan, cmd) -> plan.andPush(Push.of("test:thing:t1", "thing.created", Map.of("s", "abcdefgh")))),
                ctx(new ClientId("acme")),
                new Create("t2", "nut")));
    assertThat(big.kind()).isEqualTo(ErrorKind.INTERNAL);
    assertThat(big.code()).isEqualTo("INVALID_PUSH");
    assertThat(pg.query("SELECT count(*) FROM outbox_messages")).isEqualTo("0");
    assertThat(pg.query("SELECT count(*) FROM thing")).isEqualTo("0");
    // at the limit it is written
    UseCaseResult<ThingEvent> ok =
        useCases.run(
            create((plan, cmd) -> plan.andPush(Push.of("test:thing:t1", "thing.created", Map.of("s", "ab")))), // {"s":"ab"} is 10 bytes
            ctx(new ClientId("acme")),
            new Create("t3", "nut"));
    assertThat(ok).isInstanceOf(UseCaseResult.Committed.class);
  }

  @Test
  void aFailureWritingAPushIsInternalAtStepPush() {
    pg.execute("ALTER TABLE outbox_messages ADD CONSTRAINT no_push CHECK (type <> 'PUSH')");
    UseCaseError error =
        error(
            useCases.run(
                create((plan, cmd) -> plan.andPush(Push.of("test:thing:t1", "thing.created", Map.of()))),
                ctx(new ClientId("acme")),
                new Create("t1", "bolt")));
    assertThat(error.kind()).isEqualTo(ErrorKind.INTERNAL);
    assertThat(error.code()).isEqualTo("PUSH");
    assertThat(pg.query("SELECT count(*) FROM thing")).isEqualTo("0");
  }

  @Test
  void pushLimitsAreCheckedWhenTheRunnerIsConfigured() {
    assertThatThrownBy(() -> useCases.pushMaxDataBytes(0)).isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> useCases.pushMaxDataBytes(Push.MAX_DATA_BYTES + 1)).isInstanceOf(IllegalArgumentException.class);
  }
}
