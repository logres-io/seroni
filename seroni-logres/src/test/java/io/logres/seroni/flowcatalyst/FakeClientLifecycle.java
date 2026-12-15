package io.logres.seroni.flowcatalyst;

import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.function.Supplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * The platform's half of the client lifecycle on a {@link FakePlatform} (tenant-lifecycle contract
 * section 18a): the client states, the claim and the report, held in memory. The Go build's {@code
 * fakeplatform.Lifecycle}. Published in the test-jar of {@code seroni-logres}.
 */
public final class FakeClientLifecycle {

  /**
   * One client's state as the platform answers it.
   *
   * @param clientId the platform's client id ({@code clt_...})
   * @param identifier the client's code
   * @param status {@code ACTIVE}, {@code SUSPENDED} or {@code INACTIVE}
   * @param enabled whether the application is enabled for the client
   * @param entitledAt since when
   * @param offboarding the announced offboarding, or null
   * @param revision the state's revision
   */
  public record ClientState(
      String clientId, String identifier, String status, boolean enabled, Instant entitledAt, @Nullable Offboarding offboarding, long revision) {

    /**
     * A copy with another status and revision.
     *
     * @param value the status
     * @param rev the revision
     * @return the copy
     */
    public ClientState withStatus(String value, long rev) {
      return new ClientState(clientId, identifier, value, enabled, entitledAt, offboarding, rev);
    }

    /**
     * A copy with an offboarding and another revision.
     *
     * @param value the offboarding
     * @param rev the revision
     * @return the copy
     */
    public ClientState withOffboarding(Offboarding value, long rev) {
      return new ClientState(clientId, identifier, status, enabled, entitledAt, value, rev);
    }
  }

  /**
   * An announced offboarding.
   *
   * @param id its id ({@code cof_...})
   * @param announcedAt when it was announced
   * @param offboardDate the date the client leaves
   * @param claimedAt when the application claimed it, or null
   */
  public record Offboarding(String id, Instant announcedAt, Instant offboardDate, @Nullable Instant claimedAt) {}

  /**
   * A report of a completed purge.
   *
   * @param offboardingId the offboarding
   * @param purgeStartedAt when the purge started
   * @param keyDestroyedAt when the data key was destroyed, or null
   * @param purgedAt when it completed
   * @param noCopyAfter when no copy is left
   */
  public record Report(String offboardingId, Instant purgeStartedAt, @Nullable Instant keyDestroyedAt, Instant purgedAt, Instant noCopyAfter) {}

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final Pattern LIST = Pattern.compile("^/api/applications/([^/]+)/client-states$");
  private static final Pattern ONE = Pattern.compile("^/api/applications/([^/]+)/client-states/([^/]+)$");
  private static final Pattern CLAIM = Pattern.compile("^/api/applications/([^/]+)/client-offboardings/([^/]+)/claim$");
  private static final Pattern REPORT = Pattern.compile("^/api/applications/([^/]+)/client-offboardings/([^/]+)/report$");

  private final String app;
  private final Supplier<Instant> now;
  private final Map<String, ClientState> states = new TreeMap<>();
  private final Set<String> cancelled = new HashSet<>();
  private final List<String> claims = new ArrayList<>();
  private final List<Report> reports = new ArrayList<>();

  private FakeClientLifecycle(String app, Supplier<Instant> now) {
    this.app = app;
    this.now = now;
  }

  /**
   * Serves the client lifecycle's routes on a fake platform.
   *
   * @param platform the fake platform
   * @param app the application's code
   * @param now the platform's clock
   * @return the lifecycle, to set states on
   */
  public static FakeClientLifecycle on(FakePlatform platform, String app, Supplier<Instant> now) {
    FakeClientLifecycle l = new FakeClientLifecycle(app, now);
    platform.routeMatching("GET", "/api/applications/[^/]+/client-[a-z]+(/[^/]+)*", r -> l.serve(r.method(), r.path(), r.body()));
    platform.routeMatching("POST", "/api/applications/[^/]+/client-[a-z]+(/[^/]+)*", r -> l.serve(r.method(), r.path(), r.body()));
    return l;
  }

  /**
   * The answer to one request.
   *
   * @param method the method
   * @param path the path
   * @param body the body
   * @return the reply, {@code 404} for a path it does not serve
   */
  public synchronized FakePlatform.Reply serve(String method, String path, String body) {
    if (method.equals("GET")) {
      if (match(LIST, path) != null) {
        return reply(200, Map.of("items", List.copyOf(states.values()).stream().map(FakeClientLifecycle::wire).toList()));
      }
      String id = match(ONE, path);
      if (id != null) {
        ClientState s = states.get(id);
        return s == null ? reply(404, error("CLIENT_STATE_NOT_FOUND", "No such client state.")) : reply(200, wire(s));
      }
    } else if (method.equals("POST")) {
      String id = match(CLAIM, path);
      if (id != null) {
        return claim(id);
      }
      id = match(REPORT, path);
      if (id != null) {
        return report(id, body);
      }
    }
    return new FakePlatform.Reply(404, "{}");
  }

  private @Nullable String match(Pattern p, String path) {
    Matcher m = p.matcher(path);
    if (!m.matches() || !m.group(1).equals(app)) {
      return null;
    }
    return m.group(m.groupCount());
  }

  /**
   * Sets a client's state.
   *
   * @param s the state
   */
  public synchronized void set(ClientState s) {
    states.put(s.clientId(), s);
  }

  /**
   * Removes a client: the platform deleted it.
   *
   * @param clientId the platform's id
   */
  public synchronized void remove(String clientId) {
    states.remove(clientId);
  }

  /**
   * Cancels an offboarding: a claim of it answers {@code CANCELLED}.
   *
   * @param offboardingId the offboarding
   */
  public synchronized void cancel(String offboardingId) {
    cancelled.add(offboardingId);
  }

  /**
   * The offboardings claimed, in order.
   *
   * @return the ids
   */
  public synchronized List<String> claims() {
    return List.copyOf(claims);
  }

  /**
   * The reports received, in order.
   *
   * @return the reports
   */
  public synchronized List<Report> reports() {
    return List.copyOf(reports);
  }

  private static Map<String, Object> wire(ClientState s) {
    Map<String, Object> m = new LinkedHashMap<>();
    m.put("clientId", s.clientId());
    m.put("identifier", s.identifier());
    m.put("status", s.status());
    m.put("enabled", s.enabled());
    m.put("entitledAt", s.entitledAt().toString());
    Offboarding o = s.offboarding();
    if (o != null) {
      Map<String, Object> w = new LinkedHashMap<>();
      w.put("id", o.id());
      w.put("announcedAt", o.announcedAt().toString());
      w.put("offboardDate", o.offboardDate().toString());
      if (o.claimedAt() != null) {
        w.put("claimedAt", o.claimedAt().toString());
      }
      m.put("offboarding", w);
    }
    m.put("revision", s.revision());
    return m;
  }

  private static Map<String, String> error(String code, String message) {
    return Map.of("error", code, "message", message);
  }

  private static FakePlatform.Reply reply(int status, Object body) {
    return new FakePlatform.Reply(status, JSON.writeValueAsString(body));
  }

  private @Nullable ClientState holding(String offboardingId) {
    for (ClientState s : states.values()) {
      Offboarding o = s.offboarding();
      if (o != null && o.id().equals(offboardingId)) {
        return s;
      }
    }
    return null;
  }

  private FakePlatform.Reply claim(String id) {
    if (cancelled.contains(id)) {
      return reply(200, Map.of("result", "CANCELLED"));
    }
    ClientState s = holding(id);
    Offboarding o = s == null ? null : s.offboarding();
    if (s == null || o == null) {
      return reply(200, Map.of("result", "UNKNOWN"));
    }
    Instant claimed = o.claimedAt();
    if (claimed == null) {
      claimed = now.get();
      states.put(
          s.clientId(),
          new ClientState(
              s.clientId(),
              s.identifier(),
              s.status(),
              s.enabled(),
              s.entitledAt(),
              new Offboarding(o.id(), o.announcedAt(), o.offboardDate(), claimed),
              s.revision() + 1));
      claims.add(id);
    }
    return reply(200, Map.of("result", "ACCEPTED", "claimedAt", claimed.toString()));
  }

  private FakePlatform.Reply report(String id, String body) {
    ClientState s = holding(id);
    Offboarding o = s == null ? null : s.offboarding();
    if (s == null || o == null) {
      return reply(404, error("OFFBOARDING_NOT_FOUND", "No such offboarding."));
    }
    if (o.claimedAt() == null) {
      return reply(409, error("OFFBOARDING_NOT_CLAIMED", "The offboarding is not claimed."));
    }
    Instant started;
    Instant purged;
    Instant noCopy;
    Instant key;
    try {
      JsonNode r = JSON.readTree(body);
      started = Instant.parse(r.path("purgeStartedAt").asString());
      purged = Instant.parse(r.path("purgedAt").asString());
      noCopy = Instant.parse(r.path("noCopyAfter").asString());
      key = r.has("keyDestroyedAt") ? Instant.parse(r.path("keyDestroyedAt").asString()) : null;
    } catch (RuntimeException e) {
      return reply(400, error("REPORT_INSTANT_REQUIRED", "An instant is missing."));
    }
    reports.add(new Report(id, started, key, purged, noCopy));
    states.remove(s.clientId());
    return reply(200, Map.of("reportedAt", now.get().toString()));
  }

  /**
   * The platform's announcement that a client's state changed, as a dispatch job's batch item for
   * {@link ReceiverTesting.Delivery#ofJob}.
   *
   * @param jobId the job's id
   * @param clientId the platform's client id
   * @return the batch item's text
   */
  public static String announcementJob(String jobId, String clientId) {
    Map<String, Object> item = new LinkedHashMap<>();
    item.put("id", jobId);
    item.put("code", "platform:lifecycle:client:changed");
    item.put("source", "platform:lifecycle");
    item.put("subject", "platform.client." + clientId);
    item.put("messageGroup", "platform:client-lifecycle:" + clientId);
    item.put("payload", JSON.writeValueAsString(Map.of("clientId", clientId)));
    item.put("payloadContentType", "application/json");
    return JSON.writeValueAsString(item);
  }
}
