package io.logres.seroni.ui;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.HttpSettings;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.locks.database.DatabaseLockStores;
import io.logres.seroni.longrun.Kind;
import io.logres.seroni.longrun.LongRunTestPlatform;
import io.logres.seroni.longrun.LongRuns;
import io.logres.seroni.longrun.Progress;
import io.logres.seroni.longrun.RunView;
import io.logres.seroni.longrun.Starting;
import io.logres.seroni.longrun.State;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Retention;
import io.logres.seroni.push.Pushes;
import io.logres.seroni.ui.kit.Markup;
import io.logres.seroni.ui.kit.Props;
import io.logres.seroni.usecase.Authorize;
import io.logres.seroni.usecase.Decision;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.UseCase;
import io.logres.seroni.usecase.UseCaseResult;
import io.logres.seroni.usecase.UseCases;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.InstantSource;
import java.util.Base64;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * The long-run progress component on a page (contract long-running-operations section 18): an
 * export run in PostgreSQL, its steps delivered by {@link LongRunTestPlatform}, its pushes through
 * the push log, and the component's two routes answered as the browser asks for them.
 */
class LongRunViewsTest {

  // ---- the application: an export in pages ----------------------------------------------------

  record ExportParams(int pages) {}

  record ExportCheckpoint(int page) {}

  record ExportResult(int pages) {}

  static final Kind<ExportParams, ExportCheckpoint, ExportResult> ORDERS_EXPORT =
      Kind.of("orders-export", ExportParams.class, ExportCheckpoint.class, ExportResult.class);

  record RequestExport(int pages) {}

  record ExportRequested(EventMetadata metadata, String run) implements DomainEvent {}

  static final EventType EXPORT_REQUESTED = new EventType("orders", "reporting", "export", "requested");
  static final String READ_ALL = "orders:admin:long-runs:read";
  static final String CANCEL_ALL = "orders:admin:long-runs:cancel";

  static final Context ACME_ANN = cx("acme", "usr_ann");

  static Context cx(String client, String principal, String... permissions) {
    Context c = Context.of(new ClientId(client));
    if (!principal.isEmpty()) {
      c = c.withPrincipal(new PrincipalId(principal));
    }
    return c.withPermissions(new HashSet<>(List.of(permissions)));
  }

  /** The tests' resolver: X-Client, X-Principal and X-Permissions (space-separated). */
  static final io.logres.seroni.http.ContextResolver HEADERS =
      request -> {
        String client = request.header("X-Client");
        if (client == null || client.isEmpty()) {
          throw new HttpException(401, "UNAUTHENTICATED", "sign in");
        }
        String principal = request.header("X-Principal");
        String permissions = request.header("X-Permissions");
        return cx(
            client,
            principal == null ? "" : principal,
            permissions == null || permissions.isBlank() ? new String[0] : permissions.trim().split("\\s+"));
      };

  // ---- the rig --------------------------------------------------------------------------------

  private static final AtomicInteger NEXT = new AtomicInteger();
  private static volatile PostgresFixture pg;

  private static synchronized PostgresFixture pg() {
    if (pg == null) {
      pg = PostgresFixture.start();
    }
    return pg;
  }

  @AfterAll
  static void stopPostgres() {
    PostgresFixture p = pg;
    if (p != null) {
      p.close();
    }
  }

  record Rig(LongRuns runs, Pushes pushes, Events events, UseCases useCases, Routes routes) {}

  @TempDir Path dir;
  private Running<Rig> app;
  private LongRuns runs;
  private LongRunTestPlatform platform;
  private LongRunViews runViews;
  private TestClient client;
  private UseCase<RequestExport, ExportRequested> export;

  private void start() throws Exception {
    PostgresFixture p = pg();
    String name = "ui_longrun_" + NEXT.incrementAndGet();
    p.createDatabase(name);
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          default: main
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(p.jdbcUrl(name), p.username(), p.password()));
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
    env.put("PUSH_RELAY_INTERVAL", "50ms");
    env.put("LONGRUN_REPAIR_INTERVAL", "0s");
    // one step per delivery and a push for every step, so each delivery is one change on the page
    env.put("LONGRUN_DELIVERY_BUDGET", "0s");
    env.put("LONGRUN_PROGRESS_INTERVAL", "0s");
    App fw =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(env)
                .instantSource(InstantSource.system())
                .shutdownHook(false)
                .build());
    fw.module("http").declare(HttpSettings.SSE_HEARTBEAT);
    Databases.declare(fw);
    UseCases.declare(fw);
    Partitions.declare(fw);
    DatabaseLockStores.declare(fw);
    Pushes.declare(fw);
    LongRuns.Declared longRunsDecl = LongRuns.declare(fw);
    app =
        fw.start(
            b -> {
              Routes routes = new Routes();
              Databases dbs = Databases.build(b);
              Database db = dbs.defaultInstance();
              LockStore lockStore = DatabaseLockStores.store(db, b);
              Partitions partitions =
                  Partitions.builder(b, dbs)
                      .table(LongRuns.table(Retention.dropAfter(Duration.ofDays(90))))
                      .table(Pushes.logTable())
                      .build();
              UseCases useCases = UseCases.build(b, db);
              Events events = Events.create(b);
              Pushes pushes =
                  Pushes.builder(b, db, lockStore)
                      .application(new ApplicationCode("orders"))
                      .partitions(partitions)
                      .useCases(useCases)
                      .topic(LongRuns.ownTopicPattern("orders"))
                      .topic(LongRuns.anyTopicPattern("orders"), READ_ALL)
                      .mount(routes, null);
              LongRuns all =
                  LongRuns.builder(b, longRunsDecl, db, partitions)
                      .readAll(READ_ALL)
                      .cancelAll(CANCEL_ALL)
                      .pushes(pushes)
                      .mount(routes);
              all.handle(
                  ORDERS_EXPORT,
                  (c, s) -> {
                    ExportCheckpoint at = s.checkpointOr(new ExportCheckpoint(0));
                    int next = at.page() + 1;
                    if (next >= s.params().pages()) {
                      return s.done(new ExportResult(next));
                    }
                    return s.continueWith(new ExportCheckpoint(next), Progress.of(next, s.params().pages()));
                  });
              all.deliverTo("orders", URI.create("https://orders.example.com/fc/dispatch/long-runs"));
              return new Rig(all, pushes, events, useCases, routes);
            });
    Rig rig = app.services();
    runs = rig.runs();
    platform = LongRunTestPlatform.of(runs, InstantSource.system());
    Events events = rig.events();
    export =
        UseCase.named("request-orders-export", RequestExport.class, ExportRequested.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (c, cmd) ->
                    switch (runs.start(c, ORDERS_EXPORT, new ExportParams(cmd.pages()))) {
                      case Starting.Started s -> s.plan(new ExportRequested(events.metadata(c, EXPORT_REQUESTED, s.runId()), s.id()));
                      case Starting.Refused r -> Decision.reject(r.error());
                    });
    Views views = Views.builder(UiAssets.load()).build();
    runViews =
        LongRunViews.builder(views, runs)
            .pushes(rig.pushes())
            .title(kind -> kind.equals("orders-export") ? "Orders export" : "")
            .live(PushLive.Options.defaults().withDebounce(Duration.ofMillis(20)).withFallbackPoll(Duration.ZERO))
            .build();
    Routes routes = rig.routes();
    runViews.routes(routes);
    client = TestClient.of(routes, HEADERS);
  }

  @AfterEach
  void close() throws Exception {
    if (app != null) {
      app.close();
    }
  }

  private String startExport(Context starter, int pages) {
    UseCaseResult<ExportRequested> result = app.services().useCases().run(export, starter, new RequestExport(pages));
    assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
    return ((UseCaseResult.Committed<ExportRequested>) result).event().run();
  }

  /** Delivers the run's next work job (never its deadline timer); false when none is left. */
  private boolean deliverNext(String id) throws Exception {
    for (LongRunTestPlatform.Job job : platform.jobs()) {
      if (job.delivery().run().equals(id) && !job.delivery().deadline()) {
        platform.deliver(job);
        return true;
      }
    }
    return false;
  }

  private RunView view(Context reader, String id) throws Exception {
    return switch (runs.view(reader, id)) {
      case Outcome.Ok<RunView> ok -> ok.value();
      case Outcome.Failed<RunView> f -> throw new AssertionError(f.error().message());
    };
  }

  private TestClient.Call as(TestClient.Call call, String client, String principal, String... permissions) {
    return call.header("X-Client", client)
        .header("X-Principal", principal)
        .header("X-Permissions", String.join(" ", permissions))
        .header("Datastar-Request", "true");
  }

  /** The elements of every patch of a Datastar answer, in order. */
  private static List<String> patches(String body) {
    List<String> out = new java.util.ArrayList<>();
    for (String event : body.split("\n\n")) {
      StringBuilder elements = new StringBuilder();
      Matcher m = Pattern.compile("(?m)^data: elements (.*)$").matcher(event);
      while (m.find()) {
        elements.append(m.group(1)).append('\n');
      }
      if (!elements.isEmpty()) {
        out.add(elements.toString());
      }
    }
    return out;
  }

  // ---- the tests ------------------------------------------------------------------------------

  @Test
  void aPushReRendersTheComponentAndTheStreamEndsWithTheRun() throws Exception {
    start();
    String id = startExport(ACME_ANN, 3);
    String live = runViews.livePath(id);
    CompletableFuture<TestResponse> stream =
        CompletableFuture.supplyAsync(() -> as(client.get(live), "acme", "usr_ann").send());
    // the stream's watch is open before the first change is written
    Thread.sleep(700);
    // each delivery is one change: RUNNING, then a step, then the end; the page sees each on a push
    int delivered = 0;
    while (view(ACME_ANN, id).state() != State.SUCCEEDED) {
      assertThat(deliverNext(id)).as("a job to deliver").isTrue();
      delivered++;
      Thread.sleep(600);
      assertThat(delivered).isLessThan(10);
    }
    TestResponse answer = stream.get(15, TimeUnit.SECONDS);
    assertThat(answer.status()).isEqualTo(200);
    List<String> patches = patches(answer.body());
    // on connect: the queued run, with its live hook and the cancel button (the starter may cancel)
    assertThat(patches.getFirst())
        .contains("id=\"" + LongRunViews.elementId(id) + "\"")
        .contains("data-state=\"queued\"")
        .contains("Orders export")
        .contains("data-live-url=\"" + live + "\"")
        .contains("data-action=\"" + runViews.cancelPath(id) + "\"");
    // a push re-rendered it while it ran: a step's count reached the page
    assertThat(patches).anySatisfy(p -> assertThat(p).contains("data-state=\"running\"").contains("of 3"));
    // the last render is the final state, without the live hook or the button; then the stream ended
    assertThat(patches.getLast())
        .contains("data-state=\"succeeded\"")
        .contains("Finished")
        .contains("3 of 3")
        .doesNotContain("data-live-url")
        .doesNotContain("data-action");
    assertThat(patches.size()).isGreaterThanOrEqualTo(3);

    // asked again for a run that has ended, the stream answers 204, which ends the browser's retries
    assertThat(as(client.get(live), "acme", "usr_ann").send().status()).isEqualTo(204);
  }

  @Test
  void theStreamAppliesTheReadRule() throws Exception {
    start();
    String id = startExport(ACME_ANN, 2);
    assertThat(as(client.get(runViews.livePath(id)), "globex", "usr_al", READ_ALL).send().status()).isEqualTo(404);
    assertThat(as(client.get(runViews.livePath(id)), "acme", "usr_bob").send().status()).isEqualTo(404);
    assertThat(client.get(runViews.livePath(id)).send().status()).isEqualTo(401);
  }

  @Test
  void theCancelButtonAsksForTheStopAndPatchesTheComponent() throws Exception {
    start();
    String id = startExport(ACME_ANN, 3);
    String cancel = runViews.cancelPath(id);

    // a reader who may not cancel is told so in a flash message, at 200 so that Datastar shows it
    TestResponse refused = as(client.post(cancel), "acme", "usr_bob", READ_ALL).jsonBody("{}").send();
    assertThat(refused.status()).isEqualTo(200);
    assertThat(refused.body()).contains("Not allowed.").contains("You may not cancel this run.");
    assertThat(view(ACME_ANN, id).cancelRequested()).isFalse();
    // another client: the run does not exist
    TestResponse other = as(client.post(cancel), "globex", "usr_al", READ_ALL, CANCEL_ALL).jsonBody("{}").send();
    assertThat(other.body()).contains("Not found.");
    assertThat(
            client.post(cancel).header("X-Client", "globex").header("X-Principal", "usr_al").jsonBody("{}").send().status())
        .as("a request that is not Datastar's gets the status")
        .isEqualTo(404);

    // the starter: the mark is written and the component comes back without the button
    TestResponse ok = as(client.post(cancel), "acme", "usr_ann").jsonBody("{}").send();
    assertThat(ok.status()).isEqualTo(200);
    String patch = patches(ok.body()).getFirst();
    assertThat(patch)
        .contains("id=\"" + LongRunViews.elementId(id) + "\"")
        .contains("Stopping after the current step.")
        .doesNotContain("data-action");
    assertThat(view(ACME_ANN, id).cancelRequested()).isTrue();
    // the worker sees the mark at the next delivery
    assertThat(deliverNext(id)).isTrue();
    assertThat(view(ACME_ANN, id).state()).isEqualTo(State.CANCELLED);
  }

  @Test
  void thePropsAreTheViewsFieldsMapped() throws Exception {
    start();
    String id = startExport(ACME_ANN, 3);
    Props.LongRun starter = runViews.props(view(ACME_ANN, id));
    assertThat(starter.id()).isEqualTo("long-run-" + id);
    assertThat(starter.title()).isEqualTo("Orders export");
    assertThat(starter.state()).isEqualTo("QUEUED");
    assertThat(starter.cancelAction()).isEqualTo("/ui/long-runs/" + id + "/cancel");
    assertThat(starter.live()).isEqualTo("/ui/long-runs/" + id + "/live");
    // a reader without the cancel permission gets no button
    Props.LongRun reader = runViews.props(view(cx("acme", "usr_bob", READ_ALL), id));
    assertThat(reader.cancelAction()).isNull();
    assertThat(Markup.render(runViews.component(view(cx("acme", "usr_bob", READ_ALL), id)))).doesNotContain("data-action");
    // show applies the read rule
    assertThat(runViews.show(cx("acme", "usr_bob"), id)).isInstanceOf(Outcome.Failed.class);
    assertThat(runViews.show(ACME_ANN, id)).isInstanceOf(Outcome.Ok.class);
    // a prefix of the application's own
    LongRunViews other = LongRunViews.builder(Views.builder(UiAssets.load()).build(), runs).prefix("/app/ui").build();
    Props.LongRun moved = other.props(view(ACME_ANN, id));
    assertThat(moved.live()).isEqualTo("/app/ui/long-runs/" + id + "/live");
    assertThat(moved.title()).isNull();
  }
}
