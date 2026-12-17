package io.logres.seroni.workflow;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.context.PrincipalKind;
import io.logres.seroni.core.App;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Retention;
import io.logres.seroni.usecase.Authorize;
import io.logres.seroni.usecase.Decision;
import io.logres.seroni.usecase.DispatchJob;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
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
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class WorkflowTest {

  private static final AtomicInteger DB_SEQ = new AtomicInteger();
  private static volatile PostgresFixture pgFixture;

  private static synchronized PostgresFixture pg() {
    if (pgFixture == null) {
      pgFixture = PostgresFixture.start();
    }
    return pgFixture;
  }

  private static String newDb() {
    String name = "wf_" + DB_SEQ.incrementAndGet();
    pg().createDatabase(name);
    return pg().jdbcUrl(name);
  }

  static final class MutableClock implements InstantSource {
    private final AtomicReference<Instant> now;

    MutableClock(Instant initial) {
      this.now = new AtomicReference<>(initial);
    }

    @Override
    public Instant instant() {
      return now.get();
    }

    void advance(Duration d) {
      now.updateAndGet(t -> t.plus(d));
    }
  }

  record ExpenseInput(String expenseId, long amountCents) {}

  record ExpenseData(
      String expenseId,
      long amountCents,
      boolean escalated,
      String approvedBy,
      String payoutRef) {}

  record ExpenseOutput(String status, String payoutRef) {}

  record DecisionPayload(String decision, String approver) {}

  record StepEvent(EventMetadata metadata, String ref) implements DomainEvent {}

  @Test
  void fullExpenseApprovalLifecycleInServiceMode(@TempDir Path dir) throws Exception {
    MutableClock clock = new MutableClock(Instant.parse("2026-12-11T09:00:00Z"));
    String jdbcUrl = newDb();
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          default: main
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(jdbcUrl, pg().username(), pg().password()));

    App app =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .instantSource(clock)
                .environment(Map.of("APP_ENV", "test", "WORKFLOW_REPAIR_INTERVAL", "0s"))
                .shutdownHook(false)
                .build());
    Databases.declare(app);
    UseCases.declare(app);
    Partitions.declare(app);
    Workflows.Declared wfDecl = Workflows.declare(app);

    WorkflowKind<ExpenseInput, ExpenseData, ExpenseOutput> kind =
        WorkflowKind.builder(
                "expense-approval", ExpenseInput.class, ExpenseData.class, ExpenseOutput.class)
            .initialState("validate")
            .stages(
                new Stage("review", "Manager review"),
                new Stage("payout", "Payout"),
                new Stage("done", "Completed"))
            .build();
    Token<DecisionPayload> managerToken = Token.of("manager-decision", DecisionPayload.class);
    AtomicInteger payoutCalls = new AtomicInteger();

    WorkflowSpec<ExpenseInput, ExpenseData, ExpenseOutput> spec =
        WorkflowSpec.define(
                kind, in -> new ExpenseData(in.expenseId(), in.amountCents(), false, "", ""))
            .txState(
                "validate",
                ctx ->
                    Transition.goTo("await-manager", ctx.data())
                        .withAttr("expense_id", ctx.data().expenseId()),
                StateOptions.builder()
                    .label("Validate expense")
                    .stage("review")
                    .transitionsTo("await-manager")
                    .build())
            .waitState(
                "await-manager",
                (meta, data) ->
                    WaitSpec.<ExpenseData>create()
                        .onSignal(
                            managerToken.forKey(meta.id()),
                            (sc, payload) -> {
                              String approver = payload == null ? "" : payload.approver();
                              ExpenseData next =
                                  new ExpenseData(
                                      sc.data().expenseId(),
                                      sc.data().amountCents(),
                                      sc.data().escalated(),
                                      approver,
                                      "");
                              return Transition.goTo("disburse", next);
                            },
                            WaitMeta.forRole("finance-manager", "Approve expense"))
                        .withTimeout(
                            Duration.ofHours(48),
                            "escalate",
                            d ->
                                new ExpenseData(
                                    d.expenseId(), d.amountCents(), true, d.approvedBy(), "")),
                StateOptions.builder()
                    .label("Await manager")
                    .stage("review")
                    .transitionsTo("disburse")
                    .timeoutTarget("escalate")
                    .build())
            .txState(
                "escalate",
                ctx -> Transition.goTo("await-manager", ctx.data()),
                StateOptions.builder()
                    .label("Escalate to director")
                    .stage("review")
                    .transitionsTo("await-manager")
                    .build())
            .externalState(
                "disburse",
                ctx -> {
                  int call = payoutCalls.incrementAndGet();
                  if (call == 1) {
                    throw WorkflowExceptions.retryAfter(
                        Duration.ofSeconds(30), new RuntimeException("gateway 429"));
                  }
                  ExpenseData next =
                      new ExpenseData(
                          ctx.data().expenseId(),
                          ctx.data().amountCents(),
                          ctx.data().escalated(),
                          ctx.data().approvedBy(),
                          "pay_" + ctx.idempotencyKey());
                  return Transition.complete(new ExpenseOutput("PAID", next.payoutRef()), next);
                },
                StateOptions.builder()
                    .label("Disburse payout")
                    .stage("payout")
                    .retries(3)
                    .terminal()
                    .build());

    record StartServices(Database db, Workflows wf, UseCases uc, Events events) {}
    try (Running<StartServices> running =
        app.start(
            boot -> {
              Databases dbs = Databases.build(boot);
              Database db = dbs.defaultInstance();
              Partitions.Builder pb = Partitions.builder(boot, dbs);
              for (var tbl : Workflows.tables(Retention.dropAfter(Duration.ofDays(90)))) {
                pb.table(tbl);
              }
              Partitions parts = pb.build();
              OutboxWriter outbox = OutboxWriter.create(boot);
              Workflows wf = Workflows.builder(boot, wfDecl, db, parts).outbox(outbox).build();
              wf.register(spec);
              wf.deliverTo(
                  "orders", URI.create("https://orders.example.com/fc/dispatch/workflows"));
              Events ev = Events.create(boot);
              UseCases uc = UseCases.build(boot, db);
              return new StartServices(db, wf, uc, ev);
            })) {
      Workflows wf = running.services().wf();
      UseCases uc = running.services().uc();
      Events evFactory = running.services().events();
      WorkflowTestPlatform plat = WorkflowTestPlatform.of(wf, clock);
      Context cx = Context.of(new ClientId("acme")).withPrincipal(new PrincipalId("usr_ann"));
      EventType startEvType = new EventType("orders", "expenses", "expense", "submitted");

      // Start via atomic UseCase plan step.
      AtomicReference<String> runIdRef = new AtomicReference<>();
      UseCase<ExpenseInput, StepEvent> startUc =
          UseCase.named("submit-expense", ExpenseInput.class, StepEvent.class)
              .authorize(Authorize.PUBLIC)
              .execute(
                  (c, cmd) -> {
                    WorkflowOptions.Started started =
                        wf.start(
                            c,
                            kind,
                            cmd,
                            WorkflowOptions.StartOptions.create()
                                .unique(cmd.expenseId())
                                .pinBoolFlag("fast-track", false));
                    runIdRef.set(started.id());
                    EventMetadata meta = evFactory.metadata(c, startEvType, started::id);
                    return Plan.emit(new StepEvent(meta, started.id())).andStep(started.step());
                  });
      assertThat(uc.run(startUc, cx, new ExpenseInput("exp_100", 25000)))
          .isInstanceOf(io.logres.seroni.usecase.UseCaseResult.Committed.class);
      String runId = runIdRef.get();

      // Verify dispatch jobs have NO messageGroup (protecting against group_hold).
      assertThat(plat.jobs()).allSatisfy(j -> assertThat(j.messageGroup()).isNull());

      // Advance to WAITING at await-manager.
      plat.run();
      WorkflowViews.RunView waiting = wf.view(cx, runId).orElseThrow();
      assertThat(waiting.state()).isEqualTo(RunState.WAITING);
      assertThat(waiting.currentState()).isEqualTo("await-manager");
      assertThat(waiting.attributes()).containsEntry("expense_id", "exp_100");
      assertThat(wf.pendingWaits(cx, "finance-manager", null, 20)).hasSize(1);

      // Timeout after 48h -> escalate -> back to await-manager!
      clock.advance(Duration.ofHours(49));
      plat.run();
      WorkflowViews.RunView escalated = wf.view(cx, runId).orElseThrow();
      assertThat(escalated.state()).isEqualTo(RunState.WAITING);
      assertThat(escalated.currentState()).isEqualTo("await-manager");

      // Signal approval -> disburse fails first with RetryAfter(30s) -> retry succeeds -> COMPLETED.
      wf.resumeDirect(
          cx,
          managerToken.forKey(runId),
          new DecisionPayload("APPROVE", "usr_dir"),
          WorkflowOptions.ResumeOptions.create().requireActive());
      plat.run();
      WorkflowViews.RunView retrying = wf.view(cx, runId).orElseThrow();
      assertThat(retrying.state()).isEqualTo(RunState.RETRYING);

      clock.advance(Duration.ofSeconds(31));
      plat.run();
      WorkflowViews.RunDetail detail = wf.detail(cx, runId, false).orElseThrow();
      assertThat(detail.run().state()).isEqualTo(RunState.COMPLETED);
      assertThat(detail.transitions()).hasSizeGreaterThanOrEqualTo(5);
      assertThat(detail.mermaid()).contains("stateDiagram-v2").contains("class disburse visited");
    }
  }

  @Test
  void runsStandaloneInsideJvmFunctionRunnerWithDirectSink(@TempDir Path dir) throws Exception {
    // Simulates a JVM Function inside the ingestor runtime: NO App, NO Jetty, NO background threads,
    // NO outbox_messages table — only DataSource, clock, and WorkflowSink.direct bridging
    // ctx.dispatcher() and ctx.events().
    MutableClock clock = new MutableClock(Instant.parse("2026-12-11T12:00:00Z"));
    String jdbcUrl = newDb();
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          default: main
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(jdbcUrl, pg().username(), pg().password()));

    // Apply only the workflow migration (no outbox table needed in direct function mode!).
    App migrator =
        App.create(
            "billing",
            AppOptions.builder()
                .configDirectory(dir)
                .instantSource(clock)
                .environment(Map.of("APP_ENV", "test"))
                .shutdownHook(false)
                .build());
    Databases.declare(migrator);
    Partitions.declare(migrator);
    Workflows.declare(migrator);

    try (Running<Database> running =
        migrator.start(
            boot -> {
              Databases dbs = Databases.build(boot);
              Partitions.Builder pb = Partitions.builder(boot, dbs);
              for (var tbl : Workflows.tables(Retention.dropAfter(Duration.ofDays(90)))) {
                pb.table(tbl);
              }
              pb.build();
              return dbs.defaultInstance();
            })) {
      Deque<DispatchJob> dispatched = new ArrayDeque<>();
      List<DomainEvent> emittedEvents = new ArrayList<>();

      WorkflowSink functionSink =
          WorkflowSink.direct(
              (cx, job) -> dispatched.addLast(job), (cx, ev) -> emittedEvents.add(ev));

      Workflows fnWf =
          Workflows.forFunction(
              "billing",
              URI.create("https://functions.internal/billing.dunning/workflows"),
              running.services().dataSource(),
              clock,
              functionSink);

      WorkflowKind<String, String, String> dunningKind =
          WorkflowKind.builder("invoice-dunning", String.class, String.class, String.class)
              .initialState("send-reminder")
              .build();
      WorkflowSpec<String, String, String> dunningSpec =
          WorkflowSpec.define(dunningKind, inv -> inv)
              .externalState(
                  "send-reminder",
                  ctx -> Transition.sleep(Duration.ofDays(3), "final-notice", ctx.data()),
                  StateOptions.builder().transitionsTo("final-notice").build())
              .txState(
                  "final-notice",
                  ctx -> Transition.complete("notified:" + ctx.data(), ctx.data()),
                  StateOptions.builder().terminal().build());
      fnWf.register(dunningSpec);

      Context fnCx =
          Context.ofService(new ClientId("acme"), new PrincipalId("svc_fn_billing"));

      // Function HTTP handler starts the workflow directly:
      String runId =
          fnWf.startDirect(fnCx, dunningKind, "inv_77", WorkflowOptions.StartOptions.create());
      assertThat(dispatched).hasSize(1);

      // Function webhook handler receives the wake dispatch job -> sleeps 3 days:
      DispatchJob wake1 = dispatched.removeFirst();
      assertThat(fnWf.deliver(fnCx, WorkflowDelivery.fromJson(wake1.payload())))
          .isEqualTo(WorkflowDisposition.ACK);
      assertThat(fnWf.view(fnCx, runId).orElseThrow().state()).isEqualTo(RunState.SLEEPING);
      assertThat(dispatched).hasSize(1);
      DispatchJob wake2 = dispatched.removeFirst();
      assertThat(wake2.scheduledFor()).isEqualTo(clock.instant().plus(Duration.ofDays(3)));

      // 3 days later, platform delivers wake2 to the function -> completes and emits WorkflowEnded!
      clock.advance(Duration.ofDays(3));
      assertThat(fnWf.deliver(fnCx, WorkflowDelivery.fromJson(wake2.payload())))
          .isEqualTo(WorkflowDisposition.ACK);
      assertThat(fnWf.view(fnCx, runId).orElseThrow().state()).isEqualTo(RunState.COMPLETED);
      assertThat(emittedEvents)
          .singleElement()
          .isInstanceOfSatisfying(
              WorkflowViews.WorkflowEnded.class,
              ended -> {
                assertThat(ended.runId()).isEqualTo(runId);
                assertThat(ended.state()).isEqualTo("COMPLETED");
                assertThat(ended.metadata().type()).isEqualTo("billing:workflow:run:ended");
              });
    }
  }
}
