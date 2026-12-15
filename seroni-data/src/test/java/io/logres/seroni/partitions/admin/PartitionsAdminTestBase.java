package io.logres.seroni.partitions.admin;

import io.logres.seroni.admin.Admin;
import io.logres.seroni.admin.AdminRegistry;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.context.PrincipalKind;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Ids;
import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.http.ContextResolver;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.http.openapi.OpenApi;
import io.logres.seroni.http.openapi.SecurityScheme;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.locks.Locks;
import io.logres.seroni.locks.MemoryLockDriver;
import io.logres.seroni.objectstore.ObjectStoreFactories;
import io.logres.seroni.objectstore.ObjectStores;
import io.logres.seroni.partitions.Interval;
import io.logres.seroni.partitions.Key;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Retention;
import io.logres.seroni.partitions.Table;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

/**
 * Application "acme" with the admin module, the partitions module over two tables and the partitions
 * section, on a real PostgreSQL (the Go rig, {@code partitionsadmin/rig_test.go}). A request carries its
 * permissions in {@code X-Perms} (none: not signed in) and its tier in {@code X-Tier} (none: no tier).
 */
abstract class PartitionsAdminTestBase {

  static final Instant T0 = Instant.parse("2026-11-14T10:00:00Z");
  static final ApplicationCode APP = new ApplicationCode("acme");

  static final String ID_TABLE = "CREATE TABLE readings (id text COLLATE \"C\" PRIMARY KEY, payload text) PARTITION BY RANGE (id)";
  static final String COL_TABLE =
      "CREATE TABLE samples (id text NOT NULL, recorded_at timestamptz NOT NULL, payload text, PRIMARY KEY (id, recorded_at)) PARTITION BY RANGE (recorded_at)";

  static PostgresFixture pg;

  @TempDir Path dir;

  TestClock clock = new TestClock(T0);
  LogCapture log;
  private final List<Running<?>> apps = new ArrayList<>();

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stopPostgres() {
    pg.close();
  }

  @BeforeEach
  void resetDatabase() {
    log = LogCapture.start();
    pg.reset();
  }

  @AfterEach
  void closeApps() {
    for (int i = apps.size() - 1; i >= 0; i--) {
      apps.get(i).close();
    }
    apps.clear();
    log.close();
  }

  record Services(Partitions ps, Routes routes, AdminRegistry admin) {}

  /** A started application. */
  record Rig(Running<Services> app, Partitions ps, TestClient client, LockStore locks) {}

  /**
   * Starts the application over the two tables {@code readings} (monthly, ahead 2, archive then drop
   * after 90 days) and {@code samples} (weekly, ahead 1, drop after 30 days).
   *
   * @param operatorsOnlyArea whether the admin area is declared for platform operators only
   */
  Rig start(boolean operatorsOnlyArea) throws IOException {
    pg.execute(ID_TABLE);
    pg.execute(COL_TABLE);
    LockStore locks = newLocks();
    DeclaredApp declared = declareApp(operatorsOnlyArea);
    Running<Services> app =
        declared
            .fw()
            .start(
                b -> {
                  Routes routes = new Routes(b.config().environment());
                  routes.declare(OpenApi.operations(b));
                  AdminRegistry admin = declared.admin().mount(b, routes);
                  Databases dbs = Databases.build(b);
                  ObjectStores stores =
                      ObjectStores.builder(b).store("archive", ObjectStoreFactories.memory()).build();
                  Partitions ps =
                      Partitions.builder(b, dbs)
                          .table(
                              Table.named("readings")
                                  .by(Key.byId("rdg"))
                                  .interval(Interval.MONTH)
                                  .ahead(2)
                                  .retention(Retention.archiveThenDropAfter(Duration.ofDays(90), "archive")))
                          .table(
                              Table.named("samples")
                                  .by(Key.byColumn("recorded_at"))
                                  .interval(Interval.WEEK)
                                  .ahead(1)
                                  .retention(Retention.dropAfter(Duration.ofDays(30))))
                          .objectStores(stores)
                          .locks(locks)
                          .every(Duration.ofHours(1))
                          .build();
                  declared.partitionsAdmin().mount(routes, ps);
                  return new Services(ps, routes, admin);
                });
    apps.add(app);
    return new Rig(app, app.services().ps(), TestClient.of(app.services().routes(), headerResolver()), locks);
  }

  static LockStore newLocks() {
    return new LockStore(new MemoryLockDriver(MonotonicClock.system()::nanos), MonotonicClock.system());
  }

  record DeclaredApp(App fw, Admin.Declared admin, PartitionsAdmin.Declared partitionsAdmin) {}

  /** The application, not started (its declarations are what the OpenAPI document is made from). */
  DeclaredApp declareApp(boolean operatorsOnlyArea) throws IOException {
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          default: main
          instances:
            main: { url: "%s", username: %s, password: %s, pool: { max: 10, min-idle: 1 } }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()),
        StandardCharsets.UTF_8);
    App fw =
        App.create(
            "acme",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(Map.of("APP_ENV", "test"))
                .instantSource(clock)
                .build());
    Declarer http = fw.module("http");
    OpenApi.info(http, "acme", "1");
    OpenApi.securityScheme(http, "session", SecurityScheme.cookie("__Host-fw_session"));
    Admin.Declared admin =
        operatorsOnlyArea
            ? Admin.declare(fw, APP, Admin.Option.OPERATORS_ONLY)
            : Admin.declare(fw, APP);
    Databases.declare(fw);
    ObjectStores.declare(fw);
    Locks.declare(fw);
    Partitions.declare(fw);
    PartitionsAdmin.Declared pa = PartitionsAdmin.declare(fw, APP);
    return new DeclaredApp(fw, admin, pa);
  }

  private static ContextResolver headerResolver() {
    return request -> {
      String perms = request.header("X-Perms");
      if (perms == null) {
        throw new HttpException(401, "UNAUTHENTICATED", "sign in");
      }
      Context context =
          Context.of(new ClientId("demo"))
              .withPrincipal(new PrincipalId("prn_TESTOP"), PrincipalKind.USER)
              .withPermissions(perms.isEmpty() ? Set.of() : Set.of(perms.split(",")));
      String tier = request.header("X-Tier");
      return tier == null || tier.isEmpty() ? context : context.withTier(tier);
    };
  }

  // ---- who sends a request -------------------------------------------------------------------

  /** A caller: its permissions (null: not signed in) and its tier (null: none). */
  record Caller(@Nullable List<String> perms, @Nullable String tier) {
    Caller withTier(@Nullable String other) {
      return new Caller(perms, other);
    }
  }

  static final Caller OPERATOR_WITH_BOTH =
      new Caller(List.of("acme:admin:console:view", "acme:admin:partitions:view", "acme:admin:partitions:manage"), "ANCHOR");
  static final Caller OPERATOR_WILD = new Caller(List.of("acme:admin:*:*"), "ANCHOR");
  static final Caller OPERATOR_NO_PERMS = new Caller(List.of("acme:admin:console:view"), "ANCHOR");
  static final Caller OPERATOR_VIEW_ONLY = new Caller(List.of("acme:admin:console:view", "acme:admin:partitions:view"), "ANCHOR");
  static final Caller NOT_SIGNED_IN = new Caller(null, null);

  static TestResponse send(Rig rig, String method, String target, @Nullable String body, Caller caller) {
    TestClient.Call call = rig.client().request(io.logres.seroni.http.Method.valueOf(method), target);
    if (caller.perms() != null) {
      call = call.header("X-Perms", String.join(",", caller.perms()));
    }
    if (caller.tier() != null) {
      call = call.header("X-Tier", caller.tier());
    }
    if (body != null && !body.isEmpty()) {
      call = call.jsonBody(body);
    }
    return call.send();
  }

  static String errorCode(TestResponse r) {
    JsonNode e = r.tree().get("error");
    return e == null ? "" : e.asString();
  }

  static String errorMessage(TestResponse r) {
    JsonNode m = r.tree().get("message");
    return m == null ? "" : m.asString();
  }

  static List<String> sectionIds(TestResponse r) {
    List<String> ids = new ArrayList<>();
    for (JsonNode s : r.tree().get("sections")) {
      ids.add(s.get("id").asString());
    }
    return ids;
  }

  static String idAt(Instant at) {
    return new Ids(() -> at).generate("rdg");
  }
}
