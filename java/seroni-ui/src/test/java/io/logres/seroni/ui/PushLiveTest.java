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
import io.logres.seroni.http.HttpSettings;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.locks.database.DatabaseLockStores;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.MetricsSnapshot;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.push.Pushes;
import io.logres.seroni.ui.kit.Markup;
import io.logres.seroni.usecase.Push;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.InstantSource;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;

/** Tests {@link PushLive} Datastar SSE streaming and fallback behaviour. */
class PushLiveTest {

  @Test
  void rendersInitialDatastarPatchWhenPushHubAbsentAndFallbackDisabled() {
    UiAssets assets = UiAssets.load();
    Views views = Views.builder(assets).build();
    AtomicInteger renders = new AtomicInteger();

    Routes routes = new Routes();
    routes.get(
        "/live",
        req ->
            PushLive.stream(
                req,
                views,
                null,
                Context.of(new ClientId("acme")),
                List.of("orders:board:main"),
                patches -> {
                  int n = renders.incrementAndGet();
                  patches.outer(Markup.raw("<div id=\"board\">v" + n + "</div>"));
                },
                PushLive.Options.defaults().withFallbackPoll(Duration.ZERO)));

    TestClient client = TestClient.of(routes);
    TestResponse resp = client.get("/live").header("Datastar-Request", "true").send();
    assertThat(resp.status()).isEqualTo(200);
    assertThat(resp.body()).contains("event: datastar-patch-elements");
    assertThat(resp.body()).contains("<div id=\"board\">v1</div>");
    assertThat(renders.get()).isEqualTo(1);
  }

  @TempDir Path dir;

  /**
   * The first render runs only once the watch is open: a change made right after the render's read
   * is delivered and rendered, never left for the next push. Before the watch could say it was
   * open, no stream was open at the first render.
   */
  record Rig(Pushes pushes, Routes routes) {}

  @Test
  @Timeout(value = 60, unit = TimeUnit.SECONDS)
  void theFirstRenderWaitsUntilTheWatchIsOpen() throws Exception {
    try (PostgresFixture pg = PostgresFixture.start();
        Running<Rig> app = startApp(pg)) {
      Pushes pushes = app.services().pushes();
      Metrics metrics = app.metrics();
      Context acme = Context.of(new ClientId("acme")).withPrincipal(new PrincipalId("usr_1"));
      Views views = Views.builder(UiAssets.load()).build();
      AtomicInteger renders = new AtomicInteger();
      AtomicReference<Double> openAtFirst = new AtomicReference<>(-1.0);
      Routes routes = app.services().routes();
      routes.get(
          "/live",
          req ->
              PushLive.streamUntil(
                  req,
                  views,
                  pushes,
                  acme,
                  List.of("orders:board:main"),
                  patches -> {
                    int n = renders.incrementAndGet();
                    if (n == 1) {
                      openAtFirst.set(gauge(metrics, "fw_push_streams_open"));
                      // the change right after the first render's read, handed to every stream
                      // before the render returns
                      String before = pushes.cursor();
                      pushes.publishAlone(acme, Push.of("orders:board:main", "changed", Map.of("n", 1)));
                      long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
                      while (pushes.cursor().equals(before) && System.nanoTime() < deadline) {
                        Thread.sleep(5);
                      }
                    }
                    patches.outer(Markup.raw("<div id=\"board\">w" + n + "</div>"));
                    return n < 2; // the second render ends the stream
                  },
                  PushLive.Options.defaults().withDebounce(Duration.ZERO).withFallbackPoll(Duration.ZERO)));

      TestResponse resp = TestClient.of(routes).get("/live").header("Datastar-Request", "true").send();
      assertThat(openAtFirst.get()).as("push streams open at the first render").isEqualTo(1.0);
      assertThat(resp.body()).contains("<div id=\"board\">w1</div>", "<div id=\"board\">w2</div>");
    }
  }

  private Running<Rig> startApp(PostgresFixture pg) throws Exception {
    String name = "ui_push_live";
    pg.createDatabase(name);
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          default: main
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl(name), pg.username(), pg.password()));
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
    Partitions.declare(fw);
    DatabaseLockStores.declare(fw);
    Pushes.declare(fw);
    return fw.start(
        b -> {
          Routes routes = new Routes();
          Databases dbs = Databases.build(b);
          Database db = dbs.defaultInstance();
          LockStore lockStore = DatabaseLockStores.store(db, b);
          Partitions partitions = Partitions.builder(b, dbs).table(Pushes.logTable()).build();
          Pushes pushes =
              Pushes.builder(b, db, lockStore)
                  .application(new ApplicationCode("orders"))
                  .partitions(partitions)
                  .topic("orders:board:{id}", "orders:board:view")
                  .mount(routes, null);
          return new Rig(pushes, routes);
        });
  }

  private static double gauge(Metrics metrics, String name) {
    for (MetricsSnapshot.Family f : metrics.snapshot().families()) {
      if (f.name().equals(name)) {
        for (MetricsSnapshot.Sample s : f.samples()) {
          if (s.labelValues().isEmpty()) {
            return s.value();
          }
        }
      }
    }
    return 0;
  }
}
