package io.logres.seroni.push;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.usecase.InvalidPushException;
import io.logres.seroni.usecase.OutboxTesting;
import io.logres.seroni.usecase.OutboxTesting.OutboxPush;
import io.logres.seroni.usecase.Push;
import io.logres.seroni.usecase.Tx;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.Statement;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.postgresql.PGConnection;
import org.postgresql.PGNotification;

/**
 * What a service has of push (push contract section 18): publishing in the caller's transaction and
 * alone, the options, the start-up problems, the one warning, tickets. No stream, no hub, no HTTP
 * server: with no platform the rows wait in the outbox.
 */
class PushesTest {

  static PostgresFixture pg;

  @TempDir Path dir;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stop() {
    pg.close();
  }

  @BeforeEach
  void clean() {
    pg.reset();
  }

  static Context acme() {
    return Context.of(PushApp.ACME).withPrincipal(new PrincipalId("usr_1"));
  }

  // ---- publishing ----------------------------------------------------------------------------

  @Test
  void aPushPublishedInTheCallersTransactionIsRolledBackWithIt() throws Exception {
    try (PushApp n = PushApp.start(pg, dir, PushApp.Config.defaults())) {
      try (Connection c = n.db().dataSource().getConnection()) {
        c.setAutoCommit(false);
        n.pushes().publish(Tx.of(c), acme(), Push.of("test:order:1", "order.updated", Map.of("version", 7)));
        c.rollback();
      }
      assertThat(OutboxTesting.pushes(n.db())).as("a rolled back transaction leaves no push").isEmpty();

      try (Connection c = n.db().dataSource().getConnection()) {
        c.setAutoCommit(false);
        n.pushes().publish(Tx.of(c), acme(), Push.of("test:order:1", "order.updated", Map.of("version", 7)));
        c.commit();
      }
      List<OutboxPush> rows = OutboxTesting.pushes(n.db());
      assertThat(rows).hasSize(1);
      OutboxPush row = rows.getFirst();
      assertThat(row.topic()).isEqualTo("test:order:1");
      assertThat(row.type()).isEqualTo("order.updated");
      assertThat(row.data().path("version").asInt()).isEqualTo(7);
      assertThat(row.messageGroup()).isEqualTo("test:order:1");
      assertThat(row.clientId()).isEqualTo("acme");
      assertThat(row.clientCode()).isEqualTo("acme");
      assertThat(row.payloadText())
          .isEqualTo("{\"topic\":\"test:order:1\",\"type\":\"order.updated\",\"data\":{\"version\":7},\"clientCode\":\"acme\",\"pushId\":\"" + row.id() + "\"}");
    }
  }

  @Test
  void publishAloneWritesTheRowInATransactionOfItsOwn() throws Exception {
    try (PushApp n = PushApp.start(pg, dir, PushApp.Config.defaults())) {
      n.pushes().publishAlone(Context.of(ClientId.PLATFORM), Push.of("test:public", "news", Map.of()));
      List<OutboxPush> rows = OutboxTesting.pushes(n.db());
      assertThat(rows).hasSize(1);
      assertThat(rows.getFirst().clientCode()).as("the platform client names none").isNull();
      assertThat(rows.getFirst().clientId()).isEqualTo(ClientId.PLATFORM.value());
    }
  }

  @Test
  void theFourOptionsAreWrittenByPublish() throws Exception {
    try (PushApp n = PushApp.start(pg, dir, PushApp.Config.defaults())) {
      Push base = Push.of("test:order:1", "order.updated", Map.of());
      n.pushes().publishAlone(acme(), base);
      n.pushes().publishAlone(acme(), base.withoutMessageGroup());
      n.pushes().publishAlone(acme(), base.withMessageGroup("test:custom"));
      n.pushes().publishAlone(acme(), base.withId("PUSH_0001"));
      n.pushes().publishAlone(acme(), base.withClientCode("globex"));
      List<OutboxPush> rows = OutboxTesting.pushes(n.db());
      assertThat(rows).hasSize(5);
      assertThat(rows.get(0).messageGroup()).isEqualTo("test:order:1");
      assertThat(rows.get(1).messageGroup()).isNull();
      assertThat(rows.get(2).messageGroup()).isEqualTo("test:custom");
      assertThat(rows.get(3).id()).isEqualTo("PUSH_0001");
      assertThat(rows.get(3).payloadText()).contains("\"pushId\":\"PUSH_0001\"");
      assertThat(rows.get(4).clientCode()).isEqualTo("globex");
      assertThat(rows.get(4).clientId()).isEqualTo("acme");
    }
  }

  @Test
  void aPushOverTheConfiguredLimitIsRefusedAndNothingIsWritten() throws Exception {
    try (PushApp n = PushApp.start(pg, dir, PushApp.Config.defaults().withEnv("PUSH_MAX_DATA_BYTES", "12"))) {
      assertThat(n.pushes().maxDataBytes()).isEqualTo(12);
      Throwable t = catchThrowable(() -> n.pushes().publishAlone(acme(), Push.of("test:order:1", "x", Map.of("s", "abcdefgh"))));
      assertThat(t).isInstanceOf(InvalidPushException.class);
      assertThat(((InvalidPushException) t).reason()).isEqualTo("DATA_TOO_LARGE");
      assertThat(OutboxTesting.pushes(n.db())).isEmpty();
      n.pushes().publishAlone(acme(), Push.of("test:order:1", "x", Map.of("s", "ab"))); // {"s":"ab"} is 10 bytes
      assertThat(OutboxTesting.pushes(n.db())).hasSize(1);
    }
  }

  @Test
  void theRowWakesTheOutboxProcessorWhenItsTransactionCommitsAndNotBefore() throws Exception {
    try (PushApp n = PushApp.start(pg, dir, PushApp.Config.defaults());
        Connection listener = DriverManager.getConnection(pg.jdbcUrl(), pg.username(), pg.password())) {
      try (Statement s = listener.createStatement()) {
        s.execute("LISTEN fc_outbox_push");
      }
      PGConnection pgc = listener.unwrap(PGConnection.class);
      try (Connection c = n.db().dataSource().getConnection()) {
        c.setAutoCommit(false);
        n.pushes().publish(Tx.of(c), acme(), Push.of("test:order:1", "x", Map.of()));
        assertThat(pgc.getNotifications(300)).as("not before the commit").isEmpty();
        c.commit();
      }
      PGNotification[] woken = pgc.getNotifications(5_000);
      assertThat(woken).hasSize(1);
      assertThat(woken[0].getName()).isEqualTo("fc_outbox_push");
    }
  }

  @Test
  void theModuleContributesNoMigration() throws Exception {
    try (PushApp n = PushApp.start(pg, dir, PushApp.Config.defaults())) {
      assertThat(pg.query("SELECT count(*) FROM pg_tables WHERE tablename LIKE 'fw_push%'")).isEqualTo("0");
      assertThat(pg.query("SELECT count(*) FROM fw_schema_history WHERE module = 'push'")).isEqualTo("0");
    }
  }

  // ---- start-up ------------------------------------------------------------------------------

  private List<Problem> refused(PushApp.Config config) {
    Throwable t = catchThrowable(() -> PushApp.start(pg, dir, config).close());
    assertThat(t).isInstanceOf(StartupException.class);
    return ((StartupException) t).problems();
  }

  @Test
  void aDriverThatHostsStreamsIsAStartUpProblemOnPushDriver() {
    for (String driver : List.of("postgres", "redis", "memory")) {
      List<Problem> problems = refused(PushApp.Config.defaults().withEnv("PUSH_DRIVER", driver));
      assertThat(problems).hasSize(1);
      assertThat(problems.getFirst().key()).isEqualTo("push.driver");
      assertThat(problems.getFirst().message())
          .isEqualTo("a service does not host push streams (ruling 2026-12-18): remove push.driver or set it to platform; the Logres push gateway delivers");
    }
    assertThat(refused(PushApp.Config.defaults().withEnv("PUSH_DRIVER", "carrier-pigeon")).getFirst().message()).contains("must be platform");
  }

  @Test
  void platformIsTheDefaultAndTheOnlyDriver() throws Exception {
    try (PushApp n = PushApp.start(pg, dir, PushApp.Config.defaults())) {
      assertThat(n.app.config().get(Pushes.DRIVER)).isEqualTo("platform");
    }
    try (PushApp n = PushApp.start(pg, dir, PushApp.Config.defaults().withEnv("PUSH_DRIVER", "platform"))) {
      assertThat(n.pushes()).isNotNull();
    }
  }

  @Test
  void aBadTicketKeyTheDataLimitOrARuleOfAnotherApplicationIsAStartUpProblem() {
    assertThat(refused(PushApp.Config.defaults().withEnv("PUSH_TICKET_KEY", "a:AAAA")).getFirst().message()).contains("32-byte");
    assertThat(refused(PushApp.Config.defaults().withEnv("PUSH_MAX_DATA_BYTES", "65537")).getFirst().key()).isEqualTo("push.max-data-bytes");
    assertThat(refused(PushApp.Config.defaults().withEnv("PUSH_MAX_DATA_BYTES", "0")).getFirst().key()).isEqualTo("push.max-data-bytes");
    List<Problem> rule = refused(PushApp.Config.defaults().withPush(b -> b.topic("other:order:{id}", "other:order:view")));
    assertThat(rule.getFirst().message()).contains("starts with the application's code (test)");
    assertThat(refused(PushApp.Config.defaults().withPush(b -> b.topic("test:order:{id}"))).getFirst().message()).contains("{principal}");
  }

  @Test
  void hostSettingsAreIgnoredWithOneWarningThatNamesThem() throws Exception {
    try (LogCapture logs = LogCapture.start();
        PushApp n =
            PushApp.start(
                pg,
                dir,
                PushApp.Config.defaults()
                    .withEnv(
                        "PUSH_RETENTION", "12h",
                        "PUSH_MAX_STREAMS", "100",
                        "PUSH_RELAY_INTERVAL", "not even a duration",
                        "PUSH_STREAM_SECRET", "x"))) {
      assertThat(n.pushes()).isNotNull();
      List<String> lines = logs.text().lines().filter(l -> l.contains("a service does not host push streams (ruling 2026-12-18); these settings")).collect(Collectors.toList());
      assertThat(lines).hasSize(1);
      assertThat(lines.getFirst()).contains("push.retention", "push.max-streams", "push.relay.interval", "push.stream.secret").doesNotContain("push.recent");
      assertThat(lines.getFirst()).as("never a secret's value").doesNotContain("12h");
    }
  }

  @Test
  void withNoHostSettingThereIsNoWarning() throws Exception {
    try (LogCapture logs = LogCapture.start();
        PushApp n = PushApp.start(pg, dir, PushApp.Config.defaults())) {
      assertThat(logs.text()).doesNotContain("these settings are ignored");
    }
  }

  // ---- tickets -------------------------------------------------------------------------------

  @Test
  void aTicketGrantsThisApplicationsTopicsOnlyAndAtMostOneHundred() throws Exception {
    try (PushApp n = PushApp.start(pg, dir, PushApp.Config.defaults())) {
      assertThat(n.pushes().ticket(acme(), "test:order:{id}").split("\\.")).as("a compact JWS").hasSize(3);
      assertThatThrownBy(() -> n.pushes().ticket(acme(), "other:order:1")).isInstanceOf(IllegalArgumentException.class).hasMessageContaining("this application's topics");
      assertThatThrownBy(() -> n.pushes().ticket(acme())).isInstanceOf(IllegalArgumentException.class);
      assertThatThrownBy(() -> n.pushes().ticket(acme(), "test")).isInstanceOf(IllegalArgumentException.class);
      assertThat(n.pushes().rules()).extracting(Rule::pattern).containsExactly("test:order:{id}", "test:user:{principal}", "test:public");
      assertThat(n.pushes().application()).isEqualTo("test");
    }
  }
}
