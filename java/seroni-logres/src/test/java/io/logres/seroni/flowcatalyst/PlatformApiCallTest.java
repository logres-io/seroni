package io.logres.seroni.flowcatalyst;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.httpclient.Auth;
import io.logres.seroni.httpclient.ServiceClient;
import io.logres.seroni.httpclient.ServiceOptions;
import io.logres.seroni.httpclient.module.ServiceClients;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Calling a platform API with the HTTP client and the application's platform token. */
class PlatformApiCallTest {

  @TempDir Path dir;

  private FakePlatform platform;

  @BeforeEach
  void startPlatform() {
    platform = FakePlatform.start();
  }

  @AfterEach
  void stopPlatform() {
    platform.close();
  }

  record Rig(PlatformClient platformClient, ServiceClients serviceClients) {}

  @Test
  void aRegisteredClientSendsThePlatformToken() {
    App fw =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(
                    Map.of(
                        "FLOWCATALYST_BASE_URL", platform.baseUrl(),
                        "FLOWCATALYST_APPLICATION", "orders",
                        "FLOWCATALYST_CLIENT_ID", FakePlatform.CLIENT_ID,
                        "FLOWCATALYST_CLIENT_SECRET", FakePlatform.CLIENT_SECRET))
                .build());
    FlowCatalyst.declare(fw);
    ServiceClients.declare(fw);
    try (Running<Rig> app =
        fw.start(b -> new Rig(FlowCatalyst.builder(b).build().client(), ServiceClients.builder(b).build()))) {
      PlatformClient platformClient = app.services().platformClient();
      ServiceClient api =
          app.services()
              .serviceClients()
              .register(
                  ServiceOptions.builder("platform", app.config().get(FlowCatalyst.BASE_URL))
                      .auth(Auth.bearer(platformClient::accessToken, platformClient::clearToken))
                      .build());

      int status = api.get("/api/event-types").send().status();

      assertThat(status).isEqualTo(404); // the fake serves no such API; the request is what counts
      FakePlatform.Recorded call =
          platform.requests().stream().filter(r -> r.path().equals("/api/event-types")).findFirst().orElseThrow();
      assertThat(call.headers().get("authorization")).isEqualTo("Bearer " + platformClient.accessToken());
    }
  }

  private Running<PlatformClient> start() {
    App fw =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(
                    Map.of(
                        "FLOWCATALYST_BASE_URL", platform.baseUrl(),
                        "FLOWCATALYST_APPLICATION", "orders",
                        "FLOWCATALYST_CLIENT_ID", FakePlatform.CLIENT_ID,
                        "FLOWCATALYST_CLIENT_SECRET", FakePlatform.CLIENT_SECRET))
                .build());
    FlowCatalyst.declare(fw);
    return fw.start(b -> FlowCatalyst.builder(b).build().client());
  }

  @Test
  void theBaseUrlIsTheConfiguredOne() {
    try (Running<PlatformClient> app = start()) {
      assertThat(app.services().baseUrl()).isEqualTo(java.net.URI.create(platform.baseUrl()));
    }
  }

  @Test
  void theSdkClientUsesThePlatformTokenAndAfterA401FetchesANewOneAndRetriesOnce() {
    java.util.concurrent.atomic.AtomicInteger calls = new java.util.concurrent.atomic.AtomicInteger();
    platform.route(
        "GET",
        "/api/roles",
        r ->
            calls.getAndIncrement() == 0
                ? new FakePlatform.Reply(401, "{\"error\":\"token expired\"}")
                : new FakePlatform.Reply(200, PlatformAdminTest.roles()));
    try (Running<PlatformClient> app = start()) {
      PlatformClient platformClient = app.services();
      String before = platformClient.accessToken(); // a cached token, as after any earlier call
      platform.clearRequests();

      var roles = platformClient.sdk().roles().list();

      assertThat(roles.getRoles()).isNotEmpty();
      List<FakePlatform.Recorded> sent =
          platform.requests().stream().filter(r -> r.path().equals("/api/roles")).toList();
      assertThat(sent).hasSize(2);
      // the first call carried the cached token; the second a newly fetched one
      assertThat(sent.get(0).headers().get("authorization")).isEqualTo("Bearer " + before);
      // (the fake numbers tokens from its request count, which clearRequests reset, so the text can repeat)
      assertThat(platform.tokenRequests()).isEqualTo(1);
      assertThat(sent.get(1).headers().get("authorization")).isEqualTo("Bearer " + platformClient.accessToken());
    }
  }

  @Test
  void theSdkClientRetriesATransientFailureInsideTheCall() {
    java.util.concurrent.atomic.AtomicInteger calls = new java.util.concurrent.atomic.AtomicInteger();
    platform.route(
        "GET",
        "/api/roles",
        r ->
            calls.getAndIncrement() == 0
                ? new FakePlatform.Reply(503, "{\"error\":\"busy\"}")
                : new FakePlatform.Reply(200, PlatformAdminTest.roles()));
    try (Running<PlatformClient> app = start()) {
      assertThat(app.services().sdk().roles().list().getRoles()).isNotEmpty();
      assertThat(calls).hasValue(2);
    }
  }

  @Test
  void aDisabledModuleHasNoBaseUrlOrSdkClient() {
    App fw =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(Map.of("FLOWCATALYST_ENABLED", "false"))
                .build());
    FlowCatalyst.declare(fw);
    try (Running<PlatformClient> app = fw.start(b -> FlowCatalyst.builder(b).build().client())) {
      PlatformClient platformClient = app.services();
      org.assertj.core.api.Assertions.assertThatIllegalStateException().isThrownBy(platformClient::baseUrl);
      org.assertj.core.api.Assertions.assertThatIllegalStateException().isThrownBy(platformClient::sdk);
    }
  }
}
