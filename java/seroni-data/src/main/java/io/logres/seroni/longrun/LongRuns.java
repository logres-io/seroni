package io.logres.seroni.longrun;

import io.logres.seroni.config.Config;
import io.logres.seroni.config.Setting;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.ContextPlacement;
import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.ErrorLog;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Ids;
import io.logres.seroni.core.LoopOptions;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.PathParam;
import io.logres.seroni.http.QueryParam;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.openapi.OpenApi;
import io.logres.seroni.locks.LockGate;
import io.logres.seroni.locks.LockKey;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.Timer;
import io.logres.seroni.objectstore.ObjectStores;
import io.logres.seroni.partitions.Interval;
import io.logres.seroni.partitions.Key;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Retention;
import io.logres.seroni.partitions.Table;
import io.logres.seroni.push.Pushes;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.Trace;
import io.logres.seroni.usecase.DispatchJob;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.InvalidPushException;
import io.logres.seroni.usecase.OutboxWriter;
import io.logres.seroni.usecase.Push;
import io.logres.seroni.usecase.RefusedWriteException;
import io.logres.seroni.usecase.Repository;
import io.logres.seroni.usecase.Tx;
import io.logres.seroni.usecase.UseCaseError;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Types;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.spi.LoggingEventBuilder;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;

/**
 * The built module (contract sections 5 to 12): it starts runs ({@link #start}), runs their steps
 * ({@link #deliver}), reads and cancels them ({@link #read}, {@link #view}, {@link #cancel}, {@link
 * #list}, served by the module's routes), and repairs runs whose jobs were lost ({@link #repair}).
 * Provided by {@link LongRunModule}; get it with {@code app.get(LongRuns.class)}.
 *
 * <p>Register the step function of every kind in a module's {@code boot} with {@link #handle}. The
 * receiving half ({@code LongRunReceiverModule} in {@code seroni-logres}) calls {@link
 * #deliverTo} and gives each delivery of the named dispatch endpoint {@code long-runs} to {@link
 * #deliver}.
 */
public final class LongRuns {

  /** The module's id; it claims the configuration component {@code longrun}. */
  public static final String ID = "longrun";

  /** How long a delivery goes on taking steps of a run before it hands over to a follow-up job. */
  public static final Setting<Duration> DELIVERY_BUDGET =
      Setting.duration("longrun.delivery-budget")
          .withDefault(Duration.ofSeconds(10))
          .describedAs("How long a delivery goes on taking steps of a run before it hands over to a follow-up dispatch job (0s to 10m).");

  /** The wait before a failed step is tried again; doubled for each failure in a row. */
  public static final Setting<Duration> RETRY_BACKOFF =
      Setting.duration("longrun.retry-backoff")
          .withDefault(Duration.ofSeconds(5))
          .describedAs("The wait before a failed step is tried again; doubled for each failure in a row, at most 5 minutes (0s to 5m).");

  /** The shortest time between two progress pushes of one run. */
  public static final Setting<Duration> PROGRESS_INTERVAL =
      Setting.duration("longrun.progress-interval")
          .withDefault(Duration.ofSeconds(1))
          .describedAs("The shortest time between two progress pushes of one run (0s to 1m).");

  /** The largest checkpoint, and the largest parameters, of a run, in bytes of JSON. */
  public static final Setting<Integer> MAX_CHECKPOINT_BYTES =
      Setting.integer("longrun.max-checkpoint-bytes")
          .withDefault(64 * 1024)
          .describedAs("The largest checkpoint, and the largest parameters, of a run, in bytes of JSON (1024 to 1048576).");

  /** The largest result stored on a run's record, in bytes of JSON. */
  public static final Setting<Integer> MAX_RESULT_BYTES =
      Setting.integer("longrun.max-result-bytes")
          .withDefault(64 * 1024)
          .describedAs("The largest result stored on a run's record, in bytes of JSON (1024 to 1048576).");

  /** The platform's id of the dispatch pool the runs' jobs use. */
  public static final Setting<String> DISPATCH_POOL_ID =
      Setting.string("longrun.dispatch-pool-id")
          .describedAs("The platform's id of the dispatch pool the runs' jobs use.");

  /** How often the repair loop looks for runs that nothing ended at their deadline; 0s is off. */
  public static final Setting<Duration> REPAIR_INTERVAL =
      Setting.duration("longrun.repair-interval")
          .withDefault(Duration.ofHours(1))
          .describedAs("How often the repair loop looks for runs that nothing ended at their deadline (1m to 24h); 0s turns the loop off.");

  /** How long past its deadline a run must be before the repair loop ends it. */
  public static final Setting<Duration> REPAIR_GRACE =
      Setting.duration("longrun.repair-grace")
          .withDefault(Duration.ofMinutes(10))
          .describedAs(
              "How long past its deadline a run must be before the repair loop ends it, so that a deadline timer that is only late is not taken for a lost one (1m to 24h).");

  /** The longest wait before the first pass of the repair loop after start-up. */
  static volatile Duration repairFirstDelay = Duration.ofMinutes(1);

  static final PathParam<String> RUN_ID = PathParam.string("id");
  static final QueryParam<@Nullable String> KIND_QUERY = QueryParam.string("kind").optional();
  static final QueryParam<@Nullable State> STATE_QUERY = QueryParam.enumOf("state", State.class).optional();
  static final QueryParam<Boolean> ALL_QUERY = QueryParam.bool("all").defaultValue(false);
  static final QueryParam<Integer> LIMIT_QUERY = QueryParam.integer("limit").defaultValue(20);
  static final QueryParam<@Nullable String> AFTER_QUERY = QueryParam.string("after").optional();

  private static final Pattern LITERAL_PATH = Pattern.compile("(/[A-Za-z0-9._~-]+)+");
  private static final Pattern POOL_ID = Pattern.compile("[0-9A-Za-z_-]{1,17}");

  /** Partition table declaration for {@code fw_long_runs}. */
  public static Table table(Retention retention) {
    return Table.named(TABLE_NAME)
        .by(Key.byId(ID_PREFIX))
        .interval(Interval.WEEK)
        .ahead(4)
        .retention(retention);
  }

  /** Declares {@code longrun.*} settings, {@code fw_long_runs} migration, and OpenAPI operations under {@code /api}. */
  public static Declared declare(App app) {
    return declare(app, DEFAULT_BASE_PATH);
  }

  /** Declares {@code longrun.*} settings, {@code fw_long_runs} migration, and OpenAPI operations under {@code basePath}. */
  public static Declared declare(App app, String basePath) {
    String base = LITERAL_PATH.matcher(basePath).matches() ? basePath : DEFAULT_BASE_PATH;
    Operation<NoBody, RunView> getOp =
        Operation.get(base + "/long-runs/{id}", RunView.class)
            .id("getLongRun")
            .summary("Read a long-running operation")
            .tag("long-runs")
            .path(RUN_ID)
            .requiresContext()
            .error(404, "NOT_FOUND", "there is no such run, or it is not the caller's to read")
            .build();
    Operation<NoBody, RunPage> listOp =
        Operation.get(base + "/long-runs", RunPage.class)
            .id("listLongRuns")
            .summary("List long-running operations, newest first")
            .tag("long-runs")
            .query(
                KIND_QUERY,
                STATE_QUERY,
                ALL_QUERY,
                LIMIT_QUERY,
                AFTER_QUERY)
            .requiresContext()
            .error(403, "FORBIDDEN", "all=true needs the permission to read the runs of others")
            .build();
    Operation<NoBody, RunView> cancelOp =
        Operation.post(base + "/long-runs/{id}/cancel", RunView.class)
            .id("cancelLongRun")
            .summary("Ask for a long-running operation to be stopped")
            .tag("long-runs")
            .path(RUN_ID)
            .requiresContext()
            .error(403, "FORBIDDEN", "the caller may read the run but not cancel it")
            .error(404, "NOT_FOUND", "there is no such run, or it is not the caller's to read")
            .build();
    Declarer d = app.module(ID);
    d.claimComponent("longrun");
    d.declare(DELIVERY_BUDGET);
    d.declare(RETRY_BACKOFF);
    d.declare(PROGRESS_INTERVAL);
    d.declare(MAX_CHECKPOINT_BYTES);
    d.declare(MAX_RESULT_BYTES);
    d.declare(DISPATCH_POOL_ID);
    d.declare(REPAIR_INTERVAL);
    d.declare(REPAIR_GRACE);
    MigrationSet.contribute(d, LongRuns.class, "db/migration/longrun");
    OpenApi.declare(d, getOp, listOp, cancelOp);
    return new Declared(basePath, base, getOp, listOp, cancelOp);
  }

  /** Declared long-run operations returned by {@link #declare(App)}. */
  public static final class Declared {
    private final String rawBasePath;
    private final String base;
    private final Operation<NoBody, RunView> getOp;
    private final Operation<NoBody, RunPage> listOp;
    private final Operation<NoBody, RunView> cancelOp;

    private Declared(
        String rawBasePath,
        String base,
        Operation<NoBody, RunView> getOp,
        Operation<NoBody, RunPage> listOp,
        Operation<NoBody, RunView> cancelOp) {
      this.rawBasePath = rawBasePath;
      this.base = base;
      this.getOp = getOp;
      this.listOp = listOp;
      this.cancelOp = cancelOp;
    }
  }

  /** Starts a linear builder for {@link LongRuns}. */
  public static Builder builder(
      Boot boot, Declared declared, Database database, Partitions partitions) {
    return new Builder(boot, declared, database, partitions);
  }

  /** Linear builder for {@link LongRuns}. */
  public static final class Builder {
    private final Boot boot;
    private final Declared declared;
    private final Database database;
    private final Partitions partitions;
    private @Nullable String readAll;
    private @Nullable String cancelAll;
    private @Nullable Pushes pushes;
    private @Nullable ObjectStores objectStores;
    private @Nullable LockStore lockStore;
    private boolean local;
    private boolean signResults;

    private Builder(Boot boot, Declared declared, Database database, Partitions partitions) {
      this.boot = boot;
      this.declared = declared;
      this.database = database;
      this.partitions = partitions;
    }

    public Builder readAll(@Nullable String permission) {
      this.readAll = permission;
      return this;
    }

    public Builder cancelAll(@Nullable String permission) {
      this.cancelAll = permission;
      return this;
    }

    public Builder pushes(@Nullable Pushes pushes) {
      this.pushes = pushes;
      return this;
    }

    public Builder objectStores(@Nullable ObjectStores stores) {
      this.objectStores = stores;
      return this;
    }

    public Builder locks(@Nullable LockStore lockStore) {
      this.lockStore = lockStore;
      return this;
    }

    public Builder localDelivery() {
      this.local = true;
      return this;
    }

    public Builder signedResults() {
      this.signResults = true;
      return this;
    }

    /** Validates settings, registers repair/local loops, mounts routes, and returns {@link LongRuns}. */
    public LongRuns mount(Routes routes) {
      Config config = boot.config();
      List<Problem> problems = new ArrayList<>();
      if (!LITERAL_PATH.matcher(declared.rawBasePath).matches()) {
        problems.add(
            Problem.of(
                ID,
                null,
                "the base path \"" + declared.rawBasePath + "\" must be literal segments such as /api"));
      }
      Duration budget = config.get(DELIVERY_BUDGET);
      range(problems, DELIVERY_BUDGET, budget, Duration.ZERO, Duration.ofMinutes(10));
      Duration backoff = config.get(RETRY_BACKOFF);
      range(problems, RETRY_BACKOFF, backoff, Duration.ZERO, Duration.ofMinutes(5));
      Duration pushEvery = config.get(PROGRESS_INTERVAL);
      range(problems, PROGRESS_INTERVAL, pushEvery, Duration.ZERO, Duration.ofMinutes(1));
      int maxCheckpoint = config.get(MAX_CHECKPOINT_BYTES);
      if (maxCheckpoint < 1024 || maxCheckpoint > 1 << 20) {
        problems.add(
            Problem.of(
                ID,
                MAX_CHECKPOINT_BYTES.key(),
                "must be 1024 to 1048576, was " + maxCheckpoint));
      }
      int maxResult = config.get(MAX_RESULT_BYTES);
      if (maxResult < 1024 || maxResult > 1 << 20) {
        problems.add(
            Problem.of(
                ID, MAX_RESULT_BYTES.key(), "must be 1024 to 1048576, was " + maxResult));
      }
      String pool = config.find(DISPATCH_POOL_ID).orElse(null);
      if (pool != null && !POOL_ID.matcher(pool).matches()) {
        problems.add(
            Problem.of(ID, DISPATCH_POOL_ID.key(), "must match [0-9A-Za-z_-]{1,17}"));
      }
      Duration repairEvery = config.get(REPAIR_INTERVAL);
      if (!repairEvery.isZero()
          && (repairEvery.compareTo(Duration.ofMinutes(1)) < 0
              || repairEvery.compareTo(Duration.ofHours(24)) > 0)) {
        problems.add(
            Problem.of(
                ID,
                REPAIR_INTERVAL.key(),
                "must be 0s (off) or from 1m to 24h, was " + repairEvery));
      }
      Duration repairGrace = config.get(REPAIR_GRACE);
      range(problems, REPAIR_GRACE, repairGrace, Duration.ofMinutes(1), Duration.ofHours(24));
      String env = config.environment();
      if (signResults && objectStores == null) {
        problems.add(
            Problem.of(
                ID,
                null,
                "signedResults() needs objectStores(): the result route reads the object from the stores"));
      }
      if (local && !env.equals("local") && !env.equals("test")) {
        problems.add(
            Problem.of(
                ID,
                null,
                "localDelivery() delivers the runs' dispatch jobs in this process and is allowed only when APP_ENV is local or test (it is '"
                    + env
                    + "')"));
      }
      if (!partitions.tables().contains(TABLE_NAME)) {
        problems.add(
            Problem.of(
                ID,
                TABLE_NAME,
                "the table "
                    + TABLE_NAME
                    + " is not registered with the partition manager: pass Partitions with LongRuns.table(retention)"));
      }
      if (!problems.isEmpty()) {
        throw new StartupException(problems);
      }
      LongRuns runs =
          new LongRuns(
              database.pooledDataSource(),
              boot.clock(),
              boot.ids(),
              boot.metrics(),
              pushes,
              objectStores,
              new Settings(
                  budget,
                  backoff,
                  pushEvery,
                  maxCheckpoint,
                  maxResult,
                  pool,
                  repairGrace,
                  declared.base,
                  readAll,
                  cancelAll,
                  local,
                  signResults));
      if (repairEvery.compareTo(Duration.ZERO) > 0) {
        Duration first =
            repairEvery.compareTo(repairFirstDelay) < 0
                ? repairEvery
                : repairFirstDelay;
        LoopOptions opts =
            LoopOptions.every(repairEvery)
                .initialDelay(first)
                .jitter(repairEvery.dividedBy(10));
        if (lockStore != null) {
          opts =
              opts.gatedBy(LockGate.of(lockStore, LockKey.service(REPAIR_LOCK_NAME), REPAIR_LEASE));
        }
        boot.background().loop(REPAIR_LOOP_NAME, opts, tick -> runs.repair());
      }
      Routes own = routes.forModule(ID);
      own.bind(declared.getOp, request -> runs.view(request.context(), request.path(RUN_ID)));
      own.bind(
          declared.listOp,
          request -> {
            int limit = request.query(LIMIT_QUERY);
            if (limit < 1 || limit > 100) {
              return Outcome.failed(400, "VALIDATION", "limit must be 1 to 100");
            }
            return runs.list(
                request.context(),
                new ListOptions(
                    request.query(KIND_QUERY),
                    request.query(STATE_QUERY),
                    request.query(ALL_QUERY),
                    limit,
                    request.query(AFTER_QUERY)));
          });
      own.bind(
          declared.cancelOp,
          request -> runs.cancel(request.context(), request.path(RUN_ID)));
      if (objectStores != null) {
        own.get(
            declared.base + "/long-runs/{id}/result",
            new ResultRoute(runs),
            RouteOptions.requiresContext());
      }
      if (local) {
        String application = boot.appName();
        LocalDriver driver = new LocalDriver(runs, application);
        runs.deliverLocally(application);
        boot.background()
            .loop(
                LOCAL_LOOP_NAME,
                LoopOptions.every(LOCAL_POLL_INTERVAL),
                tick -> driver.poll(tick::stopping));
      }
      return runs;
    }

    private static void range(
        List<Problem> problems,
        Setting<Duration> setting,
        Duration value,
        Duration min,
        Duration max) {
      if (value.compareTo(min) < 0 || value.compareTo(max) > 0) {
        problems.add(
            Problem.of(ID, setting.key(), "must be " + min + " to " + max + ", was " + value));
      }
    }
  }

  /** The table of the runs. */
  public static final String TABLE_NAME = "fw_long_runs";

  /** The prefix of a run's id: {@code run_<TSID>}. The table is partitioned on it. */
  public static final String ID_PREFIX = "run";

  /** The named dispatch endpoint the runs' jobs are delivered to. */
  public static final String ENDPOINT_NAME = "long-runs";

  /** The path the routes are served under unless {@link LongRunModule.Builder#basePath} says otherwise. */
  public static final String DEFAULT_BASE_PATH = "/api";

  /**
   * The type of the push written when a run changes. Its data is {@code
   * {"id","kind","state","done","total","steps"}}: a hint to read the run again, never the run.
   */
  public static final String PUSH_TYPE = "long-run.changed";

  /** The entity type of a run in the audit row of the use case that started it. */
  public static final String AUDIT_ENTITY_TYPE = "LongRun";

  /** The BUSINESS_RULE code of a start refused because the client has the kind's maxActive runs. */
  public static final String CODE_LIMIT = "LONG_RUN_LIMIT";

  /** The VALIDATION code of a start whose parameters are larger than longrun.max-checkpoint-bytes. */
  public static final String CODE_PARAMS_TOO_LARGE = "LONG_RUN_PARAMS_TOO_LARGE";

  /** A failed run's code: one step failed every attempt the kind allows. */
  public static final String CODE_STEP_FAILED = "STEP_FAILED";

  /** A failed run's code: the run was not finished at its time limit. */
  public static final String CODE_TIMED_OUT = "TIMED_OUT";

  /** A failed run's code: the stored parameters no longer read as the kind's type. */
  public static final String CODE_PARAMS_INVALID = "PARAMS_INVALID";

  /** A failed run's code: the stored checkpoint no longer reads, or a new one cannot be written. */
  public static final String CODE_CHECKPOINT_INVALID = "CHECKPOINT_INVALID";

  /** A failed run's code: a checkpoint over longrun.max-checkpoint-bytes. */
  public static final String CODE_CHECKPOINT_TOO_LARGE = "CHECKPOINT_TOO_LARGE";

  /** A failed run's code: a result over longrun.max-result-bytes. */
  public static final String CODE_RESULT_TOO_LARGE = "RESULT_TOO_LARGE";

  /** A failed run's code: negative progress counts, or a detail that is not a small JSON object. */
  public static final String CODE_PROGRESS_INVALID = "PROGRESS_INVALID";

  /** A failed run's code: a result that cannot be written, or a result object that breaks a rule. */
  public static final String CODE_RESULT_INVALID = "RESULT_INVALID";

  /** The name of the repair loop (health check {@code background:long-runs-repair}). */
  public static final String REPAIR_LOOP_NAME = "long-runs-repair";

  /** The service lock that admits one replica to a pass of the repair loop. */
  public static final String REPAIR_LOCK_NAME = "fw-long-runs-repair";

  /** The principal the repair loop acts as when it ends a run. */
  public static final String REPAIR_PRINCIPAL = "svc_longrun_repair";

  /** The name of the loop that delivers the runs' jobs in process (local driver only). */
  public static final String LOCAL_LOOP_NAME = "long-runs-local";

  /**
   * The target written on the jobs of a module that delivers them itself. Its host can never be
   * resolved (RFC 2606), so a platform later pointed at the same outbox cannot deliver these rows.
   */
  public static final URI LOCAL_TARGET = URI.create("http://long-runs.invalid/dispatch/" + ENDPOINT_NAME);

  /**
   * How long the signed URL of a result works ({@link LongRunModule.Builder#signedResults()}). It is
   * short because the result route makes a new one for every request it allows.
   */
  public static final Duration RESULT_LINK_EXPIRY = Duration.ofMinutes(1);

  /** The principal the local deliveries run as. */
  public static final String LOCAL_PRINCIPAL = "svc_longrun_local";

  /** How often the local driver looks for jobs that are due. */
  public static final Duration LOCAL_POLL_INTERVAL = Duration.ofMillis(250);

  static final Duration BUSY_DELAY = Duration.ofSeconds(2);
  static final Duration UNKNOWN_KIND_DELAY = Duration.ofSeconds(30);
  static final Duration MAX_BACKOFF = Duration.ofMinutes(5);
  static final Duration REPAIR_LEASE = Duration.ofMinutes(5);
  static final int REPAIR_PAGE = 100;

  static final String TIMED_OUT_MESSAGE = "This took longer than it is allowed to and was stopped.";
  static final String STEP_FAILED_MESSAGE =
      "This could not be completed. Try again, and contact support if it keeps failing.";
  static final String LIMIT_MESSAGE = "Too many of these are already in progress. Wait for one to finish, or cancel one.";
  static final String NO_SUCH_RUN = "There is no such run.";

  /** The stand-in in a topic for the principal of a run that none started. */
  private static final String NO_PRINCIPAL = "_";

  private static final Pattern ERROR_CODE = Pattern.compile("[A-Z][A-Z0-9_]{0,99}");

  private static final Logger LOG = LoggerFactory.getLogger(LongRuns.class);

  // ---- statements (contract section 3; the Go build's record.go) --------------------------------

  private static final String INSERT_RUN =
      "INSERT INTO fw_long_runs (id, client_id, kind, state, principal_id, correlation_id, created_at, updated_at, deadline_at, params) "
          + "VALUES (?, ?, ?, 'QUEUED', ?, ?, ?, ?, ?, ?::jsonb)";
  /** Serialises the starts of one client and kind, so that the count below is exact. */
  private static final String LOCK_KIND = "SELECT pg_advisory_xact_lock(hashtextextended('fw-long-runs:' || ? || ':' || ?, 0))";
  private static final String COUNT_ACTIVE =
      "SELECT count(*) FROM fw_long_runs WHERE client_id = ? AND kind = ? AND state IN ('QUEUED', 'RUNNING')";
  /** The worker's lock on one run, for the length of a step; it never waits. */
  private static final String LOCK_RUN = "SELECT pg_try_advisory_xact_lock(hashtextextended('fw-long-run:' || ?, 0))";
  private static final String MARK_RUNNING =
      "UPDATE fw_long_runs SET state = 'RUNNING', started_at = ?, updated_at = ? WHERE id = ? AND client_id = ? AND state = 'QUEUED'";
  private static final String SAVE_CHECKPOINT =
      "UPDATE fw_long_runs SET checkpoint = ?::jsonb, progress_done = ?, progress_total = ?, progress_detail = ?::jsonb, "
          + "steps = steps + 1, step_failures = 0, next_attempt_at = NULL, dispatch_seq = ?, updated_at = ? "
          + "WHERE id = ? AND client_id = ? AND state = 'RUNNING' AND steps = ? AND dispatch_seq = ?";
  private static final String SAVE_SUCCESS =
      "UPDATE fw_long_runs SET state = 'SUCCEEDED', result = ?::jsonb, result_store = ?, result_key = ?, "
          + "result_content_type = ?, result_filename = ?, result_bytes = ?, steps = steps + 1, step_failures = 0, "
          + "progress_done = CASE WHEN progress_total > 0 THEN progress_total ELSE progress_done END, "
          + "next_attempt_at = NULL, finished_at = ?, updated_at = ? "
          + "WHERE id = ? AND client_id = ? AND state = 'RUNNING' AND steps = ? AND dispatch_seq = ?";
  /** Ends a run without a result: FAILED or CANCELLED, from QUEUED or RUNNING. */
  private static final String SAVE_END =
      "UPDATE fw_long_runs SET state = ?, error_code = ?, error_message = ?, steps = steps + ?, next_attempt_at = NULL, "
          + "finished_at = ?, updated_at = ? "
          + "WHERE id = ? AND client_id = ? AND state IN ('QUEUED', 'RUNNING') AND steps = ? AND dispatch_seq = ?";
  private static final String SAVE_RETRY =
      "UPDATE fw_long_runs SET step_failures = step_failures + 1, next_attempt_at = ?, dispatch_seq = dispatch_seq + 1, updated_at = ? "
          + "WHERE id = ? AND client_id = ? AND state = 'RUNNING' AND steps = ? AND dispatch_seq = ?";
  private static final String MARK_PUSHED = "UPDATE fw_long_runs SET progress_pushed_at = ? WHERE id = ? AND client_id = ?";
  private static final String REQUEST_CANCEL =
      "UPDATE fw_long_runs SET cancel_requested_at = ?, cancel_requested_by = ?, updated_at = ? "
          + "WHERE id = ? AND client_id = ? AND state IN ('QUEUED', 'RUNNING') AND cancel_requested_at IS NULL";
  /**
   * The repair loop's look (contract section 9.1): the active runs whose deadline passed, a page at a
   * time. The condition on the state is the one of the partial index fw_long_runs_active, so each
   * partition is read through that index and the look costs what the active runs cost.
   */
  static final String SELECT_OVERDUE =
      "SELECT id, client_id, kind, correlation_id FROM fw_long_runs "
          + "WHERE state IN ('QUEUED', 'RUNNING') AND deadline_at < ? AND id > ? ORDER BY id LIMIT ?";

  /** The module's settings and facts of code. */
  record Settings(
      Duration budget,
      Duration backoff,
      Duration pushEvery,
      int maxCheckpoint,
      int maxResult,
      @Nullable String pool,
      Duration repairGrace,
      String base,
      @Nullable String readAll,
      @Nullable String cancelAll,
      boolean local,
      boolean signResults) {}

  /** Where the runs' jobs are delivered: the application's code and the endpoint's address. */
  private record Endpoint(String application, URI target) {}

  private final DataSource dataSource;
  private final InstantSource clock;
  private final Ids ids;
  private final Events events;
  private final OutboxWriter outbox;
  private final @Nullable Pushes pushes;
  private final @Nullable ObjectStores stores;
  private final Settings settings;
  private final Map<String, Work<?, ?, ?>> kinds = new ConcurrentHashMap<>();
  private final Repository<RunId, LongRun> starter = new Starter();
  private volatile @Nullable Endpoint endpoint;

  private final Counter started;
  private final Counter finished;
  private final Counter stepped;
  private final Timer stepTime;
  private final Counter repaired;

  LongRuns(
      DataSource dataSource,
      InstantSource clock,
      Ids ids,
      Metrics metrics,
      @Nullable Pushes pushes,
      @Nullable ObjectStores stores,
      Settings settings) {
    this.dataSource = dataSource;
    this.clock = clock;
    this.ids = ids;
    this.events = new Events(clock, ids);
    this.outbox = new OutboxWriter(ids, clock);
    this.pushes = pushes;
    this.stores = stores;
    this.settings = settings;
    this.started = metrics.counter("fw_longrun_started_total", "Long runs a delivery has reached.", "kind");
    this.finished = metrics.counter("fw_longrun_finished_total", "Long runs that ended, by state.", "kind", "state");
    this.stepped = metrics.counter("fw_longrun_steps_total", "Steps of long runs, by outcome.", "kind", "outcome");
    this.stepTime = metrics.timer("fw_longrun_step_duration_seconds", "How long a step of a long run took.", "kind");
    this.repaired =
        metrics.counter(
            "fw_longrun_repaired_total",
            "Long runs the repair loop ended because nothing had ended them at their deadline. Above zero means dispatch jobs of the runs were lost.",
            "kind");
  }

  DataSource dataSource() {
    return dataSource;
  }

  InstantSource clock() {
    return clock;
  }

  Settings settings() {
    return settings;
  }

  @Nullable ObjectStores stores() {
    return stores;
  }

  /**
   * The object stores the module was given ({@code LongRunModule.Builder.objectStores()}), the stores
   * a run's result object is read from; empty without them. The client lifecycle's purge deletes a
   * client's result objects in them.
   *
   * @return the stores, or empty
   */
  public Optional<ObjectStores> objectStores() {
    return Optional.ofNullable(stores);
  }

  Repository<RunId, LongRun> starter() {
    return starter;
  }

  // ---- kinds and the endpoint ------------------------------------------------------------------

  /**
   * Registers the step function of a kind: the work. Call it in a module's {@code boot}, once per
   * kind.
   *
   * @param <P> the parameters
   * @param <C> the checkpoint
   * @param <R> the result
   * @param kind the kind
   * @param step its step function
   * @throws StartupException when the kind's name or limits break a rule, or the kind is handled
   *     twice
   */
  public <P, C, R> void handle(Kind<P, C, R> kind, StepFunction<P, C, R> step) {
    List<String> problems = kind.problems();
    if (!problems.isEmpty()) {
      List<Problem> out = new ArrayList<>();
      for (String p : problems) {
        out.add(Problem.of(ID, "kind " + kind.name(), p));
      }
      throw new StartupException(out);
    }
    if (kinds.putIfAbsent(kind.name(), new Work<>(kind, step)) != null) {
      throw new StartupException(
          List.of(Problem.of(ID, "kind " + kind.name(), "the kind '" + kind.name() + "' is handled twice")));
    }
  }

  /**
   * Tells the module where the platform delivers the runs' dispatch jobs. {@code
   * LongRunReceiverModule} calls it; until it is called no run can be started, unless the module
   * delivers the jobs itself ({@link LongRunModule.Builder#localDelivery()}), and then it fails: a
   * run has one deliverer.
   *
   * @param application the application's code on the platform: the first segment of every job's code
   *     and of the type of the event of a run that ended
   * @param target the absolute address of the named dispatch endpoint
   * @throws IllegalStateException when the module delivers the jobs itself
   * @throws IllegalArgumentException when the code or the address is not one a dispatch job accepts
   */
  public void deliverTo(String application, URI target) {
    if (settings.local()) {
      throw new IllegalStateException(
          "longrun: the module was built with localDelivery() and delivers the runs' dispatch jobs in this process; the platform cannot deliver them too");
    }
    try {
      // the checks are the dispatch job's own: a code and a target it accepts
      DispatchJob.builder(application + ":long-run:check", target).payload("{}", "application/json").build();
      new EventType(application, "long-run", "run", "ended");
    } catch (IllegalArgumentException e) {
      throw new IllegalArgumentException("longrun: " + e.getMessage(), e);
    }
    endpoint = new Endpoint(application, target);
  }

  /** Makes the module its own deliverer (the local driver): the jobs name {@link #LOCAL_TARGET}. */
  void deliverLocally(String application) {
    endpoint = new Endpoint(application, LOCAL_TARGET);
  }

  /**
   * Whether the module delivers the runs' dispatch jobs itself ({@link
   * LongRunModule.Builder#localDelivery()}). The receiving half reads it to refuse to deliver them
   * too.
   *
   * @return true with the local driver
   */
  public boolean deliversLocally() {
    return settings.local();
  }

  /**
   * The dispatch-code pattern of every job of the runs of one application: {@code
   * {application}:long-run:*}. The receiving half registers its handler for it.
   *
   * @param application the application's code
   * @return the pattern
   */
  public static String jobCodePattern(String application) {
    return application + ":long-run:*";
  }

  /**
   * The push topic pattern of the runs a subscriber started itself: {@code
   * {application}:long-run:{principal}:{run}}. Declare it with the push module to let every signed-in
   * principal follow its own runs and nobody else's (the gateway applies the rule): {@code
   * Pushes.builder(...).topic(LongRuns.ownTopicPattern("orders"), ...)}.
   *
   * @param application the application's code
   * @return the pattern
   */
  public static String ownTopicPattern(String application) {
    return application + ":long-run:{principal}:{run}";
  }

  /**
   * The push topic pattern of every run of the subscriber's client: {@code
   * {application}:long-run:{owner}:{run}}. Declare it with a required permission, the one given to
   * {@link LongRunModule.Builder#readAll}.
   *
   * @param application the application's code
   * @return the pattern
   */
  public static String anyTopicPattern(String application) {
    return application + ":long-run:{owner}:{run}";
  }

  /**
   * The path of a run's read route: {@code {base}/long-runs/{id}}.
   *
   * @param id the run's id
   * @return the path
   */
  public String path(String id) {
    return settings.base() + "/long-runs/" + id;
  }

  private Endpoint requireEndpoint() {
    Endpoint e = endpoint;
    if (e == null) {
      throw new IllegalStateException(
          "longrun: nothing delivers the runs' dispatch jobs: add LongRunReceiverModule (seroni-logres) to the application"
              + " (a run cannot be started while the FlowCatalyst module is disabled, unless APP_ENV is local or test and the"
              + " module is built with localDelivery())");
    }
    return e;
  }

  // ---- starting (contract section 5) -----------------------------------------------------------

  /**
   * Prepares a run of a kind with its parameters, for the client of the context, started by its
   * principal. Call it in a use case's {@code execute} and put the {@link Starting.Started} in the
   * plan. It writes nothing itself.
   *
   * @param <P> the parameters
   * @param <C> the checkpoint
   * @param <R> the result
   * @param context who is acting, for which client
   * @param kind the kind
   * @param params what the run is asked to do
   * @return the run to start, or {@link Starting.Refused} ({@code VALIDATION} / {@code
   *     LONG_RUN_PARAMS_TOO_LARGE}) when the parameters are larger than {@code
   *     longrun.max-checkpoint-bytes}
   * @throws IllegalStateException when the kind has no step function ({@link #handle}), or when
   *     nothing delivers the runs' jobs
   * @throws IllegalArgumentException when the parameters cannot be written as JSON
   */
  public <P, C, R> Starting start(Context context, Kind<P, C, R> kind, P params) {
    Work<?, ?, ?> work = kinds.get(kind.name());
    if (work == null) {
      throw new IllegalStateException(
          "longrun: the kind '" + kind.name() + "' has no step function in this application (LongRuns.handle in a module's boot)");
    }
    requireEndpoint();
    String text;
    try {
      text = LongRunJson.encode(params);
    } catch (JacksonException e) {
      throw new IllegalArgumentException(
          "longrun: the parameters of a '" + kind.name() + "' run cannot be written as JSON: " + e.getOriginalMessage(), e);
    }
    if (bytes(text) > settings.maxCheckpoint()) {
      return new Starting.Refused(
          UseCaseError.validation(CODE_PARAMS_TOO_LARGE, "The request is too large to be run in the background."));
    }
    // the limits are those of the kind as it was handled
    return new Starting.Started(new LongRun(new RunId(ids.generate(ID_PREFIX)), work.kind(), text, context, this));
  }

  /**
   * The repository of the start step. A run is only ever inserted by a plan: it is read by {@link
   * #read} and changed by the worker, never by a use case's update or delete.
   */
  private final class Starter implements Repository<RunId, LongRun> {

    @Override
    public Optional<LongRun> find(io.logres.seroni.database.Database db, ClientId client, RunId id) {
      return Optional.empty();
    }

    @Override
    public void insert(Tx tx, LongRun run) throws SQLException {
      insertRun(tx, run);
    }

    @Override
    public int update(Tx tx, LongRun run) {
      throw new IllegalStateException("longrun: a run is changed by its worker, not by a plan step");
    }

    @Override
    public int delete(Tx tx, LongRun run) {
      throw new IllegalStateException("longrun: a run is changed by its worker, not by a plan step");
    }
  }

  /** The start step (contract section 5): the limit, the record, the two jobs. */
  private void insertRun(Tx tx, LongRun run) throws SQLException {
    Connection c = tx.connection();
    Kind<?, ?, ?> kind = run.kind();
    String client = run.client().value();
    try (PreparedStatement ps = c.prepareStatement(LOCK_KIND)) {
      ps.setString(1, client);
      ps.setString(2, kind.name());
      ps.executeQuery().close();
    }
    long active;
    try (PreparedStatement ps = c.prepareStatement(COUNT_ACTIVE)) {
      ps.setString(1, client);
      ps.setString(2, kind.name());
      try (ResultSet rs = ps.executeQuery()) {
        rs.next();
        active = rs.getLong(1);
      }
    }
    if (active >= kind.maxActive()) {
      throw new RefusedWriteException(
          UseCaseError.businessRule(CODE_LIMIT, LIMIT_MESSAGE)
              .withDetails(Map.of("kind", kind.name(), "limit", String.valueOf(kind.maxActive()))));
    }
    Instant now = clock.instant();
    Instant deadline = now.plus(kind.timeLimit());
    PrincipalId principal = run.context().principal();
    String id = run.id().value();
    update(
        c,
        INSERT_RUN,
        id,
        client,
        kind.name(),
        principal == null ? null : principal.value(),
        run.context().correlationId().value(),
        now,
        now,
        deadline,
        run.params());
    DispatchJob work = workJob(kind.name(), id, 1, null);
    DispatchJob timer = deadlineJob(kind.name(), id, deadline);
    outbox.writeDispatchJobs(tx, run.context(), List.of(work, timer));
  }

  /** The job that runs steps of a run: seq says which job it is; a null time delivers at once. */
  private DispatchJob workJob(String kind, String run, int seq, @Nullable Instant at) {
    Endpoint e = requireEndpoint();
    DispatchJob.Builder b =
        DispatchJob.builder(e.application() + ":long-run:" + kind, e.target())
            .payload(Delivery.work(run, seq).toJson(), "application/json")
            .messageGroup(run)
            .idempotencyKey(run + ":" + seq)
            .externalId(run);
    if (at != null) {
      b.scheduledFor(at);
    }
    String pool = settings.pool();
    if (pool != null) {
      b.dispatchPoolId(pool);
    }
    return b.build();
  }

  /**
   * The durable timer of a run's time limit. It is in no message group: a job held until its time
   * must not hold up the run's other jobs.
   */
  private DispatchJob deadlineJob(String kind, String run, Instant at) {
    Endpoint e = requireEndpoint();
    DispatchJob.Builder b =
        DispatchJob.builder(e.application() + ":long-run:" + kind, e.target())
            .payload(Delivery.deadline(run).toJson(), "application/json")
            .idempotencyKey(run + ":deadline")
            .externalId(run)
            .scheduledFor(at);
    String pool = settings.pool();
    if (pool != null) {
      b.dispatchPoolId(pool);
    }
    return b.build();
  }

  // ---- the worker (contract section 6) ---------------------------------------------------------

  /** What one transaction of a delivery came to. */
  record Turn(boolean again, Disposition answer, @Nullable String kind, @Nullable State state, boolean ended) {

    static Turn ack() {
      return new Turn(false, Disposition.ack(), null, null, false);
    }

    static Turn at(String kind, State state) {
      return new Turn(false, Disposition.ack(), kind, state, false);
    }

    Turn answering(Disposition value) {
      return new Turn(again, value, kind, state, ended);
    }
  }

  /**
   * Runs what one dispatch job of a run asks for (contract section 6): the steps of the run, one
   * after the other, each in its own transaction, until the run ends or the delivery has used {@code
   * longrun.delivery-budget} and hands over to a follow-up job; or, for the deadline timer, the end
   * of a run that is still unfinished. The run is read for the context's client and no other.
   *
   * <p>The receiving half answers Ack or Defer as the disposition says. A step that fails is not an
   * exception here: it is recorded on the run and tried again by a follow-up job.
   *
   * @param context the delivery's context
   * @param delivery the job's payload
   * @return what to answer the platform
   * @throws SQLException when the delivery could not be recorded (the database is unavailable):
   *     answer 503, and the platform delivers the job again
   */
  public Disposition deliver(Context context, Delivery delivery) throws SQLException {
    return deliverTurn(context, delivery).answer();
  }

  /** {@link #deliver} with the last turn, which says what it came to (the repair loop reads it). */
  Turn deliverTurn(Context context, Delivery delivery) throws SQLException {
    if (delivery.run().isEmpty()) {
      LOG.warn("long run: a delivery names no run; acknowledged");
      return Turn.ack();
    }
    Span span = Trace.current();
    span.set(Attr.string("fw.longrun.id", delivery.run()));
    Instant began = clock.instant();
    while (true) {
      Turn t = turn(context, delivery, began);
      String kind = t.kind();
      State state = t.state();
      if (kind != null && state != null) {
        span.set(Attr.string("fw.longrun.kind", kind), Attr.string("fw.longrun.state", state.name()));
      }
      if (!t.again()) {
        return t;
      }
    }
  }

  /** One transaction of a delivery: the lock, the record, one decision or one step. */
  private Turn turn(Context cx, Delivery d, Instant began) throws SQLException {
    try (Connection c = dataSource.getConnection()) {
      c.setAutoCommit(false);
      try {
        if (!tryLock(c, d.run())) {
          return Turn.ack().answering(Disposition.retryIn(BUSY_DELAY));
        }
        RunRow rec = RunRow.read(c, d.run(), cx.client());
        if (rec == null) {
          LOG.atWarn().addKeyValue("run", d.run()).log("long run: a delivery names a run this client does not have; acknowledged");
          return Turn.ack();
        }
        Turn here = Turn.at(rec.kind(), rec.state());
        if (rec.state().terminal()) {
          return here;
        }
        Instant now = clock.instant();
        if (d.deadline()) {
          if (now.isBefore(rec.deadlineAt())) {
            return here.answering(Disposition.retryIn(Duration.between(now, rec.deadlineAt())));
          }
          return end(cx, c, rec, State.FAILED, CODE_TIMED_OUT, TIMED_OUT_MESSAGE, 0, now);
        }
        if (d.seq() < rec.dispatchSeq()) {
          // superseded by a hand-over: a duplicate, or a redelivery after a lost response
          return here;
        }
        if (d.seq() > rec.dispatchSeq()) {
          LOG.atError()
              .addKeyValue("run", rec.id())
              .addKeyValue("seq", d.seq())
              .addKeyValue("record_seq", rec.dispatchSeq())
              .log("long run: a job is numbered above its record; acknowledged");
          return here;
        }
        if (rec.cancelAt() != null) {
          return end(cx, c, rec, State.CANCELLED, null, null, 0, now);
        }
        if (!now.isBefore(rec.deadlineAt())) {
          return end(cx, c, rec, State.FAILED, CODE_TIMED_OUT, TIMED_OUT_MESSAGE, 0, now);
        }
        Instant next = rec.nextAttemptAt();
        if (next != null && now.isBefore(next)) {
          return here.answering(Disposition.retryIn(Duration.between(now, next)));
        }
        Work<?, ?, ?> w = kinds.get(rec.kind());
        if (w == null) {
          LOG.atWarn()
              .addKeyValue("run", rec.id())
              .addKeyValue("kind", rec.kind())
              .log("long run: this process has no step function for the run's kind; deferred");
          return here.answering(Disposition.retryIn(UNKNOWN_KIND_DELAY));
        }
        if (rec.state() == State.QUEUED) {
          one(update(c, MARK_RUNNING, now, now, rec.id(), rec.client()));
          RunRow running = rec.withState(State.RUNNING);
          push(cx, c, running, now, true);
          c.commit();
          started.labels(rec.kind()).inc();
          return new Turn(true, Disposition.ack(), rec.kind(), State.RUNNING, false);
        }
        return step(cx, c, rec, w, began);
      } finally {
        rollbackQuietly(c); // nothing after a commit
      }
    }
  }

  /** Runs one step of a run in the transaction and writes what it decided. */
  private Turn step(Context cx, Connection c, RunRow rec, Work<?, ?, ?> w, Instant began) throws SQLException {
    Span span = Trace.current();
    Instant stepBegan = clock.instant();
    StepOutput out;
    try {
      out = w.run(cx, rec, Tx.of(c), settings);
    } catch (Exception e) {
      stepTime.labels(rec.kind()).record(Duration.between(stepBegan, clock.instant()));
      // what the step wrote is undone before the failure is recorded
      rollbackQuietly(c);
      span.event("step", Attr.integer("number", rec.steps()), Attr.string("outcome", "error"));
      stepped.labels(rec.kind(), "error").inc();
      boolean interrupted = Thread.interrupted(); // record the failure even when the delivery was cut short
      try {
        return failed(cx, rec, e);
      } finally {
        if (interrupted) {
          Thread.currentThread().interrupt();
        }
      }
    }
    Instant now = clock.instant();
    stepTime.labels(rec.kind()).record(Duration.between(stepBegan, now));
    switch (out) {
      case StepOutput.Done done -> {
        ResultObject o = done.object();
        one(
            update(
                c,
                SAVE_SUCCESS,
                done.result(),
                o == null ? null : o.store(),
                o == null ? null : o.key(),
                o == null ? null : blankToNull(o.contentType()),
                o == null ? null : blankToNull(o.fileName()),
                o == null ? null : o.bytes(),
                now,
                now,
                rec.id(),
                rec.client(),
                rec.steps(),
                rec.dispatchSeq()));
        RunRow ended =
            rec.withState(State.SUCCEEDED).withSteps(rec.steps() + 1, rec.total() > 0 ? rec.total() : rec.done(), rec.total());
        finish(cx, c, ended, null, now);
        c.commit();
        span.event("step", Attr.integer("number", rec.steps()), Attr.string("outcome", "succeeded"));
        stepped.labels(rec.kind(), "succeeded").inc();
        ended(ended, null, now);
        return new Turn(false, Disposition.ack(), rec.kind(), State.SUCCEEDED, true);
      }
      case StepOutput.Fail fail -> {
        Turn t = end(cx, c, rec, State.FAILED, fail.code(), fail.message(), 1, now);
        span.event("step", Attr.integer("number", rec.steps()), Attr.string("outcome", "failed"));
        stepped.labels(rec.kind(), "failed").inc();
        return t;
      }
      case StepOutput.Continue more -> {
        // more to do: save the checkpoint, and hand over when the delivery has gone on long enough
        boolean handOver = Duration.between(began, now).compareTo(settings.budget()) >= 0;
        int seq = rec.dispatchSeq();
        if (handOver) {
          seq++;
          outbox.writeDispatchJobs(Tx.of(c), cx, List.of(workJob(rec.kind(), rec.id(), seq, null)));
        }
        one(
            update(
                c,
                SAVE_CHECKPOINT,
                more.checkpoint(),
                more.done(),
                more.total(),
                more.detail(),
                seq,
                now,
                rec.id(),
                rec.client(),
                rec.steps(),
                rec.dispatchSeq()));
        RunRow saved = rec.withSteps(rec.steps() + 1, more.done(), more.total());
        push(cx, c, saved, now, false);
        c.commit();
        span.event("step", Attr.integer("number", rec.steps()), Attr.string("outcome", "continued"));
        stepped.labels(rec.kind(), "continued").inc();
        if (handOver) {
          LOG.atDebug()
              .addKeyValue("run", rec.id())
              .addKeyValue("kind", rec.kind())
              .addKeyValue("steps", saved.steps())
              .addKeyValue("seq", seq)
              .log("long run handed over to a follow-up job");
          return Turn.at(rec.kind(), State.RUNNING);
        }
        return new Turn(true, Disposition.ack(), rec.kind(), State.RUNNING, false);
      }
    }
  }

  /**
   * Makes a run FAILED or CANCELLED in the transaction and commits. {@code stepsTaken} is 1 when a
   * step decided it. It is the one way a run ends without a result: a worker's delivery, the
   * deadline timer and the repair loop all come through it.
   */
  private Turn end(
      Context cx,
      Connection c,
      RunRow rec,
      State state,
      @Nullable String code,
      @Nullable String message,
      int stepsTaken,
      Instant now)
      throws SQLException {
    one(
        update(
            c,
            SAVE_END,
            state.name(),
            code,
            message,
            stepsTaken,
            now,
            now,
            rec.id(),
            rec.client(),
            rec.steps(),
            rec.dispatchSeq()));
    RunRow ended = rec.withState(state).withSteps(rec.steps() + stepsTaken, rec.done(), rec.total());
    finish(cx, c, ended, code, now);
    c.commit();
    ended(ended, code, now);
    return new Turn(false, Disposition.ack(), rec.kind(), state, true);
  }

  /**
   * Writes, in the transaction whose guarded update just ended a run, what every ending writes: the
   * push of the change of state and the run's end event (contract section 10a). The guarded update
   * changed exactly one row, so a run has one ending and one event.
   */
  private void finish(Context cx, Connection c, RunRow rec, @Nullable String code, Instant now) throws SQLException {
    push(cx, c, rec, now, true);
    emitEnded(cx, c, rec, code, now);
  }

  /**
   * Records a failed attempt of a step, in a transaction of its own (contract section 7): a retry by
   * a follow-up job after a backoff, or the end of the run when the kind's attempts are used up. A
   * stored value that cannot be used and an outcome a step may not return end the run at once.
   */
  private Turn failed(Context cx, RunRow rec, Exception cause) throws SQLException {
    Work<?, ?, ?> w = kinds.get(rec.kind());
    int attempts = w == null ? Kind.DEFAULT_STEP_ATTEMPTS : w.kind().stepAttempts();
    String code = null;
    if (cause instanceof Fatal fatal) {
      code = fatal.code();
    } else if (rec.stepFailures() + 1 >= attempts) {
      code = CODE_STEP_FAILED;
    }
    try (Connection c = dataSource.getConnection()) {
      c.setAutoCommit(false);
      try {
        if (!tryLock(c, rec.id())) {
          // another delivery of the same job took the step up in the meantime: it decides
          return Turn.at(rec.kind(), rec.state());
        }
        Instant now = clock.instant();
        if (code != null) {
          int n =
              update(
                  c,
                  SAVE_END,
                  State.FAILED.name(),
                  code,
                  STEP_FAILED_MESSAGE,
                  0,
                  now,
                  now,
                  rec.id(),
                  rec.client(),
                  rec.steps(),
                  rec.dispatchSeq());
          if (n == 0) {
            // the run moved on under another delivery: nothing to record
            return Turn.at(rec.kind(), rec.state());
          }
          RunRow ended = rec.withState(State.FAILED);
          finish(cx, c, ended, code, now);
          c.commit();
          attemptLine(ErrorLog.add(LOG.atError(), cause), rec).log("long run: a step failed and the run is failed");
          ended(ended, code, now);
          return new Turn(false, Disposition.ack(), rec.kind(), State.FAILED, true);
        }
        Duration wait = backoffFor(settings.backoff(), rec.stepFailures());
        Instant next = now.plus(wait);
        int n = update(c, SAVE_RETRY, next, now, rec.id(), rec.client(), rec.steps(), rec.dispatchSeq());
        if (n == 0) {
          return Turn.at(rec.kind(), rec.state());
        }
        outbox.writeDispatchJobs(Tx.of(c), cx, List.of(workJob(rec.kind(), rec.id(), rec.dispatchSeq() + 1, next)));
        c.commit();
        attemptLine(ErrorLog.add(LOG.atWarn(), cause), rec)
            .addKeyValue("retry_in", wait.toString())
            .log("long run: a step failed and is tried again");
        return Turn.at(rec.kind(), State.RUNNING);
      } finally {
        rollbackQuietly(c);
      }
    }
  }

  private static LoggingEventBuilder attemptLine(LoggingEventBuilder line, RunRow rec) {
    return line.addKeyValue("run", rec.id())
        .addKeyValue("kind", rec.kind())
        .addKeyValue("step", rec.steps())
        .addKeyValue("attempt", rec.stepFailures() + 1);
  }

  /** The wait before attempt failures+2 of a step: the base doubled per failure in a row. */
  static Duration backoffFor(Duration base, int failures) {
    Duration wait = base;
    for (int i = 0; i < failures; i++) {
      wait = wait.multipliedBy(2);
      if (wait.compareTo(MAX_BACKOFF) >= 0) {
        return MAX_BACKOFF;
      }
    }
    return wait.compareTo(MAX_BACKOFF) > 0 ? MAX_BACKOFF : wait;
  }

  /** Logs the end of a run and counts it. */
  private void ended(RunRow rec, @Nullable String code, Instant now) {
    LoggingEventBuilder line =
        LOG.atInfo()
            .addKeyValue("run", rec.id())
            .addKeyValue("kind", rec.kind())
            .addKeyValue("state", rec.state().name())
            .addKeyValue("steps", rec.steps())
            .addKeyValue("took_ms", Duration.between(rec.createdAt(), now).toMillis());
    if (code != null) {
      line = line.addKeyValue("error_code", code);
    }
    line.log("long run finished");
    finished.labels(rec.kind(), rec.state().name()).inc();
  }

  // ---- pushes and the end event (contract sections 10 and 10a) ---------------------------------

  /**
   * The topic of a run's pushes; null when pushes are not written for it: the module has no push
   * module, or the principal's id cannot be a topic segment.
   */
  private @Nullable String topic(String principal, String run) {
    Pushes p = pushes;
    if (p == null) {
      return null;
    }
    String t = p.application() + ":long-run:" + (principal.isEmpty() ? NO_PRINCIPAL : principal) + ":" + run;
    try {
      Push.checkTopic(t);
    } catch (InvalidPushException e) {
      return null;
    }
    return t;
  }

  /** What a push carries: counts and a state, never a value of the application's. */
  record PushData(String id, String kind, State state, long done, long total, int steps) {}

  /** Writes the run's push; always is a change of state, progress alone is pushed at most once per interval. */
  private void push(Context cx, Connection c, RunRow rec, Instant now, boolean always) throws SQLException {
    Pushes p = pushes;
    String topic = topic(rec.principal(), rec.id());
    if (p == null || topic == null) {
      return;
    }
    Instant last = rec.pushedAt();
    if (!always && last != null && Duration.between(last, now).compareTo(settings.pushEvery()) < 0) {
      return;
    }
    p.publish(
        Tx.of(c),
        cx,
        Push.of(topic, PUSH_TYPE, new PushData(rec.id(), rec.kind(), rec.state(), rec.done(), rec.total(), rec.steps())));
    update(c, MARK_PUSHED, now, rec.id(), rec.client());
  }

  /** The application's code: the first segment of the type of the event of a run that ended. */
  private String applicationCode() {
    return requireEndpoint().application();
  }

  /**
   * Writes the run's end event to the outbox in the transaction whose guarded update just ended the
   * run. Its subject is the run and its correlation id the run's, whoever delivered the job.
   */
  private void emitEnded(Context cx, Connection c, RunRow rec, @Nullable String code, Instant now) throws SQLException {
    Context ecx = cx;
    try {
      ecx = cx.withCorrelationId(new CorrelationId(rec.correlation()));
    } catch (IllegalArgumentException e) {
      // a blank correlation cannot be stored; keep the delivery's
    }
    EventMetadata meta = events.metadata(ecx, new EventType(applicationCode(), "long-run", "run", "ended"), new RunId(rec.id()));
    Ended event =
        new Ended(
            meta,
            rec.id(),
            rec.kind(),
            rec.state(),
            code,
            rec.principal().isEmpty() ? null : rec.principal(),
            rec.createdAt(),
            rec.startedAt(),
            now);
    List<DomainEvent> written = List.of(event);
    outbox.writeEvents(Tx.of(c), ecx, written);
  }

  // ---- reads (contract section 12) -------------------------------------------------------------

  /**
   * Reads a run of the context's client as it is stored. It applies the client and no other rule:
   * it is for the application's own code (a step, a scheduled job, a use case, a subscriber of the
   * end event). To answer a caller, use {@link #view}, which applies the read rule.
   *
   * @param context the client's context
   * @param id the run's id
   * @return the run, or empty when the client has no such run
   * @throws SQLException on a database error
   */
  public Optional<Run> read(Context context, String id) throws SQLException {
    try (Connection c = dataSource.getConnection()) {
      RunRow rec = RunRow.read(c, id, context.client());
      return rec == null ? Optional.empty() : Optional.of(rec.run());
    }
  }

  private @Nullable RunRow readRow(Context context, String id) throws SQLException {
    try (Connection c = dataSource.getConnection()) {
      return RunRow.read(c, id, context.client());
    }
  }

  private static boolean startedBy(Context cx, RunRow rec) {
    PrincipalId p = cx.principal();
    return p != null && !rec.principal().isEmpty() && p.value().equals(rec.principal());
  }

  /** The read rule (contract section 12.2): the starter, or a holder of the read-all permission. */
  private boolean mayRead(Context cx, RunRow rec) {
    String readAll = settings.readAll();
    return startedBy(cx, rec) || (readAll != null && cx.hasPermission(readAll));
  }

  /** The cancel rule (contract section 12.2): the starter, or a holder of the cancel-all permission. */
  private boolean mayCancel(Context cx, RunRow rec) {
    String cancelAll = settings.cancelAll();
    return startedBy(cx, rec) || (cancelAll != null && cx.hasPermission(cancelAll));
  }

  /** A run of the context's client that the context may read; null for any other, as for none. */
  @Nullable RunRow readable(Context cx, String id) throws SQLException {
    RunRow rec = readRow(cx, id);
    return rec == null || !mayRead(cx, rec) ? null : rec;
  }

  private static <T> Outcome<T> noSuchRun() {
    return Outcome.failed(404, "NOT_FOUND", NO_SUCH_RUN);
  }

  /**
   * Answers a run to the caller: the run of the context's client that its principal started, or any
   * run of the client for a holder of the read-all permission. Every other run is a 404, the same
   * answer as for a run that does not exist.
   *
   * @param context the caller
   * @param id the run's id
   * @return the view, or a 404
   * @throws SQLException on a database error
   */
  public Outcome<RunView> view(Context context, String id) throws SQLException {
    RunRow rec = readable(context, id);
    return rec == null ? noSuchRun() : Outcome.ok(view(context, rec));
  }

  /**
   * Answers the run a request has just started, for the application's own route with the success
   * status 202: the view, with {@code Location} set to the run's read route. The id comes from the
   * use case the handler has just run, so no read rule is applied beyond the client.
   *
   * <pre>{@code
   * routes.bind(START_EXPORT, request -> switch (useCases.run(requestExport, request.context(), command)) {
   *   case UseCaseResult.Committed<ExportRequested> c -> runs.accepted(request.context(), c.event().run());
   *   ...
   * });
   * }</pre>
   *
   * @param context the caller
   * @param id the run's id
   * @return the view with its {@code Location}, or a 404
   * @throws SQLException on a database error
   */
  public Outcome<RunView> accepted(Context context, String id) throws SQLException {
    RunRow rec = readRow(context, id);
    return rec == null ? noSuchRun() : Outcome.ok(view(context, rec)).header("Location", path(id));
  }

  /**
   * Asks for a run to be stopped and answers the run as it now is (contract section 8). It marks the
   * record; the worker sees the mark at its next step and makes the run CANCELLED. On a run that has
   * ended, or that is already marked, it changes nothing, so it is safe to repeat.
   *
   * @param context the caller: it must be allowed to read the run (404 otherwise) and be its starter
   *     or hold the cancel-all permission (403 otherwise)
   * @param id the run's id
   * @return the view, a 404 or a 403
   * @throws SQLException on a database error
   */
  public Outcome<RunView> cancel(Context context, String id) throws SQLException {
    RunRow rec = readable(context, id);
    if (rec == null) {
      return noSuchRun();
    }
    if (!mayCancel(context, rec)) {
      return Outcome.failed(403, "FORBIDDEN", "You may not cancel this run.");
    }
    PrincipalId by = context.principal();
    Instant now = clock.instant();
    int n;
    try (Connection c = dataSource.getConnection()) {
      n = update(c, REQUEST_CANCEL, now, by == null ? null : by.value(), now, rec.id(), rec.client());
    }
    if (n == 1) {
      LOG.atInfo().addKeyValue("run", rec.id()).addKeyValue("kind", rec.kind()).log("long run: cancel requested");
    }
    RunRow after = readRow(context, id);
    return after == null ? noSuchRun() : Outcome.ok(view(context, after));
  }

  /**
   * Answers a page of the runs of the context's client, newest first: the caller's own, or every run
   * with {@link ListOptions#all} for a holder of the read-all permission (403 otherwise).
   *
   * @param context the caller
   * @param options what narrows the list
   * @return the page, or a 403
   * @throws SQLException on a database error
   */
  public Outcome<RunPage> list(Context context, ListOptions options) throws SQLException {
    StringBuilder sql = new StringBuilder("SELECT ").append(RunRow.COLUMNS).append(" FROM fw_long_runs WHERE client_id = ?");
    List<@Nullable Object> args = new ArrayList<>();
    args.add(context.client().value());
    if (options.all()) {
      String readAll = settings.readAll();
      if (readAll == null || !context.hasPermission(readAll)) {
        return Outcome.failed(403, "FORBIDDEN", "You may not list the runs of others.");
      }
    } else {
      PrincipalId p = context.principal();
      if (p == null) {
        return Outcome.ok(new RunPage(List.of(), null));
      }
      sql.append(" AND principal_id = ?");
      args.add(p.value());
    }
    String kind = options.kind();
    if (kind != null && !kind.isEmpty()) {
      sql.append(" AND kind = ?");
      args.add(kind);
    }
    State state = options.state();
    if (state != null) {
      sql.append(" AND state = ?");
      args.add(state.name());
    }
    String after = options.after();
    if (after != null && !after.isEmpty()) {
      sql.append(" AND id < ?");
      args.add(after);
    }
    int size = options.limit() == 0 ? 20 : Math.min(Math.max(options.limit(), 1), 100);
    sql.append(" ORDER BY id DESC LIMIT ?");
    args.add(size + 1);
    List<RunView> items = new ArrayList<>();
    String next = null;
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(sql.toString())) {
      bind(ps, args.toArray());
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          if (items.size() == size) {
            next = items.get(size - 1).id();
            break;
          }
          items.add(view(context, RunRow.of(rs)));
        }
      }
    }
    return Outcome.ok(new RunPage(items, next));
  }

  /** A run as the routes answer it to {@code cx}, whose right to cancel it the view carries. */
  RunView view(Context cx, RunRow rec) {
    String detailText = rec.detail();
    JsonNode detail = detailText == null ? null : LongRunJson.tree(detailText);
    Integer stepFailures = null;
    Instant nextAttemptAt = null;
    if (rec.state() == State.RUNNING && rec.nextAttemptAt() != null) {
      stepFailures = rec.stepFailures();
      nextAttemptAt = rec.nextAttemptAt();
    }
    JsonNode result = null;
    RunView.RunObject object = null;
    if (rec.state() == State.SUCCEEDED) {
      String resultText = rec.result();
      if (resultText != null) {
        result = LongRunJson.tree(resultText);
      }
      if (rec.objStore() != null && rec.objKey() != null) {
        Long size = rec.objBytes();
        object =
            new RunView.RunObject(
                rec.objType(), rec.objName(), size == null ? 0 : size, stores == null ? null : path(rec.id()) + "/result");
      }
    }
    RunView.RunError error = null;
    if (rec.state() == State.FAILED) {
      String code = rec.errCode();
      String message = rec.errMessage();
      error = new RunView.RunError(code == null ? "" : code, message == null ? "" : message);
    }
    return new RunView(
        rec.id(),
        rec.kind(),
        rec.state(),
        rec.createdAt(),
        rec.startedAt(),
        rec.updatedAt(),
        rec.finishedAt(),
        rec.cancelAt() != null,
        !rec.state().terminal() && rec.cancelAt() == null && mayCancel(cx, rec),
        rec.steps(),
        stepFailures,
        nextAttemptAt,
        new RunView.RunProgress(rec.done(), rec.total(), detail),
        result,
        object,
        error,
        topic(rec.principal(), rec.id()));
  }

  // ---- the repair loop (contract section 9.1) --------------------------------------------------

  /** An active run past its deadline and the grace, as a pass found it. */
  private record Overdue(String id, String client, String kind, String correlation) {}

  /**
   * Runs one pass of the repair loop now and returns how many runs it ended. A pass looks for runs
   * that are still QUEUED or RUNNING longer than {@code longrun.repair-grace} after their deadline:
   * runs whose work job and whose deadline timer were both lost, which nothing else would ever end.
   * Each one is given the delivery of its deadline timer, so it is ended the way the timer ends it:
   * under the run's lock, by the guarded update, as FAILED with {@code TIMED_OUT}, with the same
   * push, event, log line and metrics. A run another delivery is working on is left for the next
   * pass.
   *
   * <p>In normal operation a pass finds nothing. Every run a pass does end is counted in {@code
   * fw_longrun_repaired_total} and logged at WARN, because it means the platform lost dispatch jobs.
   * Calling it directly takes no lock, and needs none: two passes at once end each run once.
   *
   * @return how many runs the pass ended
   * @throws SQLException when the look failed, or after every run was tried when some could not be
   *     ended (the first failure, the others suppressed)
   */
  public int repair() throws SQLException {
    Instant before = clock.instant().minus(settings.repairGrace());
    int count = 0;
    String after = "";
    SQLException failed = null;
    while (true) {
      List<Overdue> page = overdue(before, after);
      for (Overdue o : page) {
        after = o.id();
        try {
          if (repairOne(o)) {
            count++;
          }
        } catch (SQLException | RuntimeException e) {
          SQLException wrapped = e instanceof SQLException s ? s : new SQLException("run " + o.id() + ": " + e.getMessage(), e);
          if (failed == null) {
            failed = wrapped;
          } else {
            failed.addSuppressed(wrapped);
          }
        }
      }
      if (page.size() < REPAIR_PAGE) {
        break;
      }
    }
    if (failed != null) {
      throw failed;
    }
    return count;
  }

  private List<Overdue> overdue(Instant before, String after) throws SQLException {
    List<Overdue> out = new ArrayList<>();
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(SELECT_OVERDUE)) {
      bind(ps, before, after, REPAIR_PAGE);
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          out.add(new Overdue(rs.getString(1), rs.getString(2), rs.getString(3), rs.getString(4)));
        }
      }
    }
    return out;
  }

  /** Delivers the deadline of one overdue run and reports whether that ended it. */
  private boolean repairOne(Overdue o) throws SQLException {
    Context base = Context.ofService(new ClientId(o.client()), new PrincipalId(REPAIR_PRINCIPAL));
    Context cx = base;
    try {
      cx = base.withCorrelationId(new CorrelationId(o.correlation()));
    } catch (IllegalArgumentException e) {
      // keep a new correlation id
    }
    Context context = cx;
    Turn t =
        Trace.call(
            "long-run repair",
            span -> {
              ContextPlacement.place(span, context);
              try {
                // the delivery of the run's deadline timer: the one way a run is timed out
                return deliverTurn(context, Delivery.deadline(o.id()));
              } catch (SQLException | RuntimeException e) {
                span.fail(e);
                LOG.atWarn()
                    .addKeyValue("run", o.id())
                    .addKeyValue("kind", o.kind())
                    .addKeyValue("error", String.valueOf(e.getMessage()))
                    .log("long run: the repair loop could not end an overdue run; it is tried at the next pass");
                throw e;
              }
            });
    if (!t.ended()) {
      // finished in the meantime, or a delivery holds it and will time it out itself
      return false;
    }
    repaired.labels(o.kind()).inc();
    Trace.run(
        "long-run repaired",
        span -> {
          ContextPlacement.place(span, context);
          LOG.atWarn()
              .addKeyValue("run", o.id())
              .addKeyValue("kind", o.kind())
              .log("long run repaired: nothing had ended it at its deadline, so its dispatch jobs were lost");
        });
    return true;
  }

  // ---- helpers ---------------------------------------------------------------------------------

  private static boolean tryLock(Connection c, String run) throws SQLException {
    try (PreparedStatement ps = c.prepareStatement(LOCK_RUN)) {
      ps.setString(1, run);
      try (ResultSet rs = ps.executeQuery()) {
        return rs.next() && rs.getBoolean(1);
      }
    }
  }

  /**
   * Checks that a guarded update changed exactly one row. None means the record is not as this
   * transaction read it under the run's lock, which is a bug: the delivery fails and is repeated.
   */
  private static void one(int rows) throws SQLException {
    if (rows != 1) {
      throw new SQLException("longrun: a guarded update of a run changed " + rows + " rows, expected 1");
    }
  }

  static int update(Connection c, String sql, @Nullable Object... args) throws SQLException {
    try (PreparedStatement ps = c.prepareStatement(sql)) {
      bind(ps, args);
      return ps.executeUpdate();
    }
  }

  static void bind(PreparedStatement ps, @Nullable Object... args) throws SQLException {
    for (int i = 0; i < args.length; i++) {
      int index = i + 1;
      Object a = args[i];
      switch (a) {
        case null -> ps.setNull(index, Types.NULL); // untyped: the server infers the column's type
        case String s -> ps.setString(index, s);
        case Integer n -> ps.setInt(index, n);
        case Long n -> ps.setLong(index, n);
        case Instant t -> ps.setObject(index, OffsetDateTime.ofInstant(t, ZoneOffset.UTC));
        default -> throw new IllegalArgumentException("longrun: parameter " + index + " of type " + a.getClass().getName());
      }
    }
  }

  private static void rollbackQuietly(Connection c) {
    try {
      c.rollback();
    } catch (SQLException e) {
      // the connection is closed next; the transaction goes with it
    }
  }

  private static @Nullable String blankToNull(@Nullable String s) {
    return s == null || s.isEmpty() ? null : s;
  }

  static int bytes(String text) {
    return text.getBytes(StandardCharsets.UTF_8).length;
  }

  // ---- the step function with its types erased -------------------------------------------------

  /** A stored value that no longer reads, or an outcome a step may not return: the run fails at once. */
  static final class Fatal extends Exception {
    private static final long serialVersionUID = 1L;
    private final String code;

    Fatal(String code, String message, @Nullable Throwable cause) {
      super(code + ": " + message, cause);
      this.code = code;
    }

    String code() {
      return code;
    }
  }

  /** An outcome with its values written as JSON. */
  sealed interface StepOutput {
    record Continue(String checkpoint, long done, long total, @Nullable String detail) implements StepOutput {}

    record Done(String result, @Nullable ResultObject object) implements StepOutput {}

    record Fail(String code, String message) implements StepOutput {}
  }

  /** A kind's step function: decodes the record's values, calls the step, writes what it returned. */
  record Work<P, C, R>(Kind<P, C, R> kind, StepFunction<P, C, R> step) {

    StepOutput run(Context cx, RunRow rec, Tx tx, Settings limits) throws Exception {
      P params;
      try {
        params = LongRunJson.decode(rec.params(), kind.params());
      } catch (JacksonException | IllegalArgumentException e) {
        throw new Fatal(CODE_PARAMS_INVALID, String.valueOf(e.getMessage()), e);
      }
      C checkpoint = null;
      String stored = rec.checkpoint();
      if (stored != null) {
        try {
          checkpoint = LongRunJson.decode(stored, kind.checkpoint());
        } catch (JacksonException | IllegalArgumentException e) {
          throw new Fatal(CODE_CHECKPOINT_INVALID, String.valueOf(e.getMessage()), e);
        }
      }
      PrincipalId startedBy = rec.principal().isEmpty() ? null : new PrincipalId(rec.principal());
      Step<P, C, R> s = new Step<>(rec.id(), params, checkpoint, rec.steps(), rec.stepFailures() + 1, startedBy, tx);
      StepOutcome<C, R> out = step.run(cx, s);
      return encode(out, limits);
    }

    private static <C, R> StepOutput encode(@Nullable StepOutcome<C, R> out, Settings limits) throws Fatal {
      if (out == null) {
        throw new IllegalStateException("the step returned no outcome and threw nothing");
      }
      return switch (out) {
        case StepOutcome.Continue<C, R> c -> {
          String text;
          try {
            text = LongRunJson.encode(c.checkpoint());
          } catch (JacksonException e) {
            throw new Fatal(CODE_CHECKPOINT_INVALID, e.getOriginalMessage(), e);
          }
          if (bytes(text) > limits.maxCheckpoint()) {
            throw new Fatal(
                CODE_CHECKPOINT_TOO_LARGE,
                "the checkpoint is " + bytes(text) + " bytes, more than " + limits.maxCheckpoint() + " (longrun.max-checkpoint-bytes)",
                null);
          }
          Progress p = c.progress();
          if (p.done() < 0 || p.total() < 0) {
            throw new Fatal(CODE_PROGRESS_INVALID, "a progress count cannot be negative", null);
          }
          String detail = null;
          Object d = p.detail();
          if (d != null) {
            try {
              detail = LongRunJson.encode(d);
            } catch (JacksonException e) {
              throw new Fatal(CODE_PROGRESS_INVALID, e.getOriginalMessage(), e);
            }
            if (!detail.startsWith("{")) {
              throw new Fatal(CODE_PROGRESS_INVALID, "the progress detail must be a JSON object", null);
            }
            if (bytes(detail) > Progress.MAX_DETAIL_BYTES) {
              throw new Fatal(
                  CODE_PROGRESS_INVALID,
                  "the progress detail is " + bytes(detail) + " bytes, more than " + Progress.MAX_DETAIL_BYTES,
                  null);
            }
          }
          yield new StepOutput.Continue(text, p.done(), p.total(), detail);
        }
        case StepOutcome.Done<C, R> done -> {
          String text;
          try {
            text = LongRunJson.encode(done.result());
          } catch (JacksonException e) {
            throw new Fatal(CODE_RESULT_INVALID, e.getOriginalMessage(), e);
          }
          if (bytes(text) > limits.maxResult()) {
            throw new Fatal(
                CODE_RESULT_TOO_LARGE,
                "the result is " + bytes(text) + " bytes, more than " + limits.maxResult() + " (longrun.max-result-bytes)",
                null);
          }
          ResultObject o = done.object();
          if (o != null) {
            String problem = o.problem();
            if (problem != null) {
              throw new Fatal(CODE_RESULT_INVALID, problem, null);
            }
          }
          yield new StepOutput.Done(text, o);
        }
        case StepOutcome.Fail<C, R> fail -> {
          if (!ERROR_CODE.matcher(fail.code()).matches()) {
            // a programming error in the step: an attempt that failed
            throw new IllegalStateException(
                "the step failed the run with the code '" + fail.code() + "', which is not UPPER_SNAKE ([A-Z][A-Z0-9_]{0,99})");
          }
          yield new StepOutput.Fail(fail.code(), fail.message());
        }
      };
    }
  }
}
