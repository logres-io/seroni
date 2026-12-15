package io.logres.seroni.examples.ticketstrial;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.auth.AuthTesting;
import io.logres.seroni.auth.TestOidcProvider;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.flowcatalyst.DefinitionSync;
import io.logres.seroni.flowcatalyst.FakePlatform;
import io.logres.seroni.flowcatalyst.ReceiverTesting;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.metrics.Metrics;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Everything the platform calls into or is told: the definition sync, the dispatch receiver that
 * notifies an assignee (through a fake notification service, with a client's own key), the
 * scheduled-job receiver that runs the SLA sweep, and the gauges. The platform is {@link
 * FakePlatform}, the notification service a local server; nothing leaves the machine.
 */
class TicketsPlatformTest {

  static final JsonMapper JSON = JsonMapper.builder().build();
  static final String ACME_KEY = "key-acme-test-only";

  static PostgresFixture pg;
  static TestOidcProvider provider;

  final AtomicReference<Instant> now = new AtomicReference<>(Instant.now());

  FakePlatform platform;
  NotifierFake notifier;
  Running<TicketsWeb.Services> running;
  TestClient client;

  @BeforeAll
  static void startServices() {
    pg = PostgresFixture.start();
    provider = TestOidcProvider.start(Instant::now);
    provider.client("tickets-web", "", "http://127.0.0.1:4411/auth/callback");
  }

  @AfterAll
  static void stopServices() {
    provider.close();
    pg.close();
  }

  @BeforeEach
  void start() {
    pg.reset();
    now.set(Instant.now());
    platform = FakePlatform.start();
    notifier = NotifierFake.start();
    Map<String, String> env = new HashMap<>();
    env.put("APP_ENV", "test");
    env.put("HTTP_HOST", "127.0.0.1");
    env.put("HTTP_PORT", "0");
    env.put("DATABASE_INSTANCES_MAIN_URL", pg.jdbcUrl());
    env.put("DATABASE_INSTANCES_MAIN_USERNAME", pg.username());
    env.put("DATABASE_INSTANCES_MAIN_PASSWORD", pg.password());
    env.put("AUTH_ISSUER", provider.issuer().toString());
    env.put("AUTH_CLIENT_ID", "tickets-web");
    env.put("AUTH_PUBLIC_BASE_URL", "http://127.0.0.1:4411");
    env.put("FLOWCATALYST_ENABLED", "true");
    env.put("FLOWCATALYST_BASE_URL", platform.baseUrl());
    env.put("FLOWCATALYST_CLIENT_ID", FakePlatform.CLIENT_ID);
    env.put("FLOWCATALYST_CLIENT_SECRET", FakePlatform.CLIENT_SECRET);
    env.put("FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL", "http://tickets.test");
    env.put("FLOWCATALYST_RECEIVERS_SIGNING_SECRET", Deliveries.SECRET);
    env.put("HTTP_CLIENTS_INSTANCES_NOTIFIER_BASE_URL", notifier.baseUrl());
    env.put("TICKETS_NOTIFY_ACME__NOTIFY_KEY", ACME_KEY); // globex has none
    running =
        TicketsWeb.start(
            AppOptions.builder()
                .configDirectory(Path.of("config"))
                .environment(env)
                .instantSource(now::get)
                .build(),
            a -> a,
            new TicketsWeb.Tuning(TicketsWeb.COMMENT_LIMIT, Duration.ofMillis(50)));
    client = running.services().http().testClient();
  }

  @AfterEach
  void stop() {
    running.close();
    notifier.close();
    platform.close();
  }

  // ---- helpers ---------------------------------------------------------------------------------

  String person(String clientCode, String id, String role) {
    return Deliveries.sessionCookie(
        running.services().sessions(),
        now.get(),
        AuthTesting.clientUser(id, "clt_" + clientCode, clientCode, "tickets-trial:" + role));
  }

  String open(String cookie, String subject, String priority) {
    TestResponse r =
        client.post("/api/tickets").header("Cookie", cookie).header("Sec-Fetch-Site", "same-origin")
            .jsonBody("{\"subject\":\"" + subject + "\",\"description\":\"d\",\"priority\":\"" + priority + "\"}").send();
    assertThat(r.status()).as(r.body()).isEqualTo(201);
    return r.tree().get("id").asString();
  }

  void assign(String cookie, String ticketId, String assignee) {
    TestResponse r =
        client.post("/api/tickets/" + ticketId + "/assign").header("Cookie", cookie).header("Sec-Fetch-Site", "same-origin")
            .jsonBody("{\"assigneeId\":\"" + assignee + "\"}").send();
    assertThat(r.status()).as(r.body()).isEqualTo(200);
  }

  /** The outbox row of the latest event of a type, as the platform's processor would read it. */
  JsonNode eventRow(String type) {
    return JSON.readTree(
        pg.query(
            "SELECT payload FROM outbox_messages WHERE type = 'EVENT' AND payload::jsonb ->> 'type' = '"
                + type
                + "' ORDER BY created_at DESC, id DESC LIMIT 1"));
  }

  /** What the platform delivers to a subscription for an event row, signed (the framework's helper). */
  TestResponse deliverAssignment(JsonNode event, String jobId) {
    return ReceiverTesting.deliver(client, Deliveries.SECRET, now.get(), ReceiverTesting.Delivery.ofEvent(event.toString(), jobId));
  }

  // ---- the definition sync ---------------------------------------------------------------------

  @Test
  void theSyncSendsTheEventTypesRolesConnectionSubscriptionAndJobInTheOrderTheyDependOn() throws Exception {
    running.services().flowCatalyst().sync().run(DefinitionSync.Mode.APPLY);

    assertThat(platform.syncedResources()).contains("roles", "event-types", "connections", "subscriptions", "scheduled-jobs");
    JsonNode types = syncOf("event-types");
    assertThat(types.toString())
        .contains("tickets-trial:support:ticket:opened")
        .contains("tickets-trial:support:ticket:assigned")
        .contains("tickets-trial:support:ticket:status-changed")
        .contains("tickets-trial:support:ticket:commented")
        .contains("tickets-trial:support:ticket:sla-breached")
        .contains("tickets-trial:support:sla-policy:changed");
    JsonNode roles = syncOf("roles");
    assertThat(roles.toString()).contains("\"name\":\"agent\"").contains("\"name\":\"lead\"").contains("\"name\":\"requester\"");
    assertThat(roles.toString()).contains("tickets-trial:support:sla:manage");
    // the framework added the administrator's role itself, from the admin sections the service registered
    assertThat(roles.toString()).contains("\"name\":\"admin\"").contains("tickets-trial:admin:tickets:view");
    assertThat(syncOf("subscriptions").toString()).contains("http://tickets.test/fc/dispatch").contains("notify-assignee");
    assertThat(syncOf("scheduled-jobs").toString()).contains("sla-sweep").contains("0 * * * * *");
  }

  private JsonNode syncOf(String resource) {
    return platform.syncRequests().stream().filter(r -> r.isSyncOf(resource)).findFirst().orElseThrow().json();
  }

  @Test
  void aDryRunNamesWhatWouldBeSyncedAndSendsNothing() throws Exception {
    platform.clearRequests();
    var report = running.services().flowCatalyst().sync().run(DefinitionSync.Mode.DRY_RUN);

    assertThat(report.toString()).contains("sla-sweep").contains("notify-assignee");
    assertThat(platform.syncRequests()).isEmpty();
  }

  // ---- the dispatch receiver: notify the assignee ----------------------------------------------

  @Test
  void anAssignmentTheUseCaseWroteNotifiesTheAssigneeWithTheClientsOwnKey() {
    String agent = person("acme", "agent_1", "agent");
    String id = open(person("acme", "prn_ada", "requester"), "Printer on fire", "HIGH");
    assign(agent, id, "agent_7");

    TestResponse r = deliverAssignment(eventRow("tickets-trial:support:ticket:assigned"), "dj_0HZXEQ5Y8JY5Z");

    assertThat(r.status()).isEqualTo(200);
    assertThat(r.body()).isEqualTo("{\"ack\":true}");
    assertThat(notifier.received()).hasSize(1);
    NotifierFake.Received call = notifier.received().getFirst();
    assertThat(call.path()).isEqualTo("/notifications");
    assertThat(call.headers().get("Authorization")).isEqualTo("Bearer " + ACME_KEY);
    assertThat(call.headers().get("Idempotency-Key")).isEqualTo("dj_0HZXEQ5Y8JY5Z");
    JsonNode body = JSON.readTree(call.body());
    assertThat(body.get("to").asString()).isEqualTo("agent_7");
    assertThat(body.get("ticketId").asString()).isEqualTo(id);
    assertThat(body.get("subject").asString()).isEqualTo("Printer on fire");
    assertThat(body.get("assignedBy").asString()).isEqualTo("agent_1");
  }

  @Test
  void assigningATicketToYourselfNotifiesNobody() {
    String id = open(person("acme", "prn_ada", "requester"), "Mine", "LOW");
    assign(person("acme", "agent_1", "agent"), id, "agent_1");

    TestResponse r = deliverAssignment(eventRow("tickets-trial:support:ticket:assigned"), "dj_1");

    assertThat(r.status()).isEqualTo(200);
    assertThat(r.body()).isEqualTo("{\"ack\":true}");
    assertThat(notifier.received()).isEmpty();
  }

  @Test
  void aClientWithoutAKeyIsRejectedTerminallyAndTheSecretIsNeverSent() {
    String id = open(person("globex", "prn_gus", "requester"), "Globex printer", "LOW");
    assign(person("globex", "agent_g", "agent"), id, "agent_g2");

    TestResponse r = deliverAssignment(eventRow("tickets-trial:support:ticket:assigned"), "dj_2");

    assertThat(r.status()).isEqualTo(422);
    assertThat(r.header("FlowCatalyst-Outcome")).isEqualTo("reject");
    assertThat(r.body()).doesNotContain(ACME_KEY);
    assertThat(notifier.received()).isEmpty();
  }

  @Test
  void aTroubledNotificationServiceIsTransientAndARefusalIsTerminal() {
    String id = open(person("acme", "prn_ada", "requester"), "Printer", "LOW");
    assign(person("acme", "agent_1", "agent"), id, "agent_7");
    JsonNode event = eventRow("tickets-trial:support:ticket:assigned");

    notifier.answer(500);
    assertThat(deliverAssignment(event, "dj_3").status()).isEqualTo(503); // the platform retries it
    notifier.answer(400);
    TestResponse refused = deliverAssignment(event, "dj_4");
    assertThat(refused.status()).isEqualTo(422);
    assertThat(refused.body()).contains("400").doesNotContain(ACME_KEY);
    notifier.answer(202);
    assertThat(deliverAssignment(event, "dj_5").status()).isEqualTo(200);
  }

  @Test
  void aDeliveryWithoutTheSignatureIsRefusedBeforeAnyHandlerRuns() {
    TestResponse r =
        client.post("/fc/dispatch").header("Content-Type", "application/json")
            .header("X-Dispatch-Job-Id", "dj_9").header("X-Event-Type", "tickets-trial:support:ticket:assigned").body("{}").send();

    assertThat(r.status()).isEqualTo(401);
    assertThat(notifier.received()).isEmpty();
  }

  // ---- the scheduled-job receiver: the SLA sweep ------------------------------------------------

  @Test
  void theSweepFlagsEveryClientsOverdueTicketsAsTheServiceAndReportsWhatItDid() throws Exception {
    String acmeUrgent = open(person("acme", "prn_ada", "requester"), "Acme urgent", "URGENT"); // due in 60 minutes
    String globexUrgent = open(person("globex", "prn_gus", "requester"), "Globex urgent", "URGENT");
    String acmeLow = open(person("acme", "prn_ada", "requester"), "Acme low", "LOW"); // due in two days

    now.set(now.get().plus(Duration.ofMinutes(61)));
    TestResponse fired = ReceiverTesting.fire(client, Deliveries.SECRET, now.get(), TicketsWeb.SLA_SWEEP, "si_1");
    assertThat(fired.status()).isEqualTo(202);

    JsonNode completion = platform.awaitInstanceCalls("complete", 1, 10_000).getFirst().json();
    assertThat(completion.get("status").asString()).isEqualTo("SUCCESS");
    assertThat(completion.toString()).contains("\"flagged\":2");
    assertThat(pg.query("SELECT string_agg(id, ',' ORDER BY id) FROM tickets WHERE breached_at IS NOT NULL")).isEqualTo(acmeUrgent + "," + globexUrgent);
    assertThat(pg.query("SELECT breached_at IS NULL FROM tickets WHERE id = '" + acmeLow + "'")).isEqualTo("t");

    // Each flag is an event in the ticket's own client, written by the service principal, caused by the firing.
    List<String> clients = List.of(pg.query("SELECT string_agg(payload::jsonb ->> 'clientCode', ',' ORDER BY payload::jsonb ->> 'clientCode') FROM outbox_messages WHERE payload::jsonb ->> 'type' = 'tickets-trial:support:ticket:sla-breached'").split(","));
    assertThat(clients).containsExactly("acme", "globex");
    JsonNode breach = eventRow("tickets-trial:support:ticket:sla-breached");
    assertThat(breach.get("causationId").asString()).isEqualTo("si_1");
    assertThat(breach.toString()).contains(FakePlatform.SERVICE_PRINCIPAL);

    // A second firing finds nothing left to do.
    assertThat(ReceiverTesting.fire(client, Deliveries.SECRET, now.get(), TicketsWeb.SLA_SWEEP, "si_2").status()).isEqualTo(202);
    JsonNode second = platform.awaitInstanceCalls("complete", 2, 10_000).get(1).json();
    assertThat(second.toString()).contains("\"flagged\":0");
    assertThat(pg.query("SELECT count(*) FROM outbox_messages WHERE payload::jsonb ->> 'type' = 'tickets-trial:support:ticket:sla-breached'")).isEqualTo("2");
  }

  @Test
  void theSweepHoldsTheOverlapLockOfItsJobCode() throws Exception {
    // The framework takes scheduled-job:<code> from the default lock store around the run: a
    // second replica (here, the same store) cannot run the sweep while the first holds it.
    var store = running.services().locks().defaultInstance();
    var held = store.tryAcquire(io.logres.seroni.locks.LockKey.service("scheduled-job:sla-sweep"), Duration.ofMinutes(1));
    assertThat(held).isInstanceOf(io.logres.seroni.locks.AcquireResult.Acquired.class);

    assertThat(ReceiverTesting.fire(client, Deliveries.SECRET, now.get(), TicketsWeb.SLA_SWEEP, "si_locked").status()).isEqualTo(202);

    JsonNode completion = platform.awaitInstanceCalls("complete", 1, 10_000).getFirst().json();
    assertThat(completion.toString()).contains("lock-held");
  }

  // ---- the gauges ------------------------------------------------------------------------------

  @Test
  void theGaugesFollowTheTicketsAcrossClients() throws Exception {
    open(person("acme", "prn_ada", "requester"), "A", "URGENT");
    open(person("globex", "prn_gus", "requester"), "B", "LOW");
    now.set(now.get().plus(Duration.ofMinutes(61)));
    ReceiverTesting.fire(client, Deliveries.SECRET, now.get(), TicketsWeb.SLA_SWEEP, "si_g");
    platform.awaitInstanceCalls("complete", 1, 10_000);

    Metrics metrics = running.metrics();
    long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
    String text = "";
    while (System.nanoTime() < deadline) {
      text = io.logres.seroni.metrics.PrometheusText.write(metrics.snapshot());
      if (text.contains("tickets_active_count 2\n") && text.contains("tickets_overdue_count 1\n")) {
        break;
      }
      Thread.sleep(25);
    }
    assertThat(text).contains("tickets_active_count 2\n").contains("tickets_overdue_count 1\n");
  }
}
