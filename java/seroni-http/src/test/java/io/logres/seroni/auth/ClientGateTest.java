package io.logres.seroni.auth;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.TestResponse;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * The client lifecycle's gate (tenant-lifecycle contract section 8) sits right after the Context
 * is resolved: the application fills the seam with {@link AuthContextResolver#gateClients}. It
 * sees the route's mark, and a Context for the platform client never reaches it.
 */
class ClientGateTest {

  @TempDir Path dir;
  AuthApp t;

  @BeforeEach
  void start() {
    t = AuthApp.start(dir);
  }

  @AfterEach
  void stop() {
    t.close();
  }

  record Call(String client, boolean openToHeld) {}

  @Test
  void theClientGateRunsAfterTheContextIsResolved() {
    List<Call> calls = new ArrayList<>();
    AuthContextResolver resolver = t.auth.resolver();
    resolver.gateClients(
        (cx, openToHeld) -> {
          calls.add(new Call(cx.client().value(), openToHeld));
          if (!openToHeld) {
            throw new HttpException(403, "CLIENT_SUSPENDED", "This client is not available.");
          }
        });
    Browser anon = t.browser();
    String client = "Bearer " + t.provider.accessToken(Map.of("tier", "CLIENT", "clients", List.of("clt_1:acme")));
    TestResponse held = anon.get("/api/me", "Authorization", client);
    assertThat(held.status()).isEqualTo(403);
    assertThat(held.tree().path("error").asString()).isEqualTo("CLIENT_SUSPENDED");
    TestResponse open = anon.get("/api/held", "Authorization", client);
    assertThat(open.status()).isEqualTo(200);
    assertThat(open.tree().path("client").asString()).isEqualTo("acme");
    String operator = "Bearer " + t.provider.accessToken(Map.of("tier", "ANCHOR"));
    TestResponse platform = anon.get("/api/me", "Authorization", operator);
    assertThat(platform.status()).isEqualTo(200);
    assertThat(platform.tree().path("client").asString()).isEqualTo("_platform");
    assertThat(calls).containsExactly(new Call("acme", false), new Call("acme", true));

    resolver.gateClients(null);
    assertThat(anon.get("/api/me", "Authorization", client).status()).isEqualTo(200);
  }
}
