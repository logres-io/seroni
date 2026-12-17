package io.logres.seroni.longrun;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.HttpSettings;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.OperationHandler;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.QueryParam;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.http.openapi.OpenApi;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.locks.Locks;
import io.logres.seroni.locks.database.DatabaseLockStores;
import io.logres.seroni.metrics.MetricsSnapshot;
import io.logres.seroni.objectstore.ObjectStoreFactories;
import io.logres.seroni.objectstore.ObjectStores;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Retention;
import io.logres.seroni.push.Pushes;
import io.logres.seroni.usecase.Authorize;
import io.logres.seroni.usecase.Decision;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.OutboxWriter;
import io.logres.seroni.usecase.UseCase;
import io.logres.seroni.usecase.UseCaseError;
import io.logres.seroni.usecase.UseCaseResult;
import io.logres.seroni.usecase.UseCases;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.json.JsonMapper;

/**
 * The application of the module's tests, the Go build's harness: an export in pages and a report in
 * one step whose result is an object, started by use cases, with the module's routes and the
 * application's own route that starts an export.
 */
final class Rig implements AutoCloseable {

  static final Instant T0 = Instant.parse("2026-12-03T09:00:00Z");
  static final String READ_ALL = "orders:admin:long-runs:read";
  static final String CANCEL_ALL = "orders:admin:long-runs:cancel";
  static final String TARGET = "https://orders.example.com/fc/dispatch/long-runs";
  static final ObjectMapper JSON = JsonMapper.builder().build();

  // ---- the application: an export in pages, and a report in one step ------------------------------

  record ExportParams(int pages) {}

  record ExportCheckpoint(int page, int rows) {}

  record ExportResult(int rows) {}

  /** At most two exports per client at once, half an hour each, three attempts a step. */
  static final Kind<ExportParams, ExportCheckpoint, ExportResult> ORDERS_EXPORT =
      Kind.of("orders-export", ExportParams.class, ExportCheckpoint.class, ExportResult.class)
          .maxActive(2)
          .timeLimit(Duration.ofMinutes(30))
          .stepAttempts(3);

  static final int ROWS_PER_PAGE = 100;

  /**
   * One step of the export: it writes one page in the step's transaction, so the page and the
   * checkpoint that says it is done commit together, and says whether there is more.
   */
  static StepOutcome<ExportCheckpoint, ExportResult> exportPage(
      Context cx, Step<ExportParams, ExportCheckpoint, ExportResult> s) throws SQLException {
    ExportCheckpoint at = s.checkpointOr(new ExportCheckpoint(0, 0));
    try (PreparedStatement ps =
        s.tx().connection().prepareStatement("INSERT INTO exported_pages (run, client_id, page) VALUES (?, ?, ?)")) {
      ps.setString(1, s.run());
      ps.setString(2, cx.client().value());
      ps.setInt(3, at.page());
      ps.executeUpdate();
    }
    ExportCheckpoint next = new ExportCheckpoint(at.page() + 1, at.rows() + ROWS_PER_PAGE);
    if (next.page() >= s.params().pages()) {
      return s.done(new ExportResult(next.rows()));
    }
    return s.continueWith(next, Progress.of(next.page(), s.params().pages()));
  }

  record ExportRequested(EventMetadata metadata, String run) implements DomainEvent {}

  record RequestExport(int pages) {}

  /**
   * The report's parameters; {@code oldKey} writes the result under the key the module proposed
   * before 2026-12-04, {@code long-runs/{run}/{file}}, which has no client segment.
   */
  record ReportParams(String title, boolean reject, boolean huge, boolean oldKey) {
    ReportParams(String title, boolean reject, boolean huge) {
      this(title, reject, huge, false);
    }

    static ReportParams titled(String title) {
      return new ReportParams(title, false, false);
    }
  }

  record ReportCheckpoint(@Nullable String filler) {}

  record ReportResult(int lines) {}

  static final Kind<ReportParams, ReportCheckpoint, ReportResult> ORDERS_REPORT =
      Kind.of("orders-report", ReportParams.class, ReportCheckpoint.class, ReportResult.class);

  static final byte[] REPORT = "order,total\n1,10.00\n2,12.50\n".getBytes(StandardCharsets.UTF_8);

  /**
   * The report's step: it writes the report to the object store and ends the run with a reference
   * to it. The key comes from the run's id, so writing it again when the step is repeated changes
   * nothing.
   */
  static StepFunction<ReportParams, ReportCheckpoint, ReportResult> reportStep(ObjectStores stores) {
    return (cx, s) -> {
      if (s.params().reject()) {
        return s.fail("REPORT_EMPTY", "There are no orders to report on.");
      }
      if (s.params().huge()) {
        return s.continueWith(new ReportCheckpoint("x".repeat(4096)), Progress.NONE);
      }
      String key =
          s.params().oldKey()
              ? "long-runs/" + s.run() + "/orders.csv"
              : ResultObject.key(cx.client(), s.run(), "orders.csv");
      stores.get("reports").put(key, REPORT, "text/csv");
      return s.doneWithObject(new ReportResult(2), new ResultObject("reports", key, "text/csv", "orders.csv", REPORT.length));
    };
  }

  record ReportRequested(EventMetadata metadata, String run) implements DomainEvent {}

  static final EventType EXPORT_REQUESTED = new EventType("orders", "reporting", "export", "requested");
  static final EventType REPORT_REQUESTED = new EventType("orders", "reporting", "report", "requested");

  static final QueryParam<Integer> PAGES = QueryParam.integer("pages").defaultValue(3);

  /** The application's own route: it answers 202 and where the run is. */
  static final Operation<io.logres.seroni.http.NoBody, RunView> START_EXPORT =
      Operation.post("/api/orders/exports", RunView.class)
          .id("startOrdersExport")
          .summary("Export the client's orders")
          .tag("orders")
          .query(PAGES)
          .status(202)
          .requiresContext()
          .error(409, "LONG_RUN_LIMIT", "too many exports are already in progress")
          .build();

  // ---- the rig -------------------------------------------------------------------------------------

  /** What a step of the export does first: an exception fails the attempt. */
  @FunctionalInterface
  interface Hook {
    void before(Step<ExportParams, ExportCheckpoint, ExportResult> s) throws Exception;
  }

  /** What the rig is started with. */
  record Options(
      Map<String, String> env,
      boolean noTable,
      boolean noEndpoint,
      boolean pushes,
      Duration stepTakes,
      String basePath,
      Consumer<LongRuns.Builder> module,
      @Nullable KindsHook kinds,
      @Nullable String database,
      Instant at,
      boolean locks,
      boolean local,
      boolean bare) {

    static Options defaults() {
      return new Options(
          Map.of(),
          false,
          false,
          false,
          Duration.ZERO,
          LongRuns.DEFAULT_BASE_PATH,
          b -> b.readAll(READ_ALL).cancelAll(CANCEL_ALL),
          null,
          null,
          T0,
          false,
          false,
          false);
    }

    Options env(String... pairs) {
      Map<String, String> m = new HashMap<>(env);
      for (int i = 0; i + 1 < pairs.length; i += 2) {
        m.put(pairs[i], pairs[i + 1]);
      }
      return new Options(m, noTable, noEndpoint, pushes, stepTakes, basePath, module, kinds, database, at, locks, local, bare);
    }

    Options withoutTable() {
      return new Options(env, true, noEndpoint, pushes, stepTakes, basePath, module, kinds, database, at, locks, local, bare);
    }

    Options withoutEndpoint() {
      return new Options(env, noTable, true, pushes, stepTakes, basePath, module, kinds, database, at, locks, local, bare);
    }

    Options withPushes() {
      return new Options(env, noTable, noEndpoint, true, stepTakes, basePath, module, kinds, database, at, locks, local, bare);
    }

    Options stepTakes(Duration value) {
      return new Options(env, noTable, noEndpoint, pushes, value, basePath, module, kinds, database, at, locks, local, bare);
    }

    Options basePath(String value) {
      return new Options(env, noTable, noEndpoint, pushes, stepTakes, value, module, kinds, database, at, locks, local, bare);
    }

    Options module(Consumer<LongRuns.Builder> value) {
      return new Options(env, noTable, noEndpoint, pushes, stepTakes, basePath, value, kinds, database, at, locks, local, bare);
    }

    Options kinds(KindsHook value) {
      return new Options(env, noTable, noEndpoint, pushes, stepTakes, basePath, module, value, database, at, locks, local, bare);
    }

    /** A second replica on the database of another rig. */
    Options database(String url) {
      return new Options(env, noTable, noEndpoint, pushes, stepTakes, basePath, module, kinds, url, at, locks, local, bare);
    }

    Options at(Instant value) {
      return new Options(env, noTable, noEndpoint, pushes, stepTakes, basePath, module, kinds, database, value, locks, local, bare);
    }

    /** The repair loop behind its lock, on the database lock store the replicas share. */
    Options withLocks() {
      return new Options(env, noTable, noEndpoint, pushes, stepTakes, basePath, module, kinds, database, at, true, local, bare);
    }

    /** The module built with localDelivery(): nothing calls deliverTo. */
    Options withLocal() {
      return new Options(env, noTable, noEndpoint, pushes, stepTakes, basePath, module, kinds, database, at, locks, true, bare);
    }

    /** The module alone, without object stores, pushes and use cases. */
    Options withBare() {
      return new Options(env, noTable, noEndpoint, pushes, stepTakes, basePath, module, kinds, database, at, locks, local, true);
    }
  }

  /** Replaces the registration of the two kinds. */
  @FunctionalInterface
  interface KindsHook {
    void register(LongRuns runs, @Nullable ObjectStores stores);
  }

  record Services(
      Database db,
      LockStore lockStore,
      LongRuns runs,
      Routes routes,
      @Nullable ObjectStores stores,
      @Nullable UseCases useCases,
      @Nullable Events events) {}

  record DeclaredApp(App fw, LongRuns.Declared longRuns) {}

  final String database;
  final TestClock clock;
  final Running<Services> app;
  final LongRuns runs;
  final DataSource dataSource;
  final LockStore lockStore;
  final @Nullable LongRunTestPlatform platform;
  final @Nullable TestClient client;
  final @Nullable ObjectStores stores;
  final @Nullable UseCases useCases;
  final @Nullable UseCase<RequestExport, ExportRequested> export;
  final @Nullable UseCase<ReportParams, ReportRequested> report;

  private final Duration stepTakes;
  private volatile @Nullable Hook before;

  /** The tests' resolver: X-Client, X-Principal and X-Permissions (space-separated). */
  static final io.logres.seroni.http.ContextResolver HEADERS =
      request -> {
        String client = request.header("X-Client");
        if (client == null || client.isEmpty()) {
          throw new HttpException(401, "UNAUTHENTICATED", "sign in");
        }
        String principal = request.header("X-Principal");
        String permissions = request.header("X-Permissions");
        return cx(client, principal == null ? "" : principal, permissions == null || permissions.isBlank() ? new String[0] : permissions.trim().split("\\s+"));
      };

  static Context cx(String client, String principal, String... permissions) {
    Context c = Context.of(new ClientId(client));
    if (!principal.isEmpty()) {
      c = c.withPrincipal(new PrincipalId(principal));
    }
    return c.withPermissions(new HashSet<>(List.of(permissions)));
  }

  static final Context ACME_ANN = cx("acme", "usr_ann");
  static final Context ACME_BOB = cx("acme", "usr_bob");
  static final Context GLOBEX_AL = cx("globex", "usr_al");

  /** Declares the rig's application without starting it (the OpenAPI document is read from one). */
  static DeclaredApp declareApp(Options o, Path dir, String database, TestClock clock) throws Exception {
    Files.createDirectories(dir);
    var pg = Pg.fixture();
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          default: main
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(database, pg.username(), pg.password()));
    // keys for this test, made now: never a literal in the repository
    SecureRandom random = new SecureRandom();
    byte[] seed = new byte[32];
    random.nextBytes(seed);
    byte[] secret = new byte[48];
    random.nextBytes(secret);
    Map<String, String> env = new LinkedHashMap<>();
    env.put("APP_ENV", "test");
    env.put("PUSH_TICKET_KEY", "test:" + Base64.getUrlEncoder().withoutPadding().encodeToString(seed));
    env.put("PUSH_STREAM_SECRET", Base64.getUrlEncoder().withoutPadding().encodeToString(secret));
    // the repair loop is off unless a test turns it on: the tests call repair() themselves
    env.put("LONGRUN_REPAIR_INTERVAL", "0s");
    env.putAll(o.env());

    App fw =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(env)
                .instantSource(clock)
                .shutdownHook(false)
                .build());
    fw.module("http").declare(HttpSettings.SSE_HEARTBEAT);
    Databases.declare(fw);
    if (o.bare()) {
      OutboxWriter.declare(fw);
    } else {
      UseCases.declare(fw);
      ObjectStores.declare(fw);
    }
    Partitions.declare(fw);
    Locks.declare(fw);
    DatabaseLockStores.declare(fw);
    if (o.pushes()) {
      Pushes.declare(fw);
    }
    LongRuns.Declared longRuns = LongRuns.declare(fw, o.basePath());
    if (!o.bare()) {
      Declarer orders = fw.module("orders");
      OpenApi.info(orders, "orders", "1");
      OpenApi.securityScheme(
          orders, "bearer", io.logres.seroni.http.openapi.SecurityScheme.bearer("JWT"));
      OpenApi.declare(orders, START_EXPORT);
    }
    return new DeclaredApp(fw, longRuns);
  }

  static Rig start(Options o, Path dir) throws Exception {
    String database = o.database() == null ? Pg.newDatabase() : o.database();
    if (o.database() == null) {
      // the application's own table: what a step of the export writes
      Pg.fixture()
          .execute(
              database,
              "CREATE TABLE exported_pages (run text NOT NULL, client_id text NOT NULL, page int NOT NULL, PRIMARY KEY (run, page))");
    }
    TestClock clock = new TestClock(o.at());
    Rig[] self = new Rig[1];
    DeclaredApp declared = declareApp(o, dir, database, clock);
    Running<Services> app =
        declared
            .fw()
            .start(
                b -> {
                  Routes routes = new Routes(b.config().environment());
                  Databases dbs = Databases.build(b);
                  Database db = dbs.defaultInstance();
                  LockStore lockStore = DatabaseLockStores.store(db, b);
                  UseCases useCases = o.bare() ? null : UseCases.build(b, db);
                  Events events = o.bare() ? null : Events.create(b);
                  ObjectStores stores =
                      o.bare()
                          ? null
                          : ObjectStores.builder(b)
                              .store("reports", ObjectStoreFactories.memory())
                              .build();
                  Partitions.Builder pb = Partitions.builder(b, dbs);
                  if (!o.noTable()) {
                    pb.table(LongRuns.table(Retention.dropAfter(Duration.ofDays(90))));
                  }
                  if (o.pushes()) {
                    pb.table(Pushes.logTable());
                  }
                  Partitions partitions = pb.build();
                  Pushes pushes = null;
                  if (o.pushes()) {
                    Pushes.Builder pushBuilder =
                        Pushes.builder(b, db, lockStore)
                            .application(new ApplicationCode("orders"))
                            .partitions(partitions)
                            .topic(LongRuns.ownTopicPattern("orders"))
                            .topic(LongRuns.anyTopicPattern("orders"), READ_ALL);
                    if (useCases != null) {
                      pushBuilder.useCases(useCases);
                    }
                    pushes = pushBuilder.mount(routes, null);
                  }
                  LongRuns.Builder lrb = LongRuns.builder(b, declared.longRuns(), db, partitions);
                  o.module().accept(lrb);
                  if (stores != null) {
                    lrb.objectStores(stores);
                  }
                  if (pushes != null) {
                    lrb.pushes(pushes);
                  }
                  if (o.locks()) {
                    lrb.locks(lockStore);
                  }
                  if (o.local()) {
                    lrb.localDelivery();
                  }
                  LongRuns runs = lrb.mount(routes);
                  if (!o.bare()) {
                    KindsHook kinds = o.kinds();
                    if (kinds != null) {
                      kinds.register(runs, stores);
                    } else {
                      runs.handle(ORDERS_EXPORT, (cx, s) -> self[0].exportStep(cx, s));
                      runs.handle(ORDERS_REPORT, reportStep(stores));
                    }
                    if (!o.noEndpoint() && !o.local()) {
                      runs.deliverTo("orders", java.net.URI.create(TARGET));
                    }
                    OperationHandler<io.logres.seroni.http.NoBody, RunView> start =
                        request -> {
                          UseCaseResult<ExportRequested> result =
                              self[0]
                                  .useCases()
                                  .run(
                                      self[0].export(),
                                      request.context(),
                                      new RequestExport(request.query(PAGES)));
                          return switch (result) {
                            case UseCaseResult.Committed<ExportRequested> c ->
                                runs.accepted(request.context(), c.event().run());
                            case UseCaseResult.Failed<ExportRequested> f -> Outcome.failed(f.error());
                            case UseCaseResult.Unchanged<ExportRequested> u ->
                                Outcome.failed(500, "INTERNAL", "unchanged");
                          };
                        };
                    routes.forModule("orders").bind(START_EXPORT, start);
                  }
                  return new Services(db, lockStore, runs, routes, stores, useCases, events);
                });
    try {
      Rig rig = new Rig(o, database, clock, app);
      self[0] = rig;
      return rig;
    } catch (RuntimeException e) {
      app.close();
      throw e;
    }
  }

  /** Starts a rig and returns what start-up refused, or fails. */
  static List<String> refused(Options o, Path dir) throws Exception {
    try {
      Rig r = start(o, dir);
      r.close();
      throw new AssertionError("start-up was not refused");
    } catch (StartupException e) {
      List<String> out = new ArrayList<>();
      e.problems().forEach(p -> out.add(p.toString()));
      return out;
    }
  }

  private Rig(Options o, String database, TestClock clock, Running<Services> app) {
    Services s = app.services();
    this.database = database;
    this.clock = clock;
    this.app = app;
    this.stepTakes = o.stepTakes();
    this.runs = s.runs();
    this.dataSource = s.db().dataSource();
    this.lockStore = s.lockStore();
    if (o.bare()) {
      this.platform = null;
      this.client = null;
      this.stores = null;
      this.useCases = null;
      this.export = null;
      this.report = null;
      return;
    }
    this.stores = s.stores();
    this.useCases = s.useCases();
    this.platform = LongRunTestPlatform.of(runs, clock);
    this.client = TestClient.of(s.routes(), HEADERS);
    Events events = s.events();
    this.export =
        UseCase.named("request-orders-export", RequestExport.class, ExportRequested.class)
            .validate(
                (c, cmd) ->
                    cmd.pages() < 1
                        ? Optional.of(UseCaseError.validation("PAGES_INVALID", "An export has at least one page."))
                        : Optional.empty())
            .authorize(Authorize.PUBLIC)
            .execute(
                (c, cmd) ->
                    switch (runs.start(c, ORDERS_EXPORT, new ExportParams(cmd.pages()))) {
                      case Starting.Started st -> st.plan(new ExportRequested(events.metadata(c, EXPORT_REQUESTED, st.runId()), st.id()));
                      case Starting.Refused r -> Decision.reject(r.error());
                    });
    this.report =
        UseCase.named("request-orders-report", ReportParams.class, ReportRequested.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (c, cmd) ->
                    switch (runs.start(c, ORDERS_REPORT, cmd)) {
                      case Starting.Started st -> st.plan(new ReportRequested(events.metadata(c, REPORT_REQUESTED, st.runId()), st.id()));
                      case Starting.Refused r -> Decision.reject(r.error());
                    });
  }

  /** The export's step as the rig registers it: the hook, the real step, and the time it took. */
  StepOutcome<ExportCheckpoint, ExportResult> exportStep(Context cx, Step<ExportParams, ExportCheckpoint, ExportResult> s)
      throws Exception {
    Hook h = before;
    if (h != null) {
      h.before(s);
    }
    StepOutcome<ExportCheckpoint, ExportResult> out = exportPage(cx, s);
    clock.advance(stepTakes);
    return out;
  }

  /** Sets what runs before each step of the export: an exception fails the attempt. */
  void onStep(@Nullable Hook hook) {
    this.before = hook;
  }

  UseCases useCases() {
    UseCases u = useCases;
    assertThat(u).isNotNull();
    return u;
  }

  UseCase<RequestExport, ExportRequested> export() {
    UseCase<RequestExport, ExportRequested> u = export;
    assertThat(u).isNotNull();
    return u;
  }

  LongRunTestPlatform platform() {
    LongRunTestPlatform p = platform;
    assertThat(p).isNotNull();
    return p;
  }

  ObjectStores stores() {
    ObjectStores s = stores;
    assertThat(s).isNotNull();
    return s;
  }

  // ---- helpers -------------------------------------------------------------------------------------

  /** Runs the export's use case and returns the run's id. */
  String startExport(Context cx, int pages) throws Exception {
    UseCaseResult<ExportRequested> r = useCases().run(export(), cx, new RequestExport(pages));
    assertThat(r).as("start").isInstanceOf(UseCaseResult.Committed.class);
    return ((UseCaseResult.Committed<ExportRequested>) r).event().run();
  }

  UseCaseResult<ExportRequested> tryExport(Context cx, int pages) throws Exception {
    return useCases().run(export(), cx, new RequestExport(pages));
  }

  /** Runs the report's use case and returns the run's id. */
  String startReport(Context cx, ReportParams params) throws Exception {
    UseCase<ReportParams, ReportRequested> u = report;
    assertThat(u).isNotNull();
    UseCaseResult<ReportRequested> r = useCases().run(u, cx, params);
    assertThat(r).as("start").isInstanceOf(UseCaseResult.Committed.class);
    return ((UseCaseResult.Committed<ReportRequested>) r).event().run();
  }

  /** Delivers every due job until none is left; how many deliveries it took. */
  int deliverAll() throws SQLException {
    return platform().run();
  }

  List<LongRunTestPlatform.Job> jobs() throws SQLException {
    return platform().jobs();
  }

  Run read(Context cx, String id) throws SQLException {
    Optional<Run> run = runs.read(cx, id);
    assertThat(run).as("run " + id).isPresent();
    return run.get();
  }

  /** A run's state, read without failing a test from inside a wait. */
  @Nullable Run state(String id) {
    try {
      return runs.read(cx("acme", "usr_ann", READ_ALL), id).orElse(null);
    } catch (SQLException e) {
      return null;
    }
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

  List<String> strings(String sql, Object... args) throws SQLException {
    List<String> out = new ArrayList<>();
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(sql)) {
      for (int i = 0; i < args.length; i++) {
        ps.setObject(i + 1, args[i]);
      }
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          out.add(rs.getString(1));
        }
      }
    }
    return out;
  }

  long pages(String run) throws SQLException {
    return count("SELECT count(*) FROM exported_pages WHERE run = ?", run);
  }

  /** Sends a request as a caller: "client principal [permissions...]", or "" for none. */
  TestResponse call(String method, String path, String caller) {
    TestClient c = client;
    assertThat(c).isNotNull();
    TestClient.Call call = method.equals("POST") ? c.post(path) : c.get(path);
    String[] parts = caller.isBlank() ? new String[0] : caller.trim().split("\\s+");
    if (parts.length >= 2) {
      call.header("X-Client", parts[0]);
      call.header("X-Principal", parts[1]);
      call.header("X-Permissions", String.join(" ", List.of(parts).subList(2, parts.length)));
    }
    return call.send();
  }

  /** The value of one series of the application's metrics; 0 when there is none. */
  double metric(String name, String... labels) {
    MetricsSnapshot snapshot = app.metrics().snapshot();
    for (MetricsSnapshot.Family f : snapshot.families()) {
      if (!f.name().equals(name)) {
        continue;
      }
      for (MetricsSnapshot.Sample s : f.samples()) {
        if (s.labelValues().equals(List.of(labels))) {
          return s.value();
        }
      }
    }
    return 0;
  }

  /** Waits for ok, which the application's loops bring about. */
  static void eventually(String what, BooleanSupplier ok) throws InterruptedException {
    long deadline = System.nanoTime() + Duration.ofSeconds(20).toNanos();
    while (System.nanoTime() < deadline) {
      if (ok.getAsBoolean()) {
        return;
      }
      Thread.sleep(20);
    }
    throw new AssertionError("timed out waiting for " + what);
  }

  /** The end events of a run in the outbox, in the order written: the payloads. */
  List<JsonNode> endedEvents(String run) throws SQLException {
    List<JsonNode> out = new ArrayList<>();
    for (String payload :
        strings(
            "SELECT payload FROM outbox_messages WHERE type = 'EVENT' AND payload::jsonb->>'type' = ? AND payload::jsonb->>'subject' = ? ORDER BY id",
            Ended.type("orders"),
            "long-run.run." + run)) {
      out.add(JSON.readTree(payload));
    }
    return out;
  }

  /** The one end event of a run; any other number fails the test. */
  JsonNode endedEvent(String run) throws SQLException {
    List<JsonNode> events = endedEvents(run);
    assertThat(events).as("end events of " + run).hasSize(1);
    return events.get(0);
  }

  /** The event's data, as a subscriber reads it. */
  static JsonNode data(JsonNode event) {
    return JSON.readTree(event.path("data").asString());
  }

  /** The principal the event was written by. */
  static String principal(JsonNode event) {
    for (JsonNode kv : event.path("contextData")) {
      if (kv.path("key").asString().equals("principalId")) {
        return kv.path("value").asString();
      }
    }
    return "";
  }

  /** The pushes written, in order: those the relay has moved to the log, then those it has not. */
  List<JsonNode> pushes() throws SQLException {
    List<JsonNode> out = new ArrayList<>();
    for (String row :
        strings(
            "SELECT json_build_object('topic', topic, 'type', type, 'data', data::json)::text FROM ("
                + " SELECT 0 AS part, id, topic, type, data FROM fw_push_log"
                + " UNION ALL SELECT 1, id, topic, type, data FROM fw_push_outbox) p ORDER BY part, id")) {
      out.add(JSON.readTree(row));
    }
    return out;
  }

  Set<String> healthChecks() {
    return app.health().check().results().keySet();
  }

  @Override
  public void close() {
    app.close();
  }
}
