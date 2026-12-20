package io.logres.seroni.metering;

import io.logres.seroni.config.Config;
import io.logres.seroni.config.Setting;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Ids;
import io.logres.seroni.core.LoopOptions;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.core.Unavailability;
import io.logres.seroni.database.Database;
import io.logres.seroni.locks.LockGate;
import io.logres.seroni.locks.LockKey;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.usecase.ModuleStep;
import io.logres.seroni.usecase.OutboxItem;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * The built metering module (metering contract): {@link #record} and {@link #check}. Provided by
 * {@link MeteringModule}; look it up with {@code app.get(Meters.class)}. Thread-safe.
 */
public final class Meters {

  /** The module's id; it claims the configuration component {@code metering}. */
  public static final String ID = "metering";

  /** The values of {@code metering.driver}. */
  public enum Driver {
    /**
     * The default: {@code USAGE} rows are delivered by the platform's outbox processor and a check
     * asks the platform. It needs the platform ({@link Builder#platform}), enabled.
     */
    PLATFORM,
    /**
     * For local development and tests only ({@code APP_ENV} local or test): a {@code USAGE} row is
     * written as usual and, in place of delivery, the module logs one INFO line for it and marks it
     * handled; every check is allowed.
     */
    LOG
  }

  /** {@code metering.driver}. */
  public static final Setting<Driver> DRIVER =
      Setting.enumOf("metering.driver", List.of(Driver.values()))
          .withDefault(Driver.PLATFORM)
          .describedAs(
              "Where usage goes: platform (the platform's outbox processor delivers USAGE rows and a quota check asks the platform) or log (local and test only: each row is logged in place of delivery and every check is allowed).");

  /** {@code metering.check.cache-ttl}. */
  public static final Setting<Duration> CHECK_CACHE_TTL =
      Setting.duration("metering.check.cache-ttl")
          .withDefault(Duration.ofSeconds(10))
          .describedAs(
              "How long a quota check's answer is kept in the process per client and meter (0 to 5m; 0 keeps none). An exceeded answer is kept at most until its window ends.");

  /** {@code metering.check.timeout}. */
  public static final Setting<Duration> CHECK_TIMEOUT =
      Setting.duration("metering.check.timeout")
          .withDefault(Duration.ofMillis(500))
          .describedAs(
              "Longest wait for the platform's answer to a quota check (50ms to 5s); a check that takes longer is unavailable.");

  /** {@code metering.refusals.interval}. */
  public static final Setting<Duration> REFUSALS_INTERVAL =
      Setting.duration("metering.refusals.interval")
          .withDefault(Duration.ofMinutes(1))
          .describedAs(
              "How often the platform driver looks in the outbox for USAGE rows the platform refused, to count and log each once (10s to 1h); 0s turns the loop off.");

  /** Makes the platform during linear boot and optionally contributes meters to definition sync. */
  @FunctionalInterface
  public interface PlatformFactory {

    /**
     * Makes the platform.
     *
     * @param boot the boot context
     * @return the platform
     */
    MeteringPlatform create(Boot boot);

    /**
     * Called once while declaring, with the declared meters, so that the platform can add them to
     * what it sends at the sync ({@code PlatformMetering} contributes them as the category {@code
     * METERS}). The default does nothing.
     *
     * @param declarer the declarer for the metering module
     * @param meters the declared meters, in order
     */
    default void register(Declarer declarer, List<Meter> meters) {}
  }

  /** Declared meters returned by {@link #declare(App, Meter...)}. */
  public record Declared(List<Meter> meters) {}

  /** Declares {@code metering.*} settings and the application's meters. */
  public static Declared declare(App app, Meter... meters) {
    return declare(app, List.of(meters));
  }

  /** Declares {@code metering.*} settings and the application's meters. */
  public static Declared declare(App app, List<Meter> meters) {
    Declarer d = app.module(ID);
    d.claimComponent("metering");
    d.declare(DRIVER);
    d.declare(CHECK_CACHE_TTL);
    d.declare(CHECK_TIMEOUT);
    d.declare(REFUSALS_INTERVAL);
    return new Declared(List.copyOf(meters));
  }

  /** Starts a linear builder for {@link Meters}. */
  public static Builder builder(Boot boot, Declared declared, Database database) {
    return new Builder(boot, declared, database);
  }

  /** Linear builder for {@link Meters}. */
  public static final class Builder {
    private final Boot boot;
    private final Declared declared;
    private final Database database;
    private @Nullable MeteringPlatform platform;
    private @Nullable LockStore lockStore;

    private Builder(Boot boot, Declared declared, Database database) {
      this.boot = boot;
      this.declared = declared;
      this.database = database;
    }

    public Builder platform(@Nullable MeteringPlatform platform) {
      this.platform = platform;
      return this;
    }

    public Builder locks(@Nullable LockStore lockStore) {
      this.lockStore = lockStore;
      return this;
    }

    public Meters build() {
      Config config = boot.config();
      List<Problem> problems = new ArrayList<>();
      Driver driver = config.get(DRIVER);
      Duration ttl = config.get(CHECK_CACHE_TTL);
      if (ttl.isNegative() || ttl.compareTo(Duration.ofMinutes(5)) > 0) {
        problems.add(
            Problem.of(ID, CHECK_CACHE_TTL.key(), "must be 0s to 5m, was " + ttl));
      }
      Duration timeout = config.get(CHECK_TIMEOUT);
      if (timeout.compareTo(Duration.ofMillis(50)) < 0
          || timeout.compareTo(Duration.ofSeconds(5)) > 0) {
        problems.add(
            Problem.of(
                ID, CHECK_TIMEOUT.key(), "must be 50ms to 5s, was " + timeout));
      }
      Duration refusalsEvery = config.get(REFUSALS_INTERVAL);
      if (!refusalsEvery.isZero()
          && (refusalsEvery.compareTo(Duration.ofSeconds(10)) < 0
              || refusalsEvery.compareTo(Duration.ofHours(1)) > 0)) {
        problems.add(
            Problem.of(
                ID,
                REFUSALS_INTERVAL.key(),
                "must be 0s (off) or from 10s to 1h, was " + refusalsEvery));
      }
      String env = config.environment();
      MeteringPlatform made = platform;
      String application = null;
      switch (driver) {
        case LOG -> {
          if (!env.equals("local") && !env.equals("test")) {
            problems.add(
                Problem.of(
                    ID,
                    DRIVER.key(),
                    "the log driver is allowed only when APP_ENV is local or test (it is '"
                        + env
                        + "'); elsewhere usage goes to the platform"));
          }
          application = boot.appName();
        }
        case PLATFORM -> {
          if (made == null || !made.enabled()) {
            problems.add(
                Problem.of(
                    ID,
                    DRIVER.key(),
                    "the platform driver needs the FlowCatalyst module, enabled: pass"
                        + " Meters.builder(...).platform(...), or set metering.driver to log"
                        + " (APP_ENV local or test only)"));
          } else {
            application = made.application();
          }
        }
      }
      Map<String, Meter> map = new LinkedHashMap<>();
      for (Meter meter : declared.meters()) {
        for (String problem : meter.problems(application)) {
          problems.add(Problem.of(ID, "meter " + meter.code(), problem));
        }
        if (map.containsKey(meter.code())) {
          problems.add(
              Problem.of(
                  ID, "meter " + meter.code(), "two meters have the code '" + meter.code() + "'"));
          continue;
        }
        map.put(meter.code(), meter);
      }
      if (!problems.isEmpty()) {
        throw new StartupException(problems);
      }
      Metrics metrics = boot.metrics();
      Counter recorded =
          metrics.counter(
              "fw_usage_recorded_total",
              "USAGE rows written to the outbox, by meter, counted once the use case has committed.",
              "meter");
      Counter checks =
          metrics.counter(
              "fw_usage_checks_total",
              "Quota checks by meter and outcome: allowed, exceeded, unavailable, allowed_cached, exceeded_cached.",
              "meter",
              "outcome");
      Counter refused =
          metrics.counter(
              "fw_usage_refused_total",
              "USAGE rows the platform refused (a bug in the application: the row is kept and not retried), by meter and the platform's code; each row once.",
              "meter",
              "code");
      Meters result =
          new Meters(
              driver,
              map,
              driver == Driver.PLATFORM ? made : null,
              boot.ids(),
              boot.clock(),
              ttl,
              timeout,
              recorded,
              checks,
              refused);
      boot.unavailability()
          .add(
              failure ->
                  failure instanceof QuotaUnavailableException
                      ? new Unavailability.Result(null)
                      : null);
      DataSource ds = database.pooledDataSource();
      if (driver == Driver.LOG) {
        LOG.atInfo()
            .addKeyValue("environment", env)
            .log(
                "metering: the log driver logs each USAGE row in place of delivery and allows every check; in production usage goes to the platform");
        boot.background()
            .loop(LOG_LOOP_NAME, LoopOptions.every(LOG_POLL_INTERVAL), tick -> result.logPass(ds));
      } else if (refusalsEvery.isPositive()) {
        LoopOptions opts =
            LoopOptions.every(refusalsEvery)
                .initialDelay(refusalsEvery)
                .jitter(refusalsEvery.dividedBy(10));
        if (lockStore != null) {
          opts =
              opts.gatedBy(
                  LockGate.of(lockStore, LockKey.service(REFUSALS_LOCK_NAME), REFUSALS_LEASE));
        }
        boot.background().loop(REFUSALS_LOOP_NAME, opts, tick -> result.refusalsPass(ds));
      }
      return result;
    }
  }

  /** The smallest quantity of a record or a check. */
  public static final long MIN_QUANTITY = 1;

  /** The largest quantity: one bug cannot write a statement no one can correct. */
  public static final long MAX_QUANTITY = 1_000_000_000_000L;

  /** The longest reference, in characters. */
  public static final int MAX_REFERENCE_LENGTH = 200;

  /**
   * The name of the loop that counts refused {@code USAGE} rows (health check {@code
   * background:metering-refusals}); it exists only with the platform driver and a refusals interval
   * above zero.
   */
  public static final String REFUSALS_LOOP_NAME = "metering-refusals";

  /** The service lock that admits one replica to a pass of the refusals loop ({@link MeteringModule.Builder#locks}). */
  public static final String REFUSALS_LOCK_NAME = "fw-metering-refusals";

  /**
   * The key the module adds to a refused row's {@code headers} column when it has counted the row;
   * a row that has it is never counted again. The platform reads only {@code traceparent} and {@code
   * tracestate} from that column.
   */
  public static final String REFUSAL_COUNTED_KEY = "fw-usage-refusal-counted";

  /** The most refused rows one pass counts. */
  public static final int REFUSALS_PER_PASS = 200;

  /** The name of the loop that stands in for delivery with the log driver (health check {@code background:metering-log}). */
  public static final String LOG_LOOP_NAME = "metering-log";

  /** How often the log driver looks for {@code USAGE} rows. */
  public static final Duration LOG_POLL_INTERVAL = Duration.ofSeconds(1);

  /** The lease of the refusals loop's lock. */
  static final Duration REFUSALS_LEASE = Duration.ofMinutes(1);

  private static final Logger LOG = LoggerFactory.getLogger(Meters.class);
  private static final JsonMapper JSON = JsonMapper.builder().build();

  private static final int MAX_CORRELATION_LENGTH = 100;
  private static final int MAX_CACHE_ENTRIES = 10_000;
  private static final int LOG_BATCH = 500;
  private static final String UNKNOWN_CODE = "UNKNOWN";
  private static final String UNDECLARED_METER = "undeclared";
  private static final Pattern REFUSAL_CODE = Pattern.compile("^([A-Z][A-Z0-9_]{0,63}):");

  /** Marks pending USAGE rows handled (status 1, as the processor marks a row it sent) and returns them. */
  private static final String TAKE_USAGE =
      """
      UPDATE outbox_messages SET status = 1, updated_at = ?
      WHERE id IN (
        SELECT id FROM outbox_messages WHERE type = 'USAGE' AND status = 0
        ORDER BY created_at, id LIMIT ? FOR UPDATE SKIP LOCKED
      )
      RETURNING id, payload""";

  /**
   * Marks refused USAGE rows not yet counted by adding the key to their headers, and returns them.
   * Nothing the platform wrote changes; the mark and the read are one statement.
   */
  private static final String TAKE_REFUSALS =
      """
      UPDATE outbox_messages o
         SET headers = COALESCE(o.headers, '{}'::jsonb) || jsonb_build_object('%1$s', ?::text)
        FROM (SELECT id FROM outbox_messages
               WHERE type = 'USAGE' AND status IN (2, 5) AND headers -> '%1$s' IS NULL
               ORDER BY created_at, id LIMIT ? FOR UPDATE SKIP LOCKED) r
       WHERE o.id = r.id
      RETURNING o.id, o.status, COALESCE(o.error_message, ''), o.payload, COALESCE(o.client_id, '')"""
          .formatted(REFUSAL_COUNTED_KEY);

  private final Driver driver;
  private final Map<String, Meter> meters;
  private final @Nullable MeteringPlatform platform;
  private final Ids ids;
  private final InstantSource clock;
  private final Duration ttl;
  private final Duration timeout;
  private final Counter recorded;
  private final Counter checks;
  private final Counter refused;
  private final Map<CacheKey, Cached> cache = new HashMap<>();

  Meters(
      Driver driver,
      Map<String, Meter> meters,
      @Nullable MeteringPlatform platform,
      Ids ids,
      InstantSource clock,
      Duration ttl,
      Duration timeout,
      Counter recorded,
      Counter checks,
      Counter refused) {
    this.driver = driver;
    this.meters = Map.copyOf(meters);
    this.platform = platform;
    this.ids = ids;
    this.clock = clock;
    this.ttl = ttl;
    this.timeout = timeout;
    this.recorded = recorded;
    this.checks = checks;
    this.refused = refused;
  }

  /**
   * The module's driver ({@code metering.driver}).
   *
   * @return the driver
   */
  public Driver driver() {
    return driver;
  }

  // ---- recording -----------------------------------------------------------------------------

  /**
   * {@link #record(Context, Meter, long, String)} without a reference.
   *
   * @param context who is acting, for which client
   * @param meter a declared meter
   * @param quantity 1 to 1,000,000,000,000
   * @return the plan step
   * @throws IllegalArgumentException for a bug (see the other form)
   */
  public ModuleStep record(Context context, Meter meter, long quantity) {
    return write(context, meter, quantity, null);
  }

  /**
   * The plan step that records {@code quantity} on {@code meter} for the context's client (metering
   * contract section 3): one {@code USAGE} row of the outbox, written in the use case's transaction,
   * so the usage is counted exactly when the change that caused it commits, and once (the row's id
   * is the entry's id on the platform). Call it in a use case's {@code execute} and add the step to
   * the plan:
   *
   * <pre>{@code
   * return Plan.save(shipment, repository, dispatched)
   *     .andStep(meters.record(context, SHIPMENTS_DISPATCHED, 1, shipment.id().value()));
   * }</pre>
   *
   * <p>The record's instant is the clock's now, its client and correlation id the context's. It is
   * counted in {@code fw_usage_recorded_total{meter}} once the run has committed. Recording never
   * fails because of a quota: check before the work ({@link #check}). A use case that changes
   * nothing records nothing.
   *
   * @param context who is acting, for which client
   * @param meter a declared meter
   * @param quantity 1 to 1,000,000,000,000
   * @param reference the id of the thing the usage is for, at most 200 characters; never a person's
   *     name, address or e-mail
   * @return the plan step
   * @throws IllegalArgumentException for a bug in the application: the platform's own context
   *     ({@link ClientId#PLATFORM}: usage always names a client), a meter not given to the module, a
   *     quantity out of range, a reference over 200 characters or an empty one, a correlation id over
   *     100 characters
   */
  public ModuleStep record(Context context, Meter meter, long quantity, String reference) {
    if (reference.isEmpty()) {
      throw new IllegalArgumentException("metering: an empty reference; leave it out instead");
    }
    return write(context, meter, quantity, reference);
  }

  private ModuleStep write(Context context, Meter meter, long quantity, @Nullable String reference) {
    Meter declared = declared(context, meter);
    quantity(declared, quantity);
    if (reference != null && reference.codePointCount(0, reference.length()) > MAX_REFERENCE_LENGTH) {
      throw new IllegalArgumentException("metering: a reference is at most " + MAX_REFERENCE_LENGTH + " characters");
    }
    String correlation = context.correlationId().value();
    if (correlation.length() > MAX_CORRELATION_LENGTH) {
      throw new IllegalArgumentException(
          "metering: the Context's correlation id is "
              + correlation.length()
              + " characters; the platform takes at most "
              + MAX_CORRELATION_LENGTH);
    }
    String id = ids.generate();
    String payload =
        usagePayload(id, declared.code(), quantity, clock.instant(), context.client().value(), correlation, reference);
    Counter.Series series = recorded.labels(declared.code());
    // The row is written in the attempt's transaction; fw_usage_recorded_total counts it once the
    // run has committed, so an attempt that rolls back (a conflict retried, a failure) counts nothing.
    return ModuleStep.steps(
        ModuleStep.item(new OutboxItem(OutboxItem.Type.USAGE, id, payload)), ModuleStep.afterCommit(series::inc));
  }

  /**
   * The USAGE row's payload and the item of {@code POST /api/usage/batch} (contract section 4): id,
   * meter, quantity, occurredAt (as {@code Instant.toString()}), clientCode, correlationId and, when
   * set, reference, in that order, written as Jackson writes them.
   */
  static String usagePayload(
      String id,
      String meter,
      long quantity,
      Instant occurredAt,
      String clientCode,
      String correlationId,
      @Nullable String reference) {
    Map<String, Object> item = new LinkedHashMap<>();
    item.put("id", id);
    item.put("meter", meter);
    item.put("quantity", quantity);
    item.put("occurredAt", occurredAt.toString());
    item.put("clientCode", clientCode);
    item.put("correlationId", correlationId);
    if (reference != null) {
      item.put("reference", reference);
    }
    return JSON.writeValueAsString(item);
  }

  /** The declared meter, or why it cannot be used for the context. */
  private Meter declared(Context context, Meter meter) {
    if (context.client().equals(ClientId.PLATFORM)) {
      throw new IllegalArgumentException(
          "metering: usage is always for a client, and the platform's own context (ClientId.PLATFORM) names none");
    }
    Meter declared = meters.get(meter.code());
    if (declared == null || !declared.equals(meter)) {
      throw new IllegalArgumentException(
          "metering: the meter '" + meter.code() + "' was not given to MeteringModule.builder().meter(...)");
    }
    return declared;
  }

  private static void quantity(Meter meter, long quantity) {
    if (quantity < MIN_QUANTITY || quantity > MAX_QUANTITY) {
      throw new IllegalArgumentException(
          "metering: a quantity on '"
              + meter.code()
              + "' is a whole number from "
              + MIN_QUANTITY
              + " to "
              + MAX_QUANTITY
              + ", not "
              + quantity);
    }
  }

  // ---- checking ------------------------------------------------------------------------------

  /**
   * Asks whether the context's client may use {@code quantity} of {@code meter} now (metering
   * contract section 5). It is advisory, not a reservation: it reads the platform's counters as they
   * are, so two checks at one moment may both be allowed and together go over, and usage is counted
   * when its row is delivered, shortly after its commit. A limit that must hold exactly is state in
   * the application's own aggregate, not a quota.
   *
   * <p>The answer is cached in the process per client and meter for {@code metering.check.cache-ttl}
   * (an exceeded answer at most until its window ends); a cached answer makes no request and no span.
   * The platform is given {@code metering.check.timeout}; when it cannot answer, {@code when} decides.
   * With the log driver every check is allowed.
   *
   * <pre>{@code
   * meters.check(context, PAGES_RENDERED, pages, WhenUnavailable.REFUSE).throwIfRefused();
   * }</pre>
   *
   * @param context who is acting, for which client
   * @param meter a declared meter
   * @param quantity 1 to 1,000,000,000,000
   * @param when what the check answers when the platform cannot be asked
   * @return the answer
   * @throws IllegalArgumentException for a bug in the application: the platform's own context, a
   *     meter not given to the module, a quantity out of range
   */
  public Answer check(Context context, Meter meter, long quantity, WhenUnavailable when) {
    Meter declared = declared(context, meter);
    quantity(declared, quantity);
    String code = declared.code();
    if (driver == Driver.LOG || platform == null) {
      count(code, "allowed");
      return Answer.Allowed.PLAIN;
    }
    String client = context.client().value();
    CacheKey key = new CacheKey(client, code);
    Answer kept = lookup(key, quantity, clock.instant());
    if (kept != null) {
      answered(code, client, kept);
      return kept;
    }
    MeteringPlatform.Reply reply;
    try {
      reply = platform.check(new MeteringPlatform.Question(code, quantity, client), timeout);
    } catch (Exception e) {
      if (e instanceof InterruptedException) {
        Thread.currentThread().interrupt();
      }
      return unavailable(code, client, when, e);
    }
    if ((reply.exceeded() || reply.limited()) && (reply.window() == null || reply.windowEndsAt() == null)) {
      return unavailable(code, client, when, new IllegalStateException("the platform's answer names no window"));
    }
    Instant now = clock.instant();
    store(key, quantity, reply, now);
    Answer answer = answerOf(code, reply, now, false);
    answered(code, client, answer);
    return answer;
  }

  private Answer unavailable(String meter, String client, WhenUnavailable when, Exception failure) {
    count(meter, "unavailable");
    boolean allowed = when == WhenUnavailable.ALLOW;
    if (failure instanceof CheckRefusedException refusedCheck) {
      // the platform does not hold the meter or will not check for this client: a bug, logged as one
      LOG.atError()
          .addKeyValue("meter", meter)
          .addKeyValue("client", client)
          .addKeyValue("allowed", allowed)
          .addKeyValue("status", refusedCheck.status())
          .addKeyValue("code", refusedCheck.code())
          .log("usage check refused by the platform; treated as unavailable");
    } else {
      LOG.atWarn()
          .addKeyValue("meter", meter)
          .addKeyValue("client", client)
          .addKeyValue("allowed", allowed)
          .addKeyValue("error_type", failure.getClass().getName())
          .log("usage check unavailable: the platform could not be asked");
    }
    return allowed ? new Answer.Allowed(false, 0, null, null, true, false) : new Answer.Unavailable(meter);
  }

  /** Counts the answer and logs a refusal for quota at INFO with the meter, the window and the client. */
  private void answered(String meter, String client, Answer answer) {
    switch (answer) {
      case Answer.Allowed a -> count(meter, a.cached() ? "allowed_cached" : "allowed");
      case Answer.Exceeded e -> {
        count(meter, e.cached() ? "exceeded_cached" : "exceeded");
        LOG.atInfo()
            .addKeyValue("meter", meter)
            .addKeyValue("window", e.window().name())
            .addKeyValue("client", client)
            .addKeyValue("cached", e.cached())
            .log("usage check: quota exceeded");
      }
      case Answer.Unavailable u -> count(meter, "unavailable");
    }
  }

  private void count(String meter, String outcome) {
    checks.labels(meter, outcome).inc();
  }

  private static Answer answerOf(String meter, MeteringPlatform.Reply r, Instant now, boolean cached) {
    Window window = r.window();
    Instant ends = r.windowEndsAt();
    if (r.exceeded() && window != null && ends != null) {
      Duration wait = Duration.between(now, ends);
      return new Answer.Exceeded(meter, r.quota(), r.used(), window, ends, wait.isNegative() ? Duration.ZERO : wait, cached);
    }
    if (!r.limited()) {
      return new Answer.Allowed(false, 0, null, null, false, cached);
    }
    return new Answer.Allowed(true, r.remaining(), window, ends, false, cached);
  }

  // ---- the cache -----------------------------------------------------------------------------

  private record CacheKey(String client, String meter) {}

  /** A kept answer; headroom is what an allowed answer leaves for any quantity (quota minus use). */
  private record Cached(Instant until, MeteringPlatform.Reply reply, long headroom) {}

  private void store(CacheKey key, long quantity, MeteringPlatform.Reply r, Instant now) {
    if (!ttl.isPositive()) {
      return;
    }
    Instant until = now.plus(ttl);
    Instant ends = r.windowEndsAt();
    if (r.exceeded() && ends != null && ends.isBefore(until)) {
      until = ends;
    }
    if (!until.isAfter(now)) {
      return;
    }
    long headroom = !r.exceeded() && r.limited() ? r.remaining() + quantity : 0;
    synchronized (cache) {
      if (cache.size() >= MAX_CACHE_ENTRIES) {
        cache.values().removeIf(c -> !c.until().isAfter(now));
        if (cache.size() >= MAX_CACHE_ENTRIES) {
          cache.clear();
        }
      }
      cache.put(key, new Cached(until, r, headroom));
    }
  }

  /**
   * Answers from the cache when the kept answer decides it: an allowed answer with no quota, or with
   * headroom for the quantity; an exceeded answer whose window cannot take the quantity either.
   */
  private @Nullable Answer lookup(CacheKey key, long quantity, Instant now) {
    if (!ttl.isPositive()) {
      return null;
    }
    Cached c;
    synchronized (cache) {
      c = cache.get(key);
      if (c != null && !c.until().isAfter(now)) {
        cache.remove(key);
        c = null;
      }
    }
    if (c == null) {
      return null;
    }
    MeteringPlatform.Reply r = c.reply();
    if (r.exceeded()) {
      return r.used() > r.quota() - quantity ? answerOf(key.meter(), r, now, true) : null;
    }
    if (!r.limited()) {
      return new Answer.Allowed(false, 0, null, null, false, true);
    }
    if (quantity <= c.headroom()) {
      return new Answer.Allowed(true, c.headroom() - quantity, r.window(), r.windowEndsAt(), false, true);
    }
    return null;
  }

  // ---- the log driver ------------------------------------------------------------------------

  /**
   * One pass of the log driver: marks the committed USAGE rows handled and logs one INFO line for
   * each.
   *
   * @param dataSource the default database
   * @return how many rows it logged
   * @throws SQLException on a database error
   */
  int logPass(DataSource dataSource) throws SQLException {
    int n = 0;
    try (Connection connection = dataSource.getConnection()) {
      connection.setAutoCommit(true);
      try (PreparedStatement statement = connection.prepareStatement(TAKE_USAGE)) {
        statement.setTimestamp(1, Timestamp.from(clock.instant()));
        statement.setInt(2, LOG_BATCH);
        try (ResultSet rows = statement.executeQuery()) {
          while (rows.next()) {
            n++;
            String id = rows.getString(1);
            JsonNode item;
            try {
              item = JSON.readTree(rows.getString(2));
            } catch (RuntimeException e) {
              LOG.atError().addKeyValue("id", id).log("metering: a USAGE row cannot be read; marked handled");
              continue;
            }
            LOG.atInfo()
                .addKeyValue("meter", item.path("meter").asString(""))
                .addKeyValue("quantity", item.path("quantity").asLong(0))
                .addKeyValue("client", item.path("clientCode").asString(""))
                .addKeyValue("id", id)
                .log("usage recorded (log driver)");
          }
        }
      }
    }
    return n;
  }

  // ---- refused rows --------------------------------------------------------------------------

  private record Refused(String id, int status, String message, String payload, String client) {}

  /**
   * One pass of the refusals loop (contract section 4, owner ruling 2026-12-04): marks the refused
   * USAGE rows not counted before, at most {@link #REFUSALS_PER_PASS}, then counts each in {@code
   * fw_usage_refused_total{meter,code}} and logs one ERROR line for it. A row is counted after the
   * statement that marks it has committed: a process that stops in between has marked a row it did
   * not count, never the reverse.
   *
   * @param dataSource the default database
   * @return how many rows it counted
   * @throws SQLException on a database error
   */
  int refusalsPass(DataSource dataSource) throws SQLException {
    List<Refused> got = new ArrayList<>();
    try (Connection connection = dataSource.getConnection()) {
      connection.setAutoCommit(true);
      try (PreparedStatement statement = connection.prepareStatement(TAKE_REFUSALS)) {
        statement.setString(1, clock.instant().toString());
        statement.setInt(2, REFUSALS_PER_PASS);
        try (ResultSet rows = statement.executeQuery()) {
          while (rows.next()) {
            got.add(new Refused(rows.getString(1), rows.getInt(2), rows.getString(3), rows.getString(4), rows.getString(5)));
          }
        }
      }
    }
    for (Refused r : got) {
      String meter = refusedMeter(r.payload());
      String code = refusalCode(r.message());
      refused.labels(meter, code).inc();
      LOG.atError()
          .addKeyValue("id", r.id())
          .addKeyValue("meter", meter)
          .addKeyValue("code", code)
          .addKeyValue("status", r.status() == 5 ? "FORBIDDEN" : "BAD_REQUEST")
          .addKeyValue("client", r.client())
          .log("usage refused by the platform: the row is kept and not retried; this is a bug in the application");
    }
    return got.size();
  }

  /** The meter of a refused row's payload when this build declares it, else {@code undeclared}. */
  private String refusedMeter(String payload) {
    try {
      String meter = JSON.readTree(payload).path("meter").asString("");
      return meters.containsKey(meter) ? meter : UNDECLARED_METER;
    } catch (RuntimeException e) {
      return UNDECLARED_METER;
    }
  }

  /**
   * The code of a refused row's stored message: the processor's markers ({@code [blocking] }, {@code
   * [skipped by operator] }, ...) are passed over, and the code is the upper-case word before the
   * first colon, at most 64 characters; otherwise {@code UNKNOWN}. The rest of the message is never
   * used: it is the platform's text.
   */
  static String refusalCode(String message) {
    String rest = message;
    for (int i = 0; i < 3 && rest.startsWith("["); i++) {
      int end = rest.indexOf("] ");
      if (end < 0) {
        break;
      }
      rest = rest.substring(end + 2);
    }
    Matcher m = REFUSAL_CODE.matcher(rest);
    return m.find() ? m.group(1) : UNKNOWN_CODE;
  }
}
