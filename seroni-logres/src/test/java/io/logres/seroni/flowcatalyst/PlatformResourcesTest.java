package io.logres.seroni.flowcatalyst;

import static io.logres.seroni.flowcatalyst.Receiving.NOW;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.flowcatalyst.CategoryResult.Outcome;
import io.logres.seroni.flowcatalyst.DefinitionSync.Category;
import io.logres.seroni.flowcatalyst.DefinitionSync.Mode;
import io.logres.seroni.http.Routes;
import io.logres.seroni.mcp.Mcp;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * The MCP endpoint as the application's protected resource (MCP contract section 4.5; the port of
 * {@code go/flowcatalyst/resources_test.go}): declared by the sync, last, while the endpoint is on.
 */
class PlatformResourcesTest {

  @TempDir Path dir;

  FakePlatform platform;
  Running<FlowCatalyst.Service> app;

  @BeforeEach
  void start() {
    platform = FakePlatform.start();
    platform.respond(
        "resources", 200, "{\"created\":1,\"updated\":0,\"deleted\":0,\"syncedCodes\":[\"https://orders.example.com/mcp\"]}");
  }

  @AfterEach
  void stop() {
    if (app != null) {
      app.close();
    }
    platform.close();
  }

  Running<FlowCatalyst.Service> app(String... extra) {
    String[] base = {
      "APP_ENV", "test",
      "MCP_ENABLED", "true",
      "MCP_PUBLIC_URL", "HTTPS://Orders.Example.com:443/mcp",
      "MCP_AUTHORIZATION_SERVER", "https://platform.example.com"
    };
    String[] all = new String[base.length + extra.length];
    System.arraycopy(base, 0, all, 0, base.length);
    System.arraycopy(extra, 0, all, base.length, extra.length);
    ApplicationCode appCode = new ApplicationCode("orders");
    App fw =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(Receiving.env(platform, all))
                .instantSource(() -> NOW)
                .build());
    FlowCatalyst.Declared fcDecl = FlowCatalyst.declare(fw);
    Mcp.Declared mcpDecl = Mcp.declare(fw, appCode);
    PlatformResources.declare(fcDecl.declarer(), appCode);
    app =
        fw.start(
            b -> {
              Routes routes = new Routes();
              FlowCatalyst.Service fc = FlowCatalyst.builder(b).routes(routes).build();
              Mcp.builder(b, mcpDecl).limit((request, next) -> next.handle(request)).mount(routes);
              return fc;
            });
    return app;
  }

  @Test
  void theEndpointIsSyncedAsTheApplicationsResourceLast() {
    app();
    SyncReport report = app.services().sync().run(Mode.APPLY);
    List<CategoryResult> categories = report.categories();
    CategoryResult last = categories.getLast();
    assertThat(last.category()).isEqualTo(Category.RESOURCES);
    assertThat(last.outcome()).isEqualTo(Outcome.SYNCED);
    assertThat(last.sent()).isEqualTo(1);
    assertThat(last.created()).isEqualTo(1);
    assertThat(last.codes()).containsExactly("https://orders.example.com/mcp");
    FakePlatform.Recorded sync = platform.syncRequests().stream().filter(r -> r.isSyncOf("resources")).findFirst().orElseThrow();
    assertThat(sync.path()).isEqualTo("/api/applications/orders/resources/sync");
    assertThat(sync.query()).isEmpty();
    assertThat(sync.body()).isEqualTo("{\"resources\":[{\"uri\":\"https://orders.example.com/mcp\",\"name\":\"orders tools\"}]}");
    assertThat(platform.syncRequests().getLast().isSyncOf("resources")).isTrue();
  }

  @Test
  void aDryRunReportsTheResourceAndSendsNothing() {
    app();
    SyncReport report = app.services().sync().run(Mode.DRY_RUN);
    CategoryResult res = report.of(Category.RESOURCES);
    assertThat(res.outcome()).isEqualTo(Outcome.WOULD_SYNC);
    assertThat(res.codes()).containsExactly("https://orders.example.com/mcp");
    assertThat(platform.syncRequests()).isEmpty();
  }

  /**
   * With the endpoint disabled nothing is sent: the platform takes the payload as the set, and a
   * process that does not serve the endpoint must not withdraw it.
   */
  @Test
  void aDisabledEndpointIsNotSynced() {
    app("MCP_ENABLED", "false");
    SyncReport report = app.services().sync().run(Mode.APPLY);
    assertThat(report.of(Category.RESOURCES).outcome()).isEqualTo(Outcome.SKIPPED);
    assertThat(platform.syncRequests()).noneMatch(r -> r.isSyncOf("resources"));
  }

  @Test
  void theRefusalsSayWhatToDo() {
    Map<String, String> wants =
        Map.of(
            "RESOURCE_TAKEN",
            "RESOURCE_TAKEN, another application holds it (the platform says: held by billing). Set mcp.public-url to this application's own address",
            "RESOURCE_RESERVED",
            "RESOURCE_RESERVED, it is on the platform's own origin (the platform says: held by billing). Serve the endpoint at this application's own address");
    wants.forEach(
        (code, want) -> {
          platform.respond("resources", code.equals("RESOURCE_TAKEN") ? 409 : 400, "{\"error\":\"" + code + "\",\"message\":\"held by billing\"}");
          if (app != null) {
            app.close();
          }
          app();
          Throwable thrown = catchThrowable(() -> app.services().sync().run(Mode.APPLY));
          assertThat(thrown).as(code).isInstanceOf(SyncException.class);
          SyncReport report = ((SyncException) thrown).report();
          CategoryResult res = report.of(Category.RESOURCES);
          assertThat(res.outcome()).as(code).isEqualTo(Outcome.FAILED);
          assertThat(res.message())
              .as(code)
              .contains("the platform refused the MCP endpoint https://orders.example.com/mcp as a resource: " + want);
          assertThat(report.of(Category.ROLES).outcome()).as(code).isNotEqualTo(Outcome.FAILED);
        });
  }
}
