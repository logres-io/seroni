package io.logres.seroni.push;

import io.logres.seroni.config.Config;
import io.logres.seroni.config.Secret;
import io.logres.seroni.config.Setting;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Database;
import io.logres.seroni.usecase.InvalidPushException;
import io.logres.seroni.usecase.OutboxWriter;
import io.logres.seroni.usecase.Push;
import io.logres.seroni.usecase.Tx;
import io.logres.seroni.usecase.UseCases;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.stream.Collectors;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The built push module of a service: topics and their rules, publishing, tickets and the key set
 * the gateway verifies them with. A service does not host push (push contract section 18, owner
 * ruling 2026-12-18): it writes its pushes as {@code PUSH} rows of its outbox, in the transaction of
 * the change, and the Logres push gateway delivers them. The module holds no stream, log, relay,
 * hub, route or token, and contributes no migration.
 *
 * <ul>
 *   <li><b>Publish.</b> Inside a use case add the push to the plan: {@code
 *       plan.andPush(Push.of(...))}. Outside one, {@link #publish} writes it in a transaction the
 *       caller owns and {@link #publishAlone} in one of its own. Each writes the row with the
 *       statement that also wakes the platform's outbox processor, so it is sent only if the
 *       transaction commits.
 *   <li><b>Tickets.</b> {@link #ticket} and {@link #ticketWith} mint a ticket with {@code
 *       push.ticket.key}; a reader presents it to the gateway ({@code {platform}/api}). {@link
 *       #checkedTicket} mints only for topics the declared rules allow the caller, and {@link
 *       PushTicketRoutes} is the ready-made route over it (push contract 6.4a).
 *   <li><b>Sync.</b> {@link #rules()} and {@link #jwks()} are what {@code PlatformPush} in {@code
 *       seroni-logres} sends the gateway ({@code POST /api/applications/{app}/push/sync}).
 * </ul>
 *
 * <p>Not available, because the gateway owns the streams: a cursor (a reader reads its state once
 * more when its stream reports {@code subscribed}), ending streams (the gateway ends those of a
 * platform sign-out and of a revoked field login itself) and the in-process watch (the
 * server-rendered live bridge refreshes on its fallback poll).
 *
 * <p>Settings: {@code push.driver} (only {@code platform}, the default), {@code
 * push.max-data-bytes} and {@code push.ticket.key}. The host settings of earlier versions are still
 * declared so that a configuration written before the ruling starts; one that is set is ignored
 * and named in one warning.
 */
public final class Pushes {

  /** The module id. */
  public static final String ID = "push";

  /** The only value of {@code push.driver}: the platform's gateway delivers. */
  public static final String DRIVER_PLATFORM = "platform";

  /** The text of the start-up problem for a driver that hosts streams. */
  static final String HOSTING_REFUSED =
      "a service does not host push streams (ruling 2026-12-18): remove push.driver or set it to"
          + " platform; the Logres push gateway delivers";

  /** {@code push.driver}: {@value #DRIVER_PLATFORM} is the only value, and the default. */
  public static final Setting<String> DRIVER =
      Setting.string("push.driver")
          .withDefault(DRIVER_PLATFORM)
          .describedAs(
              "Who delivers pushes: platform (the only value, the default): a PUSH row of the outbox, delivered by the Logres push gateway. A service does not host push streams.");

  /** {@code push.max-data-bytes}. */
  public static final Setting<Integer> MAX_DATA_BYTES =
      Setting.integer("push.max-data-bytes")
          .withDefault(Push.DEFAULT_MAX_DATA_BYTES)
          .describedAs("Largest push data, in bytes of JSON (1 to 65536).");

  /** {@code push.ticket.key}. */
  public static final Setting<Secret> TICKET_KEY =
      Setting.secret("push.ticket.key")
          .asRequired()
          .describedAs(
              "Ticket signing keys: <kid>:<base64url of a 32-byte Ed25519 seed>, comma-separated, the current key first, then the previous one.");

  /**
   * The settings of a push host, declared so that a configuration written before the ruling still
   * starts. A value is ignored, with one warning for all of them.
   */
  private static final List<Setting<?>> IGNORED =
      List.of(
          ignored("push.redis-instance"),
          ignored("push.retention"),
          ignored("push.max-topics"),
          ignored("push.relay.batch"),
          ignored("push.relay.interval"),
          ignored("push.relay.lease"),
          ignored("push.stream.buffer"),
          ignored("push.stream.max-lifetime"),
          ignored("push.recent"),
          ignored("push.max-streams"),
          ignored("push.max-streams-per-principal"),
          Setting.secret("push.stream.secret")
              .describedAs("Ignored: a service does not host push streams (ruling 2026-12-18)."));

  private static final Logger LOG = LoggerFactory.getLogger(Pushes.class);

  /** The longest a minted ticket may be used to subscribe: {@code exp - iat}. */
  public static final Duration TICKET_TTL = Duration.ofSeconds(TicketKeys.TTL_SECONDS);

  /** The most topic patterns one ticket carries. */
  public static final int MAX_TICKET_TOPICS = TicketKeys.MAX_TOPICS;

  private static Setting<String> ignored(String key) {
    return Setting.string(key)
        .describedAs("Ignored: a service does not host push streams (ruling 2026-12-18).");
  }

  /** Declares the {@code push.*} settings. The module contributes no migration. */
  public static void declare(App app) {
    Declarer d = app.module(ID);
    d.claimComponent("push");
    d.declare(DRIVER);
    d.declare(MAX_DATA_BYTES);
    d.declare(TICKET_KEY);
    for (Setting<?> setting : IGNORED) {
      d.declare(setting);
    }
  }

  /**
   * Starts a linear builder for {@link Pushes}.
   *
   * @param boot the boot context
   * @param database the default database, for {@link #publishAlone}
   * @return the builder
   */
  public static Builder builder(Boot boot, Database database) {
    return new Builder(boot, database);
  }

  /** Linear builder for {@link Pushes}. */
  public static final class Builder {
    private final Boot boot;
    private final Database database;
    private @Nullable ApplicationCode application;
    private @Nullable UseCases useCases;
    private @Nullable OutboxWriter outbox;
    private final List<Rule> rules = new ArrayList<>();
    private final List<String> problems = new ArrayList<>();

    private Builder(Boot boot, Database database) {
      this.boot = boot;
      this.database = database;
    }

    /**
     * The application's code, the first segment of every topic. Required.
     *
     * @param code the code
     * @return this builder
     */
    public Builder application(ApplicationCode code) {
      this.application = code;
      return this;
    }

    /**
     * Gives the use-case runner {@code push.max-data-bytes}, so a plan with a push over it fails as
     * {@code INTERNAL} / {@code INVALID_PUSH}.
     *
     * @param useCases the runner, or null for none
     * @return this builder
     */
    public Builder useCases(@Nullable UseCases useCases) {
      this.useCases = useCases;
      return this;
    }

    /**
     * The writer of the {@code PUSH} rows; by default one made from the boot's ids and clock.
     *
     * @param outbox the writer, or null for the default
     * @return this builder
     */
    public Builder outbox(@Nullable OutboxWriter outbox) {
      this.outbox = outbox;
      return this;
    }

    /**
     * Declares a topic rule: who may subscribe to the topics of {@code pattern} without a ticket,
     * which the sync sends the gateway.
     *
     * @param pattern the topic pattern
     * @param requires the permissions the subscriber must hold
     * @return this builder
     */
    public Builder topic(String pattern, String... requires) {
      try {
        rules.add(Rule.of(pattern, requires));
      } catch (IllegalArgumentException e) {
        problems.add(String.valueOf(e.getMessage()));
      }
      return this;
    }

    /**
     * Declares a deliberately open topic rule: anyone may subscribe to its topics.
     *
     * @param pattern the topic pattern
     * @return this builder
     */
    public Builder publicTopic(String pattern) {
      try {
        rules.add(Rule.open(pattern));
      } catch (IllegalArgumentException e) {
        problems.add(String.valueOf(e.getMessage()));
      }
      return this;
    }

    /**
     * Builds {@link Pushes}.
     *
     * @return the module
     * @throws StartupException when a rule, the application code, {@code push.driver}, {@code
     *     push.max-data-bytes} or {@code push.ticket.key} is wrong
     */
    public Pushes build() {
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
      String driver = config.get(DRIVER).strip().toLowerCase(Locale.ROOT);
      if (driver.equals("postgres") || driver.equals("redis") || driver.equals("memory")) {
        allProblems.add(Problem.of(ID, DRIVER.key(), HOSTING_REFUSED));
      } else if (!driver.equals(DRIVER_PLATFORM)) {
        allProblems.add(
            Problem.of(ID, DRIVER.key(), "must be " + DRIVER_PLATFORM + ", was '" + driver + "'"));
      }
      int maxData = config.get(MAX_DATA_BYTES);
      if (maxData < 1 || maxData > Push.MAX_DATA_BYTES) {
        allProblems.add(
            Problem.of(
                ID,
                MAX_DATA_BYTES.key(),
                "must be 1 to " + Push.MAX_DATA_BYTES + ", was " + maxData));
      }
      TicketKeys keys = null;
      try {
        keys = TicketKeys.parse(config.get(TICKET_KEY).reveal());
      } catch (IllegalArgumentException e) {
        allProblems.add(Problem.of(ID, TICKET_KEY.key(), String.valueOf(e.getMessage())));
      }
      if (!allProblems.isEmpty() || keys == null || appCode == null) {
        throw new StartupException(allProblems);
      }
      List<String> hostSettings =
          IGNORED.stream().filter(s -> config.find(s).isPresent()).map(Setting::key).toList();
      if (!hostSettings.isEmpty()) {
        LOG.warn(
            "push: a service does not host push streams (ruling 2026-12-18); these settings are ignored: {}",
            hostSettings.stream().collect(Collectors.joining(", ")));
      }
      if (useCases != null) {
        useCases.pushMaxDataBytes(maxData);
      }
      OutboxWriter writer = outbox != null ? outbox : OutboxWriter.create(boot);
      return new Pushes(
          appCode.value(), database.pooledDataSource(), writer, boot.clock(), keys, List.copyOf(rules), maxData);
    }
  }

  private final String application;
  private final DataSource dataSource;
  private final OutboxWriter outbox;
  private final InstantSource clock;
  private final TicketKeys keys;
  private final List<Rule> rules;
  private final int maxDataBytes;

  private Pushes(
      String application,
      DataSource dataSource,
      OutboxWriter outbox,
      InstantSource clock,
      TicketKeys keys,
      List<Rule> rules,
      int maxDataBytes) {
    this.application = application;
    this.dataSource = dataSource;
    this.outbox = outbox;
    this.clock = clock;
    this.keys = keys;
    this.rules = rules;
    this.maxDataBytes = maxDataBytes;
  }

  /**
   * The application's code, the first segment of every topic ({@link Builder#application}). A
   * module that writes pushes of its own builds its topics on it (the long-run module's {@code
   * {application}:long-run:{principal}:{run}}).
   *
   * @return the code
   */
  public String application() {
    return application;
  }

  /**
   * The declared topic rules (data, for the sync to send the gateway).
   *
   * @return the rules, in declaration order
   */
  public List<Rule> rules() {
    return rules;
  }

  /**
   * The JWKS of the public halves of {@code push.ticket.key}, current key first: what the sync sends
   * the gateway so it verifies the tickets minted here. The seeds never leave the application.
   *
   * @return the key set as JSON text
   */
  public String jwks() {
    return new String(keys.jwks(), StandardCharsets.UTF_8);
  }

  /**
   * {@code push.max-data-bytes}.
   *
   * @return the largest push data, in bytes of JSON
   */
  public int maxDataBytes() {
    return maxDataBytes;
  }

  /**
   * Writes a push in a transaction the caller owns (push contract section 2), for the context's
   * client: a {@code PUSH} row of {@code outbox_messages} and the notification that wakes the
   * platform's outbox processor, both only if the transaction commits. A use case uses {@code
   * Plan.andPush} instead.
   *
   * @param tx the caller's transaction
   * @param context who is acting; its client is the push's client (the platform client names none)
   * @param push the push, with its options
   * @throws InvalidPushException {@code DATA_TOO_LARGE} when the data is over {@code
   *     push.max-data-bytes}
   * @throws SQLException on a database error
   */
  public void publish(Tx tx, Context context, Push push) throws SQLException {
    push.checkFits(maxDataBytes);
    outbox.writePushes(tx, context, List.of(push));
  }

  private void publish(Connection connection, Context context, Push push) throws SQLException {
    publish(Tx.of(connection), context, push);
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
   * The answer of {@link #checkedTicket}: a ticket, or why none was minted.
   */
  public sealed interface CheckedTicket {
    /**
     * A ticket was minted: every topic is allowed.
     *
     * @param ticket the ticket (JWS compact); a credential, never logged
     */
    record Issued(String ticket) implements CheckedTicket {
      @Override
      public String toString() {
        return "Issued[ticket withheld]";
      }
    }

    /** No topic, more than 100, or a topic that is not a well-formed concrete topic of this application. */
    record InvalidTopics() implements CheckedTicket {}

    /** A topic that no declared rule allows the context; nothing was minted for any topic. */
    record Forbidden() implements CheckedTicket {}
  }

  /**
   * The checked mint (push contract 6.4a): a ticket for 1 to 100 concrete topics of this
   * application, minted only when every topic is allowed, for the context, by at least one declared
   * rule (6.3, {@link Rule#allows}, which the {@code rules} cases of {@code
   * conformance/push/topics.json} fix). One topic no rule allows refuses the whole request and
   * nothing is minted. {@link #ticket} stays for an application that does its own check: a ticket
   * for a pattern, a ticket bound to a key, a stream expiry. {@link PushTicketRoutes} is the route
   * that calls this and nothing else.
   *
   * @param context who the ticket is for
   * @param topics the topics; none may be a pattern or a placeholder, another application's, or null
   * @return the ticket, or the refusal
   */
  public CheckedTicket checkedTicket(Context context, List<@Nullable String> topics) {
    if (topics.isEmpty() || topics.size() > MAX_TICKET_TOPICS) {
      return new CheckedTicket.InvalidTopics();
    }
    for (@Nullable String topic : topics) {
      if (!isConcreteTopicOfApplication(topic)) {
        return new CheckedTicket.InvalidTopics();
      }
    }
    for (@Nullable String topic : topics) {
      if (!allowedByAny(rules, context, java.util.Objects.requireNonNull(topic))) {
        return new CheckedTicket.Forbidden();
      }
    }
    return new CheckedTicket.Issued(ticket(context, topics.toArray(new String[0])));
  }

  private boolean isConcreteTopicOfApplication(@Nullable String topic) {
    if (topic == null || !topic.startsWith(application + ":")) {
      return false;
    }
    try {
      Push.checkTopic(topic);
      return true;
    } catch (InvalidPushException e) {
      return false;
    }
  }

  /** Whether one of the rules lets the context subscribe to the topic: what the checked mint decides with. */
  static boolean allowedByAny(List<Rule> rules, Context context, String topic) {
    for (Rule rule : rules) {
      if (rule.allows(context, topic)) {
        return true;
      }
    }
    return false;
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
   * authenticated caller only. The gateway verifies it with the keys the sync sent.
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
}
