package io.logres.seroni.push;

import io.logres.seroni.config.Config;
import io.logres.seroni.config.Secret;
import io.logres.seroni.config.Setting;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Criticality;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.core.LoopOptions;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.http.Http;
import io.logres.seroni.http.HttpServer;
import io.logres.seroni.http.HttpSettings;
import io.logres.seroni.http.Routes;
import io.logres.seroni.locks.LockGate;
import io.logres.seroni.locks.LockKey;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.partitions.Interval;
import io.logres.seroni.partitions.Key;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Retention;
import io.logres.seroni.partitions.Table;
import io.logres.seroni.usecase.InvalidPushException;
import io.logres.seroni.usecase.Push;
import io.logres.seroni.usecase.PushOutbox;
import io.logres.seroni.usecase.Tx;
import io.logres.seroni.usecase.UseCases;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.function.Supplier;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The built push module: publishing, tickets, the cursor and the stream ends. Provided by
 * {@link PushModule}; the routes ({@code POST {base}/push/subscriptions},
 * {@code GET {base}/push/stream}, {@code GET {base}/push/keys}) are mounted on the application's
 * routes when the application boots.
 *
 * <p>Inside a use case, add a push to the plan instead: {@code plan.andPush(Push.of(...))}.
 */
public final class Pushes {

  /** The module id; the migration history is keyed by it (the Go framework's is the same). */
  public static final String ID = "push";

  /** The log drivers (push contract section 4). */
  public enum Driver {
    /**
     * The table {@code fw_push_log} (A1, the default), partitioned by day: register {@link
     * #logTable()} with {@code Partitions}.
     */
    POSTGRES,
    /** A Redis stream (A2); give the driver with {@link Builder#redis}. */
    REDIS
  }

  /** {@code push.driver}. */
  public static final Setting<Driver> DRIVER =
      Setting.enumOf("push.driver", List.of(Driver.values()))
          .withDefault(Driver.POSTGRES)
          .describedAs("Where the push log lives: postgres (fw_push_log) or redis (a Redis stream).");

  /** {@code push.redis-instance}. */
  public static final Setting<String> REDIS_INSTANCE =
      Setting.string("push.redis-instance")
          .describedAs("The Redis instance of the redis driver (default: the default instance).");

  /** {@code push.retention}. */
  public static final Setting<Duration> RETENTION =
      Setting.duration("push.retention")
          .withDefault(Duration.ofHours(24))
          .describedAs("How long the log keeps a push for clients that resume (10m to 24h).");

  /** {@code push.max-data-bytes}. */
  public static final Setting<Integer> MAX_DATA_BYTES =
      Setting.integer("push.max-data-bytes")
          .withDefault(Push.DEFAULT_MAX_DATA_BYTES)
          .describedAs("Largest push data, in bytes of JSON (1 to 65536).");

  /** {@code push.max-topics}. */
  public static final Setting<Integer> MAX_TOPICS =
      Setting.integer("push.max-topics")
          .withDefault(100)
          .describedAs("Most topics one subscribe may ask for (1 to 1000).");

  /** {@code push.relay.batch}. */
  public static final Setting<Integer> RELAY_BATCH =
      Setting.integer("push.relay.batch")
          .withDefault(500)
          .describedAs("Most outbox rows one relay run moves (1 to 5000).");

  /** {@code push.relay.interval}. */
  public static final Setting<Duration> RELAY_INTERVAL =
      Setting.duration("push.relay.interval")
          .withDefault(Duration.ofSeconds(1))
          .describedAs("Longest wait between relay runs, and the hubs' poll (50ms to 10s).");

  /** {@code push.relay.lease}. */
  public static final Setting<Duration> RELAY_LEASE =
      Setting.duration("push.relay.lease")
          .withDefault(Duration.ofSeconds(5))
          .describedAs(
              "The relay lock's lease: how long pushes wait to be logged after the relay's instance died; refreshed every third of it (1s to 60s).");

  /** {@code push.stream.buffer}. */
  public static final Setting<Integer> STREAM_BUFFER =
      Setting.integer("push.stream.buffer")
          .withDefault(256)
          .describedAs("Pushes a stream may fall behind before it is ended (16 to 10000).");

  /** {@code push.stream.max-lifetime}. */
  public static final Setting<Duration> STREAM_MAX_LIFETIME =
      Setting.duration("push.stream.max-lifetime")
          .withDefault(Duration.ofHours(1))
          .describedAs("Longest life of a stream token (1m to 24h).");

  /** {@code push.recent}. */
  public static final Setting<Integer> RECENT =
      Setting.integer("push.recent")
          .withDefault(10_000)
          .describedAs("Recent pushes each instance keeps in memory for replays (0 to 1000000).");

  /** {@code push.max-streams}. */
  public static final Setting<Integer> MAX_STREAMS =
      Setting.integer("push.max-streams")
          .withDefault(50_000)
          .describedAs("Most streams open on one instance (at least 1).");

  /** {@code push.max-streams-per-principal}. */
  public static final Setting<Integer> MAX_STREAMS_PER_PRINCIPAL =
      Setting.integer("push.max-streams-per-principal")
          .withDefault(20)
          .describedAs("Most streams of one principal on one instance (at least 1).");

  /** {@code push.stream.secret}. */
  public static final Setting<Secret> STREAM_SECRET =
      Setting.secret("push.stream.secret")
          .asRequired()
          .describedAs("The key that signs stream tokens (HMAC-SHA256), at least 32 characters, the same on every instance.");

  /** {@code push.ticket.key}. */
  public static final Setting<Secret> TICKET_KEY =
      Setting.secret("push.ticket.key")
          .asRequired()
          .describedAs(
              "Ticket signing keys: <kid>:<base64url of a 32-byte Ed25519 seed>, comma-separated, the current key first, then the previous one.");

  private static final Logger LOG = LoggerFactory.getLogger(Pushes.class);
  private static final long START_WAIT_MILLIS = 10_000;

  /** The longest a minted ticket may be used to subscribe: {@code exp - iat}. */
  public static final Duration TICKET_TTL = Duration.ofSeconds(TicketKeys.TTL_SECONDS);

  /** Partition table declaration for {@code fw_push_log}. */
  public static Table logTable() {
    return Table.named(PostgresLog.TABLE)
        .by(Key.byColumn("logged_at"))
        .interval(Interval.DAY)
        .ahead(3)
        .retention(Retention.dropAfter(Duration.ofHours(24)));
  }

  /** Declares {@code push.*} settings and the {@code fw_push_outbox}/{@code fw_push_log} migrations. */
  public static void declare(App app) {
    Declarer d = app.module(ID);
    d.claimComponent("push");
    d.declare(DRIVER);
    d.declare(REDIS_INSTANCE);
    d.declare(RETENTION);
    d.declare(MAX_DATA_BYTES);
    d.declare(MAX_TOPICS);
    d.declare(RELAY_BATCH);
    d.declare(RELAY_INTERVAL);
    d.declare(RELAY_LEASE);
    d.declare(STREAM_BUFFER);
    d.declare(STREAM_MAX_LIFETIME);
    d.declare(RECENT);
    d.declare(MAX_STREAMS);
    d.declare(MAX_STREAMS_PER_PRINCIPAL);
    d.declare(STREAM_SECRET);
    d.declare(TICKET_KEY);
    MigrationSet.contribute(d, Pushes.class, "db/migration/push");
  }

  /** Starts a linear builder for {@link Pushes}. */
  public static Builder builder(Boot boot, Database database, LockStore lockStore) {
    return new Builder(boot, database, lockStore);
  }

  /** Linear builder for {@link Pushes}. */
  public static final class Builder {
    private final Boot boot;
    private final Database database;
    private final LockStore lockStore;
    private @Nullable ApplicationCode application;
    private String basePath = "";
    private @Nullable PushAuthenticator authenticator;
    private @Nullable Log log;
    private @Nullable Supplier<Log> redisLog;
    private @Nullable Partitions partitions;
    private @Nullable UseCases useCases;
    private final List<Rule> rules = new ArrayList<>();
    private final List<String> problems = new ArrayList<>();

    private Builder(Boot boot, Database database, LockStore lockStore) {
      this.boot = boot;
      this.database = database;
      this.lockStore = lockStore;
    }

    public Builder application(ApplicationCode code) {
      this.application = code;
      return this;
    }

    public Builder basePath(String path) {
      this.basePath = path;
      return this;
    }

    public Builder authenticate(@Nullable PushAuthenticator authenticator) {
      this.authenticator = authenticator;
      return this;
    }

    public Builder partitions(@Nullable Partitions partitions) {
      this.partitions = partitions;
      return this;
    }

    public Builder useCases(@Nullable UseCases useCases) {
      this.useCases = useCases;
      return this;
    }

    public Builder redis(Supplier<Log> supplier) {
      this.redisLog = supplier;
      return this;
    }

    public Builder log(@Nullable Log log) {
      this.log = log;
      return this;
    }

    public Builder topic(String pattern, String... requires) {
      try {
        rules.add(Rule.of(pattern, requires));
      } catch (IllegalArgumentException e) {
        problems.add(String.valueOf(e.getMessage()));
      }
      return this;
    }

    public Builder publicTopic(String pattern) {
      try {
        rules.add(Rule.open(pattern));
      } catch (IllegalArgumentException e) {
        problems.add(String.valueOf(e.getMessage()));
      }
      return this;
    }

    /** Builds {@link Pushes}, registers loops/health/lifecycle, and mounts onto {@link Http.Server}. */
    public Pushes mount(Http.Server http) {
      return mount(http.routes(), http.server());
    }

    /** Builds {@link Pushes}, registers loops/health/lifecycle, and mounts onto {@code routes}. */
    public Pushes mount(Routes routes, @Nullable HttpServer server) {
      Config config = boot.config();
      List<Problem> allProblems = new ArrayList<>();
      for (String message : problems) {
        allProblems.add(Problem.of(ID, null, message));
      }
      ApplicationCode appCode = application;
      if (appCode == null) {
        allProblems.add(
            Problem.of(
                ID,
                null,
                "the application code is required: Pushes.builder(...).application(new ApplicationCode(...))"));
      } else {
        for (Rule r : rules) {
          if (!r.application().equals(appCode.value())) {
            allProblems.add(
                Problem.of(
                    ID,
                    null,
                    "push rule "
                        + r.pattern()
                        + ": a topic starts with the application's code ("
                        + appCode.value()
                        + ")"));
          }
        }
      }
      if (!basePath.isEmpty() && (!basePath.startsWith("/") || basePath.endsWith("/"))) {
        allProblems.add(
            Problem.of(
                ID, null, "the base path starts with / and does not end with one: " + basePath));
      }
      Duration retention = config.get(RETENTION);
      rangeOf(allProblems, RETENTION, retention, Duration.ofMinutes(10), Duration.ofHours(24));
      int maxData = config.get(MAX_DATA_BYTES);
      range(allProblems, MAX_DATA_BYTES.key(), maxData, 1, Push.MAX_DATA_BYTES);
      int maxTopics = config.get(MAX_TOPICS);
      range(allProblems, MAX_TOPICS.key(), maxTopics, 1, 1000);
      int batch = config.get(RELAY_BATCH);
      range(allProblems, RELAY_BATCH.key(), batch, 1, 5000);
      Duration interval = config.get(RELAY_INTERVAL);
      rangeOf(allProblems, RELAY_INTERVAL, interval, Duration.ofMillis(50), Duration.ofSeconds(10));
      Duration lease = config.get(RELAY_LEASE);
      rangeOf(allProblems, RELAY_LEASE, lease, Duration.ofSeconds(1), Duration.ofMinutes(1));
      int buffer = config.get(STREAM_BUFFER);
      range(allProblems, STREAM_BUFFER.key(), buffer, 16, 10_000);
      Duration maxLifetime = config.get(STREAM_MAX_LIFETIME);
      rangeOf(allProblems, STREAM_MAX_LIFETIME, maxLifetime, Duration.ofMinutes(1), Duration.ofHours(24));
      int recent = config.get(RECENT);
      range(allProblems, RECENT.key(), recent, 0, 1_000_000);
      int maxStreams = config.get(MAX_STREAMS);
      range(allProblems, MAX_STREAMS.key(), maxStreams, 1, Integer.MAX_VALUE);
      int perPrincipal = config.get(MAX_STREAMS_PER_PRINCIPAL);
      range(allProblems, MAX_STREAMS_PER_PRINCIPAL.key(), perPrincipal, 1, Integer.MAX_VALUE);
      String secret = config.get(STREAM_SECRET).reveal();
      if (secret.length() < 32) {
        allProblems.add(
            Problem.of(ID, STREAM_SECRET.key(), "must be at least 32 characters"));
      }
      TicketKeys keys = null;
      try {
        keys = TicketKeys.parse(config.get(TICKET_KEY).reveal());
      } catch (IllegalArgumentException e) {
        allProblems.add(Problem.of(ID, TICKET_KEY.key(), String.valueOf(e.getMessage())));
      }
      Driver driver = config.get(DRIVER);
      if (log == null && driver == Driver.REDIS && redisLog == null) {
        allProblems.add(
            Problem.of(
                ID,
                DRIVER.key(),
                "is redis, but Pushes.builder(...).redis(...) was not given the redis driver"));
      }
      if (log == null
          && driver == Driver.POSTGRES
          && (partitions == null || !partitions.tables().contains(PostgresLog.TABLE))) {
        allProblems.add(
            Problem.of(
                ID,
                PostgresLog.TABLE,
                "the table "
                    + PostgresLog.TABLE
                    + " is not registered with the partition manager: pass Partitions with Pushes.logTable()"));
      }
      if (!allProblems.isEmpty() || keys == null || appCode == null) {
        throw new StartupException(allProblems);
      }
      DataSource dataSource = database.dataSource();
      InstantSource clock = boot.clock();
      PushMetrics metrics = new PushMetrics(boot.metrics());
      Log chosenLog =
          log != null
              ? log
              : (driver == Driver.REDIS && redisLog != null
                  ? redisLog.get()
                  : new PostgresLog(dataSource));
      Hub hub =
          new Hub(
              chosenLog,
              metrics,
              new Hub.Config(buffer, recent, maxStreams, perPrincipal, interval.toMillis()));
      Relay relay = new Relay(dataSource, chosenLog, clock, metrics, batch, interval.toMillis());
      Granter granter = new Granter(appCode.value(), rules, keys, maxLifetime);
      Pushes pushes =
          new Pushes(
              appCode.value(),
              dataSource,
              chosenLog,
              hub,
              relay,
              granter,
              new StreamTokens(secret),
              keys,
              authenticator,
              clock,
              metrics,
              new Settings(
                  maxData,
                  maxTopics,
                  retention,
                  interval,
                  LockGate.of(lockStore, LockKey.service(Relay.LOOP), lease)));
      hub.warm();
      if (useCases != null) {
        useCases.pushMaxDataBytes(maxData);
      }
      boot.background()
          .loop(
              Relay.LOOP,
              LoopOptions.every(interval).gatedBy(pushes.settings().relayGate()),
              relay::run);
      boot.background()
          .loop(
              "push-retention",
              LoopOptions.every(Duration.ofMinutes(1)),
              tick -> chosenLog.prune(clock.instant().minus(retention)));
      boot.health().add("push:log", chosenLog::ping, Criticality.INFORMATIONAL);
      Routes own = routes.forModule(ID);
      PushHttp pushHttp = pushes.http();
      pushHttp.heartbeat = config.get(HttpSettings.SSE_HEARTBEAT);
      own.post(basePath + "/push/subscriptions", pushHttp::subscribe);
      own.get(basePath + "/push/stream", pushHttp::listen);
      own.get(basePath + "/push/keys", pushHttp::keys);
      if (server != null) {
        server.beforeDrain(hub::drain);
      }
      boot.onStarted(
          ID,
          () -> {
            hub.start();
            if (!hub.awaitFollowing(START_WAIT_MILLIS)) {
              LOG.warn(
                  "push: the hub does not follow the log yet; it polls every push.relay.interval meanwhile");
            }
          });
      boot.onShutdown(ID, () -> hub.stop(Relay.RUN_TIMEOUT_MILLIS));
      return pushes;
    }

    private static void range(List<Problem> problems, String key, long value, long min, long max) {
      if (value < min || value > max) {
        problems.add(Problem.of(ID, key, "must be " + min + " to " + max + ", was " + value));
      }
    }

    private static void rangeOf(
        List<Problem> problems, Setting<Duration> setting, Duration value, Duration min, Duration max) {
      if (value.compareTo(min) < 0 || value.compareTo(max) > 0) {
        problems.add(
            Problem.of(ID, setting.key(), "must be " + min + " to " + max + ", was " + value));
      }
    }
  }

  /** The most topic patterns one ticket carries. */
  public static final int MAX_TICKET_TOPICS = TicketKeys.MAX_TOPICS;

  /** The settings the module reads once. */
  record Settings(int maxDataBytes, int maxTopics, Duration retention, Duration relayInterval, LockGate relayGate) {}

  private final String application;
  private final DataSource dataSource;
  private final Log log;
  private final Hub hub;
  private final Relay relay;
  private final Granter granter;
  private final StreamTokens tokens;
  private final TicketKeys keys;
  private final byte[] jwks;
  private final @Nullable PushAuthenticator authenticator;
  private final InstantSource clock;
  private final PushMetrics metrics;
  private final Settings settings;
  private final PushHttp http;

  Pushes(
      String application,
      DataSource dataSource,
      Log log,
      Hub hub,
      Relay relay,
      Granter granter,
      StreamTokens tokens,
      TicketKeys keys,
      @Nullable PushAuthenticator authenticator,
      InstantSource clock,
      PushMetrics metrics,
      Settings settings) {
    this.application = application;
    this.dataSource = dataSource;
    this.log = log;
    this.hub = hub;
    this.relay = relay;
    this.granter = granter;
    this.tokens = tokens;
    this.keys = keys;
    this.jwks = keys.jwks();
    this.authenticator = authenticator;
    this.clock = clock;
    this.metrics = metrics;
    this.settings = settings;
    this.http = new PushHttp(this);
  }

  Hub hub() {
    return hub;
  }

  Relay relay() {
    return relay;
  }

  Log log() {
    return log;
  }

  Granter granter() {
    return granter;
  }

  StreamTokens tokens() {
    return tokens;
  }

  byte[] jwks() {
    return jwks.clone();
  }

  @Nullable PushAuthenticator authenticator() {
    return authenticator;
  }

  InstantSource clock() {
    return clock;
  }

  PushMetrics metrics() {
    return metrics;
  }

  PushHttp http() {
    return http;
  }

  int maxTopics() {
    return settings.maxTopics();
  }

  Settings settings() {
    return settings;
  }

  /**
   * The application's code, the first segment of every topic ({@link
   * PushModule.Builder#application}). A module that writes pushes of its own builds its topics on
   * it (the long-run module's {@code {application}:long-run:{principal}:{run}}).
   *
   * @return the code
   */
  public String application() {
    return application;
  }

  /**
   * The declared topic rules (data, for a gateway to apply).
   *
   * @return the rules
   */
  public List<Rule> rules() {
    return granter.rules();
  }

  /**
   * Writes a push in a transaction the caller owns (push contract section 2), for the context's
   * client: a row of {@code fw_push_outbox} and a notification, both only if the transaction
   * commits. A use case uses {@code Plan.andPush} instead.
   *
   * @param tx the caller's transaction
   * @param context who is acting; its client is the push's client (the platform client is stored
   *     as NULL)
   * @param push the push
   * @throws InvalidPushException {@code DATA_TOO_LARGE} when the data is over
   *     {@code push.max-data-bytes}
   * @throws SQLException on a database error
   */
  public void publish(Tx tx, Context context, Push push) throws SQLException {
    publish(tx.connection(), context, push);
  }

  private void publish(Connection connection, Context context, Push push) throws SQLException {
    int bytes = push.data().getBytes(StandardCharsets.UTF_8).length;
    if (bytes > settings.maxDataBytes()) {
      throw new InvalidPushException(
          InvalidPushException.DATA_TOO_LARGE,
          "the data is " + bytes + " bytes, more than " + settings.maxDataBytes() + " (push.max-data-bytes)");
    }
    PushOutbox.insert(connection, push, context.client(), clock.instant());
  }

  /**
   * {@link #publish} in a transaction of its own on the default database instance.
   *
   * @param context who is acting
   * @param push the push
   * @throws InvalidPushException {@code DATA_TOO_LARGE} when the data is over the limit
   * @throws SQLException on a database error
   */
  public void publishAlone(Context context, Push push) throws SQLException {
    try (Connection connection = dataSource.getConnection()) {
      connection.setAutoCommit(false);
      try {
        publish(connection, context, push);
        connection.commit();
      } catch (SQLException | RuntimeException e) {
        connection.rollback();
        throw e;
      }
    }
  }

  /**
   * The push cursor for a snapshot (push contract section 9.1): the id of the newest push this
   * instance has dispatched, as a decimal string, {@code "0"} for an empty log. An endpoint that
   * returns state a client keeps current by pushes returns the cursor with it, and the client
   * opens its first listen with the cursor as {@code Last-Event-ID} (field-js: the
   * {@code lastEventId} option of {@code PushStream}), so a change committed between the read and
   * the listen is not missed.
   *
   * <p>Call it <em>before</em> reading the state: before the read transaction takes its snapshot
   * (in a REPEATABLE READ transaction, before its first statement; in READ COMMITTED, before the
   * state query). Every push at or below the cursor was in the log when the cursor was read, and
   * the relay logs a push only after the publishing transaction committed, so the change behind it
   * is visible to a state read that starts afterwards. A change the snapshot lacks therefore has a
   * push above the cursor, and the listen delivers it. A push for a change the snapshot already
   * holds is harmless: pushes are signals to read again.
   *
   * <p>The cursor may lag the log (this instance has not dispatched the newest pushes yet). That
   * is safe, since a lagging cursor only replays more pushes; it costs no I/O.
   *
   * @return the cursor
   */
  public String cursor() {
    return Long.toString(hub.lastId());
  }

  /** Binds a ticket further ({@link #ticketWith}). */
  public record TicketOptions(String proofKey, @Nullable Instant streamExpiry) {

    /** No binding and the default stream expiry. */
    public static final TicketOptions NONE = new TicketOptions("", null);
  }

  /**
   * Mints a ticket (push contract 6.4) granting topics (patterns as in rules, each placeholder
   * matching any one segment, at most 100) to whoever holds it, for the context's client, valid for
   * two minutes. Mint it in the application's own endpoint, after its own access check, for an
   * authenticated caller only.
   *
   * @param context who the ticket is for; its client is the stream's client, its principal the
   *     ticket's {@code sub}
   * @param topics the topic patterns, all under this application's code
   * @return the ticket (JWS compact)
   * @throws IllegalArgumentException when a pattern is not one, or not this application's
   */
  public String ticket(Context context, String... topics) {
    return ticketWith(context, TicketOptions.NONE, topics);
  }

  /**
   * {@link #ticket} with a key binding or a stream expiry.
   *
   * @param context who the ticket is for
   * @param options the binding: {@code proofKey} binds the ticket to a DPoP key ({@code cnf.jkt}:
   *     the subscribe must be authenticated with a field token bound to it), {@code streamExpiry}
   *     is the latest the stream may live ({@code stream-exp}; null for the default)
   * @param topics the topic patterns
   * @return the ticket
   */
  public String ticketWith(Context context, TicketOptions options, String... topics) {
    if (topics.length == 0 || topics.length > TicketKeys.MAX_TOPICS) {
      throw new IllegalArgumentException("a ticket grants 1 to " + TicketKeys.MAX_TOPICS + " topic patterns");
    }
    for (String t : topics) {
      TopicPattern pattern = TopicPattern.parse(t);
      if (!pattern.application().equals(application)) {
        throw new IllegalArgumentException("a ticket grants this application's topics (" + application + ") only: " + t);
      }
    }
    Instant now = clock.instant();
    String sub = context.principal() == null ? null : context.principal().value();
    Instant streamExpiry = options.streamExpiry();
    return keys.sign(
        new TicketKeys.Claims(
            application,
            context.client().value(),
            List.of(topics),
            sub,
            options.proofKey().isEmpty() ? null : options.proofKey(),
            now.getEpochSecond(),
            now.plus(TICKET_TTL).getEpochSecond(),
            streamExpiry == null ? 0 : streamExpiry.getEpochSecond()));
  }

  /**
   * Ends the open streams of a holder on every instance, with {@code auth-expired} (push contract
   * section 7: a revoked field login family, a session signed out). The clients subscribe again.
   *
   * @param holder who; it must name somebody
   * @throws IllegalArgumentException when the holder names nobody
   * @throws LogException when the other instances cannot be told
   */
  public void endStreams(Holder holder) {
    if (holder.isEmpty()) {
      throw new IllegalArgumentException("endStreams of a holder that names nobody");
    }
    hub.endHolder(holder);
    log.end(holder);
  }

  /**
   * {@link #endStreams} for one principal.
   *
   * @param principal the principal id
   */
  public void endPrincipal(String principal) {
    endStreams(Holder.ofPrincipal(principal));
  }

  /** Receives each matching push entry in delivery order ({@link #watch}). */
  @FunctionalInterface
  public interface EntryConsumer {
    /**
     * Handles one push entry.
     *
     * @param entry the push entry
     * @throws Exception any error stops the watch loop
     */
    void accept(Entry entry) throws Exception;
  }

  /**
   * Subscribes in-process to the given concrete topics for {@code context}'s client, enforcing the
   * same client isolation, stream limits, principal revocation, and shutdown drain as
   * {@code /push/stream}. Blocks until the calling thread is interrupted, the stream is revoked or
   * drained, or {@code onEntry} throws.
   *
   * @param context caller context (client and optional principal)
   * @param topics non-empty list of concrete topic names
   * @param onEntry callback invoked for each matching push
   * @throws Exception any exception thrown by {@code onEntry}
   */
  public void watch(Context context, List<String> topics, EntryConsumer onEntry) throws Exception {
    watch(context, topics, onEntry, () -> {});
  }

  /**
   * {@link #watch(Context, List, EntryConsumer)} that says when it is open (push contract amendment
   * 19): {@code onOpen} runs once, on the watching thread, as soon as the subscription is in the
   * hub, so every push it may receive whose transaction commits after that is passed to {@code
   * onEntry}. It runs before the first entry, and not at all when the watch returns or throws
   * before opening (bad topics, the stream limit, the server's drain). It is the signal a caller
   * waits for before it reads the state it then keeps current ({@code PushLive} does): a change
   * made after it is never missed. Every log driver honours it, because the hub, not the driver,
   * hands pushes to streams.
   *
   * @param context caller context (client and optional principal)
   * @param topics non-empty list of concrete topic names
   * @param onEntry callback invoked for each matching push
   * @param onOpen called once when the watch is open
   * @throws Exception any exception thrown by {@code onEntry}
   */
  public void watch(Context context, List<String> topics, EntryConsumer onEntry, Runnable onOpen)
      throws Exception {
    if (topics.isEmpty() || topics.size() > settings.maxTopics()) {
      throw new IllegalArgumentException(
          "push watch requires 1 to " + settings.maxTopics() + " topics");
    }
    Set<String> unique = new LinkedHashSet<>(topics.size());
    for (String t : topics) {
      Push.checkTopic(t);
      unique.add(t);
    }
    String principal = context.principal() == null ? "" : context.principal().value();
    boolean platform = context.client().equals(ClientId.PLATFORM);
    Subscription sub = new Subscription(new ArrayList<>(unique), context.client().value(), principal, "", "");
    Hub.Opened opened = hub.open(sub, platform, 0, false);
    if (opened instanceof Hub.Refused refused) {
      if (refused.draining()) {
        return;
      }
      throw new IllegalStateException("push stream limit reached");
    }
    PushStream stream = ((Hub.Ok) opened).stream();
    try {
      onOpen.run();
      while (!Thread.currentThread().isInterrupted() && !stream.isEnded()) {
        Frame f;
        while ((f = stream.next()) != null) {
          onEntry.accept(f.entry());
          metrics.delivered.inc();
        }
        if (stream.isEnded()) {
          return;
        }
        try {
          stream.await(Duration.ofSeconds(1).toNanos());
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          return;
        }
      }
    } finally {
      hub.close(stream, Hub.END_CLIENT);
    }
  }
}
