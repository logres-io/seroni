package io.logres.seroni.flags.database;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.Ids;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.flags.FlagDefinition;
import io.logres.seroni.flags.FlagDefinition.Governance;
import io.logres.seroni.flags.FlagDefinition.Lifecycle;
import io.logres.seroni.flags.FlagDefinition.ValueType;
import io.logres.seroni.flags.FlagException;
import io.logres.seroni.flags.FlagModel.ClientOverrideInput;
import io.logres.seroni.flags.FlagModel.UpdateFlagInput;
import io.logres.seroni.usecase.OutboxWriter;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class DatabaseFlagStoreTest {

  static final Context OPERATOR = Context.of(ClientId.PLATFORM).withPrincipal(new PrincipalId("prn_op"));
  static final Context THEIRS = Context.of(new ClientId("acme")).withPrincipal(new PrincipalId("prn_acme"));
  static final ClientOverrideInput ON = new ClientOverrideInput(null, true, true, false, List.of(), false, null, true);
  static final ClientOverrideInput LOCK = new ClientOverrideInput(null, null, false, false, List.of(), false, true);
  static final UpdateFlagInput KILL = new UpdateFlagInput(true, true, true, false, List.of(), false);
  static PostgresFixture pg;
  static HikariDataSource pool;
  static DatabaseFlagStore store;

  @BeforeAll
  static void start() throws IOException, SQLException {
    pg = PostgresFixture.start();
    HikariConfig config = new HikariConfig();
    config.setJdbcUrl(pg.jdbcUrl());
    config.setUsername(pg.username());
    config.setPassword(pg.password());
    pool = new HikariDataSource(config);
    for (String file : List.of("flags/V0001__create_feature_flags.sql", "outbox/V0001__create_outbox_messages.sql", "outbox/V0002__widen_outbox_client_id.sql")) {
      try (var in = DatabaseFlagStoreTest.class.getClassLoader().getResourceAsStream("db/migration/" + file)) {
        assertThat(in).isNotNull();
        run(new String(in.readAllBytes(), StandardCharsets.UTF_8));
      }
    }
    InstantSource clock = InstantSource.system();
    store = new DatabaseFlagStore(pool, clock, new OutboxWriter(new Ids(clock), clock), "orders");
  }

  @AfterAll
  static void stop() {
    pool.close();
    pg.close();
  }

  @BeforeEach
  void fresh() throws SQLException {
    run("TRUNCATE fw_feature_flags, fw_feature_flag_overrides, outbox_messages");
    store.syncDefinitions(
        List.of(flag("orders.photos", Governance.CLIENT_MANAGED), flag("orders.archive", Governance.OPERATORS_ONLY)));
  }

  private static FlagDefinition flag(String key, Governance governance) {
    return new FlagDefinition(key, ValueType.BOOL, List.of(), false, "", "", Lifecycle.RELEASE, governance, false, null);
  }

  private static void run(String sql) throws SQLException {
    try (Connection c = pool.getConnection();
        Statement s = c.createStatement()) {
      s.execute(sql);
    }
  }

  private static List<String> texts(String sql) throws SQLException {
    try (Connection c = pool.getConnection();
        Statement s = c.createStatement();
        ResultSet rs = s.executeQuery(sql)) {
      List<String> all = new ArrayList<>();
      while (rs.next()) {
        all.add(rs.getString(1));
      }
      return all;
    }
  }

  @Test
  void everyChangeWritesItsAuditRow() throws SQLException {
    store.updateFlag(OPERATOR, "orders.photos", KILL);
    store.updateFlag(OPERATOR, "orders.photos", new UpdateFlagInput(null, null, false, true, List.of(), false));
    store.setClientOverride(THEIRS, "orders.photos", "acme", ON);
    store.setClientOverride(OPERATOR, "orders.photos", "acme", LOCK);
    store.deleteClientOverride(OPERATOR, "orders.photos", "acme");
    store.syncDefinitions(List.of(flag("orders.archive", Governance.OPERATORS_ONLY)));
    store.deleteOrphan(OPERATOR, "orders.photos");
    assertThat(
            texts(
                """
                SELECT concat_ws(' ', p->>'entityType', p->>'entityId', p->>'operation', p->>'principalId',
                  p->>'applicationCode', coalesce(p->>'clientCode', '-'), coalesce(p->>'operationData', '-'))
                  FROM (SELECT id, payload::jsonb AS p FROM outbox_messages WHERE type = 'AUDIT_LOG') x ORDER BY id
                """))
        .containsExactly(
            "FeatureFlag orders.photos UpdateFeatureFlag prn_op orders - {\"killed\":true,\"defaultOverride\":true}",
            "FeatureFlag orders.photos UpdateFeatureFlag prn_op orders - {\"defaultOverride\":null}",
            "FeatureFlag orders.photos SetFeatureFlagClientOverride prn_acme orders acme {\"clientId\":\"acme\",\"value\":true}",
            "FeatureFlag orders.photos SetFeatureFlagClientOverride prn_op orders - {\"clientId\":\"acme\",\"locked\":true}",
            "FeatureFlag orders.photos DeleteFeatureFlagClientOverride prn_op orders - {\"clientId\":\"acme\"}",
            "FeatureFlag orders.photos DeleteFeatureFlag prn_op orders - -");
  }

  @Test
  void aChangeWithoutItsAuditRowIsNotMade() throws SQLException {
    run("ALTER TABLE outbox_messages RENAME TO hidden");
    try {
      assertThatThrownBy(() -> store.updateFlag(OPERATOR, "orders.archive", KILL)).isInstanceOf(FlagException.class);
      assertThat(store.getFlag("orders.archive").state().killed()).isFalse();
    } finally {
      run("ALTER TABLE hidden RENAME TO outbox_messages");
    }
  }

  /** An operator's lock is set while a client's change waits for the flag: the change must see it. */
  @Test
  void aLockSetAtTheSameMomentIsNotPassed() throws Exception {
    assertThatThrownBy(() -> store.setClientOverride(THEIRS, "orders.archive", "acme", ON)).hasMessageContaining("operators-only");
    store.setClientOverride(THEIRS, "orders.photos", "acme", ON);
    try (var tasks = Executors.newVirtualThreadPerTaskExecutor();
        Connection operator = pool.getConnection();
        Statement s = operator.createStatement()) {
      operator.setAutoCommit(false);
      s.execute("SELECT 1 FROM fw_feature_flags WHERE flag_key = 'orders.photos' FOR UPDATE");
      s.execute("UPDATE fw_feature_flag_overrides SET locked = TRUE WHERE flag_key = 'orders.photos'");
      List<Future<?>> changes =
          List.of(
              tasks.submit(() -> store.setClientOverride(THEIRS, "orders.photos", "acme", ON)),
              tasks.submit(() -> store.deleteClientOverride(THEIRS, "orders.photos", "acme", true)));
      while (!texts("SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")
          .equals(List.of("2"))) {
        Thread.sleep(10);
      }
      operator.commit();
      for (Future<?> change : changes) {
        assertThatThrownBy(change::get)
            .isInstanceOf(ExecutionException.class)
            .hasCauseInstanceOf(FlagException.class)
            .hasMessageContaining("locked by an operator");
      }
    }
  }
}
