package io.logres.seroni.flowcatalyst;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.context.PrincipalKind;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.flags.BoolFlag;
import io.logres.seroni.flags.EnumFlag;
import io.logres.seroni.flags.FlagDefinition;
import io.logres.seroni.flags.FlagException;
import io.logres.seroni.flags.FlagManager;
import io.logres.seroni.flags.FlagModel.ClientOverrideInput;
import io.logres.seroni.flags.Flags;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Tests the Java {@code platform} feature-flags driver, DefinitionSync FLAGS category, and SSE watch. */
class PlatformFlagsTest {

  enum Solver {
    STANDARD,
    INTEGRAL
  }

  static final BoolFlag FLAG_LOCATING =
      BoolFlag.of("locating.enabled", false)
          .description("Resolve addresses via Pinpoint")
          .governance(FlagDefinition.Governance.CLIENT_MANAGED)
          .exposeToClient();

  static final EnumFlag<Solver> FLAG_SOLVER =
      EnumFlag.ofEnum("routing.solver", Solver.class, Solver.STANDARD, Enum::name)
          .description("Routing backend")
          .lifecycle(FlagDefinition.Lifecycle.RELEASE);

  @TempDir Path dir;

  HttpServer server;
  String baseUrl;

  final AtomicInteger revision = new AtomicInteger(1);
  final AtomicReference<String> snapshotJson =
      new AtomicReference<>(
          """
          {"application":"orders","revision":"1","flags":[{"key":"locating.enabled","valueType":"BOOL","killed":false,"defaultValue":null,"salt":"s1","clientOverrides":{"clt_0ACME":{"clientIdentifier":"acme","locked":false,"value":true}}}]}
          """);
  final AtomicInteger syncCalls = new AtomicInteger();
  final AtomicReference<String> lastSyncBody = new AtomicReference<>("");
  final AtomicInteger notModifiedHits = new AtomicInteger();
  final AtomicBoolean failSnapshot = new AtomicBoolean(false);
  final AtomicReference<String> lastOverrideMethod = new AtomicReference<>("");
  final AtomicReference<String> lastOverridePath = new AtomicReference<>("");
  final AtomicReference<String> lastOnBehalfOf = new AtomicReference<>("");
  final AtomicReference<String> lastOverrideBody = new AtomicReference<>("");
  final AtomicInteger overrideStatus = new AtomicInteger(200);
  final AtomicReference<String> overrideResponse = new AtomicReference<>("{}");
  final CopyOnWriteArrayList<OutputStream> watchStreams = new CopyOnWriteArrayList<>();

  @BeforeEach
  void startServer() throws IOException {
    server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());

    server.createContext(
        "/oauth/token",
        ex ->
            sendJson(
                ex,
                200,
                "{\"access_token\":\"test-token\",\"token_type\":\"Bearer\",\"expires_in\":3600}"));

    server.createContext(
        "/api/applications/orders/flags/sync",
        ex -> {
          syncCalls.incrementAndGet();
          lastSyncBody.set(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
          sendJson(
              ex,
              200,
              "{\"applicationCode\":\"orders\",\"created\":2,\"updated\":0,\"orphaned\":1,\"syncedKeys\":[\"locating.enabled\",\"routing.solver\"],\"revision\":\"1\"}");
        });

    server.createContext(
        "/api/applications/orders/flags/snapshot",
        ex -> {
          if (failSnapshot.get()) {
            sendJson(ex, 503, "{\"error\":\"UNAVAILABLE\",\"message\":\"down\"}");
            return;
          }
          String rev = String.valueOf(revision.get());
          String etag = "\"" + rev + "\"";
          String inm = ex.getRequestHeaders().getFirst("If-None-Match");
          if (etag.equals(inm)) {
            notModifiedHits.incrementAndGet();
            ex.getResponseHeaders().set("ETag", etag);
            ex.sendResponseHeaders(304, -1);
            ex.close();
            return;
          }
          ex.getResponseHeaders().set("ETag", etag);
          sendJson(ex, 200, snapshotJson.get());
        });

    server.createContext(
        "/api/applications/orders/flags/watch",
        ex -> {
          ex.getResponseHeaders().set("Content-Type", "text/event-stream");
          ex.getResponseHeaders().set("Cache-Control", "no-cache");
          ex.sendResponseHeaders(200, 0);
          OutputStream os = ex.getResponseBody();
          watchStreams.add(os);
          try {
            String initial = "event: rev\ndata: {\"revision\":\"" + revision.get() + "\"}\n\n";
            os.write(initial.getBytes(StandardCharsets.UTF_8));
            os.flush();
            // Keep open until client closes or server stops.
            Thread.sleep(Duration.ofSeconds(30));
          } catch (Exception ignored) {
            // disconnected
          } finally {
            watchStreams.remove(os);
            try {
              os.close();
            } catch (IOException ignored) {
              // ignore
            }
          }
        });

    server.createContext(
        "/api/applications/orders/flags/",
        ex -> {
          lastOverrideMethod.set(ex.getRequestMethod());
          lastOverridePath.set(ex.getRequestURI().getPath());
          String obo = ex.getRequestHeaders().getFirst("X-On-Behalf-Of");
          lastOnBehalfOf.set(obo == null ? "" : obo);
          lastOverrideBody.set(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
          int st = overrideStatus.get();
          if (st == 204) {
            ex.sendResponseHeaders(204, -1);
            ex.close();
            return;
          }
          sendJson(ex, st, overrideResponse.get());
        });

    server.start();
    baseUrl = "http://127.0.0.1:" + server.getAddress().getPort();
  }

  @AfterEach
  void stopServer() {
    for (OutputStream os : watchStreams) {
      try {
        os.close();
      } catch (IOException ignored) {
        // ignore
      }
    }
    server.stop(0);
  }

  private void sendJson(HttpExchange ex, int status, String body) throws IOException {
    byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
    ex.getResponseHeaders().set("Content-Type", "application/json");
    ex.sendResponseHeaders(status, bytes.length);
    try (OutputStream os = ex.getResponseBody()) {
      os.write(bytes);
    }
  }

  private void pushSnapshot(int rev, String json) {
    revision.set(rev);
    snapshotJson.set(json);
    byte[] frame = ("event: rev\ndata: {\"revision\":\"" + rev + "\"}\n\n").getBytes(StandardCharsets.UTF_8);
    for (OutputStream os : watchStreams) {
      try {
        os.write(frame);
        os.flush();
      } catch (IOException ignored) {
        // closed
      }
    }
  }

  record Rig(FlowCatalyst.Service fc, Flags flags) {}

  private Running<Rig> startApp() {
    App fw =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(
                    Map.of(
                        "APP_ENV", "test",
                        "FLOWCATALYST_BASE_URL", baseUrl,
                        "FLOWCATALYST_APPLICATION", "orders",
                        "FLOWCATALYST_CLIENT_ID", "orders-svc",
                        "FLOWCATALYST_CLIENT_SECRET", "orders-secret"))
                .build());
    FlowCatalyst.declare(fw);
    Flags.Declared fd = Flags.declare(fw).flag(FLAG_LOCATING).flag(FLAG_SOLVER);
    return fw.start(
        b -> {
          FlowCatalyst.Service fc = FlowCatalyst.builder(b).build();
          Flags flags =
              Flags.build(
                  b,
                  fd,
                  PlatformFlags.driver(fc.client()),
                  Flags.Options.defaults().withPollInterval(Duration.ofSeconds(10)));
          return new Rig(fc, flags);
        });
  }

  private static Context ctxFor(String client, String principal) {
    return new Context(
        new ClientId(client),
        new PrincipalId(principal),
        PrincipalKind.USER,
        new ApplicationCode("orders"),
        CorrelationId.generate(),
        null,
        null,
        Set.of());
  }

  @Test
  void syncAndDryRunReportFlagsCategory() {
    try (Running<Rig> app = startApp()) {
      DefinitionSync sync = app.services().fc().sync();
      SyncReport dry = sync.run(DefinitionSync.Mode.DRY_RUN);
      CategoryResult dryFlags = dry.of(DefinitionSync.Category.FLAGS);
      assertThat(dryFlags.outcome()).isEqualTo(CategoryResult.Outcome.WOULD_SYNC);
      // the application's two and the flags module's own, tracing-capture (flags contract section 2)
      assertThat(dryFlags.sent()).isEqualTo(3);
      assertThat(syncCalls.get()).isZero();

      SyncReport applied = sync.run(DefinitionSync.Mode.APPLY);
      CategoryResult res = applied.of(DefinitionSync.Category.FLAGS);
      assertThat(res.outcome()).isEqualTo(CategoryResult.Outcome.SYNCED);
      assertThat(res.created()).isEqualTo(2);
      assertThat(res.message()).isEqualTo("1 orphaned");
      assertThat(lastSyncBody.get())
          .contains("\"locating.enabled\"")
          .contains("\"routing.solver\"")
          .contains("\"tracing-capture\"");
    }
  }

  @Test
  void snapshotEtagAndLiveSseWatchUpdateEvaluations() throws InterruptedException {
    try (Running<Rig> app = startApp()) {
      Flags flags = app.services().flags();
      PlatformClient client = app.services().fc().client();

      assertThat(flags.enabled(ctxFor("clt_0ACME", "usr_1"), FLAG_LOCATING)).isTrue();
      assertThat(flags.enabled(ctxFor("acme", "usr_1"), FLAG_LOCATING)).isTrue();
      assertThat(client.canonicalClient("acme")).isEqualTo("clt_0ACME");

      // Unchanged refresh hits 304 Not Modified.
      flags.refresh();
      assertThat(notModifiedHits.get()).isGreaterThan(0);

      // Wait briefly for SSE connection, then push revision 2 killing locating.enabled.
      long deadline = System.currentTimeMillis() + 3_000;
      while (watchStreams.isEmpty() && System.currentTimeMillis() < deadline) {
        Thread.sleep(20);
      }
      pushSnapshot(
          2,
          """
          {"application":"orders","revision":"2","flags":[{"key":"locating.enabled","valueType":"BOOL","killed":true,"defaultValue":null,"salt":"s1","clientOverrides":{"clt_0ACME":{"clientIdentifier":"acme","locked":false,"value":true}}},{"key":"routing.solver","valueType":"ENUM","killed":false,"defaultValue":"INTEGRAL","salt":"s2"}]}
          """);

      deadline = System.currentTimeMillis() + 3_000;
      while (!"2".equals(flags.revision()) && System.currentTimeMillis() < deadline) {
        Thread.sleep(20);
      }
      assertThat(flags.revision()).isEqualTo("2");
      assertThat(flags.enabled(ctxFor("clt_0ACME", "usr_1"), FLAG_LOCATING)).isFalse();
      assertThat(flags.variant(ctxFor("clt_0ACME", "usr_1"), FLAG_SOLVER)).isEqualTo(Solver.INTEGRAL);
    }
  }

  @Test
  void coldStartResilienceAndStaleIfError() {
    failSnapshot.set(true);
    try (Running<Rig> app = startApp()) {
      Flags flags = app.services().flags();
      assertThat(flags.enabled(ctxFor("clt_0ACME", "usr_1"), FLAG_LOCATING)).isFalse();
      assertThatThrownBy(flags::healthCheck).isInstanceOf(IllegalStateException.class);

      failSnapshot.set(false);
      flags.refresh();
      assertThat(flags.enabled(ctxFor("clt_0ACME", "usr_1"), FLAG_LOCATING)).isTrue();
      flags.healthCheck();

      // Subsequent outage preserves last snapshot (staleIfError).
      failSnapshot.set(true);
      assertThatThrownBy(flags::refresh).isInstanceOf(RuntimeException.class);
      assertThat(flags.enabled(ctxFor("clt_0ACME", "usr_1"), FLAG_LOCATING)).isTrue();
    }
  }

  @Test
  void managerProxyForwardsOnBehalfOfExplicitFalseAndMapsErrors() {
    try (Running<Rig> app = startApp()) {
      FlagManager mgr = app.services().flags().manager().orElseThrow();
      Context cx = ctxFor("clt_0ACME", "usr_admin42");

      mgr.setClientOverride(
          cx,
          "locating.enabled",
          "clt_0ACME",
          new ClientOverrideInput(null, Boolean.FALSE, true, false, List.of(), false, null));

      assertThat(lastOverrideMethod.get()).isEqualTo("PUT");
      assertThat(lastOverridePath.get())
          .isEqualTo("/api/applications/orders/flags/locating.enabled/clients/clt_0ACME");
      assertThat(lastOnBehalfOf.get()).isEqualTo("usr_admin42");
      assertThat(lastOverrideBody.get()).contains("\"value\":false");

      overrideStatus.set(403);
      overrideResponse.set("{\"error\":\"FLAG_LOCKED\",\"message\":\"locked by operator\"}");
      assertThatThrownBy(
              () ->
                  mgr.setClientOverride(
                      cx,
                      "locating.enabled",
                      "clt_0ACME",
                      new ClientOverrideInput(null, Boolean.TRUE, true, false, List.of(), false, null)))
          .isInstanceOf(FlagException.class)
          .extracting(e -> ((FlagException) e).kind())
          .isEqualTo(FlagException.Kind.LOCKED);

      overrideResponse.set("{\"error\":\"FLAG_OPERATORS_ONLY\",\"message\":\"operators only\"}");
      assertThatThrownBy(() -> mgr.deleteClientOverride(cx, "locating.enabled", "clt_0ACME"))
          .isInstanceOf(FlagException.class)
          .extracting(e -> ((FlagException) e).kind())
          .isEqualTo(FlagException.Kind.OPERATORS_ONLY);
    }
  }
}
