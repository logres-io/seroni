package io.logres.seroni.workflow;

import static org.assertj.core.api.Assertions.assertThat;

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
    Instant now = Instant.parse("2026-12-11T09:00:00Z");
    App app =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .instantSource(() -> now)
                .environment(
                    Map.of(
                        "APP_ENV", "test",
                        "WORKFLOW_REPAIR_INTERVAL", "0s",
                        "PUSH_TICKET_KEY", "test-2026-a:5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc"))
                .shutdownHook(false)
                .build());
    Databases.declare(app);
    UseCases.declare(app);
    Partitions.declare(app);
    Pushes.declare(app);
    Workflows.Declared wfDecl = Workflows.declare(app);
    WorkflowKind<In, Data, Out> kind =
        WorkflowKind.builder("ping", In.class, Data.class, Out.class).initialState("go").build();
    WorkflowSpec<In, Data, Out> spec =
        WorkflowSpec.define(kind, in -> new Data(in.id()))
            .txState(
                "go",
                ctx -> Transition.complete(new Out("DONE"), ctx.data()),
                StateOptions.builder().label("Go").terminal().build());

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
      var _ = s.uc().run(start, cx, new In("p1"));
      WorkflowTestPlatform.of(s.wf(), () -> now).run();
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
}
