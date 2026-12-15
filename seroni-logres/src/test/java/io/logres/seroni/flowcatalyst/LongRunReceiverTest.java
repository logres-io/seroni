package io.logres.seroni.flowcatalyst;

import static io.logres.seroni.flowcatalyst.Receiving.NOW;
import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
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
import io.logres.seroni.longrun.Kind;
import io.logres.seroni.longrun.LongRuns;
import io.logres.seroni.longrun.Progress;
import io.logres.seroni.longrun.Run;
import io.logres.seroni.longrun.Starting;
import io.logres.seroni.longrun.State;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Retention;
import io.logres.seroni.usecase.Authorize;
import io.logres.seroni.usecase.Decision;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.UseCase;
import io.logres.seroni.usecase.UseCaseResult;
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
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Long-running operations end to end (long-running operations contract, the receiving half): a run
 * started by a use case, its dispatch jobs taken from the outbox and delivered, signed, to the named
 * dispatch endpoint the way the platform delivers them, across a restart of the application. The Go
 * build's {@code go/flowcatalyst/longruns_test.go}.
 */
class LongRunReceiverTest {

  record LrParams(int pages) {}

  record LrCheckpoint(int page) {}

  record LrResult(int pages) {}

  static final Kind<LrParams, LrCheckpoint, LrResult> EXPORT = Kind.of("orders-export", LrParams.class, LrCheckpoint.class, LrResult.class);

  record LrRequested(EventMetadata metadata, String run) implements DomainEvent {}

  static final EventType REQUESTED = new EventType("orders", "reporting", "export", "requested");
  static final JsonMapper JSON = JsonMapper.builder().build();
  static final String ENDED_ENDPOINT = "export-ended";
  static final AtomicInteger DATABASES = new AtomicInteger();

  static PostgresFixture pg;

  @TempDir Path dir;

  FakePlatform platform;
  /** The signing secret of this test, made now: never a literal in the repository. */
  String secret;

  record Rig(FlowCatalyst.Service fc, LongRuns runs, Events events, UseCases useCases, Routes routes) {}

  private final List<Running<Rig>> apps = new ArrayList<>();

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

  /** A clock the test moves. */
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

  /** What a test adds to the application. */
  record Extra(Consumer<LongRuns.Builder> runs, @Nullable Consumer<Definitions> define, @Nullable Consumer<Receivers> register) {
    static Extra none() {
      return new Extra(b -> {}, null, null);
    }
  }

  /** An application with the FlowCatalyst module and long-running operations, on a database. */
  final class Lr {
    final Running<Rig> app;
    final Clock clock;
    final String database;
    final LongRuns runs;
    final UseCase<LrParams, LrRequested> request;
    final TestClient receivers;
    final TestClient api;
    /** The outbox jobs this test has had acknowledged. */
    Set<String> delivered = new HashSet<>();

    Lr(Running<Rig> app, Clock clock, String database) {
      this.app = app;
      this.clock = clock;
      this.database = database;
      this.runs = app.services().runs();
      Events events = app.services().events();
      this.request =
          UseCase.named("request-orders-export", LrParams.class, LrRequested.class)
              .authorize(Authorize.PUBLIC)
              .execute(
                  (cx, cmd) ->
                      switch (runs.start(cx, EXPORT, cmd)) {
                        case Starting.Started s -> s.plan(new LrRequested(events.metadata(cx, REQUESTED, s.runId()), s.id()));
                        case Starting.Refused r -> Decision.reject(r.error());
                      });
      // one client for both: the receivers' routes need no context, the runs' routes do
      this.api =
          TestClient.of(
              app.services().routes(),
              req -> {
                String client = req.header("X-Client");
                if (client == null) {
                  throw new HttpException(401, "UNAUTHENTICATED", "sign in");
                }
                return Context.of(new ClientId(client)).withPrincipal(new PrincipalId(String.valueOf(req.header("X-Principal"))));
              });
      this.receivers = api;
    }

    UseCaseResult<LrRequested> tryStart(int pages) {
      return app.services().useCases().run(request, ANN, new LrParams(pages));
    }

    String start(int pages) {
      UseCaseResult<LrRequested> r = tryStart(pages);
      assertThat(r).isInstanceOf(UseCaseResult.Committed.class);
      return ((UseCaseResult.Committed<LrRequested>) r).event().run();
    }

    /** The dispatch jobs in the outbox this test has not had acknowledged: id and payload. */
    List<String[]> jobs() throws Exception {
      List<String[]> out = new ArrayList<>();
      for (String[] j : rows("SELECT id, payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id")) {
        if (!delivered.contains(j[0])) {
          out.add(j);
        }
      }
      return out;
    }

    List<String[]> rows(String sql, String... args) throws Exception {
      List<String[]> out = new ArrayList<>();
      try (Connection c = DriverManager.getConnection(database, pg.username(), pg.password());
          PreparedStatement ps = c.prepareStatement(sql)) {
        for (int i = 0; i < args.length; i++) {
          ps.setString(i + 1, args[i]);
        }
        try (ResultSet rs = ps.executeQuery()) {
          int n = rs.getMetaData().getColumnCount();
          while (rs.next()) {
            String[] row = new String[n];
            for (int i = 0; i < n; i++) {
              row[i] = rs.getString(i + 1);
            }
            out.add(row);
          }
        }
      }
      return out;
    }

    /** Posts a job to a dispatch endpoint ("" is the default one) the way the platform does. */
    TestResponse deliver(String[] job, String endpoint) {
      TestResponse r = ReceiverTesting.deliver(receivers, secret, clock.instant(), endpoint, ReceiverTesting.Delivery.ofJob(job[1]));
      if (r.status() == 200 && r.body().equals("{\"ack\":true}")) {
        delivered.add(job[0]);
      }
      return r;
    }

    TestResponse call(String method, String path, String client, String principal) {
      TestClient.Call call = method.equals("POST") ? api.post(path) : api.get(path);
      return call.header("X-Client", client).header("X-Principal", principal).send();
    }

    Run run(String id) throws Exception {
      return runs.read(ANN, id).orElseThrow();
    }

    long pages(String id) throws Exception {
      return Long.parseLong(rows("SELECT count(*) FROM exported_pages WHERE run = ?", id).get(0)[0]);
    }
  }

  static final Context ANN = Context.of(new ClientId("acme")).withPrincipal(new PrincipalId("usr_ann"));

  static String newDatabase() {
    String name = "lr_" + DATABASES.incrementAndGet();
    pg.createDatabase(name);
    String url = pg.jdbcUrl(name);
    pg.execute(url, "CREATE TABLE exported_pages (run text NOT NULL, page int NOT NULL, PRIMARY KEY (run, page))");
    return url;
  }

  /** Starts the application on a database: each start is a new process on the same data. */
  Lr start(String database, Map<String, String> envOverride, Extra extra) throws Exception {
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
    List<String> pairs =
        new ArrayList<>(
            List.of(
                "FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL", "https://orders.example.com",
                "FLOWCATALYST_RECEIVERS_SIGNING_SECRET", secret,
                "APP_ENV", "test"));
    envOverride.forEach(
        (k, v) -> {
          pairs.add(k);
          pairs.add(v);
        });
    Map<String, String> env = Receiving.env(platform, pairs.toArray(String[]::new));
    Clock clock = new Clock();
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
    LongRunReceiver.declare(fw);
    if (extra.define() != null) {
      extra.define().accept(Definitions.in(fw.module("orders")));
    }
    FlowCatalyst.declare(fw);
    Running<Rig> app =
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
              LongRuns.Builder lrb = LongRuns.builder(b, lrDecl, db, partitions).locks(lockStore);
              extra.runs().accept(lrb);
              LongRuns runs = lrb.mount(routes);
              FlowCatalyst.Service fc =
                  FlowCatalyst.builder(b).routes(routes).database(db).locks(locks).build();
              fc.serveLongRuns(runs);
              runs.handle(
                  EXPORT,
                  (cx, s) -> {
                    LrCheckpoint at = s.checkpointOr(new LrCheckpoint(0));
                    try (PreparedStatement ps = s.tx().connection().prepareStatement("INSERT INTO exported_pages (run, page) VALUES (?, ?)")) {
                      ps.setString(1, s.run());
                      ps.setInt(2, at.page());
                      ps.executeUpdate();
                    }
                    clock.advance(Duration.ofSeconds(4));
                    LrCheckpoint next = new LrCheckpoint(at.page() + 1);
                    if (next.page() >= s.params().pages()) {
                      return s.done(new LrResult(next.page()));
                    }
                    return s.continueWith(next, Progress.of(next.page(), s.params().pages()));
                  });
              Consumer<Receivers> register = extra.register();
              if (register != null) {
                register.accept(fc.receivers());
              }
              return new Rig(fc, runs, events, useCases, routes);
            });
    apps.add(app);
    return new Lr(app, clock, database);
  }

  static List<String> problems(StartupException e) {
    List<String> out = new ArrayList<>();
    e.problems().forEach(p -> out.add(p.toString()));
    return out;
  }

  // ---- the tests -----------------------------------------------------------------------------------

  @Test
  void aLongRunIsStartedByAUseCaseRunOnItsOwnEndpointAndSurvivesARestart() throws Exception {
    String database = newDatabase();
    Lr a = start(database, Map.of(), Extra.none());
    String id = a.start(5);

    // the record and its two jobs committed with the use case; the jobs go to the named endpoint
    List<String[]> jobs = a.jobs();
    assertThat(jobs).hasSize(2);
    assertThat(a.run(id).state()).isEqualTo(State.QUEUED);
    String[] work = jobs.get(0);
    String[] timer = jobs.get(1);
    assertThat(work[1])
        .contains("\"code\":\"orders:long-run:orders-export\"")
        .contains("\"targetUrl\":\"https://orders.example.com/fc/dispatch/long-runs\"")
        .contains("\"clientCode\":\"acme\"")
        .contains("\"messageGroup\":\"" + id + "\"")
        .contains("\"idempotencyKey\":\"" + id + ":1\"");
    assertThat(timer[1]).contains("\"scheduledFor\":\"2026-10-09T13:00:00Z\"").doesNotContain("messageGroup");

    // the work has an endpoint of its own: nothing is registered on the default one
    assertThat(a.deliver(work, "").status()).isEqualTo(404);
    // the first delivery takes three steps (4s each, a budget of 10s), saves each checkpoint and
    // hands over to a follow-up job written with the third
    TestResponse first = a.deliver(work, LongRuns.ENDPOINT_NAME);
    assertThat(first.status()).isEqualTo(200);
    assertThat(first.body()).isEqualTo("{\"ack\":true}");
    Run run = a.run(id);
    assertThat(run.state()).isEqualTo(State.RUNNING);
    assertThat(run.steps()).isEqualTo(3);
    assertThat(run.done()).isEqualTo(3);
    assertThat(run.total()).isEqualTo(5);
    assertThat(a.pages(id)).isEqualTo(3);
    assertThat(a.rows("SELECT checkpoint::text FROM fw_long_runs WHERE id = ?", id).get(0)[0]).isEqualTo("{\"page\": 3}");
    // a duplicate of the first job: acknowledged, and nothing happens
    assertThat(a.deliver(work, LongRuns.ENDPOINT_NAME).body()).isEqualTo("{\"ack\":true}");
    assertThat(a.run(id).steps()).isEqualTo(3);
    assertThat(a.pages(id)).isEqualTo(3);
    // while it runs, its starter reads it; nobody else does
    TestResponse read = a.call("GET", "/api/long-runs/" + id, "acme", "usr_ann");
    assertThat(read.status()).isEqualTo(200);
    assertThat(read.body()).contains("\"state\":\"RUNNING\"").contains("\"progress\":{\"done\":3,\"total\":5}");
    assertThat(a.call("GET", "/api/long-runs/" + id, "globex", "usr_ann").status()).isEqualTo(404);
    assertThat(a.call("GET", "/api/long-runs/" + id, "acme", "usr_bob").status()).isEqualTo(404);

    // the application restarts in the middle: a new process, the same database
    Instant at = a.clock.instant();
    a.app.close();
    apps.remove(a.app);
    Lr b = start(database, Map.of(), Extra.none());
    b.clock.now.set(at);
    b.delivered = a.delivered;
    List<String[]> left = b.jobs();
    assertThat(left).hasSize(2);
    assertThat(left.get(1)[1]).contains("\\\"seq\\\":2");
    assertThat(b.deliver(left.get(1), LongRuns.ENDPOINT_NAME).body()).isEqualTo("{\"ack\":true}");
    run = b.run(id);
    assertThat(run.state()).isEqualTo(State.SUCCEEDED);
    assertThat(run.steps()).isEqualTo(5);
    assertThat(run.result()).isEqualTo("{\"pages\":5}");
    assertThat(b.pages(id)).isEqualTo(5);
    assertThat(b.call("GET", "/api/long-runs/" + id, "acme", "usr_ann").body()).contains("\"result\":{\"pages\":5}");
    // the timer of the time limit arrives an hour later and finds the run finished
    b.clock.advance(Duration.ofHours(1));
    assertThat(b.deliver(left.get(0), LongRuns.ENDPOINT_NAME).body()).isEqualTo("{\"ack\":true}");
    Run after = b.run(id);
    assertThat(after.state()).isEqualTo(State.SUCCEEDED);
    assertThat(after.updatedAt()).isEqualTo(run.updatedAt());
  }

  @Test
  void aLongRunIsCancelledAtItsNextStepAndADeliveryWaitsForTheOneThatHoldsTheRun() throws Exception {
    Lr lr = start(newDatabase(), Map.of(), Extra.none());
    String id = lr.start(8);
    String[] work = lr.jobs().get(0);

    // another delivery holds the run (its lock): this one is put off, not run beside it
    try (Connection held = DriverManager.getConnection(lr.database, pg.username(), pg.password())) {
      held.setAutoCommit(false);
      try (PreparedStatement ps = held.prepareStatement("SELECT pg_advisory_xact_lock(hashtextextended('fw-long-run:' || ?, 0))")) {
        ps.setString(1, id);
        ps.executeQuery().close();
      }
      TestResponse deferred = lr.deliver(work, LongRuns.ENDPOINT_NAME);
      assertThat(deferred.status()).isEqualTo(200);
      JsonNode body = JSON.readTree(deferred.body());
      assertThat(body.path("ack").asBoolean(true)).isFalse();
      assertThat(body.path("delaySeconds").asInt()).isEqualTo(2);
      held.rollback();
    }
    assertThat(lr.run(id).state()).isEqualTo(State.QUEUED);

    assertThat(lr.deliver(work, LongRuns.ENDPOINT_NAME).body()).isEqualTo("{\"ack\":true}");
    // another client cannot cancel it; its starter can
    assertThat(lr.call("POST", "/api/long-runs/" + id + "/cancel", "globex", "usr_ann").status()).isEqualTo(404);
    TestResponse cancel = lr.call("POST", "/api/long-runs/" + id + "/cancel", "acme", "usr_ann");
    assertThat(cancel.status()).isEqualTo(200);
    assertThat(cancel.body()).contains("\"cancelRequested\":true").contains("\"state\":\"RUNNING\"");
    // the follow-up job sees the mark before its first step
    String[] followUp = lr.jobs().get(1);
    assertThat(lr.deliver(followUp, LongRuns.ENDPOINT_NAME).body()).isEqualTo("{\"ack\":true}");
    Run run = lr.run(id);
    assertThat(run.state()).isEqualTo(State.CANCELLED);
    assertThat(run.steps()).isEqualTo(3);
    assertThat(lr.pages(id)).isEqualTo(3);
    // a job for a cancelled run is acknowledged and does nothing
    assertThat(lr.deliver(followUp, LongRuns.ENDPOINT_NAME).body()).isEqualTo("{\"ack\":true}");
    assertThat(lr.run(id).updatedAt()).isEqualTo(run.updatedAt());
    assertThat(lr.pages(id)).isEqualTo(3);
  }

  @Test
  void theReceiverNeedsTheTargetBaseUrlAndADisabledModuleStartsNoRun() throws Exception {
    Map<String, String> noBase = new java.util.HashMap<>();
    noBase.put("FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL", null);
    try {
      start(newDatabase(), noBase, Extra.none());
      throw new AssertionError("started without the base URL");
    } catch (StartupException e) {
      assertThat(String.join("\n", problems(e))).contains("flowcatalyst.subscription-target-base-url").contains("long-running operations");
    }
    try {
      start(newDatabase(), Map.of("FLOWCATALYST_RECEIVERS_ENABLED", "false"), Extra.none());
      throw new AssertionError("started without the receivers");
    } catch (StartupException e) {
      assertThat(String.join("\n", problems(e))).contains("flowcatalyst.receivers.enabled");
    }
    try (LogCapture logs = LogCapture.start()) {
      Lr off = start(newDatabase(), Map.of("FLOWCATALYST_ENABLED", "false"), Extra.none());
      UseCaseResult<LrRequested> r;
      try {
        r = off.tryStart(1);
      } catch (IllegalStateException e) {
        r = null;
      }
      assertThat(r).as("a run was started with nothing to deliver its jobs").isNotInstanceOf(UseCaseResult.Committed.class);
      assertThat(off.rows("SELECT count(*) FROM fw_long_runs").get(0)[0]).isEqualTo("0");
      assertThat(logs.text()).contains("a run cannot be started");
    }
  }

  @Test
  void theEndOfALongRunIsAnEventTypeOfTheApplicationThatItSubscribesToLikeItsOwn() throws Exception {
    record Handled(Context cx, JsonNode data) {}
    List<Handled> seen = new CopyOnWriteArrayList<>();
    Lr lr =
        start(
            newDatabase(),
            Map.of(),
            new Extra(
                b -> {},
                // the application subscribes to the event of its runs as to any event type of its own,
                // and handles it on a named endpoint of its own
                d ->
                    d.subscription(
                        Definition.Subscription.of(
                            "export-ended",
                            "An export ended",
                            "https://orders.example.com/fc/dispatch/" + ENDED_ENDPOINT,
                            "orders:long-run:run:ended")),
                receivers ->
                    receivers.onDispatch(
                        ENDED_ENDPOINT,
                        "orders:long-run:run:ended",
                        (cx, d) -> {
                          seen.add(new Handled(cx, d.data().orElseThrow()));
                          return DispatchResult.ack();
                        })));
    // the receiving half put the event type among the definitions, and the sync sends it
    List<String> codes = new ArrayList<>();
    lr.app.services().fc().catalog().eventTypes().forEach(e -> codes.add(e.code()));
    assertThat(codes).containsExactly("orders:long-run:run:ended");
    lr.app.services().fc().sync().run(DefinitionSync.Mode.APPLY);
    FakePlatform.Recorded sent =
        platform.syncRequests().stream().filter(r -> r.isSyncOf("event-types")).findFirst().orElseThrow();
    JsonNode et = sent.json().path("eventTypes").get(0);
    assertThat(et.path("code").asString()).isEqualTo("orders:long-run:run:ended");
    assertThat(et.path("name").asString()).isEqualTo("Long run ended");
    FakePlatform.Recorded subs =
        platform.syncRequests().stream().filter(r -> r.isSyncOf("subscriptions")).findFirst().orElseThrow();
    assertThat(subs.json().toString()).contains("\"orders:long-run:run:ended\"").contains("https://orders.example.com/fc/dispatch/export-ended");

    // a run of two steps ends in its first delivery: the worker wrote the event with the last step
    String id = lr.start(2);
    assertThat(lr.deliver(lr.jobs().get(0), LongRuns.ENDPOINT_NAME).body()).isEqualTo("{\"ack\":true}");
    Run run = lr.run(id);
    assertThat(run.state()).isEqualTo(State.SUCCEEDED);
    List<String[]> payloads =
        lr.rows("SELECT payload FROM outbox_messages WHERE type = 'EVENT' AND payload::jsonb->>'type' = ? ORDER BY id", "orders:long-run:run:ended");
    assertThat(payloads).hasSize(1);
    String row = payloads.get(0)[0];
    // the event's cause is the dispatch job whose delivery ended the run
    List<String[]> work =
        lr.rows("SELECT id, payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND payload::jsonb->>'externalId' = ? ORDER BY id", id);
    assertThat(work).hasSize(2);
    assertThat(row).contains("\"causationId\":\"" + work.get(0)[0] + "\"").contains("\"clientCode\":\"acme\"");

    // the platform delivers it to the subscription like any event: the handler gets the data
    ReceiverTesting.Delivery event = ReceiverTesting.Delivery.ofEvent(row, "0HZXEQ5Y8JY5Z");
    TestResponse got = ReceiverTesting.deliver(lr.receivers, secret, lr.clock.instant(), ENDED_ENDPOINT, event);
    assertThat(got.body()).isEqualTo("{\"ack\":true}");
    assertThat(seen).hasSize(1);
    assertThat(seen.get(0).cx().client().value()).isEqualTo("acme");
    JsonNode e = seen.get(0).data();
    assertThat(e.path("id").asString()).isEqualTo(id);
    assertThat(e.path("kind").asString()).isEqualTo("orders-export");
    assertThat(e.path("state").asString()).isEqualTo("SUCCEEDED");
    assertThat(e.has("errorCode")).isFalse();
    assertThat(e.path("startedBy").asString()).isEqualTo("usr_ann");
    assertThat(Instant.parse(e.path("createdAt").asString())).isEqualTo(run.createdAt());
    assertThat(Instant.parse(e.path("startedAt").asString())).isEqualTo(run.startedAt());
    assertThat(Instant.parse(e.path("finishedAt").asString())).isEqualTo(run.finishedAt());
    // the event is not a job of the runs: on the runs' own endpoint it names no run and does nothing
    TestResponse onRuns = ReceiverTesting.deliver(lr.receivers, secret, lr.clock.instant(), LongRuns.ENDPOINT_NAME, event);
    assertThat(onRuns.body()).isEqualTo("{\"ack\":true}");
    assertThat(lr.run(id).updatedAt()).isEqualTo(run.updatedAt());
  }

  @Test
  void aLocalDriverIsRefusedBesideThePlatformsReceiverAndDeliversWhenThePlatformIsOff() throws Exception {
    // the platform is on and the receiver would deliver the runs' jobs: the local driver beside it is refused
    try {
      start(newDatabase(), Map.of(), new Extra(LongRuns.Builder::localDelivery, null, null));
      throw new AssertionError("the local driver started beside the receiver");
    } catch (StartupException e) {
      assertThat(String.join("\n", problems(e))).contains("localDelivery()").contains("cannot be used together with the platform's receiver");
    }

    // the platform is off (APP_ENV is test): the local driver is the one deliverer, and a run started
    // by the use case runs to its end with nothing delivered by hand
    try (LogCapture logs = LogCapture.start()) {
      Lr off = start(newDatabase(), Map.of("FLOWCATALYST_ENABLED", "false"), new Extra(LongRuns.Builder::localDelivery, null, null));
      String id = off.start(3);
      long deadline = System.nanoTime() + Duration.ofSeconds(20).toNanos();
      while (off.run(id).state() != State.SUCCEEDED && System.nanoTime() < deadline) {
        Thread.sleep(20);
      }
      Run run = off.run(id);
      assertThat(run.state()).isEqualTo(State.SUCCEEDED);
      assertThat(run.steps()).isEqualTo(3);
      assertThat(run.result()).isEqualTo("{\"pages\":3}");
      assertThat(off.pages(id)).isEqualTo(3);
      assertThat(logs.text()).doesNotContain("a run cannot be started").contains("delivered in this process (LongRuns.builder(...).localDelivery())");
    }
  }
}
