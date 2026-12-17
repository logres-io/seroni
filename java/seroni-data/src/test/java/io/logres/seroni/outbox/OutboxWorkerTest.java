package io.logres.seroni.outbox;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.core.App;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.mail.Address;
import io.logres.seroni.mail.Mail;
import io.logres.seroni.mail.MailType;
import io.logres.seroni.mail.Mails;
import io.logres.seroni.usecase.AggregateId;
import io.logres.seroni.usecase.Authorize;
import io.logres.seroni.usecase.DispatchJob;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.OutboxWriter;
import io.logres.seroni.usecase.Plan;
import io.logres.seroni.usecase.UseCase;
import io.logres.seroni.usecase.UseCaseResult;
import io.logres.seroni.usecase.UseCases;
import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class OutboxWorkerTest {

  static final MailType WELCOME =
      MailType.of("orders:accounts:user:welcome", "Welcome", "Sent on sign-up.");

  static {
    Mails.declare(App.create("orders"), WELCOME);
  }

  static final EventType CREATED = new EventType("orders", "sales", "order", "created");

  record OrderId(String value) implements AggregateId {}

  record OrderCreated(EventMetadata metadata, String orderId) implements DomainEvent {}

  record Services(Database db, UseCases useCases, Events events, Mails mails, OutboxWorker worker) {}

  static PostgresFixture pg;

  @BeforeAll
  static void startPg() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stopPg() {
    if (pg != null) {
      pg.close();
    }
  }

  @BeforeEach
  void reset() {
    pg.reset();
  }

  static final class MutableClock implements InstantSource {
    private Instant now;

    MutableClock(Instant start) {
      this.now = start;
    }

    @Override
    public Instant instant() {
      return now;
    }

    void advance(Duration d) {
      now = now.plus(d);
    }
  }

  static final class FakeSmtp implements AutoCloseable {
    final ServerSocket server;
    final Thread loop;
    final AtomicReference<String> from = new AtomicReference<>("");
    final List<String> rcpts = new ArrayList<>();
    final AtomicReference<String> data = new AtomicReference<>("");

    FakeSmtp() throws IOException {
      this.server = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
      this.loop = Thread.ofVirtual().start(this::acceptLoop);
    }

    int port() {
      return server.getLocalPort();
    }

    private void acceptLoop() {
      while (!server.isClosed()) {
        try {
          Socket s = server.accept();
          Thread.ofVirtual().start(() -> handle(s));
        } catch (IOException ignored) {
          return;
        }
      }
    }

    private void handle(Socket s) {
      try (s;
          BufferedReader in =
              new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8));
          BufferedWriter out =
              new BufferedWriter(new OutputStreamWriter(s.getOutputStream(), StandardCharsets.UTF_8))) {
        writeLine(out, "220 fake.local ESMTP");
        String line;
        while ((line = in.readLine()) != null) {
          String upper = line.toUpperCase(java.util.Locale.ROOT);
          if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
            writeLine(out, "250 fake.local");
          } else if (upper.startsWith("MAIL FROM:")) {
            from.set(line.substring("MAIL FROM:".length()).trim());
            writeLine(out, "250 OK");
          } else if (upper.startsWith("RCPT TO:")) {
            synchronized (rcpts) {
              rcpts.add(line.substring("RCPT TO:".length()).trim());
            }
            writeLine(out, "250 OK");
          } else if (upper.equals("DATA")) {
            writeLine(out, "354 Go ahead");
            StringBuilder sb = new StringBuilder();
            String dl;
            while ((dl = in.readLine()) != null && !dl.equals(".")) {
              sb.append(dl).append("\r\n");
            }
            data.set(sb.toString());
            writeLine(out, "250 OK");
          } else if (upper.equals("QUIT")) {
            writeLine(out, "221 Bye");
            return;
          } else {
            writeLine(out, "250 OK");
          }
        }
      } catch (IOException ignored) {
        // closed
      }
    }

    private static void writeLine(BufferedWriter out, String s) throws IOException {
      out.write(s);
      out.write("\r\n");
      out.flush();
    }

    @Override
    public void close() throws IOException {
      server.close();
    }
  }

  @Test
  void deliversTimersEventsAndSmtpMailAndHandlesRetriesRecoveryAndPrune(@TempDir Path dir)
      throws Exception {
    MutableClock clock = new MutableClock(Instant.parse("2026-12-13T10:00:00Z"));
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()));

    try (FakeSmtp smtp = new FakeSmtp()) {
      App app =
          App.create(
              "orders",
              AppOptions.builder()
                  .configDirectory(dir)
                  .instantSource(clock)
                  .environment(
                      Map.of(
                          "APP_ENV", "test",
                          "MAIL_DRIVER", "smtp",
                          "MAIL_SMTP_HOST", "127.0.0.1",
                          "MAIL_SMTP_PORT", String.valueOf(smtp.port()),
                          "MAIL_SMTP_FROM", "Orders <noreply@orders.example>",
                          "MAIL_SMTP_TLS", "none"))
                  .build());
      Databases.declare(app);
      UseCases.declare(app);
      Mails.Declared mailDecl = Mails.declare(app, WELCOME);

      Running<Services> running =
          app.start(
              boot -> {
                Database db = Databases.build(boot).defaultInstance();
                OutboxWriter writer = OutboxWriter.create(boot);
                UseCases ucs = UseCases.build(boot, db, writer);
                Events events = Events.create(boot);
                Mails mails = Mails.build(boot, mailDecl, db, writer);
                OutboxWorker worker =
                    OutboxWorker.builder(boot, db)
                        .withoutLoops()
                        .lease(Duration.ofMinutes(1))
                        .retention(Duration.ofHours(24))
                        .backoff(Duration.ofSeconds(5), Duration.ofSeconds(20))
                        .maxRetries(2)
                        .build();
                worker.serveMail(mails);
                return new Services(db, ucs, events, mails, worker);
              });

      try {
        Services s = running.services();
        OutboxWorker worker = s.worker();

        AtomicInteger reminderCalls = new AtomicInteger();
        worker.onDispatch(
            "reminders",
            (cx, d) -> {
              if (reminderCalls.incrementAndGet() == 1) {
                return DispatchResult.defer(Duration.ofSeconds(30), "not ready");
              }
              return DispatchResult.ack();
            });

        List<String> matchedEvents = new ArrayList<>();
        worker.onEvent("orders:*", (cx, ev) -> matchedEvents.add(ev.type()));

        Context cx = Context.of(new ClientId("acme")).withCorrelationId(new CorrelationId("corr-1"));
        Instant futureAt = clock.instant().plus(Duration.ofMinutes(2));
        Instant expiredAt = clock.instant().minusSeconds(1);

        UseCase<String, OrderCreated> uc =
            UseCase.named("create-order", String.class, OrderCreated.class)
                .authorize(Authorize.PUBLIC)
                .execute(
                    (context, orderId) -> {
                      EventMetadata meta = s.events().metadata(context, CREATED, new OrderId(orderId));
                      DispatchJob timer =
                          DispatchJob.builder("orders:sales:order:remind", worker.dispatchTarget("reminders"))
                              .jsonPayload(Map.of("id", "1"))
                              .scheduledFor(futureAt)
                              .build();
                      DispatchJob expired =
                          DispatchJob.builder("orders:sales:order:expired", worker.dispatchTarget("reminders"))
                              .jsonPayload(Map.of("id", "2"))
                              .expiresAt(expiredAt)
                              .build();
                      Mail welcomeMail =
                          Mail.builder(WELCOME)
                              .to(Address.named("ada@example.com", "Ada"))
                              .subject("Welcome to Orders")
                              .text("Hello Ada")
                              .html("<p>Hello Ada</p>")
                              .build();
                      return Plan.emit(new OrderCreated(meta, orderId))
                          .andDispatch(timer)
                          .andDispatch(expired)
                          .andStep(s.mails().mail(context, welcomeMail));
                    });

        UseCaseResult<OrderCreated> res = s.useCases().run(uc, cx, "ord_1");
        assertThat(res).isInstanceOf(UseCaseResult.Committed.class);

        // Immediate poll: EVENT + AUDIT_LOG + expired DISPATCH_JOB + MAIL claimed (future timer skipped).
        assertThat(worker.pollOnce()).isEqualTo(4);
        assertThat(reminderCalls.get()).isZero();
        assertThat(matchedEvents).containsExactly("orders:sales:order:created");
        assertThat(smtp.from.get()).isEqualTo("<noreply@orders.example>");
        assertThat(smtp.rcpts).containsExactly("<ada@example.com>");
        assertThat(smtp.data.get()).contains("Subject: Welcome to Orders");

        // Advance +2m -> timer runs and defers +30s.
        clock.advance(Duration.ofMinutes(2));
        assertThat(worker.pollOnce()).isEqualTo(1);
        assertThat(reminderCalls.get()).isEqualTo(1);

        // +15s -> still deferred.
        clock.advance(Duration.ofSeconds(15));
        assertThat(worker.pollOnce()).isZero();

        // +20s -> runs and acks.
        clock.advance(Duration.ofSeconds(20));
        assertThat(worker.pollOnce()).isEqualTo(1);
        assertThat(reminderCalls.get()).isEqualTo(2);

        // Stuck lease recovery and retention prune.
        try (Connection conn = s.db().dataSource().getConnection();
            PreparedStatement ps =
                conn.prepareStatement(
                    "UPDATE outbox_messages SET status = 9, updated_at = ? WHERE type = 'DISPATCH_JOB'")) {
          ps.setTimestamp(1, java.sql.Timestamp.from(clock.instant().minus(Duration.ofMinutes(2))));
          ps.executeUpdate();
        }
        assertThat(worker.recoverStuck()).isGreaterThanOrEqualTo(1);

        clock.advance(Duration.ofHours(25));
        assertThat(worker.prune()).isGreaterThanOrEqualTo(2);

        try (Connection conn = s.db().dataSource().getConnection();
            PreparedStatement ps = conn.prepareStatement("SELECT count(*) FROM outbox_messages WHERE status = 1");
            ResultSet rs = ps.executeQuery()) {
          rs.next();
          assertThat(rs.getInt(1)).isZero();
        }
      } finally {
        running.close();
      }
    }
  }

  @Test
  void smtpTlsNoneRefusedInProduction(@TempDir Path dir) throws Exception {
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()));
    App app =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(
                    Map.of(
                        "APP_ENV", "production",
                        "MAIL_DRIVER", "smtp",
                        "MAIL_SMTP_HOST", "smtp.example.com",
                        "MAIL_SMTP_PORT", "587",
                        "MAIL_SMTP_FROM", "noreply@example.com",
                        "MAIL_SMTP_TLS", "none"))
                .build());
    Databases.declare(app);
    UseCases.declare(app);
    Mails.Declared mailDecl = Mails.declare(app, WELCOME);

    assertThatThrownBy(
            () ->
                app.start(
                    boot -> {
                      Database db = Databases.build(boot).defaultInstance();
                      OutboxWriter writer = OutboxWriter.create(boot);
                      Mails.build(boot, mailDecl, db, writer);
                      return null;
                    }))
        .isInstanceOf(StartupException.class);
  }

  @Test
  void isolatesPoisonPayloadsSerializesMessageGroupsPreservesDeferBudgetAndFencesLeases(
      @TempDir Path dir) throws Exception {
    MutableClock clock = new MutableClock(Instant.parse("2026-12-13T10:00:00Z"));
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()));

    App app =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .instantSource(clock)
                .environment(Map.of("APP_ENV", "test"))
                .build());
    Databases.declare(app);
    UseCases.declare(app);

    Running<Services> running =
        app.start(
            boot -> {
              Database db = Databases.build(boot).defaultInstance();
              OutboxWriter writer = OutboxWriter.create(boot);
              UseCases ucs = UseCases.build(boot, db, writer);
              Events events = Events.create(boot);
              OutboxWorker worker =
                  OutboxWorker.builder(boot, db)
                      .withoutLoops()
                      .lease(Duration.ofMinutes(1))
                      .backoff(Duration.ofSeconds(5), Duration.ofSeconds(20))
                      .maxRetries(2)
                      .build();
              return new Services(db, ucs, events, null, worker);
            });

    try {
      Database db = running.services().db();
      OutboxWorker worker = running.services().worker();

      List<String> deliveredOrder = new ArrayList<>();
      AtomicInteger deferCalls = new AtomicInteger();
      worker.onDispatch(
          "safe",
          (cx, d) -> {
            deliveredOrder.add(d.code());
            return DispatchResult.ack();
          });
      worker.onDispatch(
          "poll",
          (cx, d) -> {
            if (deferCalls.incrementAndGet() <= 4) {
              return DispatchResult.defer(Duration.ofSeconds(10), "still waiting");
            }
            return DispatchResult.ack();
          });
      worker.onEvent("orders:*", (cx, ev) -> deliveredOrder.add("ev:" + ev.subject()));

      // 1. Poison non-JSON DISPATCH_JOB must NOT break CLAIM_SQL for other rows
      Instant t0 = clock.instant();
      try (Connection conn = db.dataSource().getConnection();
          PreparedStatement ps =
              conn.prepareStatement(
                  "INSERT INTO outbox_messages (id, type, message_group, payload, status, retry_count, created_at, updated_at) "
                      + "VALUES (?, ?, ?, ?, 0, 0, ?, ?)")) {
        ps.setString(1, "01POISON000000000000000001");
        ps.setString(2, "DISPATCH_JOB");
        ps.setString(3, null);
        ps.setString(4, "{not-valid-json");
        ps.setTimestamp(5, java.sql.Timestamp.from(t0.minusMillis(1)));
        ps.setTimestamp(6, java.sql.Timestamp.from(t0.minusMillis(1)));
        ps.executeUpdate();

        ps.setString(1, "01VALID0000000000000000002");
        ps.setString(2, "DISPATCH_JOB");
        ps.setString(3, null);
        ps.setString(4, "{\"code\":\"good-job\",\"targetUrl\":\"http://standalone.invalid/dispatch/safe\",\"payload\":\"{}\"}");
        ps.setTimestamp(5, java.sql.Timestamp.from(t0));
        ps.setTimestamp(6, java.sql.Timestamp.from(t0));
        ps.executeUpdate();
      }

      assertThat(worker.pollOnce()).isEqualTo(2);
      assertThat(deliveredOrder).containsExactly("good-job");
      try (Connection conn = db.dataSource().getConnection();
          PreparedStatement ps =
              conn.prepareStatement("SELECT status FROM outbox_messages WHERE id = '01POISON000000000000000001'");
          ResultSet rs = ps.executeQuery()) {
        rs.next();
        assertThat(rs.getInt(1)).isEqualTo(2); // dead-lettered cleanly
      }

      // 2. Same message_group rows are claimed strictly one at a time in FIFO order
      deliveredOrder.clear();
      try (Connection conn = db.dataSource().getConnection();
          PreparedStatement ps =
              conn.prepareStatement(
                  "INSERT INTO outbox_messages (id, type, message_group, payload, status, retry_count, created_at, updated_at) "
                      + "VALUES (?, 'EVENT', 'order:42', ?, 0, 0, ?, ?)")) {
        ps.setString(1, "01GRP000000000000000000001");
        ps.setString(2, "{\"type\":\"orders:created\",\"subject\":\"first\",\"source\":\"s\",\"data\":\"{}\"}");
        ps.setTimestamp(3, java.sql.Timestamp.from(t0.minusMillis(1)));
        ps.setTimestamp(4, java.sql.Timestamp.from(t0.minusMillis(1)));
        ps.executeUpdate();

        ps.setString(1, "01GRP000000000000000000002");
        ps.setString(2, "{\"type\":\"orders:cancelled\",\"subject\":\"second\",\"source\":\"s\",\"data\":\"{}\"}");
        ps.setTimestamp(3, java.sql.Timestamp.from(t0));
        ps.setTimestamp(4, java.sql.Timestamp.from(t0));
        ps.executeUpdate();
      }
      assertThat(worker.pollOnce()).isEqualTo(1);
      assertThat(deliveredOrder).containsExactly("ev:first");
      assertThat(worker.pollOnce()).isEqualTo(1);
      assertThat(deliveredOrder).containsExactly("ev:first", "ev:second");

      // 3. Legitimate Defer does NOT burn retry_count (4 defers with maxRetries=2 succeeds!)
      try (Connection conn = db.dataSource().getConnection();
          PreparedStatement ps =
              conn.prepareStatement(
                  "INSERT INTO outbox_messages (id, type, message_group, payload, status, retry_count, created_at, updated_at) "
                      + "VALUES ('01DEFER0000000000000000001', 'DISPATCH_JOB', NULL, ?, 0, 0, ?, ?)")) {
        ps.setString(1, "{\"code\":\"poll-job\",\"targetUrl\":\"http://standalone.invalid/dispatch/poll\",\"payload\":\"{}\"}");
        ps.setTimestamp(2, java.sql.Timestamp.from(clock.instant()));
        ps.setTimestamp(3, java.sql.Timestamp.from(clock.instant()));
        ps.executeUpdate();
      }
      for (int i = 0; i < 4; i++) {
        assertThat(worker.pollOnce()).isEqualTo(1);
        clock.advance(Duration.ofSeconds(10));
      }
      assertThat(worker.pollOnce()).isEqualTo(1);
      assertThat(deferCalls.get()).isEqualTo(5);
      try (Connection conn = db.dataSource().getConnection();
          PreparedStatement ps =
              conn.prepareStatement("SELECT status, retry_count FROM outbox_messages WHERE id = '01DEFER0000000000000000001'");
          ResultSet rs = ps.executeQuery()) {
        rs.next();
        assertThat(rs.getInt(1)).isEqualTo(1); // handled
        assertThat(rs.getInt(2)).isZero(); // defer did not burn retry_count
      }

      // 4. recoverStuck dead-letters poison crash loops once retry_count + 1 >= maxRetries
      try (Connection conn = db.dataSource().getConnection();
          PreparedStatement ps =
              conn.prepareStatement(
                  "INSERT INTO outbox_messages (id, type, message_group, payload, status, retry_count, created_at, updated_at) "
                      + "VALUES ('01CRASH0000000000000000001', 'DISPATCH_JOB', NULL, '{}', 9, 1, ?, ?)")) {
        ps.setTimestamp(1, java.sql.Timestamp.from(clock.instant().minus(Duration.ofMinutes(5))));
        ps.setTimestamp(2, java.sql.Timestamp.from(clock.instant().minus(Duration.ofMinutes(5))));
        ps.executeUpdate();
      }
      assertThat(worker.recoverStuck()).isEqualTo(1);
      try (Connection conn = db.dataSource().getConnection();
          PreparedStatement ps =
              conn.prepareStatement("SELECT status, retry_count FROM outbox_messages WHERE id = '01CRASH0000000000000000001'");
          ResultSet rs = ps.executeQuery()) {
        rs.next();
        assertThat(rs.getInt(1)).isEqualTo(2); // dead-lettered after hitting maxRetries=2
        assertThat(rs.getInt(2)).isEqualTo(2);
      }

      // 5. Lease fencing: if lease expires and row is re-claimed while Worker A is still running,
      // Worker A returning Ack does NOT overwrite Worker B's status=9 row
      java.util.concurrent.CountDownLatch inHandler = new java.util.concurrent.CountDownLatch(1);
      java.util.concurrent.CountDownLatch releaseA = new java.util.concurrent.CountDownLatch(1);
      worker.onDispatch(
          "slow",
          (cx, d) -> {
            inHandler.countDown();
            releaseA.await();
            return DispatchResult.ack();
          });
      try (Connection conn = db.dataSource().getConnection();
          PreparedStatement ps =
              conn.prepareStatement(
                  "INSERT INTO outbox_messages (id, type, message_group, payload, status, retry_count, created_at, updated_at) "
                      + "VALUES ('01FENCE0000000000000000001', 'DISPATCH_JOB', NULL, ?, 0, 0, ?, ?)")) {
        ps.setString(1, "{\"code\":\"slow\",\"targetUrl\":\"http://standalone.invalid/dispatch/slow\",\"payload\":\"{}\"}");
        ps.setTimestamp(2, java.sql.Timestamp.from(clock.instant()));
        ps.setTimestamp(3, java.sql.Timestamp.from(clock.instant()));
        ps.executeUpdate();
      }
      AtomicReference<Throwable> workerErr = new AtomicReference<>();
      Thread workerA = Thread.ofVirtual().start(() -> {
        try {
          worker.pollOnce();
        } catch (Exception e) {
          workerErr.set(e);
        }
      });
      assertThat(inHandler.await(5, java.util.concurrent.TimeUnit.SECONDS)).isTrue();
      // Simulate Worker B reclaiming with a newer updated_at
      Instant newLeaseAt = clock.instant().plus(Duration.ofMinutes(2));
      try (Connection conn = db.dataSource().getConnection();
          PreparedStatement ps =
              conn.prepareStatement(
                  "UPDATE outbox_messages SET status = 9, retry_count = 1, updated_at = ? WHERE id = '01FENCE0000000000000000001'")) {
        ps.setTimestamp(1, java.sql.Timestamp.from(newLeaseAt));
        ps.executeUpdate();
      }
      releaseA.countDown();
      workerA.join(5000);
      assertThat(workerErr.get()).isNull();
      try (Connection conn = db.dataSource().getConnection();
          PreparedStatement ps =
              conn.prepareStatement("SELECT status, retry_count FROM outbox_messages WHERE id = '01FENCE0000000000000000001'");
          ResultSet rs = ps.executeQuery()) {
        rs.next();
        assertThat(rs.getInt(1)).isEqualTo(9); // still owned by Worker B!
        assertThat(rs.getInt(2)).isEqualTo(1);
      }
    } finally {
      running.close();
    }
  }
}
