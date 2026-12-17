package io.logres.seroni.flowcatalyst;

import static io.logres.seroni.flowcatalyst.Receiving.NOW;
import static io.logres.seroni.flowcatalyst.Receiving.SECRET;
import static io.logres.seroni.flowcatalyst.Receiving.TS;
import static io.logres.seroni.flowcatalyst.Receiving.sign;
import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.context.PrincipalKind;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.usecase.AggregateId;
import io.logres.seroni.usecase.Authorize;
import io.logres.seroni.usecase.DispatchJob;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.Plan;
import io.logres.seroni.usecase.UseCase;
import io.logres.seroni.usecase.UseCaseError;
import io.logres.seroni.usecase.UseCaseResult;
import io.logres.seroni.usecase.UseCases;
import java.io.IOException;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * End to end over PostgreSQL (flowcatalyst contract section 4b): a use case run by a receiver
 * writes outbox rows that name the application's service principal and the delivered message as
 * the cause. The rows are read back from {@code outbox_messages}, as the platform's processor would
 * send them.
 */
class ReceiverOutboxTest {

  static final String TYPE = "orders:billing:invoice:created";
  static final String JOB = "dj_0HZXEQ5Y8JY5Z";
  static final EventType SENT = new EventType("orders", "billing", "invoice", "sent");
  static final JsonMapper JSON = JsonMapper.builder().build();

  record InvoiceId(String value) implements AggregateId {}

  record SendInvoice(String invoiceId) {}

  record InvoiceSent(EventMetadata metadata, String invoiceId) implements DomainEvent {}

  record Rig(Routes routes, UseCases useCases, Events events) {}

  static PostgresFixture pg;

  @TempDir Path dir;

  FakePlatform platform;
  Running<Rig> app;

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

  /** Sends the invoice as whoever the context names; only a service principal may. */
  private static UseCase<SendInvoice, InvoiceSent> sendInvoice(Events events) {
    return UseCase.named("send-invoice", SendInvoice.class, InvoiceSent.class)
        .authorize(
            (ctx, cmd) ->
                ctx.principalKind() == PrincipalKind.SERVICE
                    ? Optional.empty()
                    : Optional.of(UseCaseError.authorization("NOT_A_SERVICE", "only the service sends invoices")))
        .execute(
            (ctx, cmd) ->
                Plan.emit(
                    new InvoiceSent(
                        events.metadata(ctx, SENT, new InvoiceId(cmd.invoiceId())), cmd.invoiceId())));
  }

  private void start(java.util.function.Consumer<Receivers> registrar) {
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
              UseCases useCases = UseCases.build(b, db);
              Events events = Events.create(b);
              FlowCatalyst.Service fc = FlowCatalyst.builder(b).routes(routes).database(db).build();
              registrar.accept(fc.receivers());
              return new Rig(routes, useCases, events);
            });
  }

  private TestClient client() {
    return TestClient.of(app.services().routes());
  }

  private UseCaseResult<InvoiceSent> run(Context ctx, String invoiceId) {
    return app.services().useCases().run(sendInvoice(app.services().events()), ctx, new SendInvoice(invoiceId));
  }

  private static JsonNode row(String type) {
    return JSON.readTree(pg.query("SELECT payload FROM outbox_messages WHERE type = '" + type + "'"));
  }

  private static Map<String, String> contextData(JsonNode event) {
    Map<String, String> out = new LinkedHashMap<>();
    for (JsonNode entry : event.path("contextData")) {
      out.put(entry.path("key").asString(), entry.path("value").asString());
    }
    return out;
  }

  @Test
  void aDispatchJobsUseCaseWritesTheServicePrincipalAndTheJobAsCause() {
    AtomicReference<UseCaseResult<InvoiceSent>> result = new AtomicReference<>();
    start(
        r ->
            r.onDispatch(
                TYPE,
                (ctx, d) -> {
                  result.set(run(ctx, "42"));
                  return DispatchResult.ack();
                }));
    String body = "{\"id\":\"" + JOB + "\",\"type\":\"" + TYPE + "\",\"attemptNumber\":1,\"correlationId\":\"corr-7\"}";
    TestClient client = client();
    TestResponse r =
        client
            .post("/fc/dispatch")
            .header("X-Dispatch-Job-Id", JOB)
            .header("X-Event-Type", TYPE)
            .header("X-FlowCatalyst-Client", "clt_1:acme")
            .header("X-FlowCatalyst-Signature", sign(SECRET, TS, body))
            .header("X-FlowCatalyst-Timestamp", TS)
            .body(body)
            .send();
    assertThat(r.status()).isEqualTo(200);
    assertThat(result.get()).isInstanceOf(UseCaseResult.Committed.class);

    JsonNode event = row("EVENT");
    assertThat(event.path("type").asString()).isEqualTo("orders:billing:invoice:sent");
    assertThat(event.path("causationId").asString()).isEqualTo(JOB);
    assertThat(event.path("correlationId").asString()).isEqualTo("corr-7");
    assertThat(event.path("clientCode").asString()).isEqualTo("acme");
    assertThat(contextData(event))
        .containsEntry("principalId", FakePlatform.SERVICE_PRINCIPAL)
        .containsEntry("executionId", JOB);

    JsonNode audit = row("AUDIT_LOG");
    // the platform refuses an audit item without a principal (audit_batch.go, "principalId is required")
    assertThat(audit.path("principalId").asString()).isEqualTo(FakePlatform.SERVICE_PRINCIPAL);
    assertThat(audit.path("operation").asString()).isEqualTo("send-invoice");
    assertThat(audit.path("correlationId").asString()).isEqualTo("corr-7");
    assertThat(audit.path("clientCode").asString()).isEqualTo("acme");
    // the platform's audit item has no causation field; the event carries the job
    assertThat(audit.has("causationId")).isFalse();
  }

  @Test
  void aScheduledJobsUseCaseWritesTheServicePrincipalAndTheInstanceAsCause() throws Exception {
    start(
        r ->
            r.onScheduledJob(
                "nightly-invoices",
                (ctx, f) -> {
                  UseCaseResult<InvoiceSent> result = run(ctx, "43");
                  return result instanceof UseCaseResult.Committed<InvoiceSent>
                      ? JobResult.success()
                      : JobResult.failure(result.toString());
                },
                JobOptions.alwaysConcurrent()));
    String body =
        """
        {"jobId":"sj_1","jobCode":"nightly-invoices","instanceId":"sji_0HZXEQ5Y8JY5Z",\
        "firedAt":"2026-10-09T12:00:00Z","triggerKind":"CRON","correlationId":"corr-8",\
        "tracksCompletion":true,"concurrent":true}""";
    TestResponse r =
        client()
            .post("/fc/scheduled-jobs")
            .header("X-FlowCatalyst-Signature", sign(SECRET, TS, body))
            .header("X-FlowCatalyst-Timestamp", TS)
            .body(body)
            .send();
    assertThat(r.status()).isEqualTo(202);
    JsonNode completion = platform.awaitInstanceCalls("complete", 1, 10_000).getFirst().json();
    assertThat(completion.path("status").asString()).isEqualTo("SUCCESS");

    JsonNode event = row("EVENT");
    assertThat(event.path("causationId").asString()).isEqualTo("sji_0HZXEQ5Y8JY5Z");
    assertThat(event.path("correlationId").asString()).isEqualTo("corr-8");
    // the firing's client is Receivers.PLATFORM_CLIENT, which names no platform client: no
    // clientCode (write-path contract section 7, amended 2026-11-18)
    assertThat(event.has("clientCode")).isFalse();
    assertThat(contextData(event))
        .containsEntry("principalId", FakePlatform.SERVICE_PRINCIPAL)
        .containsEntry("executionId", "sji_0HZXEQ5Y8JY5Z");
    JsonNode audit = row("AUDIT_LOG");
    assertThat(audit.path("principalId").asString()).isEqualTo(FakePlatform.SERVICE_PRINCIPAL);
    assertThat(audit.has("clientCode")).isFalse();
  }

  static final String EXPORT = "orders:billing:export";

  record RequestExport(String invoiceId) {}

  /** Plans a dispatch job for the receiver of this same application, in the caller's context. */
  private static UseCase<RequestExport, InvoiceSent> requestExport(Events events) {
    return UseCase.named("request-export", RequestExport.class, InvoiceSent.class)
        .authorize(Authorize.PUBLIC)
        .execute(
            (ctx, cmd) ->
                Plan.emit(new InvoiceSent(events.metadata(ctx, SENT, new InvoiceId(cmd.invoiceId())), cmd.invoiceId()))
                    .andDispatch(
                        DispatchJob.builder(EXPORT, URI.create("https://orders.example.com/fc/dispatch"))
                            .jsonPayload(Map.of("invoiceId", cmd.invoiceId()))
                            .build()));
  }

  /** The job's journey: a use case in {@code made}'s context, the outbox row, the platform's delivery. */
  private Context deliverJobMadeIn(ClientId made) {
    AtomicReference<Context> received = new AtomicReference<>();
    AtomicReference<UseCaseResult<InvoiceSent>> ran = new AtomicReference<>();
    start(
        r ->
            r.onDispatch(
                EXPORT,
                (ctx, d) -> {
                  received.set(ctx);
                  ran.set(run(ctx, "51"));
                  return DispatchResult.ack();
                }));
    Context caller =
        Context.of(made).withPrincipal(new PrincipalId("prn_0HUMANUSER001"), PrincipalKind.USER);
    assertThat(app.services().useCases().run(requestExport(app.services().events()), caller, new RequestExport("51")))
        .isInstanceOf(UseCaseResult.Committed.class);

    String item = pg.query("SELECT payload FROM outbox_messages WHERE type = 'DISPATCH_JOB'");
    pg.execute("DELETE FROM outbox_messages");
    TestResponse r =
        ReceiverTesting.deliver(client(), SECRET, NOW, ReceiverTesting.Delivery.ofJob(item));
    assertThat(r.status()).isEqualTo(200);
    assertThat(ran.get()).isInstanceOf(UseCaseResult.Committed.class);
    return received.get();
  }

  @Test
  void aJobMadeInAClientsContextIsReceivedAsThatClient() {
    Context received = deliverJobMadeIn(new ClientId("acme"));

    assertThat(received.client()).isEqualTo(new ClientId("acme"));
    assertThat(received.principalKind()).isEqualTo(PrincipalKind.SERVICE);
    // the receiving use case's own writes are the client's
    assertThat(row("EVENT").path("clientCode").asString()).isEqualTo("acme");
    assertThat(row("AUDIT_LOG").path("clientCode").asString()).isEqualTo("acme");
  }

  @Test
  void aJobMadeInThePlatformsContextIsReceivedAsThePlatform() {
    Context received = deliverJobMadeIn(ClientId.PLATFORM);

    assertThat(received.client()).isEqualTo(Receivers.PLATFORM_CLIENT);
  }

  @Test
  void withoutTheServicePrincipalNothingIsWritten() {
    platform.tokenPrincipal("prn_0HUMANUSER001", "USER");
    start(
        r ->
            r.onDispatch(
                TYPE,
                (ctx, d) -> {
                  run(ctx, "44");
                  return DispatchResult.ack();
                }));
    String body = "{\"id\":\"" + JOB + "\",\"type\":\"" + TYPE + "\",\"attemptNumber\":1}";
    TestResponse r =
        client()
            .post("/fc/dispatch")
            .header("X-Dispatch-Job-Id", JOB)
            .header("X-Event-Type", TYPE)
            .header("X-FlowCatalyst-Signature", sign(SECRET, TS, body))
            .header("X-FlowCatalyst-Timestamp", TS)
            .body(body)
            .send();
    assertThat(r.status()).isEqualTo(503);
    assertThat(pg.query("SELECT count(*) FROM outbox_messages")).isEqualTo("0");
  }
}
