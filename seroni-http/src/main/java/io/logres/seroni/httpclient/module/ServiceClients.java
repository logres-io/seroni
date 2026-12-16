package io.logres.seroni.httpclient.module;

import io.logres.seroni.config.Config;
import io.logres.seroni.config.InstanceConfig;
import io.logres.seroni.config.Setting;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Criticality;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.Health;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.core.Unavailability;
import io.logres.seroni.httpclient.Circuit;
import io.logres.seroni.httpclient.CircuitBreakerPolicy;
import io.logres.seroni.httpclient.CircuitObserver;
import io.logres.seroni.httpclient.ClientObserver;
import io.logres.seroni.httpclient.HttpClientException;
import io.logres.seroni.httpclient.HttpClients;
import io.logres.seroni.httpclient.ServiceClient;
import io.logres.seroni.httpclient.ServiceOptions;
import io.logres.seroni.metrics.Metrics;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.locks.ReentrantLock;
import org.jspecify.annotations.Nullable;

/**
 * The registry of named service clients built in code.
 *
 * <pre>{@code
 * ServiceClients clients = ServiceClients.build(boot);
 * clients.register(ServiceOptions.builder("billing", boot.config().get(BILLING_URL)).build());
 * ServiceClient billing = clients.get("billing", ctx);
 * }</pre>
 */
public final class ServiceClients {

  /** The module id. */
  public static final String ID = "http-client";

  /**
   * {@code http-client.event-loops}: the engine's Vert.x event loops, 1 to 64. A single setting of
   * the engine every named client shares, so configuration (config-and-code contract, section 3.9).
   */
  public static final Setting<Integer> EVENT_LOOPS =
      Setting.integer("http-client.event-loops")
          .withDefault(2)
          .describedAs("Vert.x event loops of the HTTP client engine, 1 to 64.");

  /** {@code http-client.max-connections-per-host}: pooled connections per host, 1 to 1000. */
  public static final Setting<Integer> MAX_CONNECTIONS_PER_HOST =
      Setting.integer("http-client.max-connections-per-host")
          .withDefault(50)
          .describedAs("Pooled connections per host of the HTTP client engine, 1 to 1000.");

  /** The header the context's correlation id travels in. */
  public static final String CORRELATION_HEADER = "X-Correlation-Id";

  private final HttpClients engine;
  private final ClientMetrics metrics;
  private final ReentrantLock lock = new ReentrantLock();
  private final Map<String, ServiceClient> clients = new LinkedHashMap<>();
  private final Map<String, ClientMetrics.Scoped> observers = new HashMap<>();
  private final @Nullable Health health;
  /** The breaker of each client that has one, by name; read by that client's health check. */
  private final Map<String, Circuit> circuits = new HashMap<>();
  /** Names whose health check exists: Health has no removal, so a check is added once per name. */
  private final Set<String> checked = new HashSet<>();

  ServiceClients(HttpClients engine, ClientMetrics metrics, @Nullable Health health) {
    this.engine = engine;
    this.metrics = metrics;
    this.health = health;
  }

  /**
   * Gives a client that has a breaker its metric series (at 0) and its informational health check
   * {@code http-client:<name>}: UP while closed, DOWN with the reason {@code circuit open} or
   * {@code circuit half-open} otherwise. Never critical (resilience contract, section 1.7).
   */
  private void watch(String name, ServiceClient client) {
    Circuit circuit = client.circuit();
    if (!circuit.enabled()) {
      return;
    }
    lock.lock();
    try {
      circuits.put(name, circuit);
      metrics.track(name);
      Health h = health;
      if (h != null && checked.add(name)) {
        h.add("http-client:" + name, () -> check(name), Criticality.INFORMATIONAL);
      }
    } finally {
      lock.unlock();
    }
  }

  /** The health check body: the current client's breaker; a removed client reports up. */
  private void check(String name) throws CircuitException {
    Circuit circuit;
    lock.lock();
    try {
      circuit = circuits.get(name);
    } finally {
      lock.unlock();
    }
    if (circuit == null) {
      return;
    }
    switch (circuit.state()) {
      case OPEN -> throw new CircuitException("circuit open");
      case HALF_OPEN -> throw new CircuitException("circuit half-open");
      case CLOSED -> {
        // up
      }
    }
  }

  /** Why a client's health check is down; its message is the reason. */
  private static final class CircuitException extends Exception {
    private static final long serialVersionUID = 1L;

    CircuitException(String message) {
      super(message);
    }
  }

  /** The engine's validated settings. */
  record Engine(int eventLoops, int maxConnectionsPerHost) {}

  /** Reads and range-checks the engine settings; every problem fails start-up. */
  static Engine engine(Config config) {
    int loops = config.get(EVENT_LOOPS);
    int connections = config.get(MAX_CONNECTIONS_PER_HOST);
    InstanceConfig section = config.section("http-client");
    List<Problem> problems = new ArrayList<>();
    if (loops < 1 || loops > 64) {
      problems.add(
          new Problem(
              ID,
              EVENT_LOOPS.key(),
              section.sourceOf("event-loops"),
              "must be 1 to 64, was " + loops,
              null));
    }
    if (connections < 1 || connections > 1000) {
      problems.add(
          new Problem(
              ID,
              MAX_CONNECTIONS_PER_HOST.key(),
              section.sourceOf("max-connections-per-host"),
              "must be 1 to 1000, was " + connections,
              null));
    }
    if (!problems.isEmpty()) {
      throw new StartupException(problems);
    }
    return new Engine(loops, connections);
  }

  /** A {@code CIRCUIT_OPEN} failure means the service is unavailable, for as long as its breaker knows. */
  static Unavailability.@Nullable Result unavailable(Throwable failure) {
    if (failure instanceof HttpClientException e
        && e.kind() == HttpClientException.Kind.CIRCUIT_OPEN) {
      return new Unavailability.Result(e.retryAfter().orElse(null));
    }
    return null;
  }

  /**
   * The options with the adapter's observers; a client whose options did not set a breaker gets the
   * default one (the library's default is none, the adapter's is on). Every attempt is a {@code
   * CLIENT} span beneath the caller's active span (tracing contract, section 6.1).
   */
  static <O extends ClientObserver & CircuitObserver> ServiceOptions observed(
      ServiceOptions options, O metrics) {
    return new ServiceOptions(
        options.name(),
        options.baseUrl(),
        options.connectTimeout(),
        options.requestTimeout(),
        options.maxResponseBytes(),
        options.retry(),
        options.auth(),
        options.defaultHeaders(),
        options.mapper(),
        metrics,
        options.circuitBreakerSet() ? options.circuitBreaker() : CircuitBreakerPolicy.defaults(),
        metrics,
        AttemptSpans.INSTANCE);
  }

  /** Declares {@code http-client} engine settings on an application for linear assembly. */
  public static void declare(App app) {
    Declarer d = app.module(ID);
    d.claimComponent("http-client");
    d.declare(EVENT_LOOPS);
    d.declare(MAX_CONNECTIONS_PER_HOST);
  }

  /**
   * Builds the {@link ServiceClients} registry for an application during linear boot, validating
   * the engine settings, closing the underlying {@link HttpClients} at shutdown, and wiring
   * metrics, health checks and circuit-open unavailability mapping. Register named clients with
   * {@link #register(ServiceOptions)}.
   *
   * @param boot the boot context
   * @return the registry
   */
  public static ServiceClients build(Boot boot) {
    Engine eng = engine(boot.config());
    HttpClients engine =
        boot.onClose(
            ID,
            HttpClients.create(
                new HttpClients.Settings(
                    eng.eventLoops(),
                    eng.maxConnectionsPerHost(),
                    boot.monotonicClock()::nanos,
                    boot.clock())));
    ClientMetrics metrics = new ClientMetrics(boot.metrics());
    boot.unavailability().add(ServiceClients::unavailable);
    return new ServiceClients(engine, metrics, boot.health());
  }

  /** Starts a linear builder for {@link ServiceClients}. */
  public static Builder builder(Boot boot) {
    return new Builder(boot);
  }

  /** Linear builder for {@link ServiceClients}. */
  public static final class Builder {
    private final Boot boot;

    private Builder(Boot boot) {
      this.boot = boot;
    }

    /** Builds the {@link ServiceClients} registry. */
    public ServiceClients build() {
      return ServiceClients.build(boot);
    }
  }

  /**
   * A registry with no clients, built without an application: for unit tests of code that registers
   * clients in code ({@link #register}, {@link #replace}, {@link #registerScoped}) and for tools
   * that run outside the framework. Behaves as the one {@link #build(Boot)} provides, without
   * health checks.
   *
   * <pre>{@code
   * ServiceClients clients = ServiceClients.create(HttpClients.create(), Metrics.memory(1000, MonotonicClock.system()));
   * }</pre>
   *
   * @param engine the HTTP engine the clients are built on
   * @param metrics where client metrics go ({@code Metrics.memory(...)} in tests)
   * @return an empty registry
   */
  public static ServiceClients create(HttpClients engine, Metrics metrics) {
    return new ServiceClients(engine, new ClientMetrics(metrics), null);
  }

  /**
   * A client by name.
   *
   * @param name the registered client name
   * @return the client
   * @throws IllegalArgumentException when there is no such client
   */
  public ServiceClient get(String name) {
    lock.lock();
    try {
      ServiceClient client = clients.get(name);
      if (client == null) {
        throw new IllegalArgumentException(
            "no service client named '" + name + "'; known: " + String.join(", ", clients.keySet()));
      }
      return client;
    } finally {
      lock.unlock();
    }
  }

  /**
   * A client by name that sends the context's correlation id ({@value #CORRELATION_HEADER}) on
   * every request. Nothing else from the context is sent.
   *
   * @param name the client's name
   * @param context the context of the work making the calls
   * @return the client
   */
  public ServiceClient get(String name, Context context) {
    return get(name).withHeaders(Map.of(CORRELATION_HEADER, context.correlationId().value()));
  }

  /**
   * Registers a client built in code. Its attempts are recorded in the client metrics (the options'
   * own observer is replaced), its breaker defaults to {@link CircuitBreakerPolicy#defaults()} when
   * unset, and an informational health check {@code http-client:<name>} is attached when a breaker
   * is enabled.
   *
   * @param options the service options
   * @return the client
   * @throws IllegalArgumentException when the name is taken
   */
  public ServiceClient register(ServiceOptions options) {
    ClientMetrics.Scoped observer = metrics.scoped();
    ServiceClient client = engine.service(observed(options, observer));
    lock.lock();
    try {
      if (clients.putIfAbsent(options.name(), client) != null) {
        throw new IllegalArgumentException("service client '" + options.name() + "' already exists");
      }
      observers.put(options.name(), observer);
      watch(options.name(), client);
    } finally {
      lock.unlock();
    }
    return client;
  }

  /**
   * Registers a client built in code, or swaps the existing client of that name for a new one (for
   * example when a route's endpoint or credentials changed). Any previous client is {@linkplain
   * #unregister(String) unregistered}.
   *
   * @param options the service options
   * @return the new client
   */
  public ServiceClient replace(ServiceOptions options) {
    ClientMetrics.Scoped observer = metrics.scoped();
    ServiceClient client = engine.service(observed(options, observer));
    String name = options.name();
    lock.lock();
    try {
      unregister(name);
      clients.put(name, client);
      observers.put(name, observer);
      watch(name, client);
    } finally {
      lock.unlock();
    }
    return client;
  }

  /**
   * Removes a client added with {@link #register} or {@link #replace}, and its client metrics
   * series (the {@code service} label value), so per-route or per-tenant clients do not
   * accumulate. Calls already in flight finish normally; a reference still held keeps working but
   * is no longer measured, and {@link #get(String)} no longer finds it. The shared connection pool
   * belongs to the engine and is untouched.
   *
   * @param name the client's name
   * @return true when a client was removed, false when there was none by that name
   */
  public boolean unregister(String name) {
    lock.lock();
    try {
      ClientMetrics.Scoped observer = observers.remove(name);
      if (observer == null) {
        return false;
      }
      clients.remove(name);
      circuits.remove(name);
      observer.close(name);
      return true;
    } finally {
      lock.unlock();
    }
  }

  /**
   * Registers a client that is removed when the returned handle is closed.
   *
   * <pre>{@code
   * try (ServiceClients.Registration r = clients.registerScoped(options)) {
   *   r.client().get("/ping").send();
   * }
   * }</pre>
   *
   * @param options the service options
   * @return the handle; closing it unregisters the client (closing twice is harmless)
   * @throws IllegalArgumentException when the name is taken
   */
  public Registration registerScoped(ServiceOptions options) {
    return new Registration(this, options.name(), register(options));
  }

  /** A registered client that unregisters itself on {@link #close()}. */
  public static final class Registration implements AutoCloseable {
    private final ServiceClients owner;
    private final String name;
    private final ServiceClient client;

    private Registration(ServiceClients owner, String name, ServiceClient client) {
      this.owner = owner;
      this.name = name;
      this.client = client;
    }

    /**
     * The client.
     *
     * @return the client
     */
    public ServiceClient client() {
      return client;
    }

    /** Unregisters the client, only if it is still this registration's (not replaced meanwhile). */
    @Override
    public void close() {
      owner.lock.lock();
      try {
        if (owner.clients.get(name) == client) {
          owner.unregister(name);
        }
      } finally {
        owner.lock.unlock();
      }
    }
  }

  /**
   * The names of every registered client.
   *
   * @return client names
   */
  public Set<String> names() {
    lock.lock();
    try {
      return Set.copyOf(clients.keySet());
    } finally {
      lock.unlock();
    }
  }
}
