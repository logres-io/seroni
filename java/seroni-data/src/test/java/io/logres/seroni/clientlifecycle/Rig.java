package io.logres.seroni.clientlifecycle;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.admin.Admin;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.doclinks.DocumentLinks;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.http.openapi.OpenApi;
import io.logres.seroni.http.ratelimit.KeyResolvers;
import io.logres.seroni.http.ratelimit.MemoryRateLimiter;
import io.logres.seroni.http.ratelimit.RateLimit;
import io.logres.seroni.http.ratelimit.RateLimitPolicy;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.locks.Locks;
import io.logres.seroni.longrun.LongRuns;
import io.logres.seroni.metrics.MetricsSnapshot;
import io.logres.seroni.objectstore.ListOptions;
import io.logres.seroni.objectstore.ObjectStore;
import io.logres.seroni.objectstore.ObjectStoreCapabilities;
import io.logres.seroni.objectstore.ObjectStoreFactories;
import io.logres.seroni.objectstore.ObjectStores;
import io.logres.seroni.objectstore.Page;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Retention;
import io.logres.seroni.protect.ProtectedField;
import io.logres.seroni.protect.ProtectedValue;
import io.logres.seroni.protect.Protector;
import io.logres.seroni.secrets.MemorySecretStore;
import io.logres.seroni.secrets.SecretResolver;
import io.logres.seroni.secrets.SecretStores;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.UseCases;
import java.io.ByteArrayInputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;

/**
 * An application with the client lifecycle, on a database of its own: the Go rig of {@code
 * harness_test.go}. Its hooks: onboarding writes a first ticket with a protected note; suspension
 * and return count; the export writes the tickets as CSV; the purge deletes them.
 */
final class Rig implements AutoCloseable {

  static final Instant T0 = Instant.parse("2026-12-04T09:00:00Z");
  static final ClientId ACME = new ClientId("acme");
  static final ClientId BETA = new ClientId("beta");
  static final Duration DAY = Duration.ofDays(1);
  static final ProtectedField NOTE = ProtectedField.of("ticket.note");
  static final String EXPORT_PERM = "orders:client:data:export";
  static final String MANAGE = "orders:admin:clients:manage";

  /** How the application relates to the protection module. */
  enum Protection {
    /** Declared, built and handed to the lifecycle module. */
    HANDED,
    /** Declared and built, but not handed to the lifecycle module. */
    FORGOTTEN,
    /** Not declared at all. */
    ABSENT
  }

  /** What the rig is started with. */
  record Options(
      Map<String, String> env,
      @Nullable List<ClientId> statics,
      boolean adopt,
      boolean noHooks,
      boolean noExport,
      @Nullable Function<ClientId, String> prefix,
      List<ClientId> serving,
      Protection protection) {

    static Options defaults() {
      return new Options(Map.of(), null, false, false, false, null, List.of(), Protection.HANDED);
    }

    Options env(String key, String value) {
      Map<String, String> m = new LinkedHashMap<>(env);
      m.put(key, value);
      return new Options(m, statics, adopt, noHooks, noExport, prefix, serving, protection);
    }

    Options statics(ClientId... clients) {
      return new Options(env, List.of(clients), adopt, noHooks, noExport, prefix, serving, protection);
    }

    Options adopting() {
      return new Options(env, statics, true, noHooks, noExport, prefix, serving, protection);
    }

    Options withoutHooks() {
      return new Options(env, statics, adopt, true, noExport, prefix, serving, protection);
    }

    Options prefix(Function<ClientId, String> value) {
      return new Options(env, statics, adopt, noHooks, noExport, value, serving, protection);
    }

    /** The application declares the protection module but does not hand its protector over. */
    Options protectorForgotten() {
      return new Options(env, statics, adopt, noHooks, noExport, prefix, serving, Protection.FORGOTTEN);
    }

    /** The application has no protection module at all. */
    Options withoutProtection() {
      return new Options(env, statics, adopt, noHooks, noExport, prefix, serving, Protection.ABSENT);
    }

    /** Clients the platform serves before the module starts: its first listing holds them. */
    Options serving(ClientId... clients) {
      return new Options(env, statics, adopt, noHooks, noExport, prefix, List.of(clients), protection);
    }
  }

  record Services(
      Database db,
      Partitions partitions,
      ObjectStores stores,
      @Nullable Protector protector,
      LongRuns runs,
      ClientRegistry registry,
      Routes routes) {}

  final TestClock clock = new TestClock(T0);
  final Running<Services> app;
  final ClientRegistry registry;
  final LongRuns runs;
  final ObjectStores stores;
  final @Nullable Protector protector;
  final DataSource dataSource;
  final @Nullable ClientLifecycleTestPlatform platform;

  final AtomicInteger onboarded = new AtomicInteger();
  final AtomicInteger suspended = new AtomicInteger();
  final AtomicInteger resumed = new AtomicInteger();
  final AtomicBoolean failOn = new AtomicBoolean();
  final AtomicBoolean failExport = new AtomicBoolean();

  private Rig(Options o, Path dir) throws Exception {
    String database = Pg.newDatabase();
    // the application's own table: tickets, with a protected note
    Pg.fixture()
        .execute(database, "CREATE TABLE tickets (client_id text NOT NULL, id int NOT NULL, note text NOT NULL, PRIMARY KEY (client_id, id))");
    Files.createDirectories(dir);
    var pg = Pg.fixture();
    pg.writeEnvFilesAt(dir, "main", database, "");
    Map<String, String> env = new LinkedHashMap<>();
    env.putAll(pg.env("main", database));
    env.put("APP_ENV", "test");
    env.put("LONGRUN_REPAIR_INTERVAL", "0s");
    env.put("DOCUMENT_LINKS_PUBLIC_BASE_URL", "https://app.example.test");
    env.putAll(o.env());
    Function<ClientId, String> prefix = o.prefix() == null ? c -> "clients/" + c.value() + "/" : o.prefix();
    List<ClientId> statics = o.statics();
    AtomicReference<ClientLifecycleTestPlatform> connected = new AtomicReference<>();

    App fw =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(env)
                .instantSource(clock)
                .shutdownHook(false)
                .build());
    Databases.declare(fw);
    UseCases.declare(fw);
    Partitions.declare(fw);
    ObjectStores.declare(fw);
    SecretResolver.declare(fw);
    Locks.declare(fw);
    if (o.protection() != Protection.ABSENT) {
      Protector.declare(fw);
    }
    LongRuns.Declared lrDecl = LongRuns.declare(fw);
    ApplicationCode code = new ApplicationCode("orders");
    Admin.Declared adminDecl = Admin.declare(fw, code);
    ClientLifecycle.Declared clDecl =
        ClientLifecycle.declare(fw).exportPermission(EXPORT_PERM).admin(code).register();
    DocumentLinks.declare(fw);

    this.app =
        fw.start(
            b -> {
              Routes routes = new Routes(b.config().environment());
              routes.declare(OpenApi.operations(b));
              adminDecl.mount(b, routes);
              Databases dbs = Databases.build(b);
              Database db = dbs.defaultInstance();
              UseCases useCases = UseCases.build(b, db);
              Events events = Events.create(b);
              Partitions partitions =
                  Partitions.builder(b, dbs)
                      .table(LongRuns.table(Retention.dropAfter(Duration.ofDays(90))))
                      .table(DocumentLinks.table())
                      .build();
              ObjectStores stores =
                  ObjectStores.builder(b)
                      .store("exports", ObjectStoreFactories.memory())
                      .store("files", ObjectStoreFactories.memory())
                      .defaultStore("files")
                      .build();
              SecretResolver secrets =
                  SecretResolver.builder(b)
                      .store("keys", SecretStores.memory(new MemorySecretStore()))
                      .build();
              LockStore lockStore = Locks.memory(b);
              Protector prot =
                  o.protection() == Protection.ABSENT
                      ? null
                      : Protector.builder(b, secrets).field(NOTE).locks(lockStore).build();
              LongRuns runs =
                  LongRuns.builder(b, lrDecl, db, partitions).objectStores(stores).mount(routes);
              ClientLifecycle.Builder clb =
                  ClientLifecycle.builder(b, clDecl, db, runs, useCases, events)
                      .objectStores(stores)
                      .protector(o.protection() == Protection.HANDED ? prot : null)
                      .locks(lockStore)
                      .purgePrefix("files", prefix);
              if (!o.noExport()) {
                clb.exportStore("exports");
              }
              if (statics != null) {
                clb.staticClients(statics.toArray(ClientId[]::new));
              }
              if (o.adopt()) {
                clb.adoptExistingClients();
              }
              ClientRegistry registry = clb.mount(routes);
              DocumentLinks.builder(b, db, partitions, stores)
                  .limit(
                      RateLimit.by(
                              MemoryRateLimiter.create(
                                  "document-links",
                                  new RateLimitPolicy(100, Duration.ofMinutes(1), 100)),
                              KeyResolvers.clientAddress())
                          .build())
                  .clientGate(registry::onlyActive)
                  .mount(routes);
              if (!o.noHooks() && prot != null) {
                registerHooks(registry, prot, !o.noExport());
              }
              if (statics == null) {
                runs.deliverTo("orders", URI.create("https://orders.test/fc/dispatch/long-runs"));
                ClientLifecycleTestPlatform p =
                    ClientLifecycleTestPlatform.of(
                        registry, runs, db.dataSource(), clock, "orders");
                for (ClientId c : o.serving()) {
                  p.serve(c);
                }
                connected.set(p);
              }
              return new Services(db, partitions, stores, prot, runs, registry, routes);
            });
    Services s = app.services();
    this.registry = s.registry();
    this.runs = s.runs();
    this.stores = s.stores();
    this.protector = s.protector();
    this.dataSource = s.db().dataSource();
    this.platform = connected.get();
    if (this.platform != null) {
      awaitFirstFill();
    }
  }

  /**
   * Waits for the module's fill loop to finish its first pass, which it starts at once. A test then
   * begins with the registry filled from the platform as it was at start (empty, or the clients of
   * {@link Options#serving}), and the loop does nothing more. Without the wait the loop raced the
   * test: it listed a client the test had just served, or filled the registry before the test's own
   * first listing. The pass has ended when the reconcile counter has a done or partial outcome; the
   * registry is marked filled a little before that.
   */
  private void awaitFirstFill() throws InterruptedException {
    long deadline = System.nanoTime() + Duration.ofSeconds(30).toNanos();
    while (!registry.filled() || reconcilePasses() < 1) {
      if (System.nanoTime() > deadline) {
        throw new IllegalStateException("the client lifecycle's fill loop did not list the platform within 30s");
      }
      Thread.sleep(5);
    }
  }

  /** Reconcile passes that ended (outcome done or partial), from the application's metrics. */
  private double reconcilePasses() {
    double n = 0;
    for (MetricsSnapshot.Family f : app.metrics().snapshot().families()) {
      if (!f.name().startsWith("fw_client_lifecycle_reconcile")) {
        continue;
      }
      for (MetricsSnapshot.Sample s : f.samples()) {
        if (s.labelValues().equals(List.of("done")) || s.labelValues().equals(List.of("partial"))) {
          n += s.value();
        }
      }
    }
    return n;
  }

  /** Sends {@code json} to a path of the admin section as the platform operator. */
  TestResponse post(String path, String json) {
    return TestClient.of(app.services().routes(), r -> operator())
        .post("/api/admin/clients" + path)
        .jsonBody(json)
        .send();
  }

  static Rig start(Options o, Path dir) throws Exception {
    return new Rig(o, dir);
  }

  record None() {}

  private void registerHooks(ClientRegistry r, Protector prot, boolean export) {
    r.onOnboard(
        "welcome-ticket",
        None.class,
        (cx, s) -> {
          if (failOn.get()) {
            return s.fail("WELCOME_FAILED", "The welcome ticket could not be written.");
          }
          String sealed = prot.seal(cx, NOTE, ProtectedValue.of("welcome"));
          try (PreparedStatement ps =
              s.tx().connection().prepareStatement("INSERT INTO tickets (client_id, id, note) VALUES (?, 1, ?) ON CONFLICT DO NOTHING")) {
            ps.setString(1, cx.client().value());
            ps.setString(2, sealed);
            ps.executeUpdate();
          }
          onboarded.incrementAndGet();
          return s.done(1);
        });
    r.onSuspend(
        "count-suspension",
        None.class,
        (cx, s) -> {
          suspended.incrementAndGet();
          return s.done(0);
        });
    r.onResume(
        "count-return",
        None.class,
        (cx, s) -> {
          resumed.incrementAndGet();
          return s.done(0);
        });
    if (export) {
      r.onExport(
          "tickets",
          None.class,
          (cx, s, files) -> {
            if (failExport.get()) {
              return s.fail("EXPORT_FAILED", "The tickets could not be exported.");
            }
            long n;
            try (PreparedStatement ps = s.tx().connection().prepareStatement("SELECT count(*) FROM tickets WHERE client_id = ?")) {
              ps.setString(1, cx.client().value());
              try (ResultSet rs = ps.executeQuery()) {
                rs.next();
                n = rs.getLong(1);
              }
            }
            files.write("tickets.csv", "text/csv", new ByteArrayInputStream(("tickets\n" + n + "\n").getBytes(StandardCharsets.UTF_8)));
            return s.done(n);
          });
    }
    r.onPurge(
        "tickets",
        None.class,
        (cx, s) -> {
          try (PreparedStatement ps = s.tx().connection().prepareStatement("DELETE FROM tickets WHERE client_id = ?")) {
            ps.setString(1, cx.client().value());
            return s.done(ps.executeUpdate());
          }
        });
  }

  // ---- helpers -------------------------------------------------------------------------------

  static Context operator() {
    return Context.of(ClientId.PLATFORM)
        .withPrincipal(new PrincipalId("usr_operator"))
        .withTier(Context.TIER_ANCHOR)
        .withPermissions(new HashSet<>(List.of(MANAGE)));
  }

  static Context user(ClientId c, String... permissions) {
    return Context.of(c).withPrincipal(new PrincipalId("usr_ann")).withPermissions(new HashSet<>(List.of(permissions)));
  }

  ClientLifecycleTestPlatform platform() {
    ClientLifecycleTestPlatform p = platform;
    assertThat(p).isNotNull();
    return p;
  }

  /** Delivers everything that is due. */
  int run() throws Exception {
    return platform().run();
  }

  void advance(Duration d) {
    at(clock.instant().plus(d));
  }

  /** Sets the clock and makes the partitions a service running then would have. */
  void at(Instant t) {
    clock.set(t);
    app.services().partitions().pass();
  }

  Client state(ClientId c) throws SQLException {
    Optional<Client> row = registry.fresh(c);
    assertThat(row).as("client " + c.value() + " has a row").isPresent();
    return row.get();
  }

  Client wantState(ClientId c, ClientState want) throws SQLException {
    Client row = state(c);
    assertThat(row.state()).as("client %s (failure %s, run %s)", c.value(), row.failureCode(), row.runId()).isEqualTo(want);
    return row;
  }

  /** The last segments of the lifecycle events of a client in the outbox, in order. */
  List<String> events(ClientId c) throws SQLException {
    List<String> out = new ArrayList<>();
    try (Connection conn = dataSource.getConnection();
        PreparedStatement ps =
            conn.prepareStatement(
                "SELECT payload::json->>'type' FROM outbox_messages WHERE type = 'EVENT' AND client_id = ?"
                    + " AND payload::json->>'type' LIKE 'orders:lifecycle:client:%' ORDER BY id")) {
      ps.setString(1, c.value());
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          out.add(rs.getString(1).substring("orders:lifecycle:client:".length()));
        }
      }
    }
    return out;
  }

  long count(String sql, Object... args) throws SQLException {
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(sql)) {
      for (int i = 0; i < args.length; i++) {
        ps.setObject(i + 1, args[i]);
      }
      try (ResultSet rs = ps.executeQuery()) {
        rs.next();
        return rs.getLong(1);
      }
    }
  }

  void execute(String sql, Object... args) throws SQLException {
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(sql)) {
      for (int i = 0; i < args.length; i++) {
        ps.setObject(i + 1, args[i]);
      }
      ps.executeUpdate();
    }
  }

  static List<String> list(ObjectStore store, String prefix) {
    Page page = ObjectStoreCapabilities.list(store, ListOptions.under(prefix));
    return page.entries().stream().map(Page.Entry::key).toList();
  }

  @Override
  public void close() {
    app.close();
  }
}
