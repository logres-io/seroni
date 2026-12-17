package io.logres.seroni.flowcatalyst;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;
import static org.assertj.core.api.Assertions.catchThrowableOfType;

import io.logres.seroni.config.Secret;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.LogCapture;
import io.logres.seroni.core.Running;
import io.logres.seroni.http.Routes;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.locks.Locks;
import io.logres.seroni.protect.Destroyed;
import io.logres.seroni.protect.Opening;
import io.logres.seroni.protect.ProtectException;
import io.logres.seroni.protect.ProtectedField;
import io.logres.seroni.protect.ProtectedValue;
import io.logres.seroni.protect.Protector;
import io.logres.seroni.secrets.SecretRef;
import io.logres.seroni.secrets.SecretResolver;
import io.logres.seroni.secrets.SecretStoreException;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.stream.Collectors;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

/**
 * Writing a secret through the {@code platform} driver (secrets contract section 4, "Writing a
 * secret"), and the data-protection module keeping its clients' keys on the platform
 * (data-protection contract sections 7 and 8), against the fake platform.
 */
class PlatformSecretsWriteTest {

  static final String VALUE = "s3cr3t-VALUE-do-not-log";
  static final ClientId ACME = new ClientId("clt_0ACME");
  static final SecretRef FTP = SecretRef.of("ftp-password");
  static final String SET_PATH = "/api/config/orders/secrets/ftp-password";
  static final String REVEAL_PATH = SET_PATH + "/secret";

  @TempDir Path dir;

  FakePlatform platform;
  Running<?> app;

  @BeforeEach
  void start() {
    platform = FakePlatform.start();
  }

  @AfterEach
  void stop() {
    if (app != null) {
      app.close();
    }
    platform.close();
  }

  SecretResolver secrets() {
    App fw =
        App.create(
            "orders",
            AppOptions.builder().configDirectory(dir).environment(Receiving.env(platform)).build());
    FlowCatalyst.declare(fw);
    SecretResolver.declare(fw);
    Running<SecretResolver> running =
        fw.start(
            b -> {
              FlowCatalyst.Service fc = FlowCatalyst.builder(b).routes(new Routes()).build();
              return SecretResolver.builder(b)
                  .storeFactory("platform", PlatformSecrets.store().withClient(fc.client()))
                  .build();
            });
    app = running;
    return running.services();
  }

  List<FakePlatform.Recorded> calls(String method) {
    return platform.requests().stream().filter(r -> r.method().equals(method) && r.path().startsWith("/api/config/")).toList();
  }

  @Test
  void theDriverSetsASecretAtTheClientsScopeAndDropsItsCachedValue() {
    SecretResolver resolver = secrets();
    assertThat(resolver.writable(FTP)).isTrue();
    platform.respondTo("GET", REVEAL_PATH, 200, PlatformSecretsTest.revealed("old-value"));
    assertThat(resolver.require(new ClientId("acme"), FTP).reveal()).isEqualTo("old-value");
    platform.respondTo(
        "PUT",
        SET_PATH,
        200,
        "{\"section\":\"secrets\",\"property\":\"ftp-password\",\"clientId\":\"clt_0ACME\",\"valueType\":\"SECRET\",\"value\":\"***\"}");

    try (LogCapture logs = LogCapture.start()) {
      resolver.put(new ClientId("acme"), FTP, Secret.of(VALUE));

      List<FakePlatform.Recorded> sets = calls("PUT");
      assertThat(sets).hasSize(1);
      FakePlatform.Recorded set = sets.getFirst();
      assertThat(set.path()).isEqualTo(SET_PATH);
      assertThat(set.query()).isEqualTo("clientId=acme");
      assertThat(set.headers().get("authorization")).startsWith("Bearer ");
      assertThat(set.headers()).doesNotContainKey("x-on-behalf-of");
      // a SECRET, so that the reveal call reads it back and no ordinary read shows it
      JsonNode body = set.json();
      assertThat(body.size()).isEqualTo(2);
      assertThat(body.get("value").asString()).isEqualTo(VALUE);
      assertThat(body.get("valueType").asString()).isEqualTo("SECRET");
      // the cached value went with the write: the next lookup asks the platform
      platform.respondTo("GET", REVEAL_PATH, 200, PlatformSecretsTest.revealed(VALUE));
      int before = calls("GET").size();
      assertThat(resolver.require(new ClientId("acme"), FTP).reveal()).isEqualTo(VALUE);
      assertThat(calls("GET")).hasSize(before + 1);
      assertThat(logs.text()).doesNotContain(VALUE);
    }
  }

  @Test
  void aSetThatFailsIsAStoreExceptionWithoutTheValue() {
    SecretResolver resolver = secrets();
    record Case(int status, String body, String want) {}
    for (Case c :
        List.of(
            new Case(403, "{\"error\":\"FORBIDDEN\"}", "not authorised to set it"),
            new Case(404, "{\"error\":\"Client_NOT_FOUND\"}", "could not be stored"),
            new Case(400, "{\"error\":\"SECRET_VALUE_MASKED\",\"message\":\"" + VALUE + "\"}", "could not be stored"),
            new Case(500, "{\"error\":\"INTERNAL\",\"message\":\"" + VALUE + "\"}", "could not be stored"),
            new Case(502, "<html>" + VALUE + "</html>", "could not be stored"))) {
      platform.respondTo("PUT", SET_PATH, c.status(), c.body());
      Throwable t = catchThrowable(() -> resolver.put(ACME, FTP, Secret.of(VALUE)));
      assertThat(t)
          .as("status " + c.status())
          .isInstanceOf(SecretStoreException.class)
          .hasMessageContaining(c.want())
          .hasMessageContaining("secret 'ftp-password' of client 'clt_0ACME'");
      assertThat(t.getMessage()).doesNotContain(VALUE);
    }
    // a client the platform cannot name is refused without a call
    int before = calls("PUT").size();
    assertThat(catchThrowable(() -> resolver.put(new ClientId("a.b"), FTP, Secret.of(VALUE))))
        .isInstanceOf(SecretStoreException.class);
    assertThat(calls("PUT")).hasSize(before);
  }

  /**
   * The platform's per-client secrets of one section, served by the fake: reveal answers 404
   * Config_NOT_FOUND for a property that was never set, and set stores.
   */
  static final class PlatformConfig {
    final Map<String, String> values = new ConcurrentHashMap<>();

    static String key(FakePlatform.Recorded rec, String property) {
      Map<String, String> q =
          java.util.Arrays.stream(rec.query().split("&"))
              .map(p -> p.split("=", 2))
              .collect(Collectors.toMap(p -> p[0], p -> p.length > 1 ? URLDecoder.decode(p[1], StandardCharsets.UTF_8) : ""));
      return property + "?" + q.getOrDefault("clientId", "");
    }

    PlatformConfig(FakePlatform p) {
      p.routeMatching(
          "GET",
          "/api/config/orders/secrets/[a-z0-9-]+/secret",
          rec -> {
            String property = rec.path().split("/")[5];
            String v = values.get(key(rec, property));
            if (v == null) {
              return new FakePlatform.Reply(404, "{\"error\":\"Config_NOT_FOUND\"}");
            }
            return new FakePlatform.Reply(
                200,
                "{\"section\":\"secrets\",\"property\":\"" + property + "\",\"value\":\"" + v + "\",\"updatedAt\":\"2026-12-03T10:00:00Z\"}");
          });
      p.routeMatching(
          "PUT",
          "/api/config/orders/secrets/[a-z0-9-]+",
          rec -> {
            String property = rec.path().split("/")[5];
            values.put(key(rec, property), rec.json().get("value").asString());
            return new FakePlatform.Reply(
                200, "{\"section\":\"secrets\",\"property\":\"" + property + "\",\"valueType\":\"SECRET\",\"value\":\"***\"}");
          });
    }

    String value(String property, String client) {
      return values.getOrDefault(property + "?" + client, "");
    }
  }

  static final ProtectedField IDENTITY_NUMBER = ProtectedField.of("customer.identity-number");

  /**
   * The data-protection module over the platform driver: the first protected write of a client
   * stores its key ring as a per-client secret of the application, and destroying the key leaves the
   * marker there.
   */
  @Test
  void protectedFieldsKeepTheirKeysOnThePlatform() {
    PlatformConfig held = new PlatformConfig(platform);
    Instant now = Instant.parse("2026-12-03T10:15:30Z");
    Map<String, String> env = new HashMap<>(Receiving.env(platform));
    String number = "8001015009087";
    try (LogCapture logs = LogCapture.start()) {
      App fw =
          App.create(
              "orders",
              AppOptions.builder().configDirectory(dir).environment(env).instantSource(() -> now).build());
      FlowCatalyst.declare(fw);
      SecretResolver.declare(fw);
      Locks.declare(fw);
      Protector.declare(fw);
      Running<Protector> running =
          fw.start(
              b -> {
                FlowCatalyst.Service fc = FlowCatalyst.builder(b).routes(new Routes()).build();
                SecretResolver secrets =
                    SecretResolver.builder(b)
                        .storeFactory("platform", PlatformSecrets.store().withClient(fc.client()))
                        .build();
                LockStore lockStore = Locks.memory(b);
                return Protector.builder(b, secrets).field(IDENTITY_NUMBER).locks(lockStore).build();
              });
      app = running;
      Protector protector = running.services();
      Context cx = Context.of(new ClientId("acme"));

      String sealed = protector.seal(cx, IDENTITY_NUMBER, ProtectedValue.of(number));
      String ring = held.value("data-key", "acme");
      String[] kidAndKey = ring.split(":", 2);
      assertThat(kidAndKey).hasSize(2);
      assertThat(sealed).startsWith("fwp1." + kidAndKey[0] + ".");
      assertThat(kidAndKey[1]).hasSize(43);
      // reveal (none), reveal again under the lock (none), set, reveal (the ring): one set
      assertThat(configCalls()).isEqualTo("GET GET PUT GET");
      assertThat(protector.open(cx, IDENTITY_NUMBER, sealed))
          .isInstanceOfSatisfying(Opening.Opened.class, o -> assertThat(o.value().reveal()).isEqualTo(number));
      // a later write and the open work with the cached ring: no further call
      protector.seal(cx, IDENTITY_NUMBER, ProtectedValue.of(number));
      assertThat(configCalls()).isEqualTo("GET GET PUT GET");

      Destroyed destroyed = protector.destroy(cx);
      assertThat(held.value("data-key", "acme")).isEqualTo("erased:2026-12-03T10:15:30Z");
      assertThat(destroyed.at()).isEqualTo(now);
      assertThat(protector.open(cx, IDENTITY_NUMBER, sealed)).isInstanceOf(Opening.Erased.class);
      assertThat(catchThrowableOfType(ProtectException.class, () -> protector.seal(cx, IDENTITY_NUMBER, ProtectedValue.of(number))).kind())
          .isEqualTo(ProtectException.Kind.ERASED);
      // the platform is down: unavailable, and no key is made for a client that has none
      platform.respondTo("GET", "/api/config/orders/secrets/data-key/secret", 503, "{\"error\":\"UNAVAILABLE\"}");
      Context globex = Context.of(new ClientId("globex"));
      assertThat(catchThrowableOfType(ProtectException.class, () -> protector.seal(globex, IDENTITY_NUMBER, ProtectedValue.of(number))).kind())
          .isEqualTo(ProtectException.Kind.UNAVAILABLE);
      assertThat(held.value("data-key", "globex")).isEmpty();
      assertThat(logs.text()).doesNotContain(kidAndKey[1]).doesNotContain(number);
    }
  }

  private String configCalls() {
    return platform.requests().stream()
        .filter(r -> r.path().startsWith("/api/config/"))
        .map(FakePlatform.Recorded::method)
        .collect(Collectors.joining(" "));
  }
}
