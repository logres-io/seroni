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

  private void file(String name, String text) throws IOException {
    Files.writeString(dir.resolve(name), text);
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
    // and of a database or Redis instance section only the driver and the default (env-files
    // contract, section 7)
    for (RemovedKey removed : KeyRules.frameworkRemovedKeys()) {
      String p = removed.pattern();
      for (String component : new String[] {"app", "http", "flowcatalyst"}) {
        assertThat(p).doesNotStartWith(component + ".").isNotEqualTo(component);
      }
      if (p.startsWith("database") || p.startsWith("redis")) {
        assertThat(p).matches("(database|redis)\\.(default|instances\\.\\*\\.driver)");
      }
    }
  }

  @Test
  void aRemovedKeyInAFileFailsStartUpNamingWhereItWent() throws IOException {
    file(
        ".env",
        """
        LOCKS_DEFAULT=main
        SECRETS_DEFAULT=env
        HTTP_CLIENTS_INSTANCES_BILLING_BASE_URL=https://billing.example.com
        DATABASE_DEFAULT=main
        """);
    StartupException e = failure(createApp());
    assertThat(e.problems())
        .extracting(Problem::message)
        .allSatisfy(
            m ->
                assertThat(m)
                    .contains("moved to code: ")
                    .contains("/framework/core/config/#migrating-older-configuration"));
    assertThat(e.problems()).extracting(Problem::module).containsExactly("locks", "secrets", "http-client", "database");
    assertThat(e.getMessage())
        .contains("line 1: LOCKS_DEFAULT: moved to code: Locks.builder().defaultStore(name)")
        .contains("SecretResolver.builder(boot).defaultStore(name)")
        .contains("ServiceClients.register(ServiceOptions)")
        .contains("the first instance named in code")
        .contains(".env");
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
  void aRemovedKeyOfAnUnlistedCapabilityStillFailsInAFile() throws IOException {
    file(".env", "RATE_LIMITS_DEFAULT=api\nRATE_LIMITS_INSTANCES_API_LIMIT=5\n");
    StartupException e = failure(createApp());
    assertThat(e.problems()).hasSize(2);
    assertThat(e.getMessage()).contains("MemoryRateLimiter.create");
  }

  @Test
  void aWildcardIsExpandedWithTheInstanceNamesDeclaredForTheEnvironment() {
    // an instance named only by a declared key (the key itself is not removed: the whole component is)
    Setting<String> declared = Setting.string("rate-limits.instances.api.label");
    App app =
        createApp(Map.of("RATE_LIMITS_INSTANCES_API_BURST", "4", "RATE_LIMITS_INSTANCES_OTHER_BURST", "4"));
    app.module("mine").declare(declared);
    StartupException e = failure(app);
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
    file(".env", "LOCKS_DEFAULT=3\n");
    App app = createApp();
    app.module("mine").declare(own);
    try (Running<?> running = app.startAction(b -> {})) {
      assertThat(running.config().get(own)).isEqualTo(3);
    }
  }

  // ---- claimed components ------------------------------------------------------------------

  @Test
  void aMisspeltKeyUnderAClaimedComponentFailsStartUpListingTheDeclaredKeys() throws IOException {
    file(".env", "APP_SHUTDOWN_DRIAN=5s\nOTHER_COLOUR=green\n");
    StartupException e = failure(createApp());
    assertThat(e.problems()).singleElement().satisfies(p -> {
      assertThat(p.module()).isEqualTo("core");
      assertThat(p.message()).contains("unknown setting").contains("APP_SHUTDOWN_DRAIN");
    });
  }

  @Test
  void aDeclarerClaimsAComponentAndItsDeclaredKeysAreListed() throws IOException {
    Setting<String> host = Setting.string("mail.host");
    file(".env", "MAIL_HOST=smtp\nMAIL_HOTS=smtp\n");
    App app = createApp();
    Declarer mail = app.module("mail");
    mail.declare(host);
    mail.claimComponent("mail");
    StartupException e = failure(app);
    assertThat(e.problems()).singleElement().satisfies(p -> {
      assertThat(p.module()).isEqualTo("mail");
      assertThat(p.message()).contains("MAIL_HOTS").contains("MAIL_HOST");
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
