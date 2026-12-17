package io.logres.seroni.flowcatalyst;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalStateException;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.flowcatalyst.CategoryResult.Outcome;
import io.logres.seroni.flowcatalyst.DefinitionSync.Category;
import io.logres.seroni.flowcatalyst.DefinitionSync.Mode;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

class DefinitionSyncTest {

  @TempDir Path dir;

  private FakePlatform platform;

  private static final List<String> ALL_RESOURCES =
      List.of(
          "roles",
          "event-types",
          "connections",
          "dispatch-pools",
          "subscriptions",
          "processes",
          "scheduled-jobs",
          "docs");

  @BeforeEach
  void startPlatform() {
    platform = FakePlatform.start();
  }

  @AfterEach
  void stopPlatform() {
    platform.close();
  }

  private static Contributor orders() {
    return Contributor.of(
        "orders",
        d ->
            d.eventType("orders:sales:order:placed", "Order placed", "A customer placed an order.")
                .permission("orders:sales:order:read", "Read orders")
                .permission("orders:sales:order:write", "Write orders")
                .permission("orders:sales:order:orphan", "Granted by no role")
                .role("clerk", "orders:sales:order:read", "orders:sales:order:write")
                .connection("main", "Main")
                .dispatchPool(new Definition.DispatchPool("fast", "Fast", null, 300, 5))
                .subscription(
                    Definition.Subscription.of(
                            "on-placed",
                            "On placed",
                            "https://orders.example.com/hooks/placed",
                            "orders:sales:order:placed")
                        .viaConnection("main")
                        .inPool("fast")
                        .withMode(Definition.DeliveryMode.BLOCK_ON_ERROR))
                .process(
                    new Definition.Process(
                        "orders:sales:checkout", "Checkout", null, "graph TD; A-->B", null, List.of("sales")))
                .scheduledJob(Definition.ScheduledJob.of("nightly", "Nightly", "0 0 2 * * *").tracking(true))
                .docs("guide", "# Guide\ntext"));
  }

  private Running<FlowCatalyst.Service> start(Map<String, String> env, Contributor... contributors) {
    App fw =
        App.create(
            "orders",
            AppOptions.builder().configDirectory(dir).environment(env).build());
    FlowCatalyst.declare(fw);
    for (Contributor c : contributors) {
      c.declare(fw);
    }
    return fw.start(b -> FlowCatalyst.builder(b).build());
  }

  private FakePlatform.Recorded call(String resource) {
    return platform.syncRequests().stream()
        .filter(r -> r.isSyncOf(resource))
        .findFirst()
        .orElseThrow(() -> new AssertionError("no sync call for " + resource));
  }

  @Test
  void applySendsEveryCategoryInDependencyOrderWithRemoveUnlistedOff() {
    try (Running<FlowCatalyst.Service> app = start(Contributor.env(platform), orders())) {
      SyncReport report = app.services().sync().run(Mode.APPLY);

      assertThat(platform.syncedResources()).isEqualTo(ALL_RESOURCES);
      for (FakePlatform.Recorded r : platform.syncRequests()) {
        assertThat(r.path()).startsWith("/api/applications/orders/");
        assertThat(r.headers().get("authorization")).startsWith("Bearer ");
        assertThat(platform.issued(r.headers().get("authorization").substring("Bearer ".length()))).isTrue();
        if (r.isSyncOf("docs") || r.isSyncOf("scheduled-jobs")) {
          // these two carry no removeUnlisted query: docs sync has no such parameter
          assertThat(r.query()).doesNotContain("removeUnlisted=true");
        } else {
          assertThat(r.query()).isEqualTo("removeUnlisted=false");
        }
      }
      assertThat(report.mode()).isEqualTo(Mode.APPLY);
      assertThat(report.hasFailures()).isFalse();
      assertThat(report.categories()).extracting(CategoryResult::category).containsExactly(
          Category.ROLES, Category.EVENT_TYPES, Category.CONNECTIONS, Category.DISPATCH_POOLS,
          Category.SUBSCRIPTIONS, Category.PROCESSES, Category.SCHEDULED_JOBS, Category.DOCS);
      CategoryResult roles = report.of(Category.ROLES);
      assertThat(roles.outcome()).isEqualTo(Outcome.SYNCED);
      assertThat(roles.created()).isEqualTo(1);
      assertThat(roles.codes()).containsExactly("clerk");
      assertThat(report.of(Category.DOCS).outcome()).isEqualTo(Outcome.SYNCED);
      assertThat(report.of(Category.DOCS).sent()).isEqualTo(1);
    }
  }

  @Test
  void theBodiesCarryTheDeclaredDefinitions() {
    try (Running<FlowCatalyst.Service> app = start(Contributor.env(platform), orders())) {
      app.services().sync().run(Mode.APPLY);

      JsonNode role = call("roles").json().get("roles").get(0);
      assertThat(role.get("name").asString()).isEqualTo("clerk");
      // the orphan permission is declared but granted by no role, so it is not sent at all
      assertThat(role.get("permissions").valueStream().map(JsonNode::asString))
          .containsExactly("orders:sales:order:read", "orders:sales:order:write");

      JsonNode eventType = call("event-types").json().get("eventTypes").get(0);
      assertThat(eventType.get("code").asString()).isEqualTo("orders:sales:order:placed");
      assertThat(eventType.get("name").asString()).isEqualTo("Order placed");
      assertThat(eventType.get("description").asString()).isEqualTo("A customer placed an order.");

      assertThat(call("connections").json().get("connections").get(0).get("code").asString()).isEqualTo("main");

      JsonNode pool = call("dispatch-pools").json().get("pools").get(0);
      assertThat(pool.get("code").asString()).isEqualTo("fast");
      assertThat(pool.get("rateLimit").asInt()).isEqualTo(300);
      assertThat(pool.get("concurrency").asInt()).isEqualTo(5);

      JsonNode subscription = call("subscriptions").json().get("subscriptions").get(0);
      assertThat(subscription.get("code").asString()).isEqualTo("on-placed");
      assertThat(subscription.get("target").asString()).isEqualTo("https://orders.example.com/hooks/placed");
      assertThat(subscription.get("connectionCode").asString()).isEqualTo("main");
      assertThat(subscription.get("dispatchPoolCode").asString()).isEqualTo("fast");
      assertThat(subscription.get("mode").asString()).isEqualTo("BLOCK_ON_ERROR");
      assertThat(subscription.get("eventTypes").get(0).get("eventTypeCode").asString())
          .isEqualTo("orders:sales:order:placed");
      assertThat(subscription.has("sharedConnection")).isFalse();

      JsonNode process = call("processes").json().get("processes").get(0);
      assertThat(process.get("code").asString()).isEqualTo("orders:sales:checkout");
      assertThat(process.get("body").asString()).isEqualTo("graph TD; A-->B");

      JsonNode jobBody = call("scheduled-jobs").json();
      assertThat(jobBody.get("archiveUnlisted").asBoolean()).isFalse();
      JsonNode job = jobBody.get("jobs").get(0);
      assertThat(job.get("code").asString()).isEqualTo("nightly");
      assertThat(job.get("crons").get(0).asString()).isEqualTo("0 0 2 * * *");
      assertThat(job.get("tracksCompletion").asBoolean()).isTrue();
      assertThat(job.has("clientId")).isFalse();

      // the docs category is sent, with the declared pages and no title that was not declared
      JsonNode doc = call("docs").json().get("docs").get(0);
      assertThat(doc.get("slug").asString()).isEqualTo("guide");
      assertThat(doc.get("content").asString()).isEqualTo("# Guide\ntext");
      assertThat(doc.has("title")).isFalse();
    }
  }

  @Test
  void aClientManagedRoleIsSentWithTheFlagAndAnotherRoleWithout() {
    Contributor roles =
        Contributor.of(
            "orders",
            d ->
                d.permission("orders:sales:order:read", "Read orders")
                    .role(
                        Definition.Role.of("operator", "orders:sales:order:read")
                            .withDisplayName("Operator")
                            .withClientManaged()
                            .withDescription("Runs the day's orders."))
                    .role("auditor", "orders:sales:order:read"));
    try (Running<FlowCatalyst.Service> app = start(Contributor.env(platform), roles)) {
      app.services().sync().run(Mode.APPLY);

      JsonNode sent = call("roles").json().get("roles");
      JsonNode operator = sent.get(0);
      assertThat(operator.get("name").asString()).isEqualTo("operator");
      assertThat(operator.get("displayName").asString()).isEqualTo("Operator");
      // a later with... copy keeps the flag
      assertThat(operator.get("description").asString()).isEqualTo("Runs the day's orders.");
      assertThat(operator.get("clientManaged").isBoolean()).isTrue();
      assertThat(operator.get("clientManaged").asBoolean()).isTrue();
      // not marked: the flag is left off, which the platform stores as false
      JsonNode auditor = sent.get(1);
      assertThat(auditor.get("name").asString()).isEqualTo("auditor");
      assertThat(auditor.has("clientManaged")).isFalse();
    }
  }

  @Test
  void aRoleIsNotClientManagedUnlessMarked() {
    assertThat(Definition.Role.of("clerk").clientManaged()).isFalse();
    assertThat(new Definition.Role("clerk", List.of(), "Clerk", null).clientManaged()).isFalse();
    assertThat(Definition.Role.of("clerk").withClientManaged().withDisplayName("Clerk").clientManaged())
        .isTrue();
  }

  @Test
  void aDryRunWritesNothingAndDoesNotEvenCallThePlatform() {
    try (Running<FlowCatalyst.Service> app = start(Contributor.env(platform), orders())) {
      SyncReport report = app.services().sync().run(Mode.DRY_RUN);

      assertThat(platform.syncRequests()).isEmpty();
      assertThat(platform.requests()).allMatch(r -> r.path().equals("/oauth/token"));
      assertThat(report.mode()).isEqualTo(Mode.DRY_RUN);
      assertThat(report.of(Category.ROLES).outcome()).isEqualTo(Outcome.WOULD_SYNC);
      assertThat(report.of(Category.ROLES).codes()).containsExactly("clerk");
      assertThat(report.of(Category.SUBSCRIPTIONS).codes()).containsExactly("on-placed");
      assertThat(report.of(Category.EVENT_TYPES).sent()).isEqualTo(1);
      assertThat(report.of(Category.DOCS).outcome()).isEqualTo(Outcome.WOULD_SYNC);
      assertThat(report.describe()).anyMatch(l -> l.contains("WOULD_SYNC") && l.contains("clerk"));
    }
  }

  @Test
  void aFailingCategoryDoesNotStopTheOthersAndEveryFailureIsReported() {
    platform.respond("event-types", 500, "{\"error\":\"boom\"}");
    platform.respond("connections", 400, "{\"error\":\"bad connection\"}");
    platform.respond("scheduled-jobs", 500, "{\"error\":\"scheduler down\"}");
    try (Running<FlowCatalyst.Service> app = start(Contributor.env(platform), orders())) {
      Throwable t = catchThrowable(() -> app.services().sync().run(Mode.APPLY));

      assertThat(t).isInstanceOf(SyncException.class);
      SyncReport report = ((SyncException) t).report();
      // every category was attempted, in order, despite the failures before it
      assertThat(platform.syncedResources()).isEqualTo(ALL_RESOURCES);
      assertThat(report.hasFailures()).isTrue();
      assertThat(report.categories().stream().filter(r -> r.outcome() == Outcome.FAILED))
          .extracting(CategoryResult::category)
          .containsExactly(Category.EVENT_TYPES, Category.CONNECTIONS, Category.SCHEDULED_JOBS);
      assertThat(report.of(Category.EVENT_TYPES).message()).isNotBlank();
      assertThat(report.of(Category.ROLES).outcome()).isEqualTo(Outcome.SYNCED);
      assertThat(report.of(Category.DISPATCH_POOLS).outcome()).isEqualTo(Outcome.SYNCED);
      assertThat(report.of(Category.SUBSCRIPTIONS).outcome()).isEqualTo(Outcome.SYNCED);
      assertThat(report.of(Category.PROCESSES).outcome()).isEqualTo(Outcome.SYNCED);
      assertThat(t.getMessage()).contains("EVENT_TYPES").contains("CONNECTIONS").contains("SCHEDULED_JOBS");
    }
  }

  @Test
  void refusedCredentialsFailEveryCategoryWithoutLosingTheReport() {
    platform.failTokens(401);
    try (Running<FlowCatalyst.Service> app = start(Contributor.env(platform), orders())) {
      Throwable t = catchThrowable(() -> app.services().sync().run(Mode.APPLY));

      assertThat(t).isInstanceOf(SyncException.class);
      SyncReport report = ((SyncException) t).report();
      assertThat(report.categories().stream().filter(r -> r.outcome() == Outcome.FAILED)).hasSize(8);
      assertThat(report.of(Category.ROLES).message()).contains("credentials");
      assertThat(platform.syncRequests()).isEmpty();
    }
  }

  @Test
  void nothingDeclaredMeansNothingIsSent() {
    try (Running<FlowCatalyst.Service> app = start(Contributor.env(platform))) {
      SyncReport report = app.services().sync().run(Mode.APPLY);

      assertThat(platform.syncRequests()).isEmpty();
      assertThat(report.categories()).allMatch(r -> r.outcome() == Outcome.SKIPPED);
    }
  }

  @Test
  void aConnectionDescriptionAndADocTitleAreSentWhenDeclared() {
    Contributor only =
        Contributor.of(
            "orders",
            d -> d.connection("main", "Main", "The main connection").docs("guide", "text", "The guide"));
    try (Running<FlowCatalyst.Service> app = start(Contributor.env(platform), only)) {
      app.services().sync().run(Mode.APPLY);

      JsonNode connection = call("connections").json().get("connections").get(0);
      assertThat(connection.get("description").asString()).isEqualTo("The main connection");
      assertThat(call("docs").json().get("docs").get(0).get("title").asString()).isEqualTo("The guide");
      assertThat(platform.syncRequests()).hasSize(2);
    }
  }

  @Test
  void permissionsAloneAreNotSentBecauseOnlyRolesCarryThem() {
    Contributor only = Contributor.of("orders", d -> d.permission("orders:sales:order:read", "Read"));
    try (Running<FlowCatalyst.Service> app = start(Contributor.env(platform), only)) {
      app.services().sync().run(Mode.APPLY);

      assertThat(platform.syncRequests()).isEmpty();
    }
  }

  @Test
  void syncingIsRepeatable() {
    try (Running<FlowCatalyst.Service> app = start(Contributor.env(platform), orders())) {
      DefinitionSync sync = app.services().sync();
      sync.run(Mode.APPLY);
      sync.run(Mode.APPLY);

      assertThat(platform.syncRequests()).hasSize(16);
    }
  }

  @Test
  void runWhileDisabledIsRefused() {
    try (Running<FlowCatalyst.Service> app = start(Map.of("FLOWCATALYST_ENABLED", "false"))) {
      assertThatIllegalStateException()
          .isThrownBy(() -> app.services().sync().run(Mode.APPLY))
          .withMessageContaining("disabled");
    }
  }

  @Test
  void syncOnBootIsOffByDefault() {
    try (Running<FlowCatalyst.Service> app = start(Contributor.env(platform), orders())) {
      assertThat(app.config().get(FlowCatalyst.SYNC_ON_BOOT)).isFalse();
      assertThat(platform.syncRequests()).isEmpty();
    }
  }

  @Test
  void syncOnBootSyncsWhenAsked() {
    Map<String, String> env = Contributor.env(platform);
    env.put("FLOWCATALYST_SYNC_ON_BOOT", "true");
    try (Running<FlowCatalyst.Service> app = start(env, orders())) {
      assertThat(platform.syncedResources()).isEqualTo(ALL_RESOURCES);
    }
  }

  @Test
  void aFailedSyncOnBootDoesNotStopTheApplication() {
    platform.respond("roles", 500, "{\"error\":\"boom\"}");
    Map<String, String> env = Contributor.env(platform);
    env.put("FLOWCATALYST_SYNC_ON_BOOT", "true");
    try (Running<FlowCatalyst.Service> app = start(env, orders())) {
      assertThat(platform.syncedResources()).isEqualTo(ALL_RESOURCES);
      assertThat(app.services().client().isEnabled()).isTrue();
    }
  }
}
