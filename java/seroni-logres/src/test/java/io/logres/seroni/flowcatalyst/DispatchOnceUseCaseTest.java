package io.logres.seroni.flowcatalyst;

import static io.logres.seroni.flowcatalyst.Receiving.NOW;
import static io.logres.seroni.flowcatalyst.Receiving.SECRET;
import static io.logres.seroni.flowcatalyst.Receiving.TS;
import static io.logres.seroni.flowcatalyst.Receiving.sign;
import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.usecase.AggregateId;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.ModuleStep;
import io.logres.seroni.usecase.Plan;
import io.logres.seroni.usecase.Tx;
import io.logres.seroni.usecase.UseCase;
import io.logres.seroni.usecase.UseCaseError;
import io.logres.seroni.usecase.UseCaseResult;
import io.logres.seroni.usecase.UseCases;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * {@link DispatchDelivery#once} composed with a use case run in its transaction (write-path
 * contract, section 4a, friction F13): the handler's record, the use case's events and audit row
 * commit together or not at all.
 */
class DispatchOnceUseCaseTest {

  static final String TYPE = "orders:billing:invoice:created";
  static final EventType SENT = new EventType("orders", "billing", "invoice", "sent");

  record InvoiceId(String value) implements AggregateId {}

  record SendInvoice(String invoiceId) {}

  record InvoiceSent(EventMetadata metadata, String invoiceId) implements DomainEvent {}

  static PostgresFixture pg;

  @TempDir Path dir;

  final AtomicInteger useCaseRuns = new AtomicInteger();
  final List<String> afterCommit = new CopyOnWriteArrayList<>();
  final List<OnceResult<?>> outcomes = new CopyOnWriteArrayList<>();
  FakePlatform platform;
  Running<Routes> app;
  Database database;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stopPostgres() {
    pg.close();
  }

  @BeforeEach
  void setUp() throws IOException {
    pg.reset();
    platform = FakePlatform.start();
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()));
  }

  @AfterEach
  void tearDown() {
    if (app != null) {
      app.close();
    }
    platform.close();
  }

  private UseCase<SendInvoice, InvoiceSent> sendInvoice(Events events) {
    return UseCase.named("send-invoice", SendInvoice.class, InvoiceSent.class)
        .authorize((ctx, cmd) -> java.util.Optional.empty())
        .execute(
            (ctx, cmd) -> {
              useCaseRuns.incrementAndGet();
              return Plan.emit(new InvoiceSent(events.metadata(ctx, SENT, new InvoiceId(cmd.invoiceId())), cmd.invoiceId()))
                  .andStep(
                      ModuleStep.afterCommit(
                          () ->
                              afterCommit.add(
                                  "job " + cmd.invoiceId() + ": once=" + count("fw_dispatch_once")
                                      + " events=" + count("outbox_messages WHERE type = 'EVENT'"))));
            });
  }

  /** The handler: once per job, the use case in the same transaction; optionally fails afterwards. */
  private void start(boolean failAfterTheUseCase) {
    start(failAfterTheUseCase, 0);
  }

  /** As above; {@code refusals} is how many times a second use case in the work refuses first. */
  private void start(boolean failAfterTheUseCase, int refusals) {
    AtomicInteger refused = new AtomicInteger();
    AtomicInteger deliveries = new AtomicInteger();
    App fw =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(Receiving.env(platform))
                .instantSource(() -> NOW)
                .build());
    Databases.declare(fw);
    UseCases.declare(fw);
    FlowCatalyst.declare(fw);
    app =
        fw.start(
            b -> {
              Routes routes = new Routes();
              Database db = Databases.build(b).defaultInstance();
              database = db;
              UseCases useCases = UseCases.build(b, db);
              Events events = Events.create(b);
              FlowCatalyst.Service fc = FlowCatalyst.builder(b).routes(routes).database(db).build();
              fc.receivers()
                  .onDispatch(
                      TYPE,
                      (ctx, d) -> {
                        OnceResult<UseCaseResult<InvoiceSent>> once =
                            d.once(
                                db,
                                "send-invoice",
                                connection -> {
                                  UseCaseResult<InvoiceSent> result =
                                      useCases.run(
                                          sendInvoice(events), ctx, new SendInvoice("42"), Tx.of(connection));
                                  if (failAfterTheUseCase && deliveries.incrementAndGet() == 1) {
                                    throw new IllegalStateException("the notification service is down");
                                  }
                                  if (refused.getAndIncrement() < refusals) {
                                    return new UseCaseResult.Failed<>(
                                        UseCaseError.businessRule("PERIOD_CLOSED", "The period is closed."));
                                  }
                                  return result;
                                });
                        outcomes.add(once);
                        return once instanceof OnceResult.Failed<?>
                            ? DispatchResult.defer()
                            : DispatchResult.ack();
                      });
              return routes;
            });
  }

  private int deliver(String job) {
    String body = "{\"id\":\"" + job + "\",\"type\":\"" + TYPE + "\",\"attemptNumber\":1}";
    return TestClient.of(app.services())
        .post("/fc/dispatch")
        .header("X-Dispatch-Job-Id", job)
        .header("X-Event-Type", TYPE)
        .header("X-FlowCatalyst-Client", "clt_1:acme")
        .header("X-FlowCatalyst-Signature", sign(SECRET, TS, body))
        .header("X-FlowCatalyst-Timestamp", TS)
        .body(body)
        .send()
        .status();
  }

  private static String count(String table) {
    return pg.query("SELECT count(*) FROM " + table);
  }

  @Test
  void theRecordTheEventAndTheAuditRowCommitTogetherAndARedeliveryDoesNothing() {
    start(false);

    assertThat(deliver("dj_1")).isEqualTo(200);
    assertThat(count("fw_dispatch_once")).isEqualTo("1");
    assertThat(count("outbox_messages WHERE type = 'EVENT'")).isEqualTo("1");
    assertThat(count("outbox_messages WHERE type = 'AUDIT_LOG'")).isEqualTo("1");

    assertThat(deliver("dj_1")).isEqualTo(200); // the platform delivers it again
    assertThat(useCaseRuns).hasValue(1);
    assertThat(count("outbox_messages")).isEqualTo("2");
  }

  @Test
  void workThatFailsAfterTheUseCaseRollsTheUseCaseBackAndTheRetryDoesItOnce() {
    start(true);

    assertThat(deliver("dj_2")).isNotEqualTo(200); // the platform will retry
    assertThat(count("fw_dispatch_once")).isEqualTo("0");
    assertThat(count("outbox_messages")).as("the use case's rows were rolled back with the record").isEqualTo("0");

    assertThat(deliver("dj_2")).isEqualTo(200);
    assertThat(count("fw_dispatch_once")).isEqualTo("1");
    assertThat(count("outbox_messages WHERE type = 'EVENT'")).isEqualTo("1");
    assertThat(useCaseRuns).hasValue(2);
  }

  @Test
  void theUseCasesAfterCommitFunctionRunsWhenOnceCommitsAndNotBefore() {
    start(false);

    assertThat(deliver("dj_3")).isEqualTo(200);
    // it saw the committed record and event: it ran after the commit of `once`, not at the savepoint
    assertThat(afterCommit).containsExactly("job 42: once=1 events=1");

    assertThat(deliver("dj_3")).isEqualTo(200); // a redelivery: the work does not run, so neither does it
    assertThat(afterCommit).hasSize(1);
  }

  @Test
  void theUseCasesAfterCommitFunctionDoesNotRunWhenTheWorkThrowsAndRunsOnTheRetry() {
    start(true);

    assertThat(deliver("dj_4")).isNotEqualTo(200);
    assertThat(afterCommit).as("the work threw, so the transaction was rolled back").isEmpty();

    assertThat(deliver("dj_4")).isEqualTo(200);
    assertThat(afterCommit).containsExactly("job 42: once=1 events=1");
  }

  @Test
  void workThatReturnsAFailedUseCaseIsNotDoneAndARedeliveryRunsItAgain() {
    start(false, 1);

    deliver("dj_5");
    assertThat(outcomes).hasSize(1);
    assertThat(outcomes.getFirst())
        .isInstanceOfSatisfying(
            OnceResult.Failed.class, f -> assertThat(f.error().code()).isEqualTo("PERIOD_CLOSED"));
    assertThat(count("fw_dispatch_once")).as("no record of work that failed").isEqualTo("0");
    assertThat(count("outbox_messages")).as("what the work wrote before it failed").isEqualTo("0");
    assertThat(afterCommit).isEmpty();

    deliver("dj_5");
    assertThat(outcomes.getLast()).isInstanceOf(OnceResult.Ran.class);
    assertThat(count("fw_dispatch_once")).isEqualTo("1");
    assertThat(useCaseRuns).hasValue(2);
  }

  @Test
  void aUseCaseThatChangesNothingIsDone() throws Exception {
    start(false);
    DispatchDelivery d =
        new DispatchDelivery(
            "dj_6", TYPE, 1, null, null, null, CorrelationId.generate(), null, List.of(), false, null, new byte[0]);
    UseCaseResult<InvoiceSent> unchanged = new UseCaseResult.Unchanged<>();

    assertThat(d.once(database, "nothing-to-do", tx -> unchanged)).isEqualTo(new OnceResult.Ran<>(unchanged));
    assertThat(d.once(database, "nothing-to-do", tx -> unchanged)).isEqualTo(new OnceResult.AlreadyDone<>());
  }
}
