package io.logres.seroni.examples.ticketstrial;

import io.logres.seroni.auth.Principal;
import io.logres.seroni.auth.SessionStore;
import java.time.Duration;
import java.time.Instant;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * Shared test helpers for {@code tickets-trial}: the signing secret for receiver deliveries and
 * session cookie creation in the application's session store.
 */
final class Deliveries {

  private static final JsonMapper SESSION_JSON = JsonMapper.builder().build();

  /** The secret the test application is configured with. Not a real secret. */
  static final String SECRET = "whsec-tickets-test-only";

  private Deliveries() {}

  /** Creates a real session in {@code store} for {@code p} at {@code now} and returns its {@code Cookie} header. */
  static String sessionCookie(SessionStore store, Instant now, Principal p) {
    Instant abs = now.plus(Duration.ofHours(8));
    ObjectNode root = SESSION_JSON.createObjectNode();
    root.put("v", 1);
    ObjectNode principal = root.putObject("principal");
    principal.put("id", p.id().value());
    principal.put("kind", p.kind().name());
    if (p.name() != null) {
      principal.put("name", p.name());
    }
    if (p.email() != null) {
      principal.put("email", p.email());
    }
    if (p.tier() != null) {
      root.put("tier", p.tier());
    }
    if (p.homeClient() != null) {
      root.put("homeClient", p.homeClient());
    }
    p.clients().forEach(root.putArray("clients")::add);
    p.applications().forEach(root.putArray("applications")::add);
    p.roles().forEach(root.putArray("roles")::add);
    root.put("authTime", now.toString());
    root.put("createdAt", now.toString());
    root.put("lastSeenAt", now.toString());
    root.put("absoluteExpiresAt", abs.toString());
    return "fw_session=" + store.create(SessionStore.SESSION, SESSION_JSON.writeValueAsString(root), abs);
  }
}
