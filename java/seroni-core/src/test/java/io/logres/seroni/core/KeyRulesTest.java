package io.logres.seroni.core;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalStateException;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.config.KeyRules;
import io.logres.seroni.config.RemovedKey;
import io.logres.seroni.config.Setting;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * The key rules (config-and-code contract, section 5): removed keys of things now defined in code
 * fail start-up in a file or the environment, and a claimed component refuses undeclared keys.
 */
class KeyRulesTest {

  @TempDir Path dir;

  private App createApp(Map<String, String> env) {
    return App.create("key-rules", AppOptions.builder().configDirectory(dir).environment(env).build());
  }

  private App createApp() {
    return createApp(Map.of());
  }

  private void file(String name, String yaml) throws IOException {
    Files.writeString(dir.resolve(name), yaml);
  }

  private static StartupException failure(App app) {
    Throwable t = catchThrowable(() -> app.startAction(b -> {}));
    assertThat(t).isInstanceOf(StartupException.class);
    return (StartupException) t;
  }

  // ---- removed keys ------------------------------------------------------------------------

  @Test
  void noServiceSettingIsARemovedKey() {
    // config-and-code contract, section 8: nothing under app, http or flowcatalyst is removed,
    // and of a database or Redis instance section only driver
    for (RemovedKey removed : KeyRules.frameworkRemovedKeys()) {
      String p = removed.pattern();
      for (String component : new String[] {"app", "http", "flowcatalyst"}) {
        assertThat(p).doesNotStartWith(component + ".").isNotEqualTo(component);
      }
      if (p.startsWith("database") || p.startsWith("redis")) {
        assertThat(p).endsWith(".driver");
      }
    }
  }

  @Test
  void aRemovedKeyInAFileFailsStartUpNamingWhereItWent() throws IOException {
    file(
        "application.yaml",
        """
        locks:
          default: main
        secrets:
          default: env
        http-clients:
          instances:
            billing:
              base-url: https://billing.example.com
        """);
    StartupException e = failure(createApp());
    assertThat(e.problems())
        .extracting(Problem::key)
        .containsExactlyInAnyOrder("locks.default", "secrets.default", "http-clients.instances.billing.base-url");
    assertThat(e.problems())
        .allSatisfy(
            p ->
                assertThat(p.message())
                    .startsWith("moved to code: ")
                    .contains("/framework/core/config/#migrating-older-configuration"));
    assertThat(e.getMessage())
        .contains("Locks.builder().defaultStore(name)")
        .contains("SecretResolver.builder(boot).defaultStore(name)")
        .contains("ServiceClients.register(ServiceOptions)")
        .contains("application.yaml");
  }

  @Test
  void aRemovedKeyInTheEnvironmentFailsStartUp() {
    StartupException e =
        failure(createApp(Map.of("LOCKS_DEFAULT", "main", "HTTP_CLIENTS_DEFAULT", "billing")));
    assertThat(e.problems())
        .extracting(Problem::key)
        .containsExactlyInAnyOrder("locks.default", "http-clients.default");
    assertThat(e.getMessage())
        .contains("environment variable HTTP_CLIENTS_DEFAULT")
        .contains("environment variable LOCKS_DEFAULT")
        .contains("ServiceClients.register(ServiceOptions)");
  }

  @Test
  void aRemovedKeyOfAnUnlistedCapabilityStillFails() throws IOException {
    file("application.yaml", "rate-limits:\n  default: api\n  instances:\n    api: { limit: 5, colour: red }\n");
    StartupException e = failure(createApp());
    assertThat(e.problems())
        .extracting(Problem::key)
        .containsExactlyInAnyOrder("rate-limits.default", "rate-limits.instances.api.limit", "rate-limits.instances.api.colour");
    assertThat(e.getMessage()).contains("MemoryRateLimiter.create");
  }

  @Test
  void aWildcardIsExpandedWithTheInstanceNamesInTheFilesForTheEnvironment() throws IOException {
    // an instance named only in a file (the key itself is not removed: the whole component is)
    file("application.yaml", "rate-limits:\n  instances:\n    api: {}\n");
    StartupException e =
        failure(createApp(Map.of("RATE_LIMITS_INSTANCES_API_BURST", "4", "RATE_LIMITS_INSTANCES_OTHER_BURST", "4")));
    assertThat(e.problems())
        .filteredOn(p -> p.source() != null && p.source().startsWith("environment"))
        .singleElement()
        .satisfies(p -> {
          assertThat(p.key()).isEqualTo("rate-limits.instances.api.burst");
          assertThat(p.source()).isEqualTo("environment variable RATE_LIMITS_INSTANCES_API_BURST");
          assertThat(p.message()).contains("RateLimiter.create");
        });
  }

  @Test
  void aOneSegmentPatternIsNotLookedUpInTheEnvironment() {
    createApp(Map.of("LOCKS", "x", "SECRETS", "y", "RATE_LIMITS", "z", "HTTP_CLIENTS", "w"))
        .startAction(b -> {})
        .close();
  }

  @Test
  void aKeyDeclaredByACapabilityIsNeverARemovedKey() throws IOException {
    Setting<Integer> own = Setting.integer("locks.default");
    file("application.yaml", "locks:\n  default: 3\n");
    App app = createApp();
    app.module("mine").declare(own);
    try (Running<?> running = app.startAction(b -> {})) {
      assertThat(running.config().get(own)).isEqualTo(3);
    }
  }

  @Test
  void anEmptySectionAboveDeclaredKeysIsNotReported() throws IOException {
    Setting<String> own = Setting.string("mail.name");
    file("application.yaml", "app:\nmail:\n");
    App app = createApp();
    Declarer d = app.module("mine");
    d.declare(own);
    d.claimComponent("mail");
    app.startAction(b -> {}).close();
  }

  // ---- claimed components ------------------------------------------------------------------

  @Test
  void aMisspeltKeyUnderAClaimedComponentFailsStartUpListingTheDeclaredKeys() throws IOException {
    file("application.yaml", "app:\n  shutdown:\n    drian: 5s\nother:\n  colour: green\n");
    StartupException e = failure(createApp());
    assertThat(e.problems()).singleElement().satisfies(p -> {
      assertThat(p.key()).isEqualTo("app.shutdown.drian");
      assertThat(p.module()).isEqualTo("core");
      assertThat(p.message()).contains("unknown key").contains("'app'").contains("app.shutdown.drain");
    });
  }

  @Test
  void aDeclarerClaimsAComponentAndItsDeclaredKeysAreListed() throws IOException {
    Setting<String> host = Setting.string("mail.host");
    file("application.yaml", "mail:\n  host: smtp\n  hots: smtp\n");
    App app = createApp();
    Declarer mail = app.module("mail");
    mail.declare(host);
    mail.claimComponent("mail");
    StartupException e = failure(app);
    assertThat(e.problems()).singleElement().satisfies(p -> {
      assertThat(p.key()).isEqualTo("mail.hots");
      assertThat(p.module()).isEqualTo("mail");
      assertThat(p.message()).contains("mail.host");
    });
  }

  @Test
  void twoDeclarersClaimingOneComponentFailStartUp() {
    App app = createApp();
    app.module("a").claimComponent("mail");
    app.module("b").claimComponent("mail");
    StartupException e = failure(app);
    assertThat(e.problems()).singleElement().satisfies(p -> {
      assertThat(p.module()).isEqualTo("b");
      assertThat(p.message()).contains("already claimed by module 'a'");
    });
  }

  @Test
  void claimingTheCoreComponentFailsAndBadNamesAreRefused() {
    App app1 = createApp();
    app1.module("a").claimComponent("app");
    StartupException e = failure(app1);
    assertThat(e.getMessage()).contains("already claimed by module 'core'");

    App app2 = createApp();
    app2.module("a").claimComponent("Mail.x");
    StartupException bad = failure(app2);
    assertThat(bad.getMessage()).contains("component");
  }

  @Test
  void claimComponentIsOnlyForTheDeclarePhase() {
    App app = createApp();
    Declarer d = app.module("mail");
    try (Running<?> running = app.startAction(b -> {})) {
      assertThatIllegalStateException().isThrownBy(() -> d.claimComponent("mail"));
    }
  }
}
