package io.logres.seroni.mail;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.conformance.JsonVectors;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.metrics.MetricsSnapshot;
import io.logres.seroni.usecase.AggregateId;
import io.logres.seroni.usecase.Appender;
import io.logres.seroni.usecase.Authorize;
import io.logres.seroni.usecase.ConflictPolicy;
import io.logres.seroni.usecase.Decision;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.OutboxWriter;
import io.logres.seroni.usecase.Plan;
import io.logres.seroni.usecase.Tx;
import io.logres.seroni.usecase.UseCase;
import io.logres.seroni.usecase.UseCaseResult;
import io.logres.seroni.usecase.UseCases;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Duration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Function;
import javax.sql.DataSource;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

/**
 * The mail module (mail contract sections 2, 4, 6 and 10; section 15 for what the Go build settled):
 * the driver and its default, the start-up problems, a mail as a plan step written and reported only
 * when the run commits, and sending outside a use case.
 */
class MailModuleTest {

  static final MailType INVOICE_ISSUED =
      MailType.of("orders:billing:invoice:issued", "Invoice issued", "Sent to the customer when an invoice is issued.")
          .withRepeatWindow(Duration.ofHours(1));
  static final MailType SIGN_IN = MailType.of("orders:identity:user:sign-in-code", "Sign-in code", "").withRepeatWindow(Duration.ZERO);

  static {
    // declared once for the class, as an application's module does at start
    Mails.declare(App.create("orders"), INVOICE_ISSUED, SIGN_IN);
  }

  static final EventType ISSUED = new EventType("orders", "billing", "invoice", "issued");

  record InvoiceId(String value) implements AggregateId {}

  record Issued(EventMetadata metadata, String invoiceId) implements DomainEvent {}

  record Services(Database db, UseCases useCases, Events events, Mails mails) {}

  static PostgresFixture pg;

  @TempDir Path dir;

  Running<Services> app;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stopPostgres() {
    pg.close();
  }

  @BeforeEach
  void reset() {
    pg.reset();
  }

  @AfterEach
  void stop() {
    if (app != null) {
      app.close();
    }
  }

  Running<Services> start(Map<String, String> env, List<MailType> types) throws Exception {
    return start(env, types, null);
  }

  Running<Services> start(Map<String, String> env, List<MailType> types, MailSender sender) throws Exception {
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()));
    Map<String, String> all = new HashMap<>(Map.of("APP_ENV", "test"));
    all.putAll(env);
    App fw =
        App.create(
            "orders", AppOptions.builder().configDirectory(dir).environment(all).build());
    Databases.declare(fw);
    UseCases.declare(fw);
    Mails.Declared mailDecl = Mails.declare(fw, types);
    return fw.start(
        b -> {
          Database db = Databases.build(b).defaultInstance();
          OutboxWriter outbox = OutboxWriter.create(b);
          UseCases useCases = UseCases.build(b, db, outbox);
          Events events = Events.create(b);
          Mails mails = Mails.build(b, mailDecl, db, outbox, sender);
          return new Services(db, useCases, events, mails);
        });
  }

  Running<Services> startCustom(MailSender sender) throws Exception {
    app = start(Map.of("MAIL_DRIVER", "custom"), List.of(INVOICE_ISSUED, SIGN_IN), sender);
    return app;
  }

  Map<String, String> smtpEnv(FakeSmtp smtp) {
    return Map.of(
        "MAIL_DRIVER", "smtp",
        "MAIL_SMTP_HOST", "127.0.0.1",
        "MAIL_SMTP_PORT", String.valueOf(smtp.port()),
        "MAIL_SMTP_FROM", "Orders <noreply@orders.example>",
        "MAIL_SMTP_TLS", "none");
  }

  double failures(MailType type) {
    for (MetricsSnapshot.Family f : app.metrics().snapshot().families()) {
      if (f.name().equals("fw_mail_send_failures_total")) {
        for (MetricsSnapshot.Sample s : f.samples()) {
          if (s.labelValues().equals(List.of(type.code()))) {
            return s.value();
          }
        }
      }
    }
    return 0;
  }

  Running<Services> start(Map<String, String> env) throws Exception {
    app = start(env, List.of(INVOICE_ISSUED, SIGN_IN));
    return app;
  }

  List<String> refused(Map<String, String> env, List<MailType> types) throws Exception {
    try {
      start(env, types).close();
    } catch (StartupException e) {
      return e.problems().stream().map(p -> p.key() + ": " + p.message()).toList();
    }
    throw new AssertionError("start-up was not refused");
  }

  static final Context ACME = Context.of(new ClientId("acme"));

  static Mail invoiceMail() {
    return Mail.builder(INVOICE_ISSUED)
        .to(Address.named("zoe@example.com", "Zoe"))
        .cc(Address.of("accounts@example.com"))
        .subject("Your invoice")
        .text("Total: 12.50")
        .html("<p>Total: 12.50</p>")
        .reference("invoice:inv_1")
        .build();
  }

  Mails mails() {
    return app.services().mails();
  }

  DataSource dataSource() {
    return app.services().db().dataSource();
  }

  double sent(MailType type) {
    for (MetricsSnapshot.Family f : app.metrics().snapshot().families()) {
      if (f.name().equals("fw_mail_messages_total")) {
        for (MetricsSnapshot.Sample s : f.samples()) {
          if (s.labelValues().equals(List.of(type.code()))) {
            return s.value();
          }
        }
      }
    }
    return 0;
  }

  UseCaseResult<Issued> issue(String id, Function<Plan<Issued>, Decision<Issued>> extra) {
    Events events = app.services().events();
    UseCase<String, Issued> uc =
        UseCase.named("issue-invoice", String.class, Issued.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (cx, in) ->
                    extra.apply(
                        Plan.emit(new Issued(events.metadata(cx, ISSUED, new InvoiceId(in)), in))
                            .andStep(mails().mail(cx, invoiceMail()))));
    return app.services().useCases().run(uc, ACME, id, ConflictPolicy.retry(3, Duration.ofMillis(1)));
  }

  @Test
  void theDriverIsLogInLocalAndTestAndPlatformElsewhereUnlessSet() throws Exception {
    assertThat(start(Map.of()).services().mails().driver()).isEqualTo(Mails.Driver.LOG);
    app.close();
    assertThat(start(Map.of("MAIL_DRIVER", "platform")).services().mails().driver()).isEqualTo(Mails.Driver.PLATFORM);
    app.close();
    assertThat(start(Map.of("APP_ENV", "ci")).services().mails().driver()).isEqualTo(Mails.Driver.PLATFORM);
    app.close();
    app = null;
    assertThat(String.join("\n", refused(Map.of("APP_ENV", "production", "MAIL_DRIVER", "log"), List.of())))
        .contains("mail.driver: log is allowed only when APP_ENV is local or test (it is 'production')");
  }

  @Test
  void startUpReportsEveryTypeProblemTogether() throws Exception {
    List<String> problems =
        refused(
            Map.of(),
            List.of(
                MailType.of("orders:billing:issued", "Three segments", ""),
                MailType.of("orders:Billing:invoice:issued", "A capital", ""),
                MailType.of("orders:billing:invoice:paid", " ", ""),
                MailType.of("orders:billing:invoice:late", "Late", "").withRepeatWindow(Duration.ofHours(25)),
                INVOICE_ISSUED,
                MailType.of(INVOICE_ISSUED.code(), "Again", "")));
    assertThat(String.join("\n", problems))
        .contains("type orders:billing:issued: the code must be {application}:{subdomain}:{aggregate}:{message}")
        .contains("type orders:Billing:invoice:issued: the code must be")
        .contains("type orders:billing:invoice:paid: the name is blank")
        .contains("type orders:billing:invoice:late: the repeat window must be 0 (off) to 24h")
        .contains("two message types have the code 'orders:billing:invoice:issued'");
    // the application's name is known at boot, after the module is built: a type of another
    // application is refused then
    assertThat(String.join("\n", refused(Map.of(), List.of(MailType.of("shop:billing:invoice:issued", "Another application's", "")))))
        .contains("type shop:billing:invoice:issued: the code must start with the application's code 'orders'");
  }

  @Test
  void thePlatformDriverWritesOneMailRowWithTheChangeAndCountsItAfterTheCommit() throws Exception {
    start(Map.of("MAIL_DRIVER", "platform"));
    try (LogCapture logs = LogCapture.start()) {
      assertThat(issue("inv_1", p -> p)).isInstanceOf(UseCaseResult.Committed.class);
      List<WrittenMail> written = WrittenMail.read(dataSource());
      assertThat(written).hasSize(1);
      WrittenMail w = written.getFirst();
      assertThat(w.id()).hasSize(13);
      assertThat(w.client()).isEqualTo("acme");
      assertThat(w.type()).isEqualTo(INVOICE_ISSUED.code());
      assertThat(w.to()).containsExactly("zoe@example.com");
      assertThat(w.subject()).isEqualTo("Your invoice");
      assertThat(w.reference()).isEqualTo("invoice:inv_1");
      assertThat(w.payload()).isEqualTo(invoiceMail().item(ACME.withCorrelationId(new CorrelationId(w.item().get("correlationId").asString())), w.id()));
      assertThat(pg.query("SELECT coalesce(message_group, '<null>') || '|' || status FROM outbox_messages WHERE type = 'MAIL'")).isEqualTo("<null>|0");
      assertThat(sent(INVOICE_ISSUED)).isEqualTo(1);
      String text = logs.text();
      assertThat(text).contains("mail written to the outbox").contains("mail_id=" + w.id()).contains("recipients=2");
      for (String never : List.of("zoe@example.com", "Your invoice", "Total")) {
        assertThat(text).as("the platform driver logs no address, subject or body").doesNotContain(never);
      }
    }
  }

  @Test
  void aFailedRunWritesReportsAndCountsNothing() throws Exception {
    start(Map.of("MAIL_DRIVER", "platform"));
    Appender<String> fails =
        (tx, row) -> {
          throw new SQLException("boom");
        };
    try (LogCapture logs = LogCapture.start()) {
      assertThat(issue("inv_1", p -> p.andAppend("x", fails))).isInstanceOf(UseCaseResult.Failed.class);
      assertThat(WrittenMail.read(dataSource())).isEmpty();
      assertThat(sent(INVOICE_ISSUED)).isZero();
      assertThat(logs.text()).doesNotContain("mail written");
    }
  }

  @Test
  void aRunRetriedAfterAConflictWritesAndCountsOneMail() throws Exception {
    start(Map.of("MAIL_DRIVER", "platform"));
    AtomicInteger attempts = new AtomicInteger();
    Appender<String> conflictOnce =
        (tx, row) -> {
          if (attempts.incrementAndGet() == 1) {
            throw new SQLException("could not serialize access", "40001");
          }
        };
    Events events = app.services().events();
    UseCaseResult<Issued> result =
        issue("inv_1", p -> p.andEmit(new Issued(events.metadata(ACME, ISSUED, new InvoiceId("inv_2")), "inv_2")).andAppend("x", conflictOnce));
    assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(attempts).hasValue(2);
    assertThat(WrittenMail.read(dataSource())).hasSize(1);
    assertThat(sent(INVOICE_ISSUED)).isEqualTo(1);
  }

  @Test
  void theLogDriverWritesNothingAndLogsTheMessageAfterTheCommit() throws Exception {
    start(Map.of());
    try (LogCapture logs = LogCapture.start()) {
      assertThat(issue("inv_1", p -> p)).isInstanceOf(UseCaseResult.Committed.class);
      assertThat(WrittenMail.read(dataSource())).isEmpty();
      assertThat(sent(INVOICE_ISSUED)).isEqualTo(1);
      assertThat(logs.text())
          .contains("mail not sent (mail.driver=log)")
          .contains("to=zoe@example.com")
          .contains("cc=accounts@example.com")
          .contains("Your invoice")
          .contains("Total: 12.50")
          .contains("html_bytes=19")
          .doesNotContain("<p>");
    }
  }

  @Test
  void sendWritesInTheCallersTransactionAndSendAloneInItsOwn() throws Exception {
    start(Map.of("MAIL_DRIVER", "platform"));
    try (Connection c = dataSource().getConnection()) {
      c.setAutoCommit(false);
      mails().send(Tx.of(c), ACME, invoiceMail());
      c.rollback();
    }
    assertThat(WrittenMail.read(dataSource())).as("rolled back with the caller's transaction").isEmpty();
    try (Connection c = dataSource().getConnection()) {
      c.setAutoCommit(false);
      mails().send(Tx.of(c), ACME, invoiceMail());
      c.commit();
    }
    mails().sendAlone(Context.of(ClientId.PLATFORM), invoiceMail());
    List<WrittenMail> written = WrittenMail.read(dataSource());
    assertThat(written).hasSize(2);
    assertThat(written.get(1).item().has("clientCode")).as("the platform's context names no client").isFalse();
    assertThat(sent(INVOICE_ISSUED)).isEqualTo(3);
  }

  @Test
  void smtpSendsOnceAfterTheCommitAndWritesNoOutboxRow() throws Exception {
    try (FakeSmtp smtp = new FakeSmtp(); LogCapture logs = LogCapture.start()) {
      start(smtpEnv(smtp));
      assertThat(issue("inv_1", p -> p)).isInstanceOf(UseCaseResult.Committed.class);
      assertThat(smtp.delivered).hasValue(1);
      assertThat(smtp.from.get()).isEqualTo("<noreply@orders.example>");
      assertThat(smtp.rcpts).containsExactly("<zoe@example.com>", "<accounts@example.com>");
      assertThat(smtp.data.get()).contains("Subject: Your invoice");
      assertThat(WrittenMail.read(dataSource())).as("a direct driver writes no MAIL row").isEmpty();
      assertThat(sent(INVOICE_ISSUED)).isEqualTo(1);
      assertThat(failures(INVOICE_ISSUED)).isZero();
      assertThat(logs.text()).contains("mail handed to the sender").contains("recipients=2").doesNotContain("zoe@example.com");
    }
  }

  @Test
  void smtpSendsNothingForAFailedRunAndOnceForARetriedOne() throws Exception {
    try (FakeSmtp smtp = new FakeSmtp()) {
      start(smtpEnv(smtp));
      Appender<String> fails =
          (tx, row) -> {
            throw new SQLException("boom");
          };
      assertThat(issue("inv_1", p -> p.andAppend("x", fails))).isInstanceOf(UseCaseResult.Failed.class);
      assertThat(smtp.delivered).hasValue(0);
      assertThat(sent(INVOICE_ISSUED)).isZero();

      AtomicInteger attempts = new AtomicInteger();
      Appender<String> conflictOnce =
          (tx, row) -> {
            if (attempts.incrementAndGet() == 1) {
              throw new SQLException("could not serialize access", "40001");
            }
          };
      Events events = app.services().events();
      assertThat(issue("inv_2", p -> p.andEmit(new Issued(events.metadata(ACME, ISSUED, new InvoiceId("inv_3")), "inv_3")).andAppend("x", conflictOnce)))
          .isInstanceOf(UseCaseResult.Committed.class);
      assertThat(attempts).hasValue(2);
      assertThat(smtp.delivered).as("the discarded attempt sent nothing").hasValue(1);
      assertThat(sent(INVOICE_ISSUED)).isEqualTo(1);
    }
  }

  @Test
  void customSenderSeesTheMailItemAndWritesNoOutboxRow() throws Exception {
    List<JsonNode> seen = new CopyOnWriteArrayList<>();
    startCustom(seen::add);
    assertThat(issue("inv_1", p -> p)).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(seen).hasSize(1);
    JsonNode item = seen.getFirst();
    assertThat(item.path("type").asString("")).isEqualTo(INVOICE_ISSUED.code());
    assertThat(item.path("to").get(0).path("address").asString("")).isEqualTo("zoe@example.com");
    assertThat(item.path("reference").asString("")).isEqualTo("invoice:inv_1");
    assertThat(item.path("clientCode").asString("")).isEqualTo("acme");
    assertThat(WrittenMail.read(dataSource())).isEmpty();
    assertThat(sent(INVOICE_ISSUED)).isEqualTo(1);
  }

  @Test
  void aSenderErrorAfterTheCommitDoesNotFailTheUseCaseAndIsCountedAndLoggedWithoutARecipient() throws Exception {
    startCustom(
        item -> {
          throw new IOException("550 rejected zoe@example.com");
        });
    try (LogCapture logs = LogCapture.start()) {
      assertThat(issue("inv_1", p -> p)).isInstanceOf(UseCaseResult.Committed.class);
      assertThat(failures(INVOICE_ISSUED)).isEqualTo(1);
      assertThat(sent(INVOICE_ISSUED)).as("a mail the sender refused is not counted as sent").isZero();
      String text = logs.text();
      assertThat(text).contains("mail not sent").contains("mail_type=" + INVOICE_ISSUED.code()).contains("invoice:inv_1");
      assertThat(text).doesNotContain("zoe@example.com").doesNotContain("Your invoice");
    }
  }

  @Test
  void sendInTheCallersTransactionIsRefusedWithADirectDriver() throws Exception {
    List<JsonNode> seen = new CopyOnWriteArrayList<>();
    startCustom(seen::add);
    try (Connection c = dataSource().getConnection()) {
      c.setAutoCommit(false);
      assertThatThrownBy(() -> mails().send(Tx.of(c), ACME, invoiceMail()))
          .isInstanceOf(IllegalStateException.class)
          .hasMessageContaining("sendAlone")
          .hasMessageContaining("Mails.mail")
          .hasMessageContaining("mail.driver=platform");
      c.rollback();
    }
    assertThat(seen).isEmpty();
    assertThat(sent(INVOICE_ISSUED)).isZero();
  }

  @Test
  void sendAloneCallsTheSenderAtOnceAndReturnsItsError() throws Exception {
    AtomicInteger calls = new AtomicInteger();
    startCustom(
        item -> {
          if (calls.incrementAndGet() == 1) {
            throw new IOException("provider down");
          }
        });
    assertThatThrownBy(() -> mails().sendAlone(ACME, invoiceMail()))
        .isInstanceOf(IOException.class)
        .hasMessage("provider down");
    assertThat(sent(INVOICE_ISSUED)).isZero();
    assertThat(failures(INVOICE_ISSUED)).as("a send-alone failure is counted").isEqualTo(1);
    mails().sendAlone(ACME, invoiceMail());
    assertThat(calls).hasValue(2);
    assertThat(sent(INVOICE_ISSUED)).isEqualTo(1);
    assertThat(WrittenMail.read(dataSource())).isEmpty();
  }

  @Test
  void theRunReturnsOnlyAfterASlowSenderHasAnswered() throws Exception {
    AtomicInteger answered = new AtomicInteger();
    startCustom(
        item -> {
          try {
            Thread.sleep(300);
          } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IOException(e);
          }
          answered.incrementAndGet();
        });
    assertThat(issue("inv_1", p -> p)).isInstanceOf(UseCaseResult.Committed.class);
    assertThat(answered).as("the run waited for the sender").hasValue(1);
  }

  @Test
  void anExpiredMailReachesNoSenderAndSendAlonesAnswerIsTheExpiredOne() throws Exception {
    AtomicInteger calls = new AtomicInteger();
    startCustom(item -> calls.incrementAndGet());
    Mail expired =
        Mail.builder(INVOICE_ISSUED)
            .to(Address.of("zoe@example.com"))
            .subject("Your invoice")
            .text("Total")
            .reference("invoice:inv_9")
            .expiresAt(java.time.Instant.parse("2020-01-01T00:00:00Z"))
            .build();
    try (LogCapture logs = LogCapture.start()) {
      Events events = app.services().events();
      UseCase<String, Issued> uc =
          UseCase.named("issue-invoice", String.class, Issued.class)
              .authorize(Authorize.PUBLIC)
              .execute(
                  (cx, in) ->
                      Plan.emit(new Issued(events.metadata(cx, ISSUED, new InvoiceId(in)), in))
                          .andStep(mails().mail(cx, expired)));
      assertThat(app.services().useCases().run(uc, ACME, "inv_9")).isInstanceOf(UseCaseResult.Committed.class);
      assertThat(logs.text()).contains("expired").contains("invoice:inv_9").doesNotContain("zoe@example.com");
    }
    assertThatThrownBy(() -> mails().sendAlone(ACME, expired)).isInstanceOf(MailExpiredException.class);
    assertThat(calls).hasValue(0);
    assertThat(failures(INVOICE_ISSUED)).as("expiry is not a send failure").isZero();
    assertThat(sent(INVOICE_ISSUED)).isZero();
  }

  @Test
  void sendAloneOverSmtpSendsThroughTheFakeServer() throws Exception {
    try (FakeSmtp smtp = new FakeSmtp()) {
      start(smtpEnv(smtp));
      mails().sendAlone(ACME, invoiceMail());
      assertThat(smtp.delivered).hasValue(1);
      assertThat(WrittenMail.read(dataSource())).isEmpty();
    }
  }

  @Test
  void customWithoutASenderAndASenderWithoutCustomAreStartUpProblems() throws Exception {
    assertThat(String.join("\n", refused(Map.of("MAIL_DRIVER", "custom"), List.of(INVOICE_ISSUED))))
        .contains("mail.driver: custom requires a MailSender");
    MailSender any = item -> {};
    for (String driver : List.of("platform", "log")) {
      assertThat(String.join("\n", refusedWith(Map.of("MAIL_DRIVER", driver), any)))
          .as(driver)
          .contains("a MailSender was given to Mails.build, which only mail.driver=custom uses");
    }
  }

  @Test
  void smtpWithPlainTransportIsRefusedInProduction() throws Exception {
    assertThat(
            String.join(
                "\n",
                refused(
                    Map.of(
                        "APP_ENV", "production",
                        "MAIL_DRIVER", "smtp",
                        "MAIL_SMTP_HOST", "smtp.example",
                        "MAIL_SMTP_FROM", "noreply@orders.example",
                        "MAIL_SMTP_TLS", "none"),
                    List.of(INVOICE_ISSUED))))
        .contains("mail.smtp.tls: none is allowed only when APP_ENV is local or test (it is 'production')");
  }

  @Test
  void everyInvalidSmtpFromOfTheVectorIsRefusedAtStartUp() throws Exception {
    for (JsonNode from : JsonVectors.read("mail/smtp.json").get("invalidFrom")) {
      assertThat(
              String.join(
                  "\n",
                  refused(
                      Map.of(
                          "MAIL_DRIVER", "smtp",
                          "MAIL_SMTP_HOST", "127.0.0.1",
                          "MAIL_SMTP_FROM", from.asString(),
                          "MAIL_SMTP_TLS", "none"),
                      List.of(INVOICE_ISSUED))))
          .as("from '%s'", from.asString())
          .contains("mail.smtp.from");
    }
  }

  List<String> refusedWith(Map<String, String> env, MailSender sender) throws Exception {
    try {
      start(env, List.of(INVOICE_ISSUED), sender).close();
    } catch (StartupException e) {
      return e.problems().stream().map(p -> p.key() + ": " + p.message()).toList();
    }
    throw new AssertionError("start-up was not refused");
  }

  @Test
  void aMessageOfATypeNotGivenToTheModuleIsRefused() {
    MailType other = MailType.of("orders:billing:invoice:overdue", "Overdue", "");
    assertThatThrownBy(() -> Mail.builder(other).to(Address.of("zoe@example.com")).subject("s").text("t").build())
        .isInstanceOfSatisfying(InvalidMessageException.class, e -> assertThat(e.reason()).isEqualTo(InvalidMessageException.TYPE_NOT_DECLARED));
  }

  @Test
  void theMessageTextNamesTheFieldNeverItsValue() {
    assertThatThrownBy(() -> Mail.builder(INVOICE_ISSUED).to(Address.of("zoe@@example.com")).subject("s").text("t").build())
        .isInstanceOf(InvalidMessageException.class)
        .hasMessageContaining("to[0]")
        .hasMessageNotContaining("zoe");
  }
}
