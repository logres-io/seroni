package io.logres.seroni.clientlifecycle;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.longrun.Delivery;
import io.logres.seroni.longrun.Disposition;
import io.logres.seroni.longrun.LongRuns;
import java.net.URI;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.locks.ReentrantLock;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;

/**
 * Stands in for the platform in an application's tests of its client lifecycle: it holds what the
 * platform would say about each client (served, suspended, disabled, offboarding, deleted),
 * announces every change to the module as the platform does, answers the claim and the report of an
 * offboarding, and delivers the dispatch jobs of the module's timers and of its long runs from the
 * outbox, the way the platform delivers them to the named dispatch endpoints. Test support: in
 * production the platform does all of this. The Go build's {@code clientlifecycletest}.
 *
 * <pre>{@code
 * ClientLifecycleTestPlatform p = ClientLifecycleTestPlatform.of(registry, runs, dataSource, clock, "orders");
 * p.serve(acme);   // the platform enables the application for the client
 * p.run();         // the announcement, the onboarding run's steps
 * p.offboard(acme, clock.instant().plus(Duration.ofDays(60)));
 * }</pre>
 */
public final class ClientLifecycleTestPlatform {

  /** The principal the deliveries run as: the stand-in for the application's service account. */
  public static final String SERVICE_PRINCIPAL = "svc_clientlifecycletest";

  private static final int MAX_DELIVERIES = 10_000;

  /** What every call answers while {@link #unreachable} is on. */
  public static final class UnreachableException extends Exception {
    private static final long serialVersionUID = 1L;

    UnreachableException() {
      super("ClientLifecycleTestPlatform: the platform cannot be reached");
    }
  }

  /**
   * A report of a completed purge as the stand-in received it.
   *
   * @param client the client
   * @param offboardingId the offboarding
   * @param proof what the module reported
   * @param reportedAt when the stand-in recorded it
   */
  public record Report(ClientId client, String offboardingId, Proof proof, Instant reportedAt) {}

  private static final class Offboarding {
    final String id;
    final Instant announced;
    final Instant date;
    @Nullable Instant claimedAt;
    @Nullable Instant reportedAt;
    boolean cancelled;

    Offboarding(String id, Instant announced, Instant date) {
      this.id = id;
      this.announced = announced;
      this.date = date;
    }
  }

  private static final class Held {
    String platformId;
    String status = PlatformState.ACTIVE;
    boolean enabled;
    Instant entitledAt;
    long revision;
    boolean gone;
    @Nullable Offboarding offboarding;

    Held(String platformId, Instant entitledAt) {
      this.platformId = platformId;
      this.entitledAt = entitledAt;
    }

    PlatformState state(ClientId code) {
      Offboarding o = offboarding;
      PlatformOffboarding po = o == null ? null : new PlatformOffboarding(o.id, o.announced, o.date, o.claimedAt);
      return new PlatformState(platformId, code, status, enabled, entitledAt, po, revision);
    }
  }

  private record Job(String id, String target, String clientCode, String payload, @Nullable Instant scheduledFor) {}

  private final ClientRegistry registry;
  private final LongRuns runs;
  private final DataSource dataSource;
  private final InstantSource clock;
  private final ReentrantLock lock = new ReentrantLock();
  private final Map<ClientId, Held> clients = new HashMap<>();
  private final Map<String, ClientId> byId = new HashMap<>();
  private final Map<String, Offboarding> offboardings = new HashMap<>();
  private final List<String> announce = new ArrayList<>();
  private final List<String> claims = new ArrayList<>();
  private final List<Report> reports = new ArrayList<>();
  private final Set<String> done = new HashSet<>();
  private final Map<String, Instant> notBefore = new HashMap<>();
  private long revision;
  private int seq;
  private boolean unreachable;

  private ClientLifecycleTestPlatform(ClientRegistry registry, LongRuns runs, DataSource dataSource, InstantSource clock) {
    this.registry = registry;
    this.runs = runs;
    this.dataSource = dataSource;
    this.clock = clock;
  }

  /**
   * The address the stand-in connects the module's endpoint at.
   *
   * @param application the application's code
   * @return {@code https://{application}.test/fc/dispatch/client-lifecycle}
   */
  public static URI target(String application) {
    return URI.create("https://" + application + ".test/fc/dispatch/" + ClientRegistry.ENDPOINT_NAME);
  }

  /**
   * Makes a stand-in for one application and connects the registry to it. The long runs must be
   * delivered to an endpoint ending in {@code /dispatch/long-runs} ({@code runs.deliverTo}). Call it
   * from a test module's {@code boot}, as the receiving module connects the platform, so that the
   * module's loops find it connected when they first run.
   *
   * @param registry the module
   * @param runs the long-run module
   * @param dataSource the database the outbox is in
   * @param clock the application's clock
   * @param application the application's code
   * @return the stand-in
   */
  public static ClientLifecycleTestPlatform of(
      ClientRegistry registry, LongRuns runs, DataSource dataSource, InstantSource clock, String application) {
    ClientLifecycleTestPlatform p = new ClientLifecycleTestPlatform(registry, runs, dataSource, clock);
    registry.connectPlatform(p.new Source(), application, target(application));
    return p;
  }

  /**
   * Makes every call to the stand-in fail (true) or answer again (false).
   *
   * @param on whether it is unreachable
   */
  public void unreachable(boolean on) {
    lock.lock();
    try {
      unreachable = on;
    } finally {
      lock.unlock();
    }
  }

  private interface Change {
    void apply(Held c);
  }

  private String change(ClientId code, Change f) {
    lock.lock();
    try {
      Held c = clients.get(code);
      if (c == null || c.gone) {
        seq++;
        String id = String.format("clt_%013d", seq);
        c = new Held(id, clock.instant());
        clients.put(code, c);
        byId.put(id, code);
      }
      f.apply(c);
      revision++;
      c.revision = revision;
      announce.add(c.platformId);
      return c.platformId;
    } finally {
      lock.unlock();
    }
  }

  /**
   * Makes the client ACTIVE with the application enabled. A client that was deleted is made again,
   * with a new platform id.
   *
   * @param code the client
   * @return its platform id
   */
  public String serve(ClientId code) {
    return change(
        code,
        c -> {
          c.status = PlatformState.ACTIVE;
          c.enabled = true;
        });
  }

  /**
   * Sets the client's status SUSPENDED.
   *
   * @param code the client
   * @return its platform id
   */
  public String suspend(ClientId code) {
    return change(code, c -> c.status = PlatformState.SUSPENDED);
  }

  /**
   * Sets the client's status INACTIVE.
   *
   * @param code the client
   * @return its platform id
   */
  public String deactivate(ClientId code) {
    return change(code, c -> c.status = PlatformState.INACTIVE);
  }

  /**
   * Disables the application for the client.
   *
   * @param code the client
   * @return its platform id
   */
  public String disable(ClientId code) {
    return change(code, c -> c.enabled = false);
  }

  /**
   * Deletes the client: it is no longer listed and the one-client read answers that it is unknown.
   *
   * @param code the client
   */
  public void delete(ClientId code) {
    lock.lock();
    try {
      Held c = clients.get(code);
      if (c == null || c.gone) {
        return;
      }
      c.gone = true;
      revision++;
      announce.add(c.platformId);
    } finally {
      lock.unlock();
    }
  }

  /**
   * Undoes {@link #delete}: the platform knows the client again, under its id and at the revision it had. So it is when the
   * application's service account could not reach the client for a while.
   *
   * @param code the client
   */
  public void restore(ClientId code) {
    lock.lock();
    try {
      Held c = clients.get(code);
      if (c == null || !c.gone) {
        return;
      }
      c.gone = false;
      announce.add(c.platformId);
    } finally {
      lock.unlock();
    }
  }

  /**
   * Announces the client's offboarding with the date given. The platform's minimum notice is not
   * enforced: a test chooses its dates.
   *
   * @param code the client
   * @param date the offboarding date
   * @return the offboarding's id ({@code cof_...})
   */
  public String offboard(ClientId code, Instant date) {
    String[] id = new String[1];
    change(
        code,
        c -> {
          seq++;
          id[0] = String.format("cof_%013d", seq);
          Offboarding o = new Offboarding(id[0], clock.instant(), date);
          offboardings.put(id[0], o);
          c.offboarding = o;
        });
    return id[0];
  }

  /**
   * Cancels the client's open offboarding, if it has not been claimed.
   *
   * @param code the client
   * @return whether it was cancelled
   */
  public boolean cancelOffboarding(ClientId code) {
    lock.lock();
    try {
      Held c = clients.get(code);
      if (c == null || c.offboarding == null || c.offboarding.claimedAt != null) {
        return false;
      }
    } finally {
      lock.unlock();
    }
    change(
        code,
        c -> {
          Offboarding o = c.offboarding;
          if (o != null) {
            o.cancelled = true;
          }
          c.offboarding = null;
        });
    return true;
  }

  /** Forgets the queued announcements, as if the platform had lost them. */
  public void dropAnnouncements() {
    lock.lock();
    try {
      announce.clear();
    } finally {
      lock.unlock();
    }
  }

  /**
   * The offboarding ids the module claimed, in order.
   *
   * @return the ids
   */
  public List<String> claims() {
    lock.lock();
    try {
      return List.copyOf(claims);
    } finally {
      lock.unlock();
    }
  }

  /**
   * The reports of completed purges the module made, in order.
   *
   * @return the reports
   */
  public List<Report> reports() {
    lock.lock();
    try {
      return List.copyOf(reports);
    } finally {
      lock.unlock();
    }
  }

  private static Context service(ClientId client) {
    return Context.ofService(client, new PrincipalId(SERVICE_PRINCIPAL));
  }

  /**
   * Delivers the queued announcements to the module, in order. A delivery the module defers stays
   * queued.
   *
   * @return how many it delivered
   * @throws Exception when a delivery failed
   */
  public int announce() throws Exception {
    int n = 0;
    while (true) {
      String id;
      lock.lock();
      try {
        if (announce.isEmpty()) {
          return n;
        }
        id = announce.get(0);
      } finally {
        lock.unlock();
      }
      Disposition out = registry.announced(service(ClientId.PLATFORM), id);
      if (out instanceof Disposition.Retry) {
        return n;
      }
      lock.lock();
      try {
        announce.remove(0);
      } finally {
        lock.unlock();
      }
      n++;
    }
  }

  /**
   * Delivers the queued announcements, then every dispatch job of the module and of the long runs
   * that is due by the clock, in the order written, and the jobs those write, until none is due.
   *
   * @return how many deliveries it made
   * @throws Exception when a delivery failed
   */
  public int run() throws Exception {
    int n = announce();
    while (n < MAX_DELIVERIES) {
      Job job = due();
      if (job == null) {
        return n;
      }
      Disposition out = deliver(job);
      if (out instanceof Disposition.Retry retry) {
        notBefore.put(job.id(), clock.instant().plus(retry.in()));
      } else {
        done.add(job.id());
      }
      n++;
    }
    throw new IllegalStateException("ClientLifecycleTestPlatform: the deliveries did not come to rest");
  }

  private Disposition deliver(Job job) throws Exception {
    ClientId client;
    try {
      client = new ClientId(job.clientCode());
    } catch (IllegalArgumentException e) {
      throw new IllegalStateException("ClientLifecycleTestPlatform: outbox row " + job.id() + " names no client", e);
    }
    Context cx = service(client);
    if (job.target().endsWith("/dispatch/" + LongRuns.ENDPOINT_NAME)) {
      return runs.deliver(cx, Delivery.fromJson(job.payload()));
    }
    LifecycleJob j = LifecycleJson.MAPPER.readValue(job.payload(), LifecycleJob.class);
    return registry.deliver(cx, j);
  }

  private @Nullable Job due() throws SQLException {
    Instant now = clock.instant();
    for (Job j : jobs()) {
      if (done.contains(j.id())) {
        continue;
      }
      Instant at = j.scheduledFor();
      if (at != null && at.isAfter(now)) {
        continue;
      }
      Instant held = notBefore.get(j.id());
      if (held != null && held.isAfter(now)) {
        continue;
      }
      return j;
    }
    return null;
  }

  private List<Job> jobs() throws SQLException {
    List<Job> out = new ArrayList<>();
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement("SELECT id, payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id");
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        JsonNode item = LifecycleJson.MAPPER.readTree(rs.getString(2));
        String target = item.path("targetUrl").asString("");
        if (!target.endsWith("/dispatch/" + LongRuns.ENDPOINT_NAME) && !target.endsWith("/dispatch/" + ClientRegistry.ENDPOINT_NAME)) {
          continue;
        }
        String scheduled = item.path("scheduledFor").asString("");
        out.add(
            new Job(
                rs.getString(1),
                target,
                item.path("clientCode").asString(""),
                item.path("payload").asString(""),
                scheduled.isEmpty() ? null : Instant.parse(scheduled)));
      }
    }
    return out;
  }

  /** The stand-in as the module's source. */
  private final class Source implements PlatformSource {

    @Override
    public List<PlatformState> list() throws UnreachableException {
      lock.lock();
      try {
        if (unreachable) {
          throw new UnreachableException();
        }
        List<PlatformState> out = new ArrayList<>();
        clients.forEach((code, c) -> {
          if (!c.gone) {
            out.add(c.state(code));
          }
        });
        out.sort(Comparator.comparing(PlatformState::platformId));
        return out;
      } finally {
        lock.unlock();
      }
    }

    @Override
    public Optional<PlatformState> one(String platformId) throws UnreachableException {
      lock.lock();
      try {
        if (unreachable) {
          throw new UnreachableException();
        }
        ClientId code = byId.get(platformId);
        Held c = code == null ? null : clients.get(code);
        if (code == null || c == null || c.gone || !c.platformId.equals(platformId)) {
          return Optional.empty();
        }
        return Optional.of(c.state(code));
      } finally {
        lock.unlock();
      }
    }

    @Override
    public ClaimAnswer claim(String id) throws UnreachableException {
      lock.lock();
      try {
        if (unreachable) {
          throw new UnreachableException();
        }
        Offboarding o = offboardings.get(id);
        if (o == null) {
          return ClaimAnswer.UNKNOWN;
        }
        if (o.cancelled) {
          return ClaimAnswer.CANCELLED;
        }
        if (o.claimedAt == null) {
          o.claimedAt = clock.instant();
          claims.add(id);
          for (Held c : clients.values()) {
            if (c.offboarding == o) {
              revision++;
              c.revision = revision;
            }
          }
        }
        return ClaimAnswer.ACCEPTED;
      } finally {
        lock.unlock();
      }
    }

    @Override
    public Instant report(String id, Proof proof) throws Exception {
      lock.lock();
      try {
        if (unreachable) {
          throw new UnreachableException();
        }
        Offboarding o = offboardings.get(id);
        if (o == null) {
          throw new IllegalStateException("404 OFFBOARDING_NOT_FOUND");
        }
        if (o.claimedAt == null) {
          throw new IllegalStateException("409 OFFBOARDING_NOT_CLAIMED");
        }
        Instant reported = o.reportedAt;
        if (reported != null) {
          return reported;
        }
        Instant now = clock.instant();
        o.reportedAt = now;
        for (Map.Entry<ClientId, Held> e : clients.entrySet()) {
          Held c = e.getValue();
          if (c.offboarding == o) {
            // the entitlement is removed: the client is no longer listed for the application
            c.gone = true;
            c.offboarding = null;
            revision++;
            reports.add(new Report(e.getKey(), id, proof, now));
            announce.add(c.platformId);
          }
        }
        return now;
      } finally {
        lock.unlock();
      }
    }
  }
}
