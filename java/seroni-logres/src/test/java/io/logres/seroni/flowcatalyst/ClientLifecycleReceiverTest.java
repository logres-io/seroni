package io.logres.seroni.flowcatalyst;

import static io.logres.seroni.flowcatalyst.Receiving.NOW;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.clientlifecycle.ClientLifecycle;
import io.logres.seroni.clientlifecycle.ClientRegistry;
import io.logres.seroni.clientlifecycle.ClientState;
import io.logres.seroni.clientlifecycle.PurgeRecord;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.locks.Locks;
import io.logres.seroni.longrun.LongRuns;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Retention;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.UseCases;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * The client lifecycle over the platform's wire (tenant-lifecycle contract sections 4, 8 and 18a):
 * the announcements and the module's timers delivered, signed, to the named dispatch endpoint, the
 * gate on the default endpoint, the claim and the report. The Go build's {@code
 * go/flowcatalyst/clientlifecycle_test.go}.
 */
class ClientLifecycleReceiverTest {

  static final AtomicInteger DATABASES = new AtomicInteger();
  static PostgresFixture pg;

  @TempDir Path dir;

  FakePlatform platform;
  /** The signing secret of this test, made now: never a literal in the repository. */
  String secret;

  record Rig(FlowCatalyst.Service fc, ClientRegistry registry, Routes routes) {}

  final List<Running<Rig>> apps = new ArrayList<>();

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stopPostgres() {
    pg.close();
  }

  @BeforeEach
  void setUp() {
    platform = FakePlatform.start();
    byte[] bytes = new byte[24];
    new SecureRandom().nextBytes(bytes);
    secret = "whsec-" + HexFormat.of().formatHex(bytes);
  }

  @AfterEach
  void tearDown() {
    for (Running<Rig> a : apps.reversed()) {
      a.close();
    }
    platform.close();
  }

  static final class Clock implements InstantSource {
    final AtomicReference<Instant> now = new AtomicReference<>(NOW);

    @Override
    public Instant instant() {
      return now.get();
    }

    void advance(Duration d) {
      now.updateAndGet(i -> i.plus(d));
    }
  }

  final Clock clock = new Clock();
  final AtomicInteger ran = new AtomicInteger();
  final Set<String> delivered = new HashSet<>();
  int seq;
  String database = "";
  Running<Rig> app;
  TestClient receivers;

  Running<Rig> start(Consumer<ClientLifecycle.Builder> options) throws Exception {
    String name = "cl_" + DATABASES.incrementAndGet();
    pg.createDatabase(name);
    database = pg.jdbcUrl(name);
    Path appDir = dir.resolve("app" + apps.size());
    Files.createDirectories(appDir);
    Files.writeString(
        appDir.resolve("application.yaml"),
        """
        database:
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(database, pg.username(), pg.password()));
    Map<String, String> env =
        Receiving.env(
            platform,
            "FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL", "https://orders.example.com",
            "FLOWCATALYST_RECEIVERS_SIGNING_SECRET", secret,
            "APP_ENV", "test",
            "LONGRUN_REPAIR_INTERVAL", "0s",
            "CLIENT_LIFECYCLE_MIN_WAIT", "0s",
            "CLIENT_LIFECYCLE_PURGE_LEAD", "1h");
    App fw =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(appDir)
                .environment(env)
                .instantSource(clock)
                .shutdownHook(false)
                .build());
    Databases.declare(fw);
    UseCases.declare(fw);
    Locks.declare(fw);
    Partitions.declare(fw);
    LongRuns.Declared lrDecl = LongRuns.declare(fw);
    ClientLifecycle.Declared clDecl = ClientLifecycle.declare(fw).register();
    LongRunReceiver.declare(fw);
    ClientLifecycleReceiver.declare(fw);
    FlowCatalyst.declare(fw);
    Running<Rig> started =
        fw.start(
            b -> {
              Routes routes = new Routes();
              Databases dbs = Databases.build(b);
              Database db = dbs.defaultInstance();
              UseCases useCases = UseCases.build(b, db);
              Events events = Events.create(b);
              LockStore lockStore = Locks.memory(b);
              Locks locks = Locks.builder().store("main", lockStore).build();
              Partitions partitions =
                  Partitions.builder(b, dbs)
                      .table(LongRuns.table(Retention.dropAfter(Duration.ofDays(90))))
                      .build();
              LongRuns runs = LongRuns.builder(b, lrDecl, db, partitions).locks(lockStore).mount(routes);
              ClientLifecycle.Builder clb =
                  ClientLifecycle.builder(b, clDecl, db, runs, useCases, events);
              options.accept(clb);
              ClientRegistry registry = clb.mount(routes);
              FlowCatalyst.Service fc =
                  FlowCatalyst.builder(b).routes(routes).database(db).locks(locks).build();
              fc.serveLongRuns(runs);
              fc.serveClientLifecycle(registry);
              fc.receivers()
                  .onDispatch(
                      "orders:sales:order:*",
                      (cx, d) -> {
                        ran.incrementAndGet();
                        return DispatchResult.ack();
                      });
              return new Rig(fc, registry, routes);
            });
    apps.add(started);
    app = started;
    // the receivers' routes need no context; the long runs' routes do, and are not called here
    receivers =
        TestClient.of(
            started.services().routes(),
            req -> {
              throw new HttpException(401, "UNAUTHENTICATED", "sign in");
            });
    return started;
  }

  TestResponse announce(String clientId) {
    seq++;
    String job = FakeClientLifecycle.announcementJob("0ANNOUNCE0000" + (char) ('A' + seq), clientId);
    return ReceiverTesting.deliver(receivers, secret, clock.instant(), ClientRegistry.ENDPOINT_NAME, ReceiverTesting.Delivery.ofJob(job));
  }

  TestResponse order(String client) {
    seq++;
    Map<String, Object> item = new LinkedHashMap<>();
    item.put("id", "0ORDER" + (char) ('A' + seq));
    item.put("code", "orders:sales:order:created");
    item.put("clientCode", client);
    item.put("payload", "{}");
    String job = io.logres.seroni.http.Json.mapper().writeValueAsString(item);
    return ReceiverTesting.deliver(receivers, secret, clock.instant(), ReceiverTesting.Delivery.ofJob(job));
  }

  List<String[]> jobs() throws Exception {
    List<String[]> out = new ArrayList<>();
    try (Connection c = DriverManager.getConnection(database, pg.username(), pg.password());
        PreparedStatement ps = c.prepareStatement("SELECT id, payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id");
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        if (!delivered.contains(rs.getString(1))) {
          out.add(new String[] {rs.getString(1), rs.getString(2)});
        }
      }
    }
    return out;
  }

  /** Delivers the module's jobs and the runs' until nothing more is acknowledged. */
  void drain() throws Exception {
    for (int i = 0; i < 200; i++) {
      boolean progress = false;
      for (String[] j : jobs()) {
        String endpoint = j[1].contains("/dispatch/" + LongRuns.ENDPOINT_NAME + "\"") ? LongRuns.ENDPOINT_NAME : ClientRegistry.ENDPOINT_NAME;
        TestResponse r = ReceiverTesting.deliver(receivers, secret, clock.instant(), endpoint, ReceiverTesting.Delivery.ofJob(j[1]));
        assertThat(r.status()).as("delivery to %s: %s", endpoint, r.body()).isEqualTo(200);
        if (r.body().equals("{\"ack\":true}")) {
          delivered.add(j[0]);
          progress = true;
        }
      }
      if (!progress) {
        return;
      }
    }
    throw new AssertionError("the deliveries did not come to rest");
  }

  ClientState state(String client) throws Exception {
    return app.services().registry().state(new ClientId(client)).orElseThrow().state();
  }

  @Test
  void theClientLifecycleOverThePlatformsWire() throws Exception {
    FakeClientLifecycle lifecycle = FakeClientLifecycle.on(platform, "orders", clock::instant);
    start(b -> {});
    FakeClientLifecycle.ClientState acme =
        new FakeClientLifecycle.ClientState("clt_0ACME", "acme", "ACTIVE", true, clock.instant().minus(Duration.ofHours(1)), null, 1);
    lifecycle.set(acme);

    TestResponse got = announce("clt_0ACME");
    assertThat(got.status()).isEqualTo(200);
    assertThat(got.body()).isEqualTo("{\"ack\":true}");
    assertThat(state("acme")).isEqualTo(ClientState.ACTIVE);
    assertThat(order("acme").body()).isEqualTo("{\"ack\":true}");
    assertThat(ran.get()).isEqualTo(1);

    acme = acme.withStatus("SUSPENDED", 2);
    lifecycle.set(acme);
    announce("clt_0ACME");
    assertThat(state("acme")).isEqualTo(ClientState.SUSPENDED);
    assertThat(order("acme").body()).as("a suspended client's delivery").isEqualTo("{\"ack\":false,\"delaySeconds\":900}");
    assertThat(ran.get()).isEqualTo(1);
    TestResponse unknown = order("zeta");
    assertThat(unknown.status()).isEqualTo(422);
    assertThat(unknown.body()).contains("does not serve");

    acme =
        acme.withStatus("ACTIVE", 3)
            .withOffboarding(new FakeClientLifecycle.Offboarding("cof_0ACME", clock.instant(), clock.instant().plus(Duration.ofHours(2)), null), 3);
    lifecycle.set(acme);
    announce("clt_0ACME");
    assertThat(state("acme")).isEqualTo(ClientState.OFFBOARDING);
    clock.advance(Duration.ofHours(1));
    drain();
    assertThat(state("acme")).isEqualTo(ClientState.PURGED);
    assertThat(lifecycle.claims()).containsExactly("cof_0ACME");
    List<FakeClientLifecycle.Report> reports = lifecycle.reports();
    assertThat(reports).hasSize(1);
    assertThat(reports.get(0).keyDestroyedAt()).isNull();
    assertThat(reports.get(0).noCopyAfter()).isEqualTo(reports.get(0).purgedAt().plus(Duration.ofDays(30)));
    List<PurgeRecord> proofs = app.services().registry().proofs(new ClientId("acme"));
    assertThat(proofs).hasSize(1);
    assertThat(proofs.get(0).reportedAt()).isNotNull();
    assertThat(announce("clt_0ACME").body()).isEqualTo("{\"ack\":true}");
    assertThat(state("acme")).isEqualTo(ClientState.PURGED);
    assertThat(order("acme").body()).as("a purged client's delivery").isEqualTo("{\"ack\":true}");
    assertThat(ran.get()).isEqualTo(1);

    app.services().fc().sync().run(DefinitionSync.Mode.APPLY);
    FakePlatform.Recorded subs = platform.syncRequests().stream().filter(r -> r.isSyncOf("subscriptions")).findFirst().orElseThrow();
    assertThat(subs.body())
        .contains("\"code\":\"client-lifecycle\"")
        .contains(ClientRegistry.ANNOUNCEMENT_TYPE)
        .contains("https://orders.example.com/fc/dispatch/client-lifecycle");
    FakePlatform.Recorded types = platform.syncRequests().stream().filter(r -> r.isSyncOf("event-types")).findFirst().orElseThrow();
    assertThat(types.body()).contains("orders:lifecycle:client:purged");
  }

  @Test
  void aStaticRegistryIsRefused() {
    assertThatThrownBy(() -> start(b -> b.staticClients(new ClientId("acme"))))
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("staticClients");
  }

  @Test
  void anAnnouncementWithoutAClientIdIsRejected() throws Exception {
    FakeClientLifecycle.on(platform, "orders", clock::instant);
    start(b -> {});
    TestResponse r = announce("acme");
    assertThat(r.status()).isEqualTo(422);
  }
}
