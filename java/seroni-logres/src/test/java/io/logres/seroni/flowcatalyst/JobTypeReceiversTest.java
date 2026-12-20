package io.logres.seroni.flowcatalyst;

import static io.logres.seroni.flowcatalyst.Receiving.NOW;
import static io.logres.seroni.flowcatalyst.Receiving.SECRET;
import static io.logres.seroni.flowcatalyst.Receiving.TS;
import static io.logres.seroni.flowcatalyst.Receiving.sign;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.App;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.usecase.JobType;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Consumer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Declared job types on the receiving side and in the module's list (write-path contract section 7b). */
class JobTypeReceiversTest {

  record ExportRequest(String invoiceId, int copies) {}

  record Reminder(String orderId) {}

  static final JobType<ExportRequest> EXPORT = JobType.of("orders:billing:export", ExportRequest.class);
  static final JobType<Reminder> REMINDER = JobType.of("orders:sales:payment-reminder", Reminder.class);
  /** A job type of another application, received here. */
  static final JobType<Reminder> SYNC = JobType.of("billing:invoices:sync", Reminder.class);

  @TempDir Path dir;

  FakePlatform platform;
  Running<Receiving.Rig> app;

  @BeforeEach
  void setUp() {
    platform = FakePlatform.start();
  }

  @AfterEach
  void tearDown() {
    if (app != null) {
      app.close();
    }
    platform.close();
  }

  private Running<Receiving.Rig> start(Consumer<Receivers> handlers, Contributor... contributors) {
    App fw =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(Receiving.env(platform))
                .instantSource(() -> NOW)
                .build());
    FlowCatalyst.declare(fw);
    for (Contributor c : contributors) {
      c.declare(fw);
    }
    return fw.start(
        b -> {
          Routes routes = new Routes();
          FlowCatalyst.Service fc = FlowCatalyst.builder(b).routes(routes).build();
          handlers.accept(fc.receivers());
          return new Receiving.Rig(fc, routes, null, null);
        });
  }

  private StartupException startupFailure(Consumer<Receivers> handlers, Contributor... contributors) {
    Throwable t = catchThrowable(() -> start(handlers, contributors).close());
    assertThat(t).isInstanceOf(StartupException.class);
    return (StartupException) t;
  }

  private static TestResponse post(TestClient client, String path, String code, String dataJson) {
    String body =
        "{\"id\":\"dj_1\",\"type\":\""
            + code
            + "\",\"attemptNumber\":1,\"source\":\"orders:billing\",\"correlationId\":\"corr-1\","
            + "\"clientId\":\"clt_1\",\"clientCode\":\"acme\",\"data\":"
            + dataJson
            + "}";
    return client
        .post(path)
        .header("Content-Type", "application/json")
        .header("X-Dispatch-Job-Id", "dj_1")
        .header("X-Event-Type", code)
        .header("X-FlowCatalyst-Client", "clt_1:acme")
        .header("X-FlowCatalyst-Timestamp", TS)
        .header("X-FlowCatalyst-Signature", sign(SECRET, TS, body))
        .body(body)
        .send();
  }

  @Test
  void onJobDeliversTheTypedPayloadAndRegistersExactlyTheCode() {
    List<ExportRequest> exports = new CopyOnWriteArrayList<>();
    List<Reminder> reminders = new CopyOnWriteArrayList<>();
    app =
        start(
            r -> {
              r.onJob(
                  EXPORT,
                  (ctx, delivery, data) -> {
                    exports.add(data);
                    return DispatchResult.ack();
                  });
              r.onJob(
                  "reminders",
                  REMINDER,
                  (ctx, delivery, data) -> {
                    reminders.add(data);
                    return DispatchResult.ack();
                  });
            });
    TestClient client = Receiving.client(app);

    TestResponse export = post(client, "/fc/dispatch", EXPORT.code(), "{\"invoiceId\":\"inv_9\",\"copies\":2}");
    assertThat(export.status()).isEqualTo(200);
    assertThat(export.tree().get("ack").asBoolean()).isTrue();
    assertThat(post(client, "/fc/dispatch/reminders", REMINDER.code(), "{\"orderId\":\"ord_20\"}").status())
        .isEqualTo(200);
    assertThat(exports).containsExactly(new ExportRequest("inv_9", 2));
    assertThat(reminders).containsExactly(new Reminder("ord_20"));

    // exactly the code: not a family, not a longer code, not another endpoint
    String data = "{\"invoiceId\":\"inv_9\",\"copies\":1}";
    for (String[] c :
        new String[][] {
          {"/fc/dispatch", "orders:billing:export:again"},
          {"/fc/dispatch", "orders:billing"},
          {"/fc/dispatch/reminders", EXPORT.code()}
        }) {
      TestResponse r = post(client, c[0], c[1], data);
      assertThat(r.status()).as(c[1]).isEqualTo(422);
      assertThat(r.tree().get("message").asString()).as(c[1]).startsWith("no handler");
    }
    assertThat(exports).hasSize(1);
  }

  /** Data of another shape is answered as the mail-outcome and other typed receivers answer. */
  @Test
  void aJobOfAnotherShapeIsRejectedWithTheDecodeFailure() {
    List<String> ran = new CopyOnWriteArrayList<>();
    app =
        start(
            r ->
                r.onJob(
                    EXPORT,
                    (ctx, delivery, data) -> {
                      ran.add("ran");
                      return DispatchResult.ack();
                    }));
    TestClient client = Receiving.client(app);
    for (String data : new String[] {"{\"invoiceId\":7,\"copies\":\"two\"}", "[1]", "null"}) {
      TestResponse r = post(client, "/fc/dispatch", EXPORT.code(), data);
      assertThat(r.status()).as(data).isEqualTo(422);
      assertThat(r.header("FlowCatalyst-Outcome")).as(data).isEqualTo("reject");
      assertThat(r.tree().get("message").asString())
          .as(data)
          .isEqualTo(
              "the data of orders:billing:export does not decode into "
                  + ExportRequest.class.getName());
    }
    assertThat(ran).isEmpty();
  }

  @Test
  void aDuplicateJobTypeCodeIsRefusedAtStartUp() {
    JobType<Reminder> other = JobType.of(EXPORT.code(), Reminder.class);
    // declared twice
    StartupException twice =
        startupFailure(
            r -> {},
            Contributor.of("billing", d -> d.jobTypes(EXPORT)),
            Contributor.of("exports", d -> d.jobTypes(EXPORT)));
    Problem p = twice.problems().getFirst();
    assertThat(p.module()).isEqualTo("exports");
    assertThat(p.message()).contains("duplicate job type, already declared by module 'billing'");

    // declared with one payload, received with another
    app =
        start(
            r ->
                assertThat(
                        catchThrowable(
                            () -> r.onJob(other, (ctx, delivery, data) -> DispatchResult.ack())))
                    .isInstanceOf(IllegalArgumentException.class)
                    .hasMessage(
                        "job type 'orders:billing:export' is declared by module 'billing' with payload "
                            + ExportRequest.class.getName()
                            + " and cannot be received with payload "
                            + Reminder.class.getName()
                            + ": one code has one payload type"),
            Contributor.of("billing", d -> d.jobTypes(EXPORT)));
    app.close();
    app = null;

    // received on two endpoints with two payloads; and twice on one endpoint
    app =
        start(
            r -> {
              r.onJob(EXPORT, (ctx, delivery, data) -> DispatchResult.ack());
              assertThatIllegalArgumentException()
                  .isThrownBy(() -> r.onJob("exports", other, (ctx, delivery, data) -> DispatchResult.ack()))
                  .withMessageContaining("is received on the default endpoint with payload " + ExportRequest.class.getName());
              assertThatIllegalArgumentException()
                  .isThrownBy(() -> r.onJob(EXPORT, (ctx, delivery, data) -> DispatchResult.ack()))
                  .withMessageContaining("a dispatch handler for 'orders:billing:export' is already registered");
              // the same job type on several endpoints is allowed
              r.onJob("exports", EXPORT, (ctx, delivery, data) -> DispatchResult.ack());
              assertThatIllegalArgumentException()
                  .isThrownBy(() -> r.onJob("Bad Name", EXPORT, (ctx, delivery, data) -> DispatchResult.ack()));
            });
  }

  @Test
  void aDeclaredJobTypeMustBeTheApplicationsOwn() {
    StartupException e =
        startupFailure(r -> {}, Contributor.of("billing", d -> d.jobTypes(EXPORT, SYNC)));
    assertThat(e.problems()).hasSize(1);
    Problem p = e.problems().getFirst();
    assertThat(p.key()).isEqualTo("billing:invoices:sync");
    assertThat(p.module()).isEqualTo("billing");
    assertThat(p.message())
        .contains(
            "job type code must start with the application 'orders': the platform creates a job only"
                + " under the code of the application that sends it");
  }

  /** One entry per code: declared (sent) and received job types, sorted by code. */
  @Test
  void theJobTypesAreListed() {
    app =
        start(
            r -> {
              r.onJob(
                  "reminders",
                  REMINDER,
                  (ctx, delivery, data) -> DispatchResult.ack());
              r.onJob("sync", SYNC, (ctx, delivery, data) -> DispatchResult.ack());
              r.onJob(SYNC, (ctx, delivery, data) -> DispatchResult.ack());
            },
            Contributor.of("billing", d -> d.jobTypes(EXPORT)),
            Contributor.of("sales", d -> d.jobTypes(REMINDER)));
    assertThat(app.services().fc().jobTypes())
        .containsExactly(
            new JobTypeEntry("billing:invoices:sync", Reminder.class.getName(), null, List.of("", "sync")),
            new JobTypeEntry("orders:billing:export", ExportRequest.class.getName(), "billing", List.of()),
            new JobTypeEntry(
                "orders:sales:payment-reminder",
                Reminder.class.getName(),
                "sales",
                List.of("reminders")));
  }
}
