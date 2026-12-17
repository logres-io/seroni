package io.logres.seroni.flowcatalyst;

import static io.logres.seroni.flowcatalyst.Receiving.NOW;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.assertThatIllegalStateException;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.Running;
import io.logres.seroni.usecase.DispatchJob;
import java.net.URI;
import java.nio.file.Path;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * The address of a dispatch endpoint of this service, for a dispatch job the application sends to
 * itself (flowcatalyst contract section 4, named dispatch endpoints): {@link
 * Receivers#dispatchTarget}.
 */
class DispatchTargetTest {

  static final String BASE = "FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL";

  @TempDir Path dir;

  FakePlatform platform;
  Running<Receiving.Rig> app;

  @BeforeEach
  void setUp() {
    platform = FakePlatform.start();
  }

  @AfterEach
  void tearDown() {
    if (app != null) {
      app.close();
    }
    platform.close();
  }

  @Test
  void theTargetOfANamedEndpointIsTheBaseTheReceiversPathAndTheName() {
    AtomicReference<URI> wired = new AtomicReference<>();
    app =
        Receiving.start(
            dir,
            Receiving.env(platform, BASE, "https://orders.example.com"),
            () -> NOW,
            receivers -> {
              receivers.onDispatch("reminders", "orders:reminders:*", (ctx, d) -> DispatchResult.ack());
              // the application asks for the endpoint's address once, in boot, and gives it to
              // the use case that writes the job as a value
              URI target = receivers.dispatchTarget("reminders");
              wired.set(target);
            });

    assertThat(wired.get()).isEqualTo(URI.create("https://orders.example.com/fc/dispatch/reminders"));
    // it is a target a dispatch job accepts
    DispatchJob job = DispatchJob.builder("orders:reminders:send", wired.get()).build();
    assertThat(job.targetUrl()).hasToString("https://orders.example.com/fc/dispatch/reminders");
  }

  @Test
  void theDefaultEndpointsTargetHasNoName() {
    assertThat(target(Receiving.env(platform, BASE, "https://orders.example.com"), ""))
        .hasToString("https://orders.example.com/fc/dispatch");
  }

  @Test
  void aTrailingSlashOfTheBaseIsDropped() {
    assertThat(target(Receiving.env(platform, BASE, "https://orders.example.com/"), "reminders"))
        .hasToString("https://orders.example.com/fc/dispatch/reminders");
  }

  @Test
  void aBaseWithAPathKeepsIt() {
    assertThat(target(Receiving.env(platform, BASE, "https://gateway.example.com/orders/"), ""))
        .hasToString("https://gateway.example.com/orders/fc/dispatch");
  }

  @Test
  void theReceiversPathIsTheConfiguredOne() {
    assertThat(
            target(
                Receiving.env(
                    platform, BASE, "https://orders.example.com", "FLOWCATALYST_RECEIVERS_PATH", "/hooks/platform"),
                "reminders"))
        .hasToString("https://orders.example.com/hooks/platform/dispatch/reminders");
  }

  @Test
  void itWorksWithTheModuleDisabledAndWithNoHandlerOnTheEndpoint() {
    // nothing ties a target to a registered endpoint, and the module need not be enabled
    assertThat(target(Map.of("FLOWCATALYST_ENABLED", "false", BASE, "https://orders.example.com"), "reminders"))
        .hasToString("https://orders.example.com/fc/dispatch/reminders");
  }

  @Test
  void itWorksWithTheReceiversNotMounted() {
    assertThat(
            target(
                Receiving.env(
                    platform, BASE, "https://orders.example.com", "FLOWCATALYST_RECEIVERS_ENABLED", "false"),
                "reminders"))
        .hasToString("https://orders.example.com/fc/dispatch/reminders");
  }

  @Test
  void aMalformedNameIsRefusedInTheWordsOfARegistration() {
    app = Receiving.start(dir, Map.of("FLOWCATALYST_ENABLED", "false", BASE, "https://orders.example.com"), () -> NOW);
    Receivers receivers = app.services().receivers();

    for (String name : new String[] {"BadName", "a/b", "-reminders", "a b", "../scheduled-jobs", "a".repeat(65)}) {
      assertThatIllegalArgumentException()
          .isThrownBy(() -> receivers.dispatchTarget(name))
          .withMessageContaining("is malformed: use [a-z0-9][a-z0-9._-]{0,63}");
    }
    assertThat(receivers.dispatchTarget("a" + "-".repeat(62) + "z"))
        .hasToString("https://orders.example.com/fc/dispatch/a" + "-".repeat(62) + "z");
    Throwable registration =
        catchThrowable(() -> new Receivers().onDispatch("BadName", "orders:x", (ctx, d) -> DispatchResult.ack()));
    assertThatIllegalArgumentException()
        .isThrownBy(() -> receivers.dispatchTarget("BadName"))
        .withMessage(registration.getMessage());
  }

  @Test
  void aServiceWithoutABaseUrlIsRefusedEnabledOrNot() {
    app = Receiving.start(dir, Receiving.env(platform), () -> NOW);
    Receivers enabled = app.services().receivers();
    for (String endpoint : new String[] {"reminders", ""}) {
      assertThatIllegalStateException()
          .isThrownBy(() -> enabled.dispatchTarget(endpoint))
          .withMessageContaining("flowcatalyst.subscription-target-base-url is not set")
          .withMessageContaining("must be an absolute URL");
    }
    app.close();

    app = Receiving.start(dir, Map.of("FLOWCATALYST_ENABLED", "false"), () -> NOW);
    Receivers disabled = app.services().receivers();
    assertThatIllegalStateException()
        .isThrownBy(() -> disabled.dispatchTarget("reminders"))
        .withMessageContaining("flowcatalyst.subscription-target-base-url is not set");
    // a registry made by hand, as a test makes one, knows no base URL either
    assertThatIllegalStateException()
        .isThrownBy(() -> new Receivers().dispatchTarget("reminders"))
        .withMessageContaining("flowcatalyst.subscription-target-base-url is not set");
  }

  private URI target(Map<String, String> env, String endpoint) {
    app = Receiving.start(dir, env, () -> NOW);
    return app.services().receivers().dispatchTarget(endpoint);
  }
}
