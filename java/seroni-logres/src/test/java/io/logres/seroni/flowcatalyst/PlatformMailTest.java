package io.logres.seroni.flowcatalyst;

import static io.logres.seroni.flowcatalyst.Receiving.NOW;
import static io.logres.seroni.flowcatalyst.Receiving.SECRET;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.flowcatalyst.CategoryResult.Outcome;
import io.logres.seroni.flowcatalyst.DefinitionSync.Category;
import io.logres.seroni.flowcatalyst.DefinitionSync.Mode;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.mail.MailType;
import io.logres.seroni.mail.Mails;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * The platform half of mail (mail contract sections 2 and 9; the port of {@code
 * go/flowcatalyst/mail_test.go}): the declared types as the sync category {@code MAIL_TYPES} after
 * the event types, and the outcome events received on a named dispatch endpoint with the subscription
 * that delivers them.
 */
class PlatformMailTest {

  static final MailType INVOICE_ISSUED =
      MailType.of("orders:billing:invoice:issued", "Invoice issued", "Sent when an invoice is issued.").withRepeatWindow(Duration.ofHours(1));
  static final MailType SIGN_IN = MailType.of("orders:identity:user:sign-in-code", "Sign-in code", "").withRepeatWindow(Duration.ZERO);

  @TempDir Path dir;

  FakePlatform platform;
  Running<Receiving.Rig> app;
  final List<String> handled = new CopyOnWriteArrayList<>();

  @BeforeEach
  void start() {
    platform = FakePlatform.start();
    platform.respond("mail-types", 200, "{\"created\":2,\"updated\":0,\"deleted\":0,\"syncedCodes\":[]}");
  }

  @AfterEach
  void stop() {
    if (app != null) {
      app.close();
    }
    platform.close();
  }

  Running<Receiving.Rig> startWithTypes(Map<String, String> env, MailType... types) {
    App fw =
        App.create(
            "orders",
            AppOptions.builder().configDirectory(dir).environment(env).instantSource(() -> NOW).build());
    FlowCatalyst.Declared fcDecl = FlowCatalyst.declare(fw);
    Mails.Declared md = Mails.declare(fw, types);
    PlatformMail.declare(fcDecl.declarer(), md.types());
    app =
        fw.start(
            b -> {
              Routes routes = new Routes();
              FlowCatalyst.Service fc = FlowCatalyst.builder(b).routes(routes).build();
              Mails.build(b, md, null, null);
              return new Receiving.Rig(fc, routes, null, null);
            });
    return app;
  }

  Running<Receiving.Rig> startWithOutcomes(Map<String, String> env, String... endpoints) {
    App fw =
        App.create(
            "orders",
            AppOptions.builder().configDirectory(dir).environment(env).instantSource(() -> NOW).build());
    FlowCatalyst.Declared fcDecl = FlowCatalyst.declare(fw);
    for (String endpoint : endpoints) {
      MailOutcomes.declare(fcDecl.declarer(), endpoint);
    }
    app =
        fw.start(
            b -> {
              Routes routes = new Routes();
              FlowCatalyst.Service fc = FlowCatalyst.builder(b).routes(routes).build();
              for (String endpoint : endpoints) {
                fc.serveMailOutcomes(
                    endpoint,
                    (cx, delivery, outcome) -> {
                      handled.add(endpoint + "|" + cx.client().value() + "|" + delivery.jobId() + "|" + outcome);
                      return DispatchResult.ack();
                    });
              }
              return new Receiving.Rig(fc, routes, null, null);
            });
    return app;
  }

  Map<String, String> env(String... extra) {
    String[] all = new String[extra.length + 4];
    all[0] = "APP_ENV";
    all[1] = "test";
    all[2] = "FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL";
    all[3] = "https://orders.example.com";
    System.arraycopy(extra, 0, all, 4, extra.length);
    return Receiving.env(platform, all);
  }

  // ---- the sync -----------------------------------------------------------------------------

  @Test
  void theTypesAreSyncedAfterTheEventTypes() {
    startWithTypes(env(), INVOICE_ISSUED, SIGN_IN);
    SyncReport report = app.services().sync().run(Mode.APPLY);
    CategoryResult mail = report.of(Category.MAIL_TYPES);
    assertThat(mail.outcome()).isEqualTo(Outcome.SYNCED);
    assertThat(mail.sent()).isEqualTo(2);
    assertThat(mail.created()).isEqualTo(2);
    assertThat(mail.codes()).containsExactly(INVOICE_ISSUED.code(), SIGN_IN.code());
    List<Category> order = report.categories().stream().map(CategoryResult::category).toList();
    assertThat(order.indexOf(Category.MAIL_TYPES)).isEqualTo(order.indexOf(Category.EVENT_TYPES) + 1);
    FakePlatform.Recorded sync = platform.syncRequests().stream().filter(r -> r.isSyncOf("mail-types")).findFirst().orElseThrow();
    assertThat(sync.path()).isEqualTo("/api/applications/orders/mail-types/sync");
    assertThat(sync.query()).isEmpty();
    assertThat(sync.body())
        .isEqualTo(
            "{\"mailTypes\":[{\"code\":\"orders:billing:invoice:issued\",\"name\":\"Invoice issued\",\"description\":\"Sent when an invoice is issued.\",\"repeatWindowSeconds\":3600},"
                + "{\"code\":\"orders:identity:user:sign-in-code\",\"name\":\"Sign-in code\",\"repeatWindowSeconds\":0}]}");
  }

  @Test
  void aDryRunSendsNothingAndNoTypeSendsNothing() {
    startWithTypes(env(), INVOICE_ISSUED);
    SyncReport report = app.services().sync().run(Mode.DRY_RUN);
    assertThat(report.of(Category.MAIL_TYPES).outcome()).isEqualTo(Outcome.WOULD_SYNC);
    assertThat(platform.syncRequests()).isEmpty();
    app.close();
    startWithTypes(env());
    SyncReport none = app.services().sync().run(Mode.APPLY);
    assertThat(none.categories()).extracting(CategoryResult::category).doesNotContain(Category.MAIL_TYPES);
    assertThat(platform.syncRequests()).noneMatch(r -> r.isSyncOf("mail-types"));
  }

  @Test
  void aPlatformWithoutTheRouteFailsTheCategoryAndSyncsTheOthers() {
    platform.respond("mail-types", 404, "{\"error\":\"not found\"}");
    startWithTypes(env(), INVOICE_ISSUED);
    Throwable thrown = catchThrowable(() -> app.services().sync().run(Mode.APPLY));
    assertThat(thrown).isInstanceOf(SyncException.class);
    SyncReport report = ((SyncException) thrown).report();
    assertThat(report.of(Category.MAIL_TYPES).outcome()).isEqualTo(Outcome.FAILED);
    assertThat(report.of(Category.EVENT_TYPES).outcome()).isNotEqualTo(Outcome.FAILED);
  }

  @Test
  void aTypeOfAnotherApplicationIsAStartUpProblem() {
    Throwable thrown = catchThrowable(() -> startWithTypes(env(), MailType.of("shop:billing:invoice:issued", "Issued", "")));
    assertThat(thrown).isInstanceOf(StartupException.class).hasMessageContaining("mail type code must start with the application 'orders'");
  }

  // ---- the outcomes -------------------------------------------------------------------------

  @Test
  void theOutcomesEndpointDeclaresItsSubscription() {
    startWithOutcomes(env(), MailOutcomes.ENDPOINT, "billing.mail");
    List<Definition.Subscription> subs = app.services().catalog().subscriptions();
    Definition.Subscription s = subs.stream().filter(x -> x.code().equals("mail-outcomes")).findFirst().orElseThrow();
    assertThat(s.target()).isEqualTo("/fc/dispatch/mail-outcomes");
    assertThat(s.eventTypes()).containsExactlyElementsOf(MailOutcome.EVENT_TYPES);
    Definition.Subscription named = subs.stream().filter(x -> x.code().equals("mail-outcomes-billing-mail")).findFirst().orElseThrow();
    assertThat(named.target()).isEqualTo("/fc/dispatch/billing.mail");
  }

  @Test
  void eachOutcomeIsDecodedAndHandledInTheMailsClient() {
    startWithOutcomes(env(), MailOutcomes.ENDPOINT);
    TestClient client = Receiving.client(app);
    MailOutcome.Delivery d = new MailOutcome.Delivery("0ABCDEFGHJKM1", INVOICE_ISSUED.code(), "invoice:inv_1", "acme", "zoe@example.com");
    List<MailOutcome> all =
        List.of(
            new MailOutcome.Sent(d),
            new MailOutcome.Delivered(d),
            new MailOutcome.Bounced(d, true),
            new MailOutcome.Complained(d),
            new MailOutcome.Dropped(d, "REPEAT"),
            new MailOutcome.TypePaused(INVOICE_ISSUED.code(), "acme"),
            new MailOutcome.TypeResumed(INVOICE_ISSUED.code(), null));
    int n = 0;
    for (MailOutcome o : all) {
      TestResponse r = ReceiverTesting.deliver(client, SECRET, NOW, MailOutcomes.ENDPOINT, ReceiverTesting.Delivery.ofMailOutcome("job" + n++, "acme", o));
      assertThat(r.status()).as(o.toString()).isEqualTo(200);
    }
    assertThat(handled).hasSize(7);
    for (int i = 0; i < all.size(); i++) {
      assertThat(handled.get(i)).isEqualTo("mail-outcomes|acme|job" + i + "|" + all.get(i));
    }
    assertThat(new MailOutcome.Dropped(d, "REPEAT").knownReason()).contains(MailOutcome.DropReason.REPEAT);
    assertThat(new MailOutcome.Dropped(d, "SOMETHING_NEW").knownReason()).isEmpty();
  }

  @Test
  void anUnknownOutcomeIsAcknowledgedAndDataThatDoesNotDecodeIsRejected() {
    startWithOutcomes(env(), MailOutcomes.ENDPOINT);
    TestClient client = Receiving.client(app);
    String unknown =
        "{\"id\":\"job1\",\"type\":\"platform:mail:delivery:opened\",\"attemptNumber\":1,\"clientCode\":\"acme\",\"clientId\":\"clt_acme\",\"data\":{\"recipient\":\"zoe@example.com\"}}";
    try (LogCapture logs = LogCapture.start()) {
      TestResponse r =
          ReceiverTesting.deliver(client, SECRET, NOW, MailOutcomes.ENDPOINT, new ReceiverTesting.Delivery("job1", "platform:mail:delivery:opened", "clt_acme:acme", unknown));
      assertThat(r.status()).isEqualTo(200);
      assertThat(logs.text()).contains("a mail outcome of a type this version does not know").contains("platform:mail:delivery:opened").doesNotContain("zoe@");
    }
    String bad =
        "{\"id\":\"job2\",\"type\":\"platform:mail:delivery:bounced\",\"attemptNumber\":1,\"clientCode\":\"acme\",\"clientId\":\"clt_acme\",\"data\":{\"messageId\":\"m\",\"type\":\"t\",\"recipient\":\"r\",\"permanent\":\"yes\"}}";
    TestResponse rejected =
        ReceiverTesting.deliver(client, SECRET, NOW, MailOutcomes.ENDPOINT, new ReceiverTesting.Delivery("job2", MailOutcome.BOUNCED, "clt_acme:acme", bad));
    assertThat(rejected.body()).contains("does not decode into its mail outcome");
    assertThat(handled).isEmpty();
  }

  @Test
  void oneEndpointIsReceivedOnce() {
    Throwable thrown = catchThrowable(() -> startWithOutcomes(env(), MailOutcomes.ENDPOINT, MailOutcomes.ENDPOINT));
    assertThat(thrown).isNotNull();
    app = null;
  }

  @Test
  void enabledItNeedsTheSubscriptionTargetBaseUrl() {
    Throwable thrown = catchThrowable(() -> startWithOutcomes(env("FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL", null), MailOutcomes.ENDPOINT));
    assertThat(thrown)
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("target '/fc/dispatch/mail-outcomes' is a path; set flowcatalyst.subscription-target-base-url");
  }

  @Test
  void disabledItRegistersTheHandlerAndDeclaresNothing() {
    startWithOutcomes(env("FLOWCATALYST_ENABLED", "false", "FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL", null), MailOutcomes.ENDPOINT);
    assertThat(app.services().catalog().subscriptions()).isEmpty();
    assertThat(MailOutcomes.subscriptionCode("mail-outcomes")).isEqualTo("mail-outcomes");
    assertThat(MailOutcomes.subscriptionCode("a.b")).isEqualTo("mail-outcomes-a-b");
  }
}
