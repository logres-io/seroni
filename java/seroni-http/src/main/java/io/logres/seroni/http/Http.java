package io.logres.seroni.http;

import io.logres.seroni.config.Config;
import io.logres.seroni.config.Secret;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Criticality;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Health;
import io.logres.seroni.core.HealthReport;
import io.logres.seroni.core.HealthResult;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.http.openapi.OpenApi;
import io.logres.seroni.http.openapi.Schema;
import io.logres.seroni.http.openapi.SecurityScheme;
import io.logres.seroni.http.sse.EventStreams;
import io.logres.seroni.metrics.Metrics;
import java.net.URI;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Linear Declare &rarr; Build entry point for the HTTP server (Vert.x 5).
 *
 * <pre>{@code
 * var httpDecl = Http.declare(app);
 * httpDecl.info("orders", "1");
 * httpDecl.declare(OrdersApi.LIST, OrdersApi.PLACE);
 *
 * try (var running = app.start(b -> {
 *   var http = Http.build(b);
 *   http.routes().bind(OrdersApi.LIST, ...);
 *   return new Services(http);
 * })) { ... }
 * }</pre>
 */
public final class Http {

  /** The module id. */
  public static final String ID = "http";

  private static final Logger LOG = LoggerFactory.getLogger(Http.class);
  private static final Pattern LITERAL_PATH = Pattern.compile("(/[A-Za-z0-9._~-]+)+");

  private Http() {}

  /**
   * Declares the {@code http} component, all {@link HttpSettings}, and the {@code openapi} and
   * {@code routes} declaration-phase commands.
   */
  public static Declared declare(App app) {
    Declarer d = app.module(ID);
    d.claimComponent("http");
    d.declare(HttpSettings.HOST);
    d.declare(HttpSettings.PORT);
    d.declare(HttpSettings.MAX_BODY_BYTES);
    d.declare(HttpSettings.MAX_CONNECTIONS);
    d.declare(HttpSettings.EVENT_LOOPS);
    d.declare(HttpSettings.IO_TRANSPORT);
    d.declare(HttpSettings.REQUEST_TIMEOUT);
    d.declare(HttpSettings.SHUTDOWN_GRACE);
    d.declare(HttpSettings.METRICS_ENABLED);
    d.declare(HttpSettings.METRICS_PATH);
    d.declare(HttpSettings.METRICS_BEARER_TOKEN);
    d.declare(HttpSettings.SSE_HEARTBEAT);
    d.declare(HttpSettings.CORS_ALLOWED_ORIGINS);
    d.declare(HttpSettings.CORS_ALLOWED_METHODS);
    d.declare(HttpSettings.CORS_ALLOWED_HEADERS);
    d.declare(HttpSettings.CORS_EXPOSED_HEADERS);
    d.declare(HttpSettings.CORS_MAX_AGE);
    d.declarationCommand(OpenApi.command());
    d.declarationCommand(OpenApi.routesCommand());
    return new Declared(d);
  }

  /**
   * Builds the HTTP routes, SSE manager, and Vert.x 5 server; mounts {@code /health/live}, {@code
   * /health/ready}, CORS, and optional {@code /metrics}; and registers {@code onServe} and {@code
   * onStopServing} hooks on {@link Boot}.
   */
  public static Server build(Boot boot) {
    Config config = boot.config();
    List<Problem> problems = new ArrayList<>();
    int port = config.get(HttpSettings.PORT);
    if (port < 0 || port > 65_535) {
      problems.add(Problem.of(ID, HttpSettings.PORT.key(), "http.port must be between 0 and 65535"));
    }
    long maxBody = config.get(HttpSettings.MAX_BODY_BYTES);
    if (maxBody < 0) {
      problems.add(
          Problem.of(ID, HttpSettings.MAX_BODY_BYTES.key(), "http.max-body-bytes must not be negative"));
    }
    int maxConns = config.get(HttpSettings.MAX_CONNECTIONS);
    if (maxConns < 0) {
      problems.add(
          Problem.of(
              ID, HttpSettings.MAX_CONNECTIONS.key(), "http.max-connections must not be negative"));
    }
    int eventLoops = config.get(HttpSettings.EVENT_LOOPS);
    if (eventLoops < 0 || eventLoops > 64) {
      problems.add(
          Problem.of(
              ID, HttpSettings.EVENT_LOOPS.key(), "http.event-loops must be between 0 and 64"));
    }
    String ioTransport = config.get(HttpSettings.IO_TRANSPORT).trim().toLowerCase(Locale.ROOT);
    if (!ioTransport.equals("nio") && !ioTransport.equals("epoll") && !ioTransport.equals("io_uring")) {
      problems.add(
          Problem.of(
              ID,
              HttpSettings.IO_TRANSPORT.key(),
              "http.io-transport must be nio, epoll, or io_uring"));
    }
    if (!problems.isEmpty()) {
      throw new StartupException(problems);
    }

    Routes routes = new Routes(config.environment());
    routes.declare(OpenApi.operations(boot));
    List<String> documentProblems = OpenApi.check(boot);
    EventStreams events = new EventStreams(config.get(HttpSettings.SSE_HEARTBEAT));
    io.logres.seroni.http.vertx.HttpServer server =
        new io.logres.seroni.http.vertx.HttpServer(
            config.get(HttpSettings.HOST),
            port,
            maxBody,
            maxConns,
            config.get(HttpSettings.REQUEST_TIMEOUT),
            config.find(HttpSettings.SHUTDOWN_GRACE).orElse(null),
            boot.monotonicClock(),
            eventLoops,
            ioTransport);

    Routes own = routes.forServer(ID);
    routes.unavailability(boot.unavailability());
    server.beforeDrain(events::closeAll);
    own.get("/health/live", r -> Response.json(200, Map.of("status", "UP")));
    own.get("/health/ready", r -> ready(boot.health(), server));
    CorsPolicy cors = cors(config);
    if (cors != null) {
      routes.cors(cors);
    }
    if (config.get(HttpSettings.METRICS_ENABLED)) {
      String path = config.get(HttpSettings.METRICS_PATH);
      if (!LITERAL_PATH.matcher(path).matches()) {
        throw new StartupException(
            List.of(
                Problem.of(
                    ID,
                    HttpSettings.METRICS_PATH.key(),
                    "must be literal segments such as /metrics")));
      }
      Secret token =
          config
              .find(HttpSettings.METRICS_BEARER_TOKEN)
              .filter(t -> !t.reveal().isBlank())
              .orElse(null);
      if (token == null) {
        LOG.warn("http: the metrics endpoint {} is enabled without http.metrics.bearer-token", path);
      }
      Metrics metrics = boot.metrics();
      if (!metrics.readable()) {
        LOG.warn("http: the metrics endpoint is enabled but app.metrics.driver records nothing");
      }
      own.get(path, MetricsEndpoint.handler(metrics, token));
    }

    Server handle = new Server(routes, events, server);
    boot.onServe(
        ID,
        () -> {
          RequestTracing tracing =
              RequestTracing.of(boot.tracer(), boot.clock(), boot.appName());
          Dispatcher dispatcher =
              routes.compile(
                  handle.contextResolver, boot.monotonicClock(), boot.metrics(), tracing);
          if (!documentProblems.isEmpty()) {
            throw new StartupException(
                documentProblems.stream()
                    .map(p -> Problem.of(ID, "openapi", "the OpenAPI document cannot be written: " + p))
                    .toList());
          }
          for (String line : dispatcher.describeRoutes()) {
            LOG.info("route {}", line);
          }
          server.beforeDrain(dispatcher.drain()::begin);
          server.start(dispatcher, boot.shutdownDrain());
        });
    boot.onStopServing(ID, server::stop);
    return handle;
  }

  /** Declaration-phase handle returned by {@link #declare(App)}. */
  public static final class Declared {
    private final Declarer declarer;

    private Declared(Declarer declarer) {
      this.declarer = declarer;
    }

    public Declarer declarer() {
      return declarer;
    }

    public Declared info(String title, String version) {
      OpenApi.info(declarer, title, version);
      return this;
    }

    public Declared declare(Operation<?, ?>... operations) {
      OpenApi.declare(declarer, operations);
      return this;
    }

    public Declared schema(Class<?> type, Schema schema) {
      OpenApi.schema(declarer, type, schema);
      return this;
    }

    public Declared name(Class<?> type, String name) {
      OpenApi.name(declarer, type, name);
      return this;
    }

    public Declared property(Class<? extends Record> record, String component, Schema schema) {
      OpenApi.property(declarer, record, component, schema);
      return this;
    }

    public Declared securityScheme(String name, SecurityScheme scheme) {
      OpenApi.securityScheme(declarer, name, scheme);
      return this;
    }
  }

  /** Built HTTP server handle returned by {@link #build(Boot)}. */
  public static final class Server {
    private final Routes routes;
    private final EventStreams events;
    private final io.logres.seroni.http.vertx.HttpServer server;
    private volatile @Nullable ContextResolver contextResolver;

    private Server(
        Routes routes,
        EventStreams events,
        io.logres.seroni.http.vertx.HttpServer server) {
      this.routes = routes;
      this.events = events;
      this.server = server;
    }

    public Routes routes() {
      return routes;
    }

    public EventStreams events() {
      return events;
    }

    public HttpServer server() {
      return server;
    }

    /** Sets the {@link ContextResolver} used when compiling routes at serve time. */
    public Server contextResolver(@Nullable ContextResolver resolver) {
      this.contextResolver = resolver;
      return this;
    }

    public @Nullable ContextResolver contextResolver() {
      return contextResolver;
    }

    public int port() {
      return server.port();
    }

    public URI baseUrl() {
      return URI.create("http://127.0.0.1:" + server.port());
    }

    public TestClient testClient() {
      return TestClient.of(routes, contextResolver);
    }
  }

  private static @Nullable CorsPolicy cors(Config config) {
    List<String> origins =
        config.get(HttpSettings.CORS_ALLOWED_ORIGINS).stream()
            .map(String::strip)
            .filter(o -> !o.isEmpty())
            .toList();
    if (origins.isEmpty()) {
      return null;
    }
    List<Method> methods = new ArrayList<>();
    for (String m : config.get(HttpSettings.CORS_ALLOWED_METHODS)) {
      Method parsed = Method.parse(m.strip().toUpperCase(Locale.ROOT));
      if (parsed == null) {
        throw new StartupException(
            List.of(
                Problem.of(
                    ID,
                    HttpSettings.CORS_ALLOWED_METHODS.key(),
                    "not a method: '" + m.strip() + "'")));
      }
      methods.add(parsed);
    }
    try {
      return new CorsPolicy(
          origins,
          methods,
          config.get(HttpSettings.CORS_ALLOWED_HEADERS).stream().map(String::strip).toList(),
          config.get(HttpSettings.CORS_EXPOSED_HEADERS).stream().map(String::strip).toList(),
          config.get(HttpSettings.CORS_MAX_AGE));
    } catch (IllegalArgumentException e) {
      throw new StartupException(
          List.of(Problem.of(ID, "http.cors", String.valueOf(e.getMessage()))));
    }
  }

  private static Response ready(
      Health health, io.logres.seroni.http.vertx.HttpServer server) {
    if (server.isDraining()) {
      return Response.json(503, Map.of("status", "DOWN", "reason", "shutting down"));
    }
    HealthReport report = health.check();
    Map<String, Object> checks = new LinkedHashMap<>();
    for (Map.Entry<String, HealthResult> e : report.results().entrySet()) {
      Map<String, Object> one = new LinkedHashMap<>();
      switch (e.getValue()) {
        case HealthResult.Up up -> one.put("status", "UP");
        case HealthResult.Down down -> {
          one.put("status", "DOWN");
          one.put("reason", down.reason());
        }
        case HealthResult.TimedOut timedOut -> one.put("status", "TIMED_OUT");
      }
      if (report.criticality(e.getKey()) == Criticality.INFORMATIONAL) {
        one.put("informational", true);
      }
      checks.put(e.getKey(), one);
    }
    String status = report.isUp() ? "UP" : report.isReady() ? "DEGRADED" : "DOWN";
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("status", status);
    body.put("checks", checks);
    return Response.json(report.isReady() ? 200 : 503, body);
  }
}
