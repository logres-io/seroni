package io.logres.tarva.database;

import com.zaxxer.hikari.HikariDataSource;
import com.zaxxer.hikari.HikariPoolMXBean;
import io.logres.tarva.core.MonotonicClock;
import io.logres.tarva.metrics.Counter;
import io.logres.tarva.metrics.Gauge;
import io.logres.tarva.metrics.Metrics;
import io.logres.tarva.metrics.Timer;
import io.logres.tarva.trace.Attr;
import io.logres.tarva.trace.Kind;
import io.logres.tarva.trace.Span;
import io.logres.tarva.trace.Trace;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.sql.SQLException;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import org.jspecify.annotations.Nullable;

/**
 * Times every statement of one database instance and, with {@code tracing.database} on, makes a
 * {@code CLIENT} span for it beneath the active span (tracing contract, sections 6.4 and 10): the
 * port of {@code go/database/tracer.go}. The JDBC wrappers of this package call it; it is where
 * what a span carries is decided, so that no wrapper can put a bound value on one.
 *
 * <p>A statement outside a trace makes no span and is still timed. The span carries the statement
 * text as it was written, with its placeholders, and never a value bound to one: the wrappers pass
 * the text given to {@code prepareStatement} or {@code execute} and nothing a setter was given.
 */
final class StatementTracer {

  static final String DURATION = "fw_db_query_duration_seconds";
  static final String ERRORS = "fw_db_query_errors_total";
  static final String CONNECTIONS = "fw_db_pool_connections";
  static final String WAIT = "fw_db_pool_wait_duration_seconds";

  /** How many items one {@code executeBatch} sent: a count, never a value. */
  static final String BATCH_SIZE = "db.operation.batch.size";

  private static final String STATUS_CODE = "db.response.status_code";

  /** The server's answer to a cancel request: {@code query_canceled}. */
  private static final String QUERY_CANCELED = "57014";

  /** The most query names whose series are remembered here; past it the registry is asked each time. */
  private static final int REMEMBERED = 512;

  private final String database;
  private final MonotonicClock clock;
  private final boolean spans;
  private final HikariDataSource pool;

  private final Timer durations; // {database, query}
  private final Counter failures; // {database, query}
  private final Timer.Series waits; // {database}
  private final Gauge.Series idle; // {database, state}
  private final Gauge.Series inUse;
  private final Gauge.Series max;

  private final Map<String, Timer.Series> remembered = new ConcurrentHashMap<>();

  private final Attr system = Attr.string("db.system.name", "postgresql");
  private final Attr instance;
  private final @Nullable Attr namespace;
  private final @Nullable Attr address;

  /**
   * @param database the instance's name
   * @param url the instance's JDBC URL; only its database name and host are read
   * @param spans {@code tracing.database}: whether a statement is a span
   * @param metrics the application's metrics
   * @param clock what durations are measured with
   * @param pool the instance's pool, for its gauges
   */
  StatementTracer(
      String database,
      String url,
      boolean spans,
      Metrics metrics,
      MonotonicClock clock,
      HikariDataSource pool) {
    this.database = database;
    this.clock = clock;
    this.spans = spans;
    this.pool = pool;
    this.durations =
        metrics.timer(
            DURATION,
            "Time a statement took, by instance and query: a generated query's name, or the statement's first keyword.",
            "database",
            "query");
    this.failures =
        metrics.counter(
            ERRORS,
            "Statements that failed for a reason other than cancellation, a retryable conflict or a constraint.",
            "database",
            "query");
    Gauge connections =
        metrics.gauge(
            CONNECTIONS, "Connections of the pool by state: idle, in_use, max.", "database", "state");
    this.idle = connections.labels(database, "idle");
    this.inUse = connections.labels(database, "in_use");
    this.max = connections.labels(database, "max");
    this.waits =
        metrics
            .timer(WAIT, "Time a caller waited for a connection from the pool.", "database")
            .labels(database);
    this.instance = Attr.string("fw.db.instance", database);
    Server server = Server.of(url);
    String name = server.database();
    String host = server.host();
    this.namespace = name == null ? null : Attr.string("db.namespace", name);
    this.address = host == null ? null : Attr.string("server.address", host);
  }

  /**
   * What a PostgreSQL JDBC URL says of where it leads: {@code
   * jdbc:postgresql://host:port/database?parameters}. Nothing else of the URL is read, so a
   * parameter (a user, a password) never reaches a span.
   *
   * @param database the database's name, or null when the URL names none
   * @param host the server's host name or address, or null when the URL names none or several (a
   *     fail-over URL names no one server)
   */
  record Server(@Nullable String database, @Nullable String host) {

    private static final String SCHEME = "jdbc:postgresql:";

    static Server of(String url) {
      if (!url.regionMatches(true, 0, SCHEME, 0, SCHEME.length())) {
        return new Server(null, null);
      }
      String rest = url.substring(SCHEME.length());
      int parameters = rest.indexOf('?');
      if (parameters >= 0) {
        rest = rest.substring(0, parameters);
      }
      if (!rest.startsWith("//")) {
        return new Server(decoded(rest), null);
      }
      int slash = rest.indexOf('/', 2);
      String hosts = slash < 0 ? rest.substring(2) : rest.substring(2, slash);
      return new Server(slash < 0 ? null : decoded(rest.substring(slash + 1)), host(hosts));
    }

    private static @Nullable String decoded(String name) {
      if (name.isEmpty()) {
        return null;
      }
      try {
        return URLDecoder.decode(name, StandardCharsets.UTF_8);
      } catch (IllegalArgumentException e) {
        return null;
      }
    }

    private static @Nullable String host(String hosts) {
      if (hosts.isEmpty() || hosts.indexOf(',') >= 0 || hosts.indexOf('@') >= 0) {
        return null;
      }
      if (hosts.startsWith("[")) { // an IPv6 address, with or without a port after the bracket
        int close = hosts.indexOf(']');
        return close < 2 ? null : hosts.substring(1, close);
      }
      int port = hosts.lastIndexOf(':');
      String host = port < 0 ? hosts : hosts.substring(0, port);
      return host.isEmpty() ? null : host;
    }
  }

  /**
   * The reading a statement, or a wait for a connection, starts at.
   *
   * @return nanoseconds of the injected clock
   */
  long now() {
    return clock.nanos();
  }

  /**
   * Starts a statement's span beneath the active span.
   *
   * @param name the statement's name
   * @param sql the statement as written, with its placeholders; null (which the driver refuses)
   *     is an empty text
   * @return the span; the one that does nothing when spans are off or the thread is in no trace
   */
  Span begin(QueryName name, @Nullable String sql) {
    if (!spans) {
      return Span.none();
    }
    Span active = Trace.current();
    if (active == Span.none()) {
      return active;
    }
    Attr text = Attr.string(Attr.QUERY_TEXT, sql == null ? "" : SqlScrubber.scrub(sql));
    Attr ns = namespace;
    Attr host = address;
    if (ns != null && host != null) {
      return active.child(Kind.CLIENT, name.span(), system, instance, text, ns, host);
    }
    if (ns != null) {
      return active.child(Kind.CLIENT, name.span(), system, instance, text, ns);
    }
    if (host != null) {
      return active.child(Kind.CLIENT, name.span(), system, instance, text, host);
    }
    return active.child(Kind.CLIENT, name.span(), system, instance, text);
  }

  /**
   * Starts the span of one {@code executeBatch}.
   *
   * @param name the batch's name
   * @param sql the batched statement as written
   * @param size how many items the batch holds
   * @return the span, as {@link #begin(QueryName, String)}
   */
  Span beginBatch(QueryName name, String sql, int size) {
    Span span = begin(name, sql);
    if (span != Span.none()) {
      span.set(Attr.integer(BATCH_SIZE, size));
    }
    return span;
  }

  /**
   * Ends a statement: records its duration, counts it when it failed, and ends its span.
   *
   * <p>Not failures: no error, a conflict the runner retries (SQLSTATE class 40), a constraint the
   * caller decides on (class 23), and a statement the caller cancelled itself. Those are outcomes;
   * the SQLSTATE is still recorded. A failed span says its SQLSTATE and the exception's class and
   * never the exception's text, which can repeat a bound value.
   *
   * @param name the statement's name
   * @param start the reading of {@link #now} when it started
   * @param span what {@link #begin} returned
   * @param failure what the driver threw, or null
   * @param cancelled whether the caller called {@code cancel} on the statement
   */
  void end(
      QueryName name, long start, Span span, @Nullable Throwable failure, boolean cancelled) {
    series(name).recordNanos(clock.nanos() - start);
    String state = sqlState(failure);
    boolean failed = failure != null && !outcome(state, cancelled);
    if (failed) {
      failures.labels(database, name.label()).inc();
    }
    if (span == Span.none()) {
      return;
    }
    if (!state.isEmpty()) {
      span.set(Attr.string(STATUS_CODE, state));
    }
    if (failed) {
      span.failWith(state.isEmpty() ? "statement failed" : "SQLSTATE " + state, failure);
    }
    span.end();
  }

  /** The SQLSTATE the failure carries, or the empty string. */
  private static String sqlState(@Nullable Throwable failure) {
    if (failure instanceof SQLException e) {
      String state = e.getSQLState();
      return state == null ? "" : state;
    }
    return "";
  }

  private static boolean outcome(String state, boolean cancelled) {
    return state.startsWith("40")
        || state.startsWith("23")
        || (cancelled && state.equals(QUERY_CANCELED));
  }

  private Timer.Series series(QueryName name) {
    Timer.Series known = remembered.get(name.label());
    if (known != null) {
      return known;
    }
    Timer.Series series = durations.labels(database, name.label());
    if (remembered.size() < REMEMBERED) {
      remembered.putIfAbsent(name.label(), series);
    }
    return series;
  }

  /**
   * Records how long a caller waited for a connection, whether or not it got one, and reads the
   * pool.
   *
   * @param start the reading of {@link #now} when the wait started
   */
  void waited(long start) {
    waits.recordNanos(clock.nanos() - start);
    observe();
  }

  /** Reads the pool's connections by state: after a connection was taken and after one went back. */
  void observe() {
    try {
      HikariPoolMXBean live = pool.getHikariPoolMXBean();
      if (live != null) {
        idle.set(live.getIdleConnections());
        inUse.set(live.getActiveConnections());
      }
      max.set(pool.getMaximumPoolSize());
    } catch (RuntimeException e) {
      // a pool that cannot be read is not a reason to fail the statement
    }
  }
}
