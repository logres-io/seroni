package io.logres.seroni.flowcatalyst;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.flowcatalyst.CategoryResult.Outcome;
import io.logres.seroni.flowcatalyst.DefinitionSync.Category;
import io.logres.seroni.flowcatalyst.DefinitionSync.Mode;
import io.logres.seroni.metering.Answer;
import io.logres.seroni.metering.Meter;
import io.logres.seroni.metering.Meters;
import io.logres.seroni.metering.WhenUnavailable;
import io.logres.seroni.metering.Window;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Origin;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.SpanContext;
import io.logres.seroni.trace.SpanData;
import io.logres.seroni.trace.Status;
import io.logres.seroni.trace.TraceRig;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

/**
 * {@link PlatformMetering}: the usage check over the platform's API and the sync of the declared
 * meters as the category {@code METERS} (metering contract sections 5 and 7; the port of {@code
 * go/flowcatalyst/metering_test.go}).
 */
class PlatformMeteringTest {

  static final Meter DISPATCHED =
      new Meter("orders:fulfilment:shipment:dispatched", "count", "Shipments dispatched", "One per shipment handed to a carrier.");
  static final Meter RENDERED = new Meter("orders:documents:document:pages-rendered", "pages", "Pages rendered", "");

  record Rig(FlowCatalyst.Service fc, Meters meters) {}

  static PostgresFixture pg;

  @TempDir Path dir;

  FakePlatform platform;
  final AtomicReference<FakePlatform.Reply> answer =
      new AtomicReference<>(new FakePlatform.Reply(200, "{\"outcome\":\"ALLOWED\",\"remaining\":null}"));

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stopPostgres() {
    pg.close();
  }

  @BeforeEach
  void start() throws IOException {
    platform = FakePlatform.start();
    platform.route("POST", PlatformMetering.CHECK_PATH, r -> answer.get());
    platform.respond(
        "meters", 200, "{\"created\":1,\"updated\":1,\"deleted\":0,\"syncedCodes\":[\"orders:fulfilment:shipment:dispatched\",\"orders:documents:document:pages-rendered\"]}");
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()));
  }

  @AfterEach
  void stop() {
    platform.close();
  }

  Running<Rig> app(Map<String, String> extra, Meter... meters) {
    Map<String, String> env = new HashMap<>(Contributor.env(platform));
    env.put("APP_ENV", "test");
    env.put("METERING_REFUSALS_INTERVAL", "0s");
    env.putAll(extra);
    App fw = App.create("orders", AppOptions.builder().configDirectory(dir).environment(env).build());
    Databases.declare(fw);
    FlowCatalyst.Declared fcDecl = FlowCatalyst.declare(fw);
    Meters.Declared md = Meters.declare(fw, meters);
    PlatformMetering.declare(fcDecl.declarer(), md.meters());
    return fw.start(
        b -> {
          Database db = Databases.build(b).defaultInstance();
          FlowCatalyst.Service fc = FlowCatalyst.builder(b).database(db).build();
          Meters m = Meters.builder(b, md, db).platform(PlatformMetering.platform(fc.client())).build();
          return new Rig(fc, m);
        });
  }

  List<FakePlatform.Recorded> checks() {
    return platform.requests().stream().filter(r -> r.path().equals(PlatformMetering.CHECK_PATH)).toList();
  }

  static final Context ACME = Context.of(new ClientId("acme"));

  @Test
  void aCheckAsksThePlatformWithTheMeterTheQuantityAndTheClient() {
    try (Running<Rig> app = app(Map.of(), DISPATCHED)) {
      Answer a = app.services().meters().check(ACME, DISPATCHED, 3, WhenUnavailable.REFUSE);
      assertThat(a).isEqualTo(new Answer.Allowed(false, 0, null, null, false, false));
      List<FakePlatform.Recorded> checks = checks();
      assertThat(checks).hasSize(1);
      FakePlatform.Recorded r = checks.getFirst();
      assertThat(r.method()).isEqualTo("POST");
      assertThat(r.body()).isEqualTo("{\"meter\":\"orders:fulfilment:shipment:dispatched\",\"quantity\":3,\"clientCode\":\"acme\"}");
      assertThat(platform.issued(r.headers().get("authorization").substring("Bearer ".length()))).isTrue();
    }
  }

  @Test
  void theAnswersAreRead() {
    answer.set(new FakePlatform.Reply(200, "{\"outcome\":\"ALLOWED\",\"remaining\":41,\"window\":\"MONTH\",\"windowEndsAt\":\"2027-01-01T00:00:00Z\"}"));
    try (Running<Rig> app = app(Map.of("METERING_CHECK_CACHE_TTL", "0s"), DISPATCHED)) {
      Meters meters = app.services().meters();
      assertThat(meters.check(ACME, DISPATCHED, 1, WhenUnavailable.REFUSE))
          .isEqualTo(new Answer.Allowed(true, 41, Window.MONTH, Instant.parse("2027-01-01T00:00:00Z"), false, false));
      answer.set(
          new FakePlatform.Reply(
              200, "{\"outcome\":\"EXCEEDED\",\"quota\":100,\"used\":100,\"window\":\"DAY\",\"windowEndsAt\":\"2099-01-01T00:00:00Z\"}"));
      assertThat(meters.check(ACME, DISPATCHED, 1, WhenUnavailable.ALLOW))
          .isInstanceOfSatisfying(
              Answer.Exceeded.class,
              e -> {
                assertThat(e.quota()).isEqualTo(100);
                assertThat(e.used()).isEqualTo(100);
                assertThat(e.window()).isEqualTo(Window.DAY);
              });
    }
  }

  @Test
  void anAnswerThatCannotBeReadIsUnavailable() {
    try (Running<Rig> app = app(Map.of("METERING_CHECK_CACHE_TTL", "0s"), DISPATCHED)) {
      Meters meters = app.services().meters();
      for (String body :
          List.of(
              "{\"outcome\":\"MAYBE\"}",
              "{\"outcome\":\"EXCEEDED\",\"quota\":1,\"used\":1}",
              "{\"outcome\":\"ALLOWED\",\"remaining\":3,\"window\":\"MONTH\"}",
              "{\"outcome\":\"ALLOWED\",\"remaining\":3,\"window\":\"WEEK\",\"windowEndsAt\":\"2027-01-01T00:00:00Z\"}",
              "{\"outcome\":\"ALLOWED\",\"remaining\":3,\"window\":\"MONTH\",\"windowEndsAt\":\"soon\"}",
              "not json")) {
        answer.set(new FakePlatform.Reply(200, body));
        assertThat(meters.check(ACME, DISPATCHED, 1, WhenUnavailable.REFUSE)).as(body).isEqualTo(new Answer.Unavailable(DISPATCHED.code()));
      }
    }
  }

  @Test
  void aPlatformRefusalIsUnavailableAndLoggedWithItsCode() {
    answer.set(new FakePlatform.Reply(404, "{\"error\":\"METER_NOT_FOUND\",\"message\":\"no meter\"}"));
    try (Running<Rig> app = app(Map.of(), DISPATCHED);
        LogCapture logs = LogCapture.start()) {
      assertThat(app.services().meters().check(ACME, DISPATCHED, 1, WhenUnavailable.ALLOW))
          .isEqualTo(new Answer.Allowed(false, 0, null, null, true, false));
      assertThat(logs.text()).contains("ERROR").contains("code=METER_NOT_FOUND").contains("status=404");
    }
  }

  @Test
  void aServerErrorIsUnavailable() {
    answer.set(new FakePlatform.Reply(503, "{\"error\":\"UNAVAILABLE\"}"));
    try (Running<Rig> app = app(Map.of(), DISPATCHED);
        LogCapture logs = LogCapture.start()) {
      assertThat(app.services().meters().check(ACME, DISPATCHED, 1, WhenUnavailable.REFUSE)).isEqualTo(new Answer.Unavailable(DISPATCHED.code()));
      assertThat(logs.text()).contains("WARN").contains("usage check unavailable");
    }
  }

  @Test
  void aCheckWaitsNoLongerThanTheCheckTimeout() {
    platform.route(
        "POST",
        PlatformMetering.CHECK_PATH,
        r -> {
          try {
            Thread.sleep(3000);
          } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
          }
          return answer.get();
        });
    try (Running<Rig> app = app(Map.of("METERING_CHECK_TIMEOUT", "100ms"), DISPATCHED)) {
      Meters meters = app.services().meters();
      meters.check(ACME, DISPATCHED, 1, WhenUnavailable.ALLOW); // fetches the token outside the measurement
      long start = System.nanoTime();
      assertThat(meters.check(Context.of(new ClientId("globex")), DISPATCHED, 1, WhenUnavailable.REFUSE))
          .isEqualTo(new Answer.Unavailable(DISPATCHED.code()));
      assertThat(Duration.ofNanos(System.nanoTime() - start)).isLessThan(Duration.ofMillis(2500));
    }
  }

  @Test
  void aCheckIsOneClientSpanAndCarriesItsTraceparent() {
    TraceRig rig = TraceRig.keepingAll();
    SpanContext caller = SpanContext.parse("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01").orElseThrow();
    try (Running<Rig> app = app(Map.of(), DISPATCHED)) {
      Meters meters = app.services().meters();
      Span root = rig.tracer().root(Kind.SERVER, "POST /shipments", Origin.childOf(caller, true));
      root.run(() -> meters.check(ACME, DISPATCHED, 1, WhenUnavailable.REFUSE));
      root.end();
      List<SpanData> spans = rig.spans().stream().filter(s -> s.kind() == Kind.CLIENT).toList();
      assertThat(spans).hasSize(1);
      SpanData s = spans.getFirst();
      assertThat(s.name()).isEqualTo("POST flowcatalyst");
      assertThat(s.status()).isEqualTo(Status.UNSET);
      assertThat(TraceRig.str(s, "http.request.method")).isEqualTo("POST");
      assertThat(TraceRig.str(s, "fw.http.service")).isEqualTo("flowcatalyst");
      assertThat(TraceRig.str(s, "fw.http.path")).isEqualTo("/api/usage/check");
      assertThat(TraceRig.integer(s, "fw.http.attempt")).isEqualTo(1);
      assertThat(TraceRig.integer(s, "http.response.status_code")).isEqualTo(200);
      assertThat(TraceRig.str(s, "server.address")).isEqualTo(java.net.URI.create(platform.baseUrl()).getAuthority());
      assertThat(checks().getFirst().headers().get("traceparent")).isEqualTo("00-" + s.traceId() + "-" + s.spanId() + "-01");

      answer.set(new FakePlatform.Reply(404, "{\"error\":\"METER_NOT_FOUND\"}"));
      Span second = rig.tracer().root(Kind.SERVER, "POST /shipments", Origin.childOf(caller, true));
      second.run(() -> meters.check(Context.of(new ClientId("globex")), DISPATCHED, 1, WhenUnavailable.ALLOW));
      second.end();
      SpanData refused = rig.spans().stream().filter(x -> x.kind() == Kind.CLIENT).toList().getLast();
      assertThat(refused.status()).isEqualTo(Status.ERROR);
      assertThat(refused.message()).isEqualTo("answered 404");
      assertThat(TraceRig.integer(refused, "http.response.status_code")).isEqualTo(404);
    }
  }

  @Test
  void theSyncSendsTheMetersAfterTheFlags() {
    try (Running<Rig> app = app(Map.of(), DISPATCHED, RENDERED)) {
      SyncReport report = app.services().fc().sync().run(Mode.APPLY);
      CategoryResult meters = report.of(Category.METERS);
      assertThat(meters.outcome()).isEqualTo(Outcome.SYNCED);
      assertThat(meters.sent()).isEqualTo(2);
      assertThat(meters.created()).isEqualTo(1);
      assertThat(meters.updated()).isEqualTo(1);
      assertThat(meters.codes()).containsExactly(DISPATCHED.code(), RENDERED.code());
      assertThat(report.categories().getLast().category()).isEqualTo(Category.METERS);
      FakePlatform.Recorded sync = platform.syncRequests().stream().filter(r -> r.isSyncOf("meters")).findFirst().orElseThrow();
      assertThat(sync.path()).isEqualTo("/api/applications/orders/meters/sync");
      JsonNode body = sync.json();
      assertThat(body.get("meters").size()).isEqualTo(2);
      assertThat(sync.body())
          .startsWith(
              "{\"meters\":[{\"code\":\"orders:fulfilment:shipment:dispatched\",\"name\":\"Shipments dispatched\",\"description\":\"One per shipment handed to a carrier.\",\"unit\":\"count\"},")
          .contains("{\"code\":\"orders:documents:document:pages-rendered\",\"name\":\"Pages rendered\",\"description\":\"\",\"unit\":\"pages\"}");
    }
  }

  @Test
  void aDryRunSendsNothingAndNoMeterSendsNothing() {
    try (Running<Rig> app = app(Map.of(), DISPATCHED)) {
      SyncReport report = app.services().fc().sync().run(Mode.DRY_RUN);
      assertThat(report.of(Category.METERS).outcome()).isEqualTo(Outcome.WOULD_SYNC);
      assertThat(report.of(Category.METERS).codes()).containsExactly(DISPATCHED.code());
      assertThat(platform.syncRequests()).isEmpty();
    }
    try (Running<Rig> app = app(Map.of())) {
      SyncReport report = app.services().fc().sync().run(Mode.APPLY);
      assertThat(report.categories()).extracting(CategoryResult::category).doesNotContain(Category.METERS);
      assertThat(platform.syncRequests()).noneMatch(r -> r.isSyncOf("meters"));
    }
  }

  @Test
  void aRefusedSyncFailsTheCategory() {
    platform.respond("meters", 400, "{\"error\":\"METER_INVALID\",\"message\":\"bad unit\"}");
    try (Running<Rig> app = app(Map.of(), DISPATCHED)) {
      Throwable thrown = catchThrowable(() -> app.services().fc().sync().run(Mode.APPLY));
      assertThat(thrown).isInstanceOf(SyncException.class);
      CategoryResult meters = ((SyncException) thrown).report().of(Category.METERS);
      assertThat(meters.outcome()).isEqualTo(Outcome.FAILED);
      assertThat(meters.message()).isNotBlank();
    }
  }

  @Test
  void thePlatformDriverNeedsTheModuleEnabled() {
    Map<String, String> env = new HashMap<>(Map.of("APP_ENV", "test", "FLOWCATALYST_ENABLED", "false", "METERING_REFUSALS_INTERVAL", "0s"));
    Throwable thrown =
        catchThrowable(
            () -> {
              App fw = App.create("orders", AppOptions.builder().configDirectory(dir).environment(env).build());
              Databases.declare(fw);
              FlowCatalyst.Declared fcDecl = FlowCatalyst.declare(fw);
              Meters.Declared md = Meters.declare(fw, DISPATCHED);
              PlatformMetering.declare(fcDecl.declarer(), md.meters());
              fw.start(
                      b -> {
                        Database db = Databases.build(b).defaultInstance();
                        FlowCatalyst.Service fc = FlowCatalyst.builder(b).database(db).build();
                        return Meters.builder(b, md, db).platform(PlatformMetering.platform(fc.client())).build();
                      })
                  .close();
            });
    assertThat(thrown).isInstanceOf(StartupException.class).hasMessageContaining("the platform driver needs the FlowCatalyst module, enabled");
  }
}
