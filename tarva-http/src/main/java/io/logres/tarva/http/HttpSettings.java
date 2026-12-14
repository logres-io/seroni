package io.logres.tarva.http;

import io.logres.tarva.config.Config;
import io.logres.tarva.config.Secret;
import io.logres.tarva.config.Setting;
import io.logres.tarva.config.SettingStatus;
import io.logres.tarva.core.Problem;
import io.logres.tarva.core.StartupException;
import io.logres.tarva.http.sse.EventStreams;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * Shared {@code http.*} configuration settings declared by the HTTP server module
 * ({@code tarva-http-vertx}).
 */
public final class HttpSettings {

  /** The HTTP module id. */
  public static final String MODULE_ID = "http";

  /** {@code http.host}: the address to bind. */
  public static final Setting<String> HOST =
      Setting.string("http.host")
          .withDefault("0.0.0.0")
          .describedAs("Address the HTTP server binds to.");

  /** {@code http.port}: the port; 0 picks a free one. */
  public static final Setting<Integer> PORT =
      Setting.integer("http.port")
          .withDefault(8080)
          .describedAs("Port the HTTP server listens on; 0 picks any free port.");

  /** {@code http.max-body-bytes}: the largest request body accepted. */
  public static final Setting<Long> MAX_BODY_BYTES =
      Setting.longValue("http.max-body-bytes")
          .withDefault(5_242_880L)
          .describedAs("Largest request body accepted, in bytes; larger requests get 413.");

  /** {@code http.max-connections}: opt-in TCP connection limit (0 = unlimited). */
  public static final Setting<Integer> MAX_CONNECTIONS =
      Setting.integer("http.max-connections")
          .withDefault(0)
          .describedAs(
              "Maximum concurrent TCP connections accepted by the HTTP server; 0 means unlimited.");

  /** {@code http.event-loops}: Netty event loop count (0 = auto: 2 on >=4 CPUs, 1 below). */
  public static final Setting<Integer> EVENT_LOOPS =
      Setting.integer("http.event-loops")
          .withDefault(0)
          .describedAs(
              "Number of Netty I/O event loops; 0 picks 2 on machines with 4 or more CPUs and 1 below.");

  /** {@code http.io-transport}: Netty transport ({@code nio}, {@code epoll}, or {@code io_uring}). */
  public static final Setting<String> IO_TRANSPORT =
      Setting.string("http.io-transport")
          .withDefault("nio")
          .describedAs("Netty I/O transport: nio (default), epoll, or io_uring (Linux).");

  /** {@code http.request-timeout}: idle timeout for reads. */
  public static final Setting<Duration> REQUEST_TIMEOUT =
      Setting.duration("http.request-timeout")
          .withDefault(Duration.ofSeconds(30))
          .describedAs("Idle timeout of a connection while a request is read or a response written.");

  /** {@code http.shutdown-grace}: how long in-flight requests may finish on shutdown. */
  public static final Setting<Duration> SHUTDOWN_GRACE =
      Setting.duration("http.shutdown-grace")
          .describedAs("Time in-flight requests may take on shutdown; defaults to app.shutdown.drain.");

  /** {@code http.metrics.enabled}: whether the Prometheus endpoint is mounted. */
  public static final Setting<Boolean> METRICS_ENABLED =
      Setting.bool("http.metrics.enabled")
          .withDefault(false)
          .describedAs("Mount the Prometheus metrics endpoint at http.metrics.path.");

  /** {@code http.metrics.path}: where the Prometheus endpoint is mounted. */
  public static final Setting<String> METRICS_PATH =
      Setting.string("http.metrics.path")
          .withDefault("/metrics")
          .describedAs("Path of the Prometheus metrics endpoint: literal segments, no trailing slash.");

  /** {@code http.metrics.bearer-token}: when set, scrapes must present it. */
  public static final Setting<Secret> METRICS_BEARER_TOKEN =
      Setting.secret("http.metrics.bearer-token")
          .describedAs("When set, the metrics endpoint requires 'Authorization: Bearer <token>'.");

  /** {@code http.sse.heartbeat}: how long an event stream may be idle before it sends a comment. */
  public static final Setting<Duration> SSE_HEARTBEAT =
      Setting.duration("http.sse.heartbeat")
          .withDefault(EventStreams.DEFAULT_HEARTBEAT)
          .describedAs("How long a server-sent event stream may be idle before it sends a heartbeat comment.");

  /** {@code http.cors.allowed-origins}: the origins allowed across origins; empty turns CORS off. */
  public static final Setting<List<String>> CORS_ALLOWED_ORIGINS =
      Setting.stringList("http.cors.allowed-origins")
          .withDefault(List.of())
          .describedAs("Origins (https://host[:port]) allowed to call across origins, or '*'; empty turns CORS off.");

  /** {@code http.cors.allowed-methods}: the methods a preflight may ask for. */
  public static final Setting<List<String>> CORS_ALLOWED_METHODS =
      Setting.stringList("http.cors.allowed-methods")
          .withDefault(CorsPolicy.DEFAULT_METHODS.stream().map(Method::name).toList())
          .describedAs("Methods a cross-origin preflight may ask for.");

  /** {@code http.cors.allowed-headers}: the request headers a preflight may ask for. */
  public static final Setting<List<String>> CORS_ALLOWED_HEADERS =
      Setting.stringList("http.cors.allowed-headers")
          .withDefault(CorsPolicy.DEFAULT_HEADERS)
          .describedAs("Request headers a cross-origin preflight may ask for.");

  /** {@code http.cors.exposed-headers}: the response headers a page may read. */
  public static final Setting<List<String>> CORS_EXPOSED_HEADERS =
      Setting.stringList("http.cors.exposed-headers")
          .withDefault(CorsPolicy.DEFAULT_EXPOSED)
          .describedAs("Response headers a cross-origin page may read.");

  /** {@code http.cors.max-age}: how long a browser may cache a preflight's answer. */
  public static final Setting<Duration> CORS_MAX_AGE =
      Setting.duration("http.cors.max-age")
          .withDefault(Duration.ofMinutes(10))
          .describedAs("How long a browser may cache the answer to a cross-origin preflight.");

  /** Matches a safe literal endpoint path such as {@code /metrics}. */
  public static final Pattern LITERAL_PATH = Pattern.compile("(/[A-Za-z0-9._~-]+)+");

  private HttpSettings() {}

  /**
   * Validates {@code http.max-connections} (must be {@code >= 0}, and when positive must be at
   * least {@code push.max-streams} if the push module is declared).
   *
   * @param config loaded configuration
   * @return validated max connections (0 = unlimited)
   */
  public static int validateMaxConnections(Config config) {
    int maxConns = config.get(MAX_CONNECTIONS);
    if (maxConns < 0) {
      throw new StartupException(
          List.of(Problem.of(MODULE_ID, MAX_CONNECTIONS.key(), "must not be negative")));
    }
    if (maxConns > 0) {
      for (SettingStatus status : config.statuses()) {
        if ("push.max-streams".equals(status.key()) && status.value() != null) {
          try {
            int maxStreams = Integer.parseInt(status.value().trim());
            if (maxConns < maxStreams) {
              throw new StartupException(
                  List.of(
                      Problem.of(
                          MODULE_ID,
                          MAX_CONNECTIONS.key(),
                          "must be at least push.max-streams ("
                              + maxStreams
                              + ") when non-zero, was "
                              + maxConns)));
            }
          } catch (NumberFormatException ignored) {
            // push validates its own setting
          }
        }
      }
    }
    return maxConns;
  }

  /**
   * Builds the configured {@link CorsPolicy}, or {@code null} when CORS is off.
   *
   * @param config loaded configuration
   * @return the policy, or null
   */
  public static @Nullable CorsPolicy cors(Config config) {
    List<String> origins = config.get(CORS_ALLOWED_ORIGINS);
    if (origins.isEmpty()) {
      return null;
    }
    List<Method> methods =
        config.get(CORS_ALLOWED_METHODS).stream()
            .map(m -> Method.valueOf(m.trim().toUpperCase(Locale.ROOT)))
            .toList();
    return new CorsPolicy(
        origins,
        methods,
        config.get(CORS_ALLOWED_HEADERS),
        config.get(CORS_EXPOSED_HEADERS),
        config.get(CORS_MAX_AGE));
  }
}
