package io.logres.seroni.clientlifecycle;

import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PerClient;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.Ids;
import io.logres.seroni.database.Database;
import io.logres.seroni.longrun.Disposition;
import io.logres.seroni.longrun.LongRuns;
import io.logres.seroni.longrun.Run;
import io.logres.seroni.longrun.RunView;
import io.logres.seroni.longrun.State;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.metrics.Gauge;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.objectstore.ObjectStore;
import io.logres.seroni.objectstore.ObjectStoreCapabilities;
import io.logres.seroni.objectstore.ObjectStores;
import io.logres.seroni.objectstore.StoredObject;
import io.logres.seroni.protect.Protector;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Trace;
import io.logres.seroni.usecase.DispatchJob;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.UseCaseError;
import io.logres.seroni.usecase.UseCaseResult;
import io.logres.seroni.usecase.UseCases;
import java.net.URI;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.Collection;
import java.util.EnumMap;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The built client lifecycle (tenant-lifecycle contract): the registry of the clients the
 * application serves ({@code fw_clients}), filled from what the platform says about each client;
 * the gate that stops a request or a delivery for a client that is not ACTIVE; the hooks an
 * application registers for onboarding, suspension, return, export and purge; and the offboarding,
 * which exports the client's data, waits for the announced date with a durable timer, claims the
 * offboarding on the platform, purges as a long-running operation, records the proof ({@code
 * fw_client_purges}) and reports it to the platform.
 *
 * <p>Only an offboarding the platform announced leads to a purge: a client that is disabled,
 * deactivated or deleted is held, never erased.
 *
 * <p>Provided by {@link ClientLifecycleModule}. Register hooks in a module's {@code boot}, before
 * the application has started.
 */
public final class ClientRegistry {

  /** The named dispatch endpoint the announcements and the module's own timers are delivered to. */
  public static final String ENDPOINT_NAME = "client-lifecycle";

  /** The platform's announcement that a client's answer changed for this application: data {@code {"clientId"}}. */
  public static final String ANNOUNCEMENT_TYPE = "platform:lifecycle:client:changed";

  /** The loop that compares the registry with the platform's listing. */
  public static final String RECONCILE_LOOP_NAME = "client-lifecycle-reconcile";

  /** The loop that tries the first listing every 15 seconds until the registry is filled. */
  public static final String FILL_LOOP_NAME = "client-lifecycle-fill";

  /** The service lock of the reconcile, with {@link ClientLifecycleModule.Builder#locks()}. */
  public static final String RECONCILE_LOCK_NAME = "client-lifecycle-reconcile";

  /** The default path the export routes are served under. */
  public static final String DEFAULT_BASE_PATH = "/api";

  /** The id of the admin section. */
  public static final String SECTION_ID = "clients";

  /** The failure that holds a client the platform no longer knows and that was not offboarded. */
  public static final String FAILURE_GONE_WITHOUT_OFFBOARDING = Transitions.FAILURE_GONE_WITHOUT_OFFBOARDING;

  /** The failure of an answer that gives a known client code to another client: refused. */
  public static final String FAILURE_IDENTIFIER_REUSED = Transitions.FAILURE_IDENTIFIER_REUSED;

  /** The failure of an offboarding date nearer than the minimum wait: waits for an operator. */
  public static final String FAILURE_DATE_TOO_NEAR = Transitions.FAILURE_DATE_TOO_NEAR;

  /** The failure of a purge that is due before its offboarding export succeeded: waits for an operator. */
  public static final String FAILURE_EXPORT_NOT_DONE = Transitions.FAILURE_EXPORT_NOT_DONE;

  /** The failure of a purge whose claim the platform refused. */
  public static final String FAILURE_CLAIM_REFUSED = Transitions.FAILURE_CLAIM_REFUSED;

  /** How long after a key is destroyed no copy of it exists (the data-protection module's wait). */
  static final Duration KEY_ERASURE_WAIT = Protector.ERASURE_WAIT;

  static final Duration RETRY_LATER = Duration.ofMinutes(1);
  static final Duration ONBOARDING_DEFER = Duration.ofSeconds(30);
  static final Duration UNKNOWN_DEFER = Duration.ofMinutes(1);
  static final int MAX_STATIC_STEPS = 100_000;

  private static final Logger LOG = LoggerFactory.getLogger(ClientRegistry.class);

  /** The settings, read once at start-up. */
  record Settings(
      Duration reconcileEvery,
      Duration cacheTtl,
      Duration unknownRecheck,
      Duration suspendedDefer,
      int attempts,
      Duration purgeLead,
      Duration minWait,
      Duration backupRetention,
      Duration linkExpiry) {}

  /** What the module is built with. */
  record Parts(
      Database db,
      LongRuns runs,
      UseCases useCases,
      InstantSource clock,
      Ids ids,
      Events events,
      Metrics metrics,
      @Nullable ObjectStores stores,
      @Nullable Protector protector,
      @Nullable String exportStore,
      List<TransitionRuns.PurgePrefix> prefixes,
      boolean adopt,
      @Nullable List<ClientId> statics,
      @Nullable String exportPermission,
      String application,
      Settings settings) {}

  private record Cached(@Nullable Client client, Instant at) {}

  private record Platform(@Nullable PlatformSource source, String application, @Nullable URI target) {}

  private final Parts p;
  private final ReentrantLock lock = new ReentrantLock();
  private final ReentrantLock cacheLock = new ReentrantLock();
  private final Map<Hooks.Point, List<Hooks.Entry>> hooks = new EnumMap<>(Hooks.Point.class);
  private final Map<ClientId, Cached> cache = new HashMap<>();
  private final Map<ClientId, Instant> asked = new HashMap<>();
  private final AtomicBoolean filled = new AtomicBoolean();
  private final AtomicReference<@Nullable Instant> lastListed = new AtomicReference<>();
  private volatile Platform platform;
  private boolean sealed;

  private final LifecycleCases cases;
  private final TransitionRuns transitions;

  private final Counter transitionCount;
  private final Counter refused;
  private final Counter reconciled;
  private final Counter differences;
  private final Gauge clients;
  private final Gauge stuck;
  private final Gauge overdue;

  ClientRegistry(Parts parts) {
    this.p = parts;
    this.platform = new Platform(null, parts.application(), null);
    this.cases = new LifecycleCases(this);
    this.transitions = new TransitionRuns(this);
    Metrics m = parts.metrics();
    this.reconciled = m.counter("fw_client_lifecycle_reconcile_total", "Passes of the client-lifecycle reconcile, by outcome.", "outcome");
    this.transitionCount =
        m.counter("fw_client_lifecycle_transitions_total", "Client state transitions, by the state reached and outcome.", "to", "outcome");
    this.refused =
        m.counter(
            "fw_client_lifecycle_refused_total",
            "Requests and deliveries refused or held for a client that is not served, by edge and code.",
            "edge",
            "code");
    this.differences =
        m.counter(
            "fw_client_lifecycle_reconcile_differences_total",
            "Differences between the registry and the platform's listing that the reconcile applied.");
    this.clients = m.gauge("fw_client_lifecycle_clients", "Clients in the registry, by state.", "state");
    this.stuck = m.gauge("fw_client_lifecycle_stuck", "Clients whose transition waits for an operator, by state.", "state");
    this.overdue = m.gauge("fw_client_lifecycle_purge_overdue", "Clients whose purge_at has passed and that are not PURGED.");
    m.gauge(
        "fw_client_lifecycle_platform_age",
        "Seconds since the last successful listing of the platform's clients (0 before the first).",
        () -> {
          Instant last = lastListed.get();
          return last == null ? 0 : Duration.between(last, now()).toMillis() / 1000.0;
        });
  }

  // ---- the parts, for the package -------------------------------------------------------------

  Database database() {
    return p.db();
  }

  LongRuns runs() {
    return p.runs();
  }

  UseCases useCases() {
    return p.useCases();
  }

  Events events() {
    return p.events();
  }

  Ids ids() {
    return p.ids();
  }

  Settings settings() {
    return p.settings();
  }

  LifecycleCases cases() {
    return cases;
  }

  TransitionRuns transitions() {
    return transitions;
  }

  @Nullable Protector protector() {
    return p.protector();
  }

  @Nullable ObjectStores stores() {
    return p.stores();
  }

  List<TransitionRuns.PurgePrefix> prefixes() {
    return p.prefixes();
  }

  @Nullable String exportStoreName() {
    return p.exportStore();
  }

  @Nullable String exportPermission() {
    return p.exportPermission();
  }

  ObjectStore exportStore() {
    ObjectStores stores = p.stores();
    String name = p.exportStore();
    if (stores == null || name == null) {
      throw new IllegalStateException("clientlifecycle: the module has no export store (ClientLifecycleModule.builder().exportStore(...))");
    }
    return stores.get(name);
  }

  Instant now() {
    return p.clock().instant();
  }

  String application() {
    return platform.application();
  }

  EventType eventType(String what) {
    return new EventType(application(), "lifecycle", "client", what);
  }

  String managePermission() {
    return managePermission(new ApplicationCode(application()));
  }

  /** Sets the application's code from the App's name while the platform has not given one. */
  void nameApplication(String name) {
    Platform pl = platform;
    if (pl.source() == null) {
      platform = new Platform(null, name, null);
    }
  }

  boolean filled() {
    return filled.get();
  }

  @Nullable PlatformSource source() {
    return platform.source();
  }

  void markFilled() {
    filled.set(true);
  }

  // ---- public facts --------------------------------------------------------------------------

  /**
   * The permission that shows the admin section: {@code {application}:admin:clients:view}.
   *
   * @param application the application's code
   * @return the permission
   */
  public static String viewPermission(ApplicationCode application) {
    return application.value() + ":admin:clients:view";
  }

  /**
   * The permission an operator needs to act on a client from the admin section: {@code
   * {application}:admin:clients:manage}. The section is operators only.
   *
   * @param application the application's code
   * @return the permission
   */
  public static String managePermission(ApplicationCode application) {
    return application.value() + ":admin:clients:manage";
  }

  /**
   * The dispatch-code pattern of the module's own jobs: {@code {application}:client-lifecycle:*}.
   *
   * @param application the application's code
   * @return the pattern
   */
  public static String jobCodePattern(String application) {
    return application + ":client-lifecycle:*";
  }

  /**
   * The long-run kinds of the module: their deliveries run whatever the client's state.
   *
   * @return {@code client-lifecycle} and {@code client-export}
   */
  public static List<String> runKinds() {
    return List.of(TransitionRuns.TRANSITION_KIND.name(), TransitionRuns.EXPORT_KIND.name());
  }

  /**
   * The framework tables whose rows of the client the purge deletes.
   *
   * @return the table names
   */
  public static List<String> frameworkTables() {
    return TransitionRuns.FRAMEWORK_TABLES.stream().map(TransitionRuns.FrameworkTable::name).toList();
  }

  /**
   * The type of an event of the module: {@code {application}:lifecycle:client:{what}}.
   *
   * @param application the application's code
   * @param what one of {@link ClientEvent#NAMES}
   * @return the type
   */
  public static String eventType(String application, String what) {
    return ClientEvent.type(application, what);
  }

  /**
   * Whether the module names its clients in code ({@link ClientLifecycleModule.Builder#staticClients}).
   *
   * @return whether it does
   */
  public boolean isStatic() {
    return p.statics() != null;
  }

  // ---- the platform --------------------------------------------------------------------------

  /**
   * Gives the module the platform: {@code source} answers what the platform says, {@code
   * application} is the application's code on the platform, {@code target} the absolute address of
   * the named dispatch endpoint {@code client-lifecycle}, where the module's timers are delivered.
   * {@code ClientLifecycleReceiverModule} (seroni-logres) calls it; a test calls it with
   * {@link ClientLifecycleTestPlatform}.
   *
   * @param source what the platform says
   * @param application the application's code
   * @param target the endpoint's address
   * @throws IllegalStateException for a module that names its clients in code
   * @throws IllegalArgumentException for an application code that is not one
   */
  public void connectPlatform(PlatformSource source, String application, URI target) {
    if (isStatic()) {
      throw new IllegalStateException(
          "clientlifecycle: the clients are named in code (staticClients); the platform cannot be a second source");
    }
    new EventType(application, "lifecycle", "client", "changed"); // checks the code
    DispatchJob.builder(application + ":client-lifecycle:check", target).build(); // checks the target
    platform = new Platform(source, application, target);
  }

  // ---- the hooks -----------------------------------------------------------------------------

  private void register(Hooks.Point point, String name, Hooks.Runner runner) {
    if (!Hooks.NAME.matcher(name).matches()) {
      throw new IllegalArgumentException("clientlifecycle: " + point.label + " " + name + ": a hook's name must match [a-z][a-z0-9-]{0,62}");
    }
    lock.lock();
    try {
      if (sealed) {
        throw new IllegalStateException(
            "clientlifecycle: " + point.label + " " + name + ": hooks are registered in a module's boot, before the application starts");
      }
      List<Hooks.Entry> at = hooks.computeIfAbsent(point, k -> new ArrayList<>());
      for (Hooks.Entry other : at) {
        if (other.name().equals(name)) {
          throw new IllegalArgumentException("clientlifecycle: " + point.label + " " + name + ": two hooks with one name at one hook point");
        }
      }
      if (point == Hooks.Point.EXPORT && p.exportStore() == null) {
        throw new IllegalStateException(
            "clientlifecycle: " + point.label + " " + name + ": an export hook needs the store the export is written to (exportStore)");
      }
      at.add(new Hooks.Entry(name, point, runner));
    } finally {
      lock.unlock();
    }
  }

  /**
   * Registers a hook that runs while a client is ONBOARDING: the client is not ACTIVE until every
   * onboarding hook has finished. Hooks run in registration order.
   *
   * @param <C> the checkpoint's type
   * @param name the hook's name, {@code [a-z][a-z0-9-]{0,62}}
   * @param checkpoint the checkpoint's class, read from JSON between steps
   * @param hook the step function
   */
  public <C> void onOnboard(String name, Class<C> checkpoint, Hook<C> hook) {
    register(Hooks.Point.ONBOARD, name, Hooks.step(checkpoint, hook));
  }

  /**
   * Registers a hook that runs after a client is written SUSPENDED; the gate does not wait for it.
   *
   * @param <C> the checkpoint's type
   * @param name the hook's name
   * @param checkpoint the checkpoint's class
   * @param hook the step function
   */
  public <C> void onSuspend(String name, Class<C> checkpoint, Hook<C> hook) {
    register(Hooks.Point.SUSPEND, name, Hooks.step(checkpoint, hook));
  }

  /**
   * Registers a hook that runs after a client returns to ACTIVE; the gate does not wait for it.
   *
   * @param <C> the checkpoint's type
   * @param name the hook's name
   * @param checkpoint the checkpoint's class
   * @param hook the step function
   */
  public <C> void onResume(String name, Class<C> checkpoint, Hook<C> hook) {
    register(Hooks.Point.RESUME, name, Hooks.step(checkpoint, hook));
  }

  /**
   * Registers a hook that runs at the start of the purge, while the client's key still opens its
   * data. Hooks run in registration order.
   *
   * @param <C> the checkpoint's type
   * @param name the hook's name
   * @param checkpoint the checkpoint's class
   * @param hook the step function
   */
  public <C> void beforeErase(String name, Class<C> checkpoint, Hook<C> hook) {
    register(Hooks.Point.BEFORE_ERASE, name, Hooks.step(checkpoint, hook));
  }

  /**
   * Registers a hook that deletes the client's rows in the purge, after the key is destroyed, in
   * bounded batches. Purge hooks run in REVERSE registration order. Done's count is recorded in the
   * proof, with what the hook kept ({@link HookOutcome.Done#kept}) and what is left ({@link
   * HookOutcome.Done#remaining}).
   *
   * @param <C> the checkpoint's type
   * @param name the hook's name
   * @param checkpoint the checkpoint's class
   * @param hook the step function
   */
  public <C> void onPurge(String name, Class<C> checkpoint, Hook<C> hook) {
    register(Hooks.Point.PURGE, name, Hooks.step(checkpoint, hook));
  }

  /**
   * Registers a hook of the export: each step writes files with {@link ExportFiles#write} under
   * {@code clients/{client}/exports/{run}/{hook}/} in the export store.
   *
   * @param <C> the checkpoint's type
   * @param name the hook's name
   * @param checkpoint the checkpoint's class
   * @param hook the step function
   */
  public <C> void onExport(String name, Class<C> checkpoint, ExportHook<C> hook) {
    register(Hooks.Point.EXPORT, name, Hooks.export(checkpoint, hook));
  }

  List<Hooks.Entry> hooksAt(Hooks.Point point) {
    lock.lock();
    try {
      List<Hooks.Entry> out = new ArrayList<>(hooks.getOrDefault(point, List.of()));
      if (point == Hooks.Point.PURGE) {
        java.util.Collections.reverse(out);
      }
      return out;
    } finally {
      lock.unlock();
    }
  }

  boolean hasHooks(Hooks.Point point) {
    lock.lock();
    try {
      return !hooks.getOrDefault(point, List.of()).isEmpty();
    } finally {
      lock.unlock();
    }
  }

  void seal() {
    lock.lock();
    try {
      sealed = true;
    } finally {
      lock.unlock();
    }
  }

  // ---- the state and the gate ----------------------------------------------------------------

  /**
   * A client's row, through a cache per client that lives {@code client-lifecycle.cache-ttl}; empty
   * when the registry has no row for the client.
   *
   * @param client the client
   * @return the row
   * @throws SQLException on a database error
   */
  public Optional<Client> state(ClientId client) throws SQLException {
    Instant now = now();
    cacheLock.lock();
    Cached e;
    try {
      e = cache.get(client);
    } finally {
      cacheLock.unlock();
    }
    if (e != null && Duration.between(e.at(), now).compareTo(p.settings().cacheTtl()) < 0) {
      return Optional.ofNullable(e.client());
    }
    Optional<Client> row;
    try (Connection c = p.db().pooledDataSource().getConnection()) {
      row = ClientRows.read(c, client, false);
    }
    cacheLock.lock();
    try {
      cache.put(client, new Cached(row.orElse(null), now));
    } finally {
      cacheLock.unlock();
    }
    return row;
  }

  /** Reads a client's row past the cache. */
  Optional<Client> fresh(ClientId client) throws SQLException {
    try (Connection c = p.db().pooledDataSource().getConnection()) {
      return ClientRows.read(c, client, false);
    }
  }

  /** Drops a client's cached row: this replica changed it. */
  void forget(ClientId client) {
    cacheLock.lock();
    try {
      cache.remove(client);
    } finally {
      cacheLock.unlock();
    }
  }

  /**
   * The codes of the clients in state ACTIVE, in order of code: the one deliberate query that is
   * not scoped to a client.
   *
   * @return the codes
   * @throws SQLException on a database error
   */
  public List<ClientId> active() throws SQLException {
    try (Connection c = p.db().pooledDataSource().getConnection()) {
      return ClientRows.active(c);
    }
  }

  /**
   * Narrows a list the application found itself to the clients that are ACTIVE, keeping its order.
   *
   * @param candidates the clients
   * @return those that are ACTIVE
   * @throws SQLException on a database error
   */
  public List<ClientId> onlyActive(Collection<ClientId> candidates) throws SQLException {
    Set<ClientId> active = new HashSet<>(active());
    return candidates.stream().filter(active::contains).toList();
  }

  /**
   * Runs a task for every ACTIVE client: {@link #active} followed by {@link PerClient#each}. A
   * scheduled job or a loop that uses it leaves out every client that is not ACTIVE.
   *
   * @param <R> the task's result
   * @param base the Context each turn is made from
   * @param task the task
   * @return the outcome per client, in order of code
   * @throws SQLException when the registry cannot be read
   */
  public <R extends @Nullable Object> Map<ClientId, PerClient.Outcome<R>> each(Context base, PerClient.Task<R> task) throws SQLException {
    return PerClient.each(base, active(), task);
  }

  private static String stateName(Optional<Client> c) {
    return c.map(x -> x.state().name()).orElse("NONE");
  }

  /**
   * The gate of a request (contract section 8), placed right after its Context is resolved: {@code
   * app.get(AuthContextResolver.class).gateClients(registry::check)}. Returns when the client is
   * served, else throws the refusal. A Context for the platform client is not gated; a platform
   * operator passes for a held client.
   *
   * @param cx the request's Context
   * @param openToHeld whether the route is open to a held client ({@code RouteOptions.openToHeldClients()})
   * @throws ClientRefusal the refusal: 503 {@code CLIENT_NOT_READY}, 403 {@code CLIENT_SUSPENDED},
   *     {@code CLIENT_CLOSED} or {@code CLIENT_NOT_SERVED}
   * @throws SQLException when the registry cannot be read
   */
  public void check(Context cx, boolean openToHeld) throws SQLException {
    ClientId client = cx.client();
    if (client.equals(ClientId.PLATFORM)) {
      return;
    }
    Optional<Client> c = state(client);
    Trace.current().set(Attr.string("fw.client.state", stateName(c)));
    ClientRefusal refusal;
    if (c.isEmpty()) {
      refusal = recheck(cx, client).served() ? ClientRefusal.notReady() : ClientRefusal.notServed();
    } else {
      refusal = httpVerdict(c.get().state(), cx.isPlatformOperator(), openToHeld);
    }
    if (refusal != null) {
      refused.labels("http", refusal.code()).inc();
      throw refusal;
    }
  }

  /** The gate of a request for a client that has a row: null when it is served. */
  static @Nullable ClientRefusal httpVerdict(ClientState state, boolean operator, boolean openToHeld) {
    return switch (state) {
      case ACTIVE -> null;
      case ONBOARDING -> ClientRefusal.notReady();
      case SUSPENDED, OFFBOARDING -> operator || openToHeld ? null : ClientRefusal.suspended();
      case PURGING, PURGED -> ClientRefusal.closed();
    };
  }

  /** The gate of a delivery for a client that has a row, and the code it counts (empty when admitted). */
  record Verdict(Admission admission, String code) {}

  static Verdict dispatchVerdict(ClientState state, Duration suspendedDefer) {
    return switch (state) {
      case ACTIVE -> new Verdict(new Admission.Admit(), "");
      case ONBOARDING -> new Verdict(new Admission.Hold(ONBOARDING_DEFER), ClientRefusal.NOT_READY);
      case SUSPENDED, OFFBOARDING -> new Verdict(new Admission.Hold(suspendedDefer), ClientRefusal.SUSPENDED);
      case PURGING, PURGED -> new Verdict(new Admission.Drop(), ClientRefusal.CLOSED);
    };
  }

  /**
   * The gate of a dispatch delivery (contract section 8), placed by the receiver after the
   * signature check and before the handler. The module's own endpoint and its own long-run kinds
   * are not gated; nor is a delivery for the platform client.
   *
   * @param cx the delivery's Context
   * @return what to do with the delivery
   * @throws SQLException when the registry cannot be read
   */
  public Admission admit(Context cx) throws SQLException {
    ClientId client = cx.client();
    if (client.equals(ClientId.PLATFORM)) {
      return new Admission.Admit();
    }
    Optional<Client> c = state(client);
    Trace.current().set(Attr.string("fw.client.state", stateName(c)));
    Verdict v;
    if (c.isEmpty()) {
      Recheck r = recheck(cx, client);
      if (r.served()) {
        v = new Verdict(new Admission.Hold(ONBOARDING_DEFER), ClientRefusal.NOT_READY);
      } else if (r.asked()) {
        v = new Verdict(new Admission.Refuse("the application does not serve this client"), ClientRefusal.NOT_SERVED);
      } else {
        v = new Verdict(new Admission.Hold(UNKNOWN_DEFER), ClientRefusal.NOT_SERVED);
      }
    } else {
      v = dispatchVerdict(c.get().state(), p.settings().suspendedDefer());
    }
    if (!v.code().isEmpty()) {
      refused.labels("dispatch", v.code()).inc();
    }
    return v.admission();
  }

  private record Recheck(boolean served, boolean asked) {}

  /**
   * Asks the platform about a client that has no row, at most once per {@code
   * client-lifecycle.unknown-recheck} per client, in case its announcement was lost.
   */
  private Recheck recheck(Context cx, ClientId client) {
    PlatformSource source = platform.source();
    if (source == null) {
      return new Recheck(false, false);
    }
    Instant now = now();
    cacheLock.lock();
    try {
      Instant last = asked.get(client);
      if (last != null && Duration.between(last, now).compareTo(p.settings().unknownRecheck()) < 0) {
        return new Recheck(false, false);
      }
      asked.put(client, now);
    } finally {
      cacheLock.unlock();
    }
    // the platform reads one client by its platform id, which a client with no row does not have
    // here: the listing is read and the client found in it by its code
    List<PlatformState> list;
    try {
      list = source.list();
    } catch (Exception e) {
      LOG.atWarn()
          .addKeyValue("client", client.value())
          .addKeyValue("error_type", e.getClass().getName())
          .log("client lifecycle: the platform could not be asked about a client with no row");
      return new Recheck(false, false);
    }
    for (PlatformState a : list) {
      if (!a.client().equals(client)) {
        continue;
      }
      try {
        apply(cx, client, a, true, "recheck");
        Optional<Client> row = state(client);
        return new Recheck(row.isPresent() && (row.get().state() == ClientState.ONBOARDING || row.get().state() == ClientState.ACTIVE), true);
      } catch (Exception e) {
        LOG.atWarn()
            .addKeyValue("client", client.value())
            .addKeyValue("error_type", e.getClass().getName())
            .log("client lifecycle: a client found by the recheck could not be applied");
        return new Recheck(false, true);
      }
    }
    return new Recheck(false, true);
  }

  // ---- applying what the platform says -------------------------------------------------------

  /** The Context the module's own work runs in: the platform client, no principal. */
  static Context base() {
    return Context.of(ClientId.PLATFORM);
  }

  /** A use case of the module that failed: thrown so that a caller sees it as an error. */
  static final class Refused extends Exception {
    private static final long serialVersionUID = 1L;
    final transient UseCaseError error;

    Refused(UseCaseError error) {
      super(error.code() + ": " + error.message());
      this.error = error;
    }
  }

  /**
   * Applies one answer of the platform to a client's row with the use case apply-client-state, or,
   * when the answer changes no state, records what the platform said. True when the state changed.
   */
  boolean apply(Context base, ClientId client, PlatformState a, boolean found, String cause) throws Exception {
    Context cx = base.forClient(client);
    Trace.current().set(Attr.string("fw.client.transition", cause));
    Command cmd = Command.apply(client, a, found, p.adopt() && !filled.get(), false);
    UseCaseResult<ClientEvent> result = p.useCases().run(cases.apply, cx, cmd, LifecycleCases.CONFLICT_POLICY);
    if (result instanceof UseCaseResult.Failed<ClientEvent> f && f.error().code().equals("UNIQUE_VIOLATION")) {
      // another replica (or the fill and an announcement) wrote the client's first row at the same
      // time: the answer is applied again to the row it wrote
      result = p.useCases().run(cases.apply, cx, cmd, LifecycleCases.CONFLICT_POLICY);
    }
    switch (result) {
      case UseCaseResult.Failed<ClientEvent> f -> {
        transitionCount.labels("unknown", "failed").inc();
        throw new Refused(f.error());
      }
      case UseCaseResult.Committed<ClientEvent> c -> {
        forget(client);
        ClientEvent ev = c.event();
        changed(client, ev.from(), ev.state(), cause);
        if (ev.state() == ClientState.SUSPENDED && ev.from() == ClientState.ACTIVE && !found) {
          LOG.atError()
              .addKeyValue("client", client.value())
              .addKeyValue("failure_code", FAILURE_GONE_WITHOUT_OFFBOARDING)
              .log("client lifecycle: the platform no longer knows a client that was not offboarded; it is held until an operator decides");
        }
        return true;
      }
      case UseCaseResult.Unchanged<ClientEvent> u -> {
        forget(client);
        String reason = u.reason();
        if (FAILURE_IDENTIFIER_REUSED.equals(reason)) {
          LOG.atError()
              .addKeyValue("client", client.value())
              .addKeyValue("failure_code", FAILURE_IDENTIFIER_REUSED)
              .log("client lifecycle: the platform gives a known client code to another client; refused");
        } else if ("platform columns".equals(reason)) {
          recordPlatform(client, a, found);
        }
        return false;
      }
    }
  }

  /** Writes what the platform said on a row whose state it does not change. */
  private void recordPlatform(ClientId client, PlatformState a, boolean found) throws SQLException {
    for (int i = 0; i < 3; i++) {
      try (Connection conn = p.db().pooledDataSource().getConnection()) {
        Optional<Client> row = ClientRows.read(conn, client, false);
        if (row.isEmpty()) {
          return;
        }
        Draft c = Draft.of(row.get());
        Instant now = now();
        String before = c.platformStatus;
        c.takePlatform(a, found, now);
        if (!found
            && !PlatformState.GONE.equals(before)
            && c.state != ClientState.PURGED
            && c.state != ClientState.PURGING
            && c.state != ClientState.OFFBOARDING) {
          c.failureCode = FAILURE_GONE_WITHOUT_OFFBOARDING;
          c.failureAt = now;
          LOG.atError()
              .addKeyValue("client", client.value())
              .addKeyValue("failure_code", FAILURE_GONE_WITHOUT_OFFBOARDING)
              .log("client lifecycle: the platform no longer knows a client that was not offboarded; it is held until an operator decides");
        }
        c.updatedAt = now;
        if (ClientRows.rewrite(conn, c.build())) {
          forget(client);
          return;
        }
      }
    }
    throw new SQLException("clientlifecycle: the client's row kept changing while what the platform said was recorded");
  }

  /** Logs and counts a transition. */
  void changed(ClientId client, @Nullable ClientState from, ClientState to, String cause) {
    if (from == to) {
      return;
    }
    Trace.current().set(Attr.string("fw.client.state", to.name()));
    LOG.atInfo()
        .addKeyValue("client", client.value())
        .addKeyValue("from", from == null ? "" : from.name())
        .addKeyValue("to", to.name())
        .addKeyValue("cause", cause)
        .log("client state changed");
    transitionCount.labels(to.name(), "done").inc();
  }

  /**
   * Handles the platform's announcement that a client's answer changed (contract section 4.2): the
   * payload is a hint, so the module reads the platform's state for the client named and applies it.
   *
   * @param base the delivery's Context (the application's service principal, no client)
   * @param platformId the platform's id of the client
   * @return acknowledge, or deliver again later
   * @throws Exception on a database error
   */
  public Disposition announced(Context base, String platformId) throws Exception {
    PlatformSource source = platform.source();
    if (source == null) {
      throw new IllegalStateException("clientlifecycle: the module is not connected to the platform");
    }
    Optional<PlatformState> answer;
    try {
      answer = source.one(platformId);
    } catch (Exception e) {
      LOG.atWarn()
          .addKeyValue("platform_id", platformId)
          .addKeyValue("error_type", e.getClass().getName())
          .log("client lifecycle: the platform could not be asked about an announced client; deferred");
      return new Disposition.Retry(RETRY_LATER);
    }
    ClientId client;
    PlatformState a;
    if (answer.isPresent()) {
      a = answer.get();
      client = a.client();
    } else {
      String code = null;
      try (Connection c = p.db().pooledDataSource().getConnection();
          PreparedStatement ps = c.prepareStatement("SELECT client_id FROM fw_clients WHERE platform_id = ? ORDER BY client_id LIMIT 1")) {
        ps.setString(1, platformId);
        try (ResultSet rs = ps.executeQuery()) {
          if (rs.next()) {
            code = rs.getString(1);
          }
        }
      }
      if (code == null) {
        return new Disposition.Ack(); // a client this application never had
      }
      client = new ClientId(code);
      a = PlatformState.gone(platformId, client);
    }
    try {
      apply(base, client, a, answer.isPresent(), "announcement");
    } catch (Refused e) {
      LOG.atWarn()
          .addKeyValue("client", client.value())
          .addKeyValue("error_code", e.error.code())
          .log("client lifecycle: an announced change was refused");
      return new Disposition.Retry(RETRY_LATER);
    }
    return new Disposition.Ack();
  }

  /**
   * Handles one of the module's own jobs on its endpoint: the purge timer, the clean-up of a
   * cancelled offboarding's export, and the report of a purge.
   *
   * @param cx the delivery's Context: the job's client and the application's service principal
   * @param job the job
   * @return acknowledge, or deliver again later
   * @throws Exception on a database error
   */
  public Disposition deliver(Context cx, LifecycleJob job) throws Exception {
    switch (job.kind()) {
      case LifecycleJob.PURGE -> {
        PurgeStart s = startPurge(cx, cx.client(), job.offboardingId(), "timer", null);
        return s == PurgeStart.BUSY || s == PurgeStart.UNAVAILABLE ? new Disposition.Retry(RETRY_LATER) : new Disposition.Ack();
      }
      case LifecycleJob.CLEANUP -> {
        try {
          cleanup(cx.client());
        } catch (Exception e) {
          LOG.atWarn()
              .addKeyValue("client", cx.client().value())
              .addKeyValue("error_type", e.getClass().getName())
              .log("client lifecycle: the export of a cancelled offboarding could not be deleted yet");
          return new Disposition.Retry(RETRY_LATER);
        }
        return new Disposition.Ack();
      }
      case LifecycleJob.REPORT -> {
        String proof = job.proofId();
        if (proof == null) {
          return new Disposition.Ack();
        }
        try {
          report(proof);
        } catch (Exception e) {
          LOG.atWarn()
              .addKeyValue("client", cx.client().value())
              .addKeyValue("error_type", e.getClass().getName())
              .log("client lifecycle: the report of a purge did not reach the platform; it is repeated");
          return new Disposition.Retry(RETRY_LATER);
        }
        return new Disposition.Ack();
      }
      default -> {
        LOG.atWarn().addKeyValue("kind", job.kind()).log("client lifecycle: a job of an unknown kind; acknowledged");
        return new Disposition.Ack();
      }
    }
  }

  /** What an attempt to start a purge came to. */
  enum PurgeStart {
    /** Started, or nothing to do now. */
    DONE,
    /** A transition's run is under way: try again later. */
    BUSY,
    /** The platform could not be reached: try again later. */
    UNAVAILABLE
  }

  /**
   * Starts the purge of an offboarding (contract section 9.4): from the timer, the reconcile's repair
   * or an operator. It decides from the row as it finds it; when the purge may start it claims the
   * offboarding on the platform first, and only an accepted claim writes PURGING.
   */
  PurgeStart startPurge(Context base, ClientId client, @Nullable String offboardingId, String cause, @Nullable String forcedBy)
      throws Exception {
    Optional<Client> found;
    try (Connection conn = p.db().pooledDataSource().getConnection()) {
      found = ClientRows.read(conn, client, false);
    }
    if (found.isEmpty()) {
      return PurgeStart.DONE;
    }
    Client row = found.get();
    if (row.state() != ClientState.OFFBOARDING || (offboardingId != null && !offboardingId.equals(row.offboardingId()))) {
      return PurgeStart.DONE;
    }
    if (row.runId() != null) {
      return PurgeStart.BUSY;
    }
    Instant now = now();
    Instant purgeAt = row.purgeAt();
    if (forcedBy == null && purgeAt != null && purgeAt.isAfter(now)) {
      return PurgeStart.DONE;
    }
    if (cases().waitsForConfirmation(row)) {
      // an operator of the application confirms the date
      if (!FAILURE_DATE_TOO_NEAR.equals(row.failureCode())) {
        Draft c = Draft.of(row);
        c.failureCode = FAILURE_DATE_TOO_NEAR;
        c.failureAt = now;
        c.updatedAt = now;
        try (Connection conn = p.db().pooledDataSource().getConnection()) {
          ClientRows.rewrite(conn, c.build());
        }
        forget(client);
        LOG.atError()
            .addKeyValue("client", client.value())
            .addKeyValue("failure_code", FAILURE_DATE_TOO_NEAR)
            .log("client lifecycle: the purge is due and nobody has confirmed its near date; it waits for an operator");
      }
      return PurgeStart.DONE;
    }
    if (row.exportedAt() == null && row.purgeForcedBy() == null) {
      if (!FAILURE_EXPORT_NOT_DONE.equals(row.failureCode())) {
        Draft c = Draft.of(row);
        c.failureCode = FAILURE_EXPORT_NOT_DONE;
        c.failureAt = now;
        c.updatedAt = now;
        try (Connection conn = p.db().pooledDataSource().getConnection()) {
          ClientRows.rewrite(conn, c.build());
        }
        forget(client);
        LOG.atError()
            .addKeyValue("client", client.value())
            .addKeyValue("failure_code", FAILURE_EXPORT_NOT_DONE)
            .log("client lifecycle: the purge is due and the offboarding export has not succeeded; it waits for an operator");
      }
      return PurgeStart.DONE;
    }
    PlatformSource source = platform.source();
    String offboarding = row.offboardingId();
    if (source == null || offboarding == null) {
      throw new IllegalStateException("clientlifecycle: the module is not connected to the platform");
    }
    ClaimAnswer answer;
    try {
      answer = source.claim(offboarding);
    } catch (Exception e) {
      LOG.atWarn()
          .addKeyValue("client", client.value())
          .addKeyValue("error_type", e.getClass().getName())
          .log("client lifecycle: the platform could not be reached to claim an offboarding; the purge is tried again");
      return PurgeStart.UNAVAILABLE;
    }
    if (answer != ClaimAnswer.ACCEPTED) {
      LOG.atWarn()
          .addKeyValue("client", client.value())
          .addKeyValue("answer", answer.name())
          .addKeyValue("failure_code", FAILURE_CLAIM_REFUSED)
          .log("client lifecycle: the platform refused the claim of an offboarding; the purge does not start");
      Draft c = Draft.of(row);
      c.failureCode = FAILURE_CLAIM_REFUSED;
      c.failureAt = now;
      c.updatedAt = now;
      try (Connection conn = p.db().pooledDataSource().getConnection()) {
        ClientRows.rewrite(conn, c.build());
      }
      forget(client);
      if (!row.platformId().isEmpty()) {
        Optional<PlatformState> a;
        try {
          a = source.one(row.platformId());
        } catch (Exception e) {
          return PurgeStart.DONE;
        }
        apply(base, client, a.orElse(PlatformState.gone(row.platformId(), client)), a.isPresent(), "claim");
      }
      return PurgeStart.DONE;
    }
    UseCaseResult<ClientEvent> result =
        p.useCases().run(cases.startPurge, base.forClient(client), Command.startPurge(client, offboarding, forcedBy), LifecycleCases.CONFLICT_POLICY);
    forget(client);
    switch (result) {
      case UseCaseResult.Committed<ClientEvent> c -> changed(client, ClientState.OFFBOARDING, ClientState.PURGING, cause);
      case UseCaseResult.Unchanged<ClientEvent> u -> {}
      case UseCaseResult.Failed<ClientEvent> f -> {
        if (f.error().code().equals(LifecycleCases.BUSY)) {
          return PurgeStart.BUSY;
        }
        throw new Refused(f.error());
      }
    }
    return PurgeStart.DONE;
  }

  /** Deletes the exports of a client whose offboarding was cancelled. */
  private void cleanup(ClientId client) throws Exception {
    String store = p.exportStore();
    if (store == null) {
      return;
    }
    Optional<Client> c = state(client);
    if (c.isPresent() && c.get().state() == ClientState.OFFBOARDING) {
      return; // offboarding again: its export is wanted
    }
    String after = null;
    TransitionRuns.PurgePrefix prefix = new TransitionRuns.PurgePrefix(store, Exports::prefix);
    while (true) {
      TransitionRuns.Paged page = transitions.deletePrefixPage(prefix, client, after);
      if (page.next() == null) {
        return;
      }
      after = page.next();
    }
  }

  /** Tells the platform a purge is complete, and records when the platform recorded it. */
  private void report(String proofId) throws Exception {
    PurgeRecord proof;
    try (Connection c = p.db().pooledDataSource().getConnection();
        PreparedStatement ps = c.prepareStatement("SELECT " + TransitionRuns.PROOF_COLUMNS + " FROM fw_client_purges WHERE id = ?")) {
      ps.setString(1, proofId);
      try (ResultSet rs = ps.executeQuery()) {
        if (!rs.next()) {
          return;
        }
        proof = TransitionRuns.scanProof(rs);
      }
    }
    if (proof.reportedAt() != null) {
      return;
    }
    PlatformSource source = platform.source();
    if (source == null) {
      throw new IllegalStateException("clientlifecycle: the module is not connected to the platform");
    }
    Instant at =
        source.report(proof.offboardingId(), new Proof(proof.purgeStartedAt(), proof.keyDestroyedAt(), proof.purgedAt(), proof.noCopyAfter()));
    try (Connection c = p.db().pooledDataSource().getConnection();
        PreparedStatement ps = c.prepareStatement("UPDATE fw_client_purges SET reported_at = ? WHERE id = ? AND reported_at IS NULL")) {
      ClientRows.instant(ps, 1, at);
      ps.setString(2, proofId);
      ps.executeUpdate();
    }
    LOG.atInfo().addKeyValue("client", proof.client()).addKeyValue("proof", proof.id()).log("client lifecycle: the purge was reported to the platform");
  }

  // ---- the module's jobs ---------------------------------------------------------------------

  private DispatchJob.Builder job(String kind, LifecycleJob payload) {
    Platform pl = platform;
    URI target = pl.target();
    if (target == null) {
      throw new IllegalStateException(
          "clientlifecycle: nothing delivers the module's jobs: add ClientLifecycleReceiverModule (seroni-logres) to the application");
    }
    return DispatchJob.builder(pl.application() + ":client-lifecycle:" + kind, target)
        .payload(LifecycleJson.MAPPER.writeValueAsString(payload), "application/json");
  }

  /** The durable timer of an offboarding's purge; the offboarding's id alone keys it. */
  DispatchJob purgeTimer(Client c, String suffix) {
    String offboarding = java.util.Objects.requireNonNull(c.offboardingId());
    Instant at = java.util.Objects.requireNonNull(c.purgeAt());
    return job(LifecycleJob.PURGE, new LifecycleJob(LifecycleJob.PURGE, offboarding, null))
        .idempotencyKey("client-lifecycle:purge:" + offboarding + suffix)
        .scheduledFor(at)
        .externalId(offboarding)
        .build();
  }

  Optional<DispatchJob> cleanupJob() {
    if (p.exportStore() == null) {
      return Optional.empty();
    }
    return Optional.of(job(LifecycleJob.CLEANUP, new LifecycleJob(LifecycleJob.CLEANUP, null, null)).build());
  }

  DispatchJob reportJob(Client c, String proof) {
    return job(LifecycleJob.REPORT, new LifecycleJob(LifecycleJob.REPORT, c.offboardingId(), proof))
        .idempotencyKey("client-lifecycle:report:" + proof)
        .build();
  }

  // ---- the reconcile -------------------------------------------------------------------------

  /**
   * Compares the registry with the platform's listing and applies every difference with the use case
   * an announcement would run; then repairs what a lost message would leave stuck: a transition
   * whose run ended without finishing, a purge whose instant has passed, a report the platform has
   * not acknowledged (contract section 4.3). The loop {@value #RECONCILE_LOOP_NAME} runs it; an
   * operator runs it from the admin section.
   *
   * @return what the pass did
   * @throws Exception when the platform could not be reached, or something could not be applied (the
   *     next pass tries again)
   */
  public Reconciled reconcile() throws Exception {
    if (isStatic()) {
      return Reconciled.NONE;
    }
    PlatformSource source = platform.source();
    if (source == null) {
      throw new IllegalStateException("clientlifecycle: the module is not connected to the platform (ClientLifecycleReceiverModule)");
    }
    // Read stored rows before listing the platform so a client inserted concurrently while list()
    // is in flight is not in rows and cannot be mistaken for gone.
    List<Client> rows;
    try {
      rows = readAll();
    } catch (SQLException e) {
      reconciled.labels("failed").inc();
      throw e;
    }
    List<PlatformState> list;
    try {
      list = source.list();
    } catch (Exception e) {
      reconciled.labels("unavailable").inc();
      throw e;
    }
    Map<ClientId, Client> byCode = new HashMap<>();
    rows.forEach(c -> byCode.put(c.code(), c));
    Set<ClientId> seen = new HashSet<>();
    List<Exception> failed = new ArrayList<>();
    int diffs = 0;
    for (PlatformState a : list) {
      seen.add(a.client());
      Client row = byCode.get(a.client());
      if (row != null
          && row.platformId().equals(a.platformId())
          && !Transitions.newer(a.revision(), row.platformRevision(), row.platformStatus())) {
        continue;
      }
      try {
        boolean changed = apply(base(), a.client(), a, true, "reconcile");
        if (changed || row == null) {
          diffs++;
          differences.inc();
        }
      } catch (Exception e) {
        failed.add(e);
      }
    }
    for (Client c : rows) {
      if (seen.contains(c.code()) || PlatformState.GONE.equals(c.platformStatus()) || c.platformId().isEmpty()) {
        continue;
      }
      // Confirm absence with a direct lookup before marking a client gone: a listing may omit
      // a client transiently (pagination or concurrent changes).
      Optional<PlatformState> confirmed;
      try {
        confirmed = source.one(c.platformId());
      } catch (Exception e) {
        failed.add(e);
        continue;
      }
      if (confirmed.isPresent()) {
        PlatformState a = confirmed.get();
        if (c.platformId().equals(a.platformId()) && a.revision() <= c.platformRevision()) {
          continue;
        }
        try {
          boolean changed = apply(base(), a.client(), a, true, "reconcile");
          if (changed) {
            diffs++;
            differences.inc();
          }
        } catch (Exception e) {
          failed.add(e);
        }
        continue;
      }
      try {
        apply(base(), c.code(), PlatformState.gone(c.platformId(), c.code()), false, "reconcile");
        diffs++;
        differences.inc();
      } catch (Exception e) {
        failed.add(e);
      }
    }
    lastListed.set(now());
    filled.set(true);
    int[] repaired = new int[3];
    try {
      repair(repaired, failed);
    } catch (Exception e) {
      failed.add(e);
    }
    try {
      measure();
    } catch (Exception e) {
      failed.add(e);
    }
    Reconciled out = new Reconciled(list.size(), diffs, repaired[0], repaired[1], repaired[2]);
    if (!failed.isEmpty()) {
      reconciled.labels("partial").inc();
      Exception first = failed.get(0);
      LOG.atWarn()
          .addKeyValue("failures", failed.size())
          .addKeyValue("error_type", first.getClass().getName())
          .log("client lifecycle: the reconcile could not apply everything; the next pass tries again");
      for (int i = 1; i < failed.size(); i++) {
        first.addSuppressed(failed.get(i));
      }
      throw first;
    }
    reconciled.labels("done").inc();
    return out;
  }

  List<Client> readAll() throws SQLException {
    try (Connection c = p.db().pooledDataSource().getConnection()) {
      return ClientRows.readAll(c);
    }
  }

  /** Finds what a lost message left stuck: failures [0], purges [1], reports [2]. */
  private void repair(int[] out, List<Exception> failed) throws SQLException {
    Instant now = now();
    for (Client c : readAll()) {
      Context cx = base().forClient(c.code());
      String runId = c.runId();
      if (runId != null) {
        try {
          Optional<Run> run = p.runs().read(cx, runId);
          String code;
          if (run.isEmpty()) {
            code = "RUN_LOST";
          } else {
            code =
                switch (run.get().state()) {
                  case FAILED -> java.util.Objects.requireNonNullElse(run.get().errorCode(), "RUN_FAILED");
                  case CANCELLED -> "RUN_CANCELLED";
                  case SUCCEEDED -> "RUN_ENDED_UNFINISHED";
                  default -> null;
                };
          }
          if (code == null) {
            continue;
          }
          UseCaseResult<ClientEvent> result = p.useCases().run(cases.recordFailure, cx, Command.recordFailure(c.code(), runId, code), LifecycleCases.CONFLICT_POLICY);
          forget(c.code());
          switch (result) {
            case UseCaseResult.Committed<ClientEvent> committed -> {
              out[0]++;
              LOG.atWarn()
                  .addKeyValue("client", c.code().value())
                  .addKeyValue("transition", c.runTransition())
                  .addKeyValue("failure_code", code)
                  .addKeyValue("failures", c.failures() + 1)
                  .log("client lifecycle: a transition failed");
            }
            case UseCaseResult.Unchanged<ClientEvent> u -> {}
            case UseCaseResult.Failed<ClientEvent> f -> failed.add(new Refused(f.error()));
          }
        } catch (Exception e) {
          failed.add(e);
        }
        continue;
      }
      Instant purgeAt = c.purgeAt();
      if (c.state() == ClientState.OFFBOARDING && purgeAt != null && !purgeAt.isAfter(now)) {
        try {
          PurgeStart s = startPurge(base(), c.code(), c.offboardingId(), "reconcile", null);
          if (s == PurgeStart.DONE) {
            Optional<Client> row = state(c.code());
            if (row.isPresent() && row.get().state() == ClientState.PURGING) {
              out[1]++;
            }
          } else if (s == PurgeStart.UNAVAILABLE) {
            failed.add(new IllegalStateException("the platform could not be reached to claim an offboarding"));
          }
        } catch (Exception e) {
          failed.add(e);
        }
      }
    }
    List<String> unreported = new ArrayList<>();
    try (Connection c = p.db().pooledDataSource().getConnection();
        PreparedStatement ps = c.prepareStatement("SELECT id FROM fw_client_purges WHERE reported_at IS NULL ORDER BY id LIMIT 100");
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        unreported.add(rs.getString(1));
      }
    }
    for (String id : unreported) {
      try {
        report(id);
        out[2]++;
      } catch (Exception e) {
        failed.add(e);
      }
    }
  }

  /** Sets the gauges: clients per state, those stuck, those overdue. */
  void measure() throws SQLException {
    Instant now = now();
    Map<ClientState, Integer> per = new EnumMap<>(ClientState.class);
    Map<ClientState, Integer> stuckPer = new EnumMap<>(ClientState.class);
    int late = 0;
    for (Client c : readAll()) {
      per.merge(c.state(), 1, Integer::sum);
      String code = c.failureCode();
      if (c.runId() == null
          && code != null
          && (c.failures() >= p.settings().attempts()
              || code.equals(FAILURE_DATE_TOO_NEAR)
              || code.equals(FAILURE_EXPORT_NOT_DONE)
              || code.equals(FAILURE_CLAIM_REFUSED)
              || code.equals(FAILURE_GONE_WITHOUT_OFFBOARDING))) {
        stuckPer.merge(c.state(), 1, Integer::sum);
      }
      if (overdueAt(c, now)) {
        late++;
      }
    }
    for (ClientState s : ClientState.values()) {
      clients.labels(s.name()).set(per.getOrDefault(s, 0));
      stuck.labels(s.name()).set(stuckPer.getOrDefault(s, 0));
    }
    overdue.set(late);
    if (late > 0) {
      LOG.atError().addKeyValue("overdue", late).log("client lifecycle: client purges are overdue");
    }
  }

  /** Whether a client's purge is late: it should have started, or finished. */
  static boolean overdueAt(Client c, Instant now) {
    return switch (c.state()) {
      case OFFBOARDING -> c.purgeAt() != null && !c.purgeAt().isAfter(now);
      case PURGING -> c.offboardDate() != null && !c.offboardDate().isAfter(now);
      case ONBOARDING, ACTIVE, SUSPENDED, PURGED -> false;
    };
  }

  /** The informational health check: down when the last listing is old, or a purge is overdue. */
  void freshness() throws SQLException {
    if (isStatic()) {
      return;
    }
    Instant last = lastListed.get();
    if (last != null && Duration.between(last, now()).compareTo(p.settings().reconcileEvery().multipliedBy(3)) > 0) {
      throw new IllegalStateException("the platform's listing of clients is older than three reconcile intervals");
    }
    int late;
    try (Connection c = p.db().pooledDataSource().getConnection();
        PreparedStatement ps =
            c.prepareStatement(
                "SELECT count(*) FROM fw_clients WHERE (state = 'OFFBOARDING' AND purge_at <= ?) OR (state = 'PURGING' AND offboard_date <= ?)")) {
      ClientRows.instant(ps, 1, now());
      ClientRows.instant(ps, 2, now());
      try (ResultSet rs = ps.executeQuery()) {
        rs.next();
        late = rs.getInt(1);
      }
    }
    if (late > 0) {
      throw new IllegalStateException(late + " client purges are overdue");
    }
  }

  int countRows() throws SQLException {
    try (Connection c = p.db().pooledDataSource().getConnection();
        PreparedStatement ps = c.prepareStatement("SELECT count(*) FROM fw_clients");
        ResultSet rs = ps.executeQuery()) {
      rs.next();
      return rs.getInt(1);
    }
  }

  // ---- clients named in code -----------------------------------------------------------------

  /**
   * Writes and onboards the clients named in code, at start-up (contract section 4.5): each is an
   * ACTIVE answer applied by the use case an announcement runs; its onboarding hooks run in process,
   * a step per transaction. A client already onboarded is left as it is.
   */
  void startStatic() throws Exception {
    seal();
    List<ClientId> statics = p.statics();
    if (statics == null) {
      return;
    }
    for (ClientId client : statics) {
      try {
        onboardStatic(client);
      } catch (Exception e) {
        throw new IllegalStateException("clientlifecycle: onboard the client " + client.value() + " named in code: " + e.getMessage(), e);
      }
    }
    filled.set(true);
    measure();
  }

  private void onboardStatic(ClientId client) throws Exception {
    Context cx = base().forClient(client);
    Instant now = now();
    PlatformState answer = new PlatformState("", client, PlatformState.ACTIVE, true, now, null, 1);
    UseCaseResult<ClientEvent> applied = p.useCases().run(cases.apply, cx, Command.apply(client, answer, true, false, true), LifecycleCases.CONFLICT_POLICY);
    if (applied instanceof UseCaseResult.Failed<ClientEvent> f) {
      throw new Refused(f.error());
    }
    Optional<Client> row;
    try (Connection c = p.db().pooledDataSource().getConnection()) {
      row = ClientRows.read(c, client, false);
    }
    if (row.isEmpty() || row.get().onboardedAt() != null) {
      return;
    }
    for (Hooks.Entry h : hooksAt(Hooks.Point.ONBOARD)) {
      runInProcess(cx, h);
    }
    UseCaseResult<ClientEvent> finished =
        p.useCases().run(cases.finish, cx, Command.finish(client, null, Transitions.ONBOARD, null, List.of(), true), LifecycleCases.CONFLICT_POLICY);
    forget(client);
    switch (finished) {
      case UseCaseResult.Committed<ClientEvent> c -> changed(client, ClientState.ONBOARDING, c.event().state(), "static");
      case UseCaseResult.Unchanged<ClientEvent> u -> {}
      case UseCaseResult.Failed<ClientEvent> f -> throw new Refused(f.error());
    }
  }

  /** Runs one hook to its end, each step in a transaction of its own. */
  private void runInProcess(Context cx, Hooks.Entry h) throws Exception {
    tools.jackson.databind.JsonNode checkpoint = null;
    for (int number = 1; number <= MAX_STATIC_STEPS; number++) {
      try (Connection conn = p.db().pooledDataSource().getConnection()) {
        Client row = ClientRows.read(conn, cx.client(), false).orElseThrow();
        conn.setAutoCommit(false);
        Hooks.Output out;
        try {
          out = h.call(cx, new Hooks.Input(row, io.logres.seroni.usecase.Tx.of(conn), checkpoint, "static", number, null));
        } catch (Exception e) {
          conn.rollback();
          throw e;
        }
        if (out.kind() == Hooks.Kind.FAIL) {
          conn.rollback();
          throw new IllegalStateException("the hook " + h.name() + " failed: " + out.code());
        }
        conn.commit();
        if (out.kind() == Hooks.Kind.DONE) {
          return;
        }
        checkpoint = out.checkpoint();
      }
    }
    throw new IllegalStateException("the hook " + h.name() + " did not finish");
  }

  // ---- proofs and exports --------------------------------------------------------------------

  /**
   * The proofs of a client's purges, newest first.
   *
   * @param client the client
   * @return the proofs
   * @throws SQLException on a database error
   */
  public List<PurgeRecord> proofs(ClientId client) throws SQLException {
    List<PurgeRecord> out = new ArrayList<>();
    try (Connection c = p.db().pooledDataSource().getConnection();
        PreparedStatement ps =
            c.prepareStatement("SELECT " + TransitionRuns.PROOF_COLUMNS + " FROM fw_client_purges WHERE client_id = ? ORDER BY id DESC")) {
      ps.setString(1, client.value());
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          out.add(TransitionRuns.scanProof(rs));
        }
      }
    }
    return out;
  }

  /**
   * The latest export of the client of {@code cx}; empty when there is none.
   *
   * @param cx the Context, for the client
   * @return the export
   * @throws SQLException on a database error
   */
  public Optional<ExportView> latestExport(Context cx) throws SQLException {
    Optional<Client> c = state(cx.client());
    String runId = c.map(Client::latestExportRunId).orElse(null);
    if (runId == null) {
      return Optional.empty();
    }
    Optional<Run> run = p.runs().read(cx, runId);
    if (run.isEmpty()) {
      return Optional.empty();
    }
    RunView view = viewOf(run.get());
    if (run.get().state() != State.SUCCEEDED) {
      return Optional.of(new ExportView(view, List.of()));
    }
    Optional<Manifest> m = manifest(cx.client(), run.get().id());
    return m.map(manifest -> new ExportView(view, manifest.files()));
  }

  private static RunView viewOf(Run run) {
    String code = run.errorCode();
    return new RunView(
        run.id(),
        run.kind(),
        run.state(),
        run.createdAt(),
        run.startedAt(),
        run.updatedAt(),
        run.finishedAt(),
        false,
        false,
        run.steps(),
        null,
        null,
        new RunView.RunProgress(run.done(), run.total(), null),
        null,
        null,
        code == null ? null : new RunView.RunError(code, java.util.Objects.requireNonNullElse(run.errorMessage(), "")),
        null);
  }

  /** The manifest of an export; empty when its files are gone. */
  Optional<Manifest> manifest(ClientId client, String run) {
    Optional<byte[]> bytes = exportStore().get(Exports.manifestKey(client, run));
    return bytes.map(b -> LifecycleJson.MAPPER.readValue(b, Manifest.class));
  }

  /**
   * One file of the latest export of the client of {@code cx}: a 302 to a signed URL, or the bytes
   * through this process for a store that cannot sign. The key comes from the stored manifest, never
   * from the request: hook and name only choose among the manifest's files.
   */
  io.logres.seroni.http.Response file(Context cx, String hook, String name) throws SQLException {
    Optional<Client> c = state(cx.client());
    String runId = c.map(Client::latestExportRunId).orElse(null);
    if (runId == null) {
      throw new io.logres.seroni.http.HttpException(404, "NOT_FOUND", "There is no export.");
    }
    Manifest m =
        manifest(cx.client(), runId)
            .orElseThrow(() -> new io.logres.seroni.http.HttpException(404, "NOT_FOUND", "The export's files are gone."));
    ExportFile f =
        m.files().stream()
            .filter(x -> x.hook().equals(hook) && x.name().equals(name))
            .filter(x -> x.key().startsWith(Exports.prefix(cx.client()) + runId + "/"))
            .findFirst()
            .orElseThrow(() -> new io.logres.seroni.http.HttpException(404, "NOT_FOUND", "The export has no such file."));
    ObjectStore store = exportStore();
    try {
      var signed =
          ObjectStoreCapabilities.readUrl(
              store,
              f.key(),
              io.logres.seroni.objectstore.ReadUrlOptions.defaults().withExpiry(p.settings().linkExpiry()).withDownloadName(f.name()));
      return io.logres.seroni.http.Response.redirect(signed.url())
          .header("Cache-Control", "private, no-store")
          .header("Referrer-Policy", "no-referrer");
    } catch (io.logres.seroni.objectstore.ObjectStoreUnsupportedException e) {
      // a store that cannot sign: the bytes through this process
      StoredObject obj =
          store.read(f.key()).orElseThrow(() -> new io.logres.seroni.http.HttpException(404, "NOT_FOUND", "The export's files are gone."));
      return io.logres.seroni.http.Response.bytes(200, obj.contentType(), obj.content())
          .header("Cache-Control", "private, no-store")
          .header("Referrer-Policy", "no-referrer")
          .header("Content-Disposition", "attachment; filename=\"" + f.name() + "\"")
          .header("X-Content-Type-Options", "nosniff");
    }
  }

  // ---- the operators' acts -------------------------------------------------------------------

  private static String operatorName(Context cx) {
    return cx.findPrincipal().map(PrincipalId::value).orElse("operator");
  }

  /**
   * Starts a client's failed transition again (an operator's act: {@code cx} is a platform operator
   * holding {@link #managePermission(ApplicationCode)}).
   *
   * @param cx the operator's Context
   * @param client the client
   * @return the use case's result
   */
  public UseCaseResult<ClientEvent> retryTransition(Context cx, ClientId client) {
    UseCaseResult<ClientEvent> out = p.useCases().run(cases.restart, cx.forClient(client), Command.operator(client, operatorName(cx)), LifecycleCases.CONFLICT_POLICY);
    forget(client);
    return out;
  }

  /**
   * Confirms an offboarding date nearer than {@code client-lifecycle.min-wait} (failure {@code
   * DATE_TOO_NEAR}): the purge then starts {@code client-lifecycle.purge-lead} before the date, or at
   * once when that has passed. An operator's act.
   *
   * @param cx the operator's Context
   * @param client the client
   * @return the use case's result
   */
  public UseCaseResult<ClientEvent> confirmPurgeDate(Context cx, ClientId client) {
    UseCaseResult<ClientEvent> out = p.useCases().run(cases.confirmDate, cx.forClient(client), Command.operator(client, operatorName(cx)), LifecycleCases.CONFLICT_POLICY);
    forget(client);
    return out;
  }

  /**
   * Lets the purge of an offboarding whose export has not succeeded start without it (failure {@code
   * EXPORT_NOT_DONE}), and starts it when its instant has passed. An operator's act; the proof names
   * the operator.
   *
   * @param cx the operator's Context
   * @param client the client
   * @return the use case's result
   * @throws Exception when the purge could not be started for a reason other than a run under way or
   *     the platform being unreachable (the timer or the reconcile starts it then)
   */
  public UseCaseResult<ClientEvent> purgeWithoutExport(Context cx, ClientId client) throws Exception {
    UseCaseResult<ClientEvent> out = p.useCases().run(cases.forcePurge, cx.forClient(client), Command.operator(client, operatorName(cx)), LifecycleCases.CONFLICT_POLICY);
    forget(client);
    if (out instanceof UseCaseResult.Committed<ClientEvent> c) {
      startPurge(base(), client, c.event().offboardingId(), "operator", null);
    }
    return out;
  }

  /**
   * Starts an export of everything the application holds of the client of {@code cx} (a holder of
   * the export permission, or a platform operator for the client). The run's id is the event's
   * {@link ClientEvent#exportRunId()}.
   *
   * @param cx the Context, for the client
   * @return the use case's result
   */
  public UseCaseResult<ClientEvent> startExport(Context cx) {
    UseCaseResult<ClientEvent> out = p.useCases().run(cases.startExport, cx, Command.operator(cx.client(), operatorName(cx)), LifecycleCases.CONFLICT_POLICY);
    forget(cx.client());
    return out;
  }

  // ---- prefixes ------------------------------------------------------------------------------

  /** Checks a purge prefix made for client {@code c}: null when it is good, else the problem. */
  static @Nullable String checkPrefix(String prefix, ClientId c) {
    try {
      ObjectStoreCapabilities.checkPrefix(prefix);
    } catch (IllegalArgumentException e) {
      return "the prefix \"" + prefix + "\" is not a valid prefix of keys";
    }
    if (prefix.isEmpty()) {
      return "the prefix \"\" is not a valid prefix of keys";
    }
    if (!prefix.endsWith("/")) {
      return "the prefix \"" + prefix + "\" must end with '/' (clients/c1 is also a prefix of clients/c10/...)";
    }
    if (!Pattern.compile("(^|/)" + Pattern.quote(c.value()) + "/").matcher(prefix).find()) {
      return "the prefix \"" + prefix + "\" must contain the client's code as a whole segment (/" + c.value() + "/)";
    }
    return null;
  }
}
