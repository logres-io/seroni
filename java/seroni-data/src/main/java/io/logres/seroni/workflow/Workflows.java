package io.logres.seroni.workflow;

import io.logres.seroni.clientlifecycle.ClientRegistry;
import io.logres.seroni.config.Config;
import io.logres.seroni.config.Setting;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.context.PrincipalKind;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.Ids;
import io.logres.seroni.core.LoopOptions;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.locks.LockGate;
import io.logres.seroni.locks.LockKey;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.Timer;
import io.logres.seroni.partitions.Interval;
import io.logres.seroni.partitions.Key;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Retention;
import io.logres.seroni.partitions.Table;
import io.logres.seroni.push.Pushes;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Trace;
import io.logres.seroni.usecase.AggregateId;
import io.logres.seroni.usecase.DispatchJob;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.ModuleStep;
import io.logres.seroni.usecase.OutboxWriter;
import io.logres.seroni.usecase.Push;
import io.logres.seroni.usecase.RefusedWriteException;
import io.logres.seroni.usecase.Tx;
import io.logres.seroni.usecase.UseCaseError;
import java.io.ByteArrayInputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.sql.Array;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.sql.Types;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicReference;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.core.type.TypeReference;

/**
 * Explicit state-machine durable workflow engine ({@code docs/contracts/workflows.md}).
 *
 * <p>Supports two hosting modes with identical state-machine definitions ({@link WorkflowKind} +
 * {@link WorkflowSpec}):
 *
 * <ol>
 *   <li><strong>Standard FlowCatalyst service:</strong> call {@link #declare(App)} during
 *       declaration and {@link #builder(Boot, Declared, Database, Partitions)} during boot. Uses
 *       the transactional outbox ({@link OutboxWriter}), partition manager, push updates, metrics,
 *       OTel spans, hourly repair loop, and {@code WorkflowReceiver} in {@code
 *       seroni-logres}.
 *   <li><strong>JVM Function Runner (serverless / embedded):</strong> call {@link #forFunction}
 *       with the function host's {@code DataSource}, {@code InstantSource}, and a {@link
 *       WorkflowSink#direct} delegating to {@code ctx.dispatcher()} and {@code ctx.events()}. Zero
 *       background threads, zero Jetty server, zero {@code App} bootstrap required.
 * </ol>
 */
public final class Workflows {

  /** Module identifier and config component name. */
  public static final String ID = "workflow";

  /** Named dispatch endpoint registered on the platform receiver. */
  public static final String ENDPOINT_NAME = "workflows";

  /** TSID prefix for workflow runs ({@code wfr_<TSID>}). */
  public static final String ID_PREFIX = "wfr";

  /** Push event name published on workflow state changes. */
  public static final String PUSH_EVENT = "workflow.changed";

  /** Background repair loop name. */
  public static final String REPAIR_LOOP_NAME = "workflows-repair";

  /** Distributed lock name for the repair loop. */
  public static final String REPAIR_LOCK_NAME = "fw-workflows-repair";

  /** Error codes returned by the engine and surfaced on failed runs. */
  public static final String CODE_ALREADY_ACTIVE = "WORKFLOW_ALREADY_ACTIVE";
  public static final String CODE_LIMIT = "WORKFLOW_LIMIT";
  public static final String CODE_TOKEN_IN_USE = "WORKFLOW_TOKEN_IN_USE";
  public static final String CODE_WAIT_NOT_FOUND = "WORKFLOW_WAIT_NOT_FOUND";
  public static final String CODE_PAYLOAD_TOO_LARGE = "WORKFLOW_PAYLOAD_TOO_LARGE";
  public static final String CODE_STEP_FAILED = "STEP_FAILED";
  public static final String CODE_TIMED_OUT = "TIMED_OUT";
  public static final String CODE_INVALID_TRANSITION = "INVALID_TRANSITION";
  /** A state named a target it did not declare (a goto, a sleep, or a wait's timeout target). */
  public static final String CODE_UNDECLARED_TRANSITION = "UNDECLARED_TRANSITION";
  public static final String CODE_UNKNOWN_STATE = "UNKNOWN_STATE";
  public static final String CODE_CANCELLED = "CANCELLED";
  public static final String CODE_MAX_TRANSITIONS = "MAX_TRANSITIONS_EXCEEDED";

  /** Settings declared by {@link #declare(App)}. */
  public static final Setting<Duration> DELIVERY_BUDGET =
      Setting.duration("workflow.delivery-budget")
          .withDefault(Duration.ofSeconds(15))
          .describedAs("Time budget a delivery spends advancing states before handing over (0s to 10m).");

  public static final Setting<Duration> MAX_SLEEP_HOP =
      Setting.duration("workflow.max-sleep-hop")
          .withDefault(Duration.ofDays(7))
          .describedAs("Maximum single dispatch-job scheduling horizon for sleeps and deadlines.");

  public static final Setting<Integer> MAX_PAYLOAD_BYTES =
      Setting.integer("workflow.max-payload-bytes")
          .withDefault(64 * 1024)
          .describedAs("Maximum JSON payload size in bytes for input, data, output, and signals.");

  public static final Setting<String> DISPATCH_POOL_ID =
      Setting.string("workflow.dispatch-pool-id")
          .describedAs("Optional platform dispatch pool id for workflow jobs.");

  public static final Setting<String> DISPATCH_POOL_CODE =
      Setting.string("workflow.dispatch-pool-code")
          .describedAs("Optional portable dispatch pool code for workflow jobs.");

  public static final Setting<Duration> REPAIR_INTERVAL =
      Setting.duration("workflow.repair-interval")
          .withDefault(Duration.ofHours(1))
          .describedAs("How often the repair loop re-kicks overdue runs (0s disables).");

  public static final Setting<Duration> REPAIR_GRACE =
      Setting.duration("workflow.repair-grace")
          .withDefault(Duration.ofMinutes(10))
          .describedAs("Grace period past wake_at/deadline_at before repair acts.");

  public static final Setting<Duration> PROGRESS_INTERVAL =
      Setting.duration("workflow.progress-interval")
          .withDefault(Duration.ofSeconds(1))
          .describedAs(
              "Shortest interval between progress pushes for one run on non-state-change transitions (0s to 1m).");

  private static final Logger LOG = LoggerFactory.getLogger(Workflows.class);
  private static final TypeReference<Map<String, Object>> MAP_OBJ_TYPE = new TypeReference<>() {};
  private static final Duration LOCK_RETRY_DELAY = Duration.ofSeconds(2);
  private static final Duration UNKNOWN_WORKFLOW_DELAY = Duration.ofSeconds(30);
  private static final int LIFECYCLE_BATCH_SIZE = 200;

  private static final String TABLE_RUNS = "fw_workflow_runs";
  private static final String TABLE_TRANSITIONS = "fw_workflow_transitions";
  private static final String TABLE_RESUMES = "fw_workflow_resumes";
  private static final String TABLE_ATTRIBUTES = "fw_workflow_attributes";

  /** Returns the four weekly TSID-partitioned {@link Table} registrations for {@code Partitions}. */
  public static List<Table> tables(Retention retention) {
    return List.of(
        Table.named(TABLE_RUNS).by(Key.byId(ID_PREFIX)).interval(Interval.WEEK).ahead(4).retention(retention),
        Table.named(TABLE_TRANSITIONS)
            .by(Key.byIdColumn("run_id", ID_PREFIX))
            .interval(Interval.WEEK)
            .ahead(4)
            .retention(retention),
        Table.named(TABLE_RESUMES)
            .by(Key.byIdColumn("run_id", ID_PREFIX))
            .interval(Interval.WEEK)
            .ahead(4)
            .retention(retention),
        Table.named(TABLE_ATTRIBUTES)
            .by(Key.byIdColumn("run_id", ID_PREFIX))
            .interval(Interval.WEEK)
            .ahead(4)
            .retention(retention));
  }

  /** Returns the dispatch job code pattern {@code {application}:workflow:*}. */
  public static String jobCodePattern(String application) {
    return application + ":workflow:*";
  }

  /** Returns the terminal ended event type {@code {application}:workflow:run:ended}. */
  public static EventType endedEventType(String application) {
    return new EventType(application, "workflow", "run", "ended");
  }

  /** Returns the push topic pattern {@code {application}:workflow:{run}}. */
  public static String topicPattern(String application) {
    return application + ":workflow:{run}";
  }

  /** Returns the platform process code {@code {application}:workflow:{workflowKind}}. */
  public static String processCode(String application, String workflowKind) {
    return application + ":workflow:" + workflowKind;
  }

  /** Declares {@code workflow.*} settings and the {@code fw_workflow_*} migration on {@code app}. */
  public static Declared declare(App app) {
    Declarer d = app.module(ID);
    d.claimComponent("workflow");
    d.declare(DELIVERY_BUDGET);
    d.declare(MAX_SLEEP_HOP);
    d.declare(MAX_PAYLOAD_BYTES);
    d.declare(DISPATCH_POOL_ID);
    d.declare(DISPATCH_POOL_CODE);
    d.declare(REPAIR_INTERVAL);
    d.declare(REPAIR_GRACE);
    d.declare(PROGRESS_INTERVAL);
    MigrationSet.contribute(d, Workflows.class, "db/migration/workflow");
    return new Declared();
  }

  /** Marker returned by {@link #declare(App)} and passed to {@link #builder}. */
  public static final class Declared {
    private Declared() {}
  }

  /** Starts building a framework-managed {@link Workflows} instance during linear boot. */
  public static Builder builder(
      Boot boot, Declared declared, Database database, Partitions partitions) {
    Objects.requireNonNull(declared, "declared");
    return new Builder(boot, database, partitions);
  }

  /**
   * Creates a lightweight standalone {@link Workflows} engine designed to run directly inside a
   * <strong>JVM Function Runner</strong> (or embedded worker) without Jetty, {@code App}, or
   * background threads.
   *
   * <p>The caller supplies the host's {@code DataSource}, {@code InstantSource}, and a {@link
   * WorkflowSink} (typically {@link WorkflowSink#direct} delegating to {@code ctx.dispatcher()} and
   * {@code ctx.events()}).
   *
   * @param application FlowCatalyst application code (used in job codes and ended event types)
   * @param targetUrl absolute URL of the function endpoint that receives workflow deliveries
   * @param dataSource PostgreSQL data source (with {@code V0001__create_workflows.sql} applied)
   * @param clock injected wall clock (e.g. {@code ctx.clock()})
   * @param sink post-commit or transactional sink for wake/deadline dispatch jobs and ended events
   * @return a ready-to-use {@link Workflows} instance
   */
  public static Workflows forFunction(
      String application,
      URI targetUrl,
      DataSource dataSource,
      InstantSource clock,
      WorkflowSink sink) {
    if (application.isBlank()) {
      throw new IllegalArgumentException("application must not be blank");
    }
    Objects.requireNonNull(targetUrl, "targetUrl");
    Objects.requireNonNull(dataSource, "dataSource");
    Objects.requireNonNull(clock, "clock");
    Objects.requireNonNull(sink, "sink");
    Ids ids = new Ids(clock);
    Workflows wf =
        new Workflows(
            dataSource,
            clock,
            ids,
            sink,
            null,
            Duration.ofSeconds(15),
            Duration.ofDays(7),
            64 * 1024,
            null,
            null,
            Duration.ofMinutes(10),
            Duration.ofSeconds(1),
            null,
            null,
            null,
            null);
    wf.deliverTo(application, targetUrl);
    return wf;
  }

  /** Linear builder for a service-hosted {@link Workflows} instance. */
  public static final class Builder {
    private final Boot boot;
    private final Database database;
    private final Partitions partitions;
    private @Nullable OutboxWriter outbox;
    private @Nullable Pushes pushes;
    private @Nullable LockStore locks;

    private Builder(Boot boot, Database database, Partitions partitions) {
      this.boot = Objects.requireNonNull(boot, "boot");
      this.database = Objects.requireNonNull(database, "database");
      this.partitions = Objects.requireNonNull(partitions, "partitions");
    }

    public Builder outbox(OutboxWriter outbox) {
      this.outbox = Objects.requireNonNull(outbox, "outbox");
      return this;
    }

    public Builder pushes(Pushes pushes) {
      this.pushes = Objects.requireNonNull(pushes, "pushes");
      return this;
    }

    public Builder locks(LockStore locks) {
      this.locks = Objects.requireNonNull(locks, "locks");
      return this;
    }

    public Workflows build() {
      Config cfg = boot.config();
      List<Problem> problems = new ArrayList<>();
      for (String tbl : List.of(TABLE_RUNS, TABLE_TRANSITIONS, TABLE_RESUMES, TABLE_ATTRIBUTES)) {
        if (!partitions.tables().contains(tbl)) {
          problems.add(
              Problem.of(
                  ID,
                  "partitions",
                  "table "
                      + tbl
                      + " must be registered on Partitions via Workflows.tables(retention)"));
        }
      }
      Duration budget = cfg.get(DELIVERY_BUDGET);
      if (budget.isNegative() || budget.compareTo(Duration.ofMinutes(10)) > 0) {
        problems.add(Problem.of(ID, DELIVERY_BUDGET.key(), "must be 0s to 10m"));
      }
      Duration maxHop = cfg.get(MAX_SLEEP_HOP);
      if (maxHop.compareTo(Duration.ofMinutes(1)) < 0 || maxHop.compareTo(Duration.ofDays(30)) > 0) {
        problems.add(Problem.of(ID, MAX_SLEEP_HOP.key(), "must be 1m to 30d"));
      }
      int maxPayload = cfg.get(MAX_PAYLOAD_BYTES);
      if (maxPayload < 1024 || maxPayload > 1024 * 1024) {
        problems.add(Problem.of(ID, MAX_PAYLOAD_BYTES.key(), "must be 1024 to 1048576"));
      }
      String poolId = cfg.find(DISPATCH_POOL_ID).orElse(null);
      String poolCode = cfg.find(DISPATCH_POOL_CODE).orElse(null);
      if (poolId != null && poolCode != null) {
        problems.add(
            Problem.of(
                ID,
                DISPATCH_POOL_CODE.key(),
                "workflow.dispatch-pool-id and workflow.dispatch-pool-code are mutually exclusive"));
      }
      Duration repairEvery = cfg.get(REPAIR_INTERVAL);
      Duration repairGrace = cfg.get(REPAIR_GRACE);
      Duration pushEvery = cfg.get(PROGRESS_INTERVAL);
      if (pushEvery.isNegative() || pushEvery.compareTo(Duration.ofMinutes(1)) > 0) {
        problems.add(Problem.of(ID, PROGRESS_INTERVAL.key(), "must be 0s to 1m"));
      }
      if (!problems.isEmpty()) {
        throw new StartupException(problems);
      }

      Metrics metrics = boot.metrics();
      Counter started =
          metrics.counter("fw_workflow_started_total", "Workflow runs started.", "workflow");
      Counter finished =
          metrics.counter(
              "fw_workflow_finished_total", "Workflow runs terminated.", "workflow", "state");
      Counter repaired =
          metrics.counter(
              "fw_workflow_repaired_total", "Workflow runs repaired after missed wake.", "workflow");
      Timer stateDur =
          metrics.timer(
              "fw_workflow_state_duration_seconds",
              "Workflow state execution duration.",
              "workflow",
              "state");

      OutboxWriter writer = outbox != null ? outbox : new OutboxWriter(boot.ids(), boot.clock());
      Workflows wf =
          new Workflows(
              database.pooledDataSource(),
              boot.clock(),
              boot.ids(),
              WorkflowSink.outbox(writer),
              pushes,
              budget,
              maxHop,
              maxPayload,
              poolId,
              poolCode,
              repairGrace,
              pushEvery,
              started,
              finished,
              repaired,
              stateDur);

      if (!repairEvery.isZero() && !repairEvery.isNegative()) {
        LoopOptions opts = LoopOptions.every(repairEvery);
        if (locks != null) {
          opts =
              opts.gatedBy(
                  LockGate.of(locks, LockKey.service(REPAIR_LOCK_NAME), Duration.ofMinutes(5)));
        }
        boot.background().loop(REPAIR_LOOP_NAME, opts, tick -> wf.repair());
      }
      return wf;
    }
  }

  private final DataSource dataSource;
  private final InstantSource clock;
  private final Ids ids;
  private final Events eventsFactory;
  private final WorkflowSink sink;
  private final @Nullable Pushes pushes;
  private final Duration deliveryBudget;
  private final Duration maxSleepHop;
  private final int maxPayloadBytes;
  private final @Nullable String dispatchPoolId;
  private final @Nullable String dispatchPoolCode;
  private final Duration repairGrace;
  private final Duration pushEvery;
  private final @Nullable Counter startedCounter;
  private final @Nullable Counter finishedCounter;
  private final @Nullable Counter repairedCounter;
  private final @Nullable Timer stateTimer;

  private final Map<String, WorkflowSpec<?, ?, ?>> specs = new ConcurrentHashMap<>();
  private final List<String> specOrder = Collections.synchronizedList(new ArrayList<>());
  private final AtomicReference<@Nullable DeliveryTarget> target = new AtomicReference<>();

  private record DeliveryTarget(String application, URI targetUrl) {}

  private Workflows(
      DataSource dataSource,
      InstantSource clock,
      Ids ids,
      WorkflowSink sink,
      @Nullable Pushes pushes,
      Duration deliveryBudget,
      Duration maxSleepHop,
      int maxPayloadBytes,
      @Nullable String dispatchPoolId,
      @Nullable String dispatchPoolCode,
      Duration repairGrace,
      Duration pushEvery,
      @Nullable Counter startedCounter,
      @Nullable Counter finishedCounter,
      @Nullable Counter repairedCounter,
      @Nullable Timer stateTimer) {
    this.dataSource = dataSource;
    this.clock = clock;
    this.ids = ids;
    this.eventsFactory = new Events(clock, ids);
    this.sink = sink;
    this.pushes = pushes;
    this.deliveryBudget = deliveryBudget;
    this.maxSleepHop = maxSleepHop;
    this.maxPayloadBytes = maxPayloadBytes;
    this.dispatchPoolId = dispatchPoolId;
    this.dispatchPoolCode = dispatchPoolCode;
    this.repairGrace = repairGrace;
    this.pushEvery = pushEvery;
    this.startedCounter = startedCounter;
    this.finishedCounter = finishedCounter;
    this.repairedCounter = repairedCounter;
    this.stateTimer = stateTimer;
  }

  /** Returns the backing {@link DataSource}. */
  DataSource dataSource() {
    return dataSource;
  }

  /** Sets the application code and target URL where wake/deadline jobs are delivered. */
  public void deliverTo(String application, URI targetUrl) {
    if (application.isBlank()) {
      throw new IllegalArgumentException("application must not be blank");
    }
    this.target.set(new DeliveryTarget(application, Objects.requireNonNull(targetUrl, "targetUrl")));
  }

  /**
   * Registers and validates a workflow state-machine definition. Refuses invalid or duplicate
   * graphs with an {@link IllegalArgumentException}.
   */
  public <I, D, O> void register(WorkflowSpec<I, D, O> spec) {
    Objects.requireNonNull(spec, "spec");
    List<String> probs = spec.validate();
    if (!probs.isEmpty()) {
      throw new IllegalArgumentException(
          "invalid workflow definition \"" + spec.kind().name() + "\": " + String.join("; ", probs));
    }
    if (specs.putIfAbsent(spec.kind().name(), spec) != null) {
      throw new IllegalArgumentException(
          "workflow \"" + spec.kind().name() + "\" is already registered");
    }
    specOrder.add(spec.kind().name());
  }

  /** Returns summaries (including deterministic Mermaid diagrams) of all registered workflows. */
  public List<WorkflowViews.DefinitionSummary> definitions() {
    List<String> names;
    synchronized (specOrder) {
      names = List.copyOf(specOrder);
    }
    List<WorkflowViews.DefinitionSummary> out = new ArrayList<>(names.size());
    for (String name : names) {
      WorkflowSpec<?, ?, ?> sp = specs.get(name);
      if (sp == null) {
        continue;
      }
      WorkflowKind<?, ?, ?> k = sp.kind();
      List<String> stateNames = sp.stateOrder().stream().map(StateName::value).toList();
      out.add(
          new WorkflowViews.DefinitionSummary(
              k.name(),
              k.description(),
              k.version(),
              k.initialState().value(),
              stateNames,
              k.stages(),
              k.purgeWhenFinished(),
              k.allowOperatorSignal(),
              sp.mermaid()));
    }
    return out;
  }

  /** Returns the deterministic Mermaid {@code stateDiagram-v2} for {@code workflowName}, or empty. */
  public Optional<String> mermaid(String workflowName) {
    WorkflowSpec<?, ?, ?> sp = specs.get(workflowName);
    return sp == null ? Optional.empty() : Optional.of(sp.mermaid());
  }

  // ---- Atomic use-case plan steps ---------------------------------------------------------------

  /**
   * Prepares an atomic {@link ModuleStep} that starts a new workflow run inside a use case's
   * transaction.
   */
  public <I, D, O> WorkflowOptions.Started start(
      Context context, WorkflowKind<I, D, O> kind, I input) {
    return start(context, kind, input, WorkflowOptions.StartOptions.create());
  }

  /**
   * Prepares an atomic {@link ModuleStep} that starts a new workflow run with {@code options}
   * inside a use case's transaction.
   */
  public <I, D, O> WorkflowOptions.Started start(
      Context context,
      WorkflowKind<I, D, O> kind,
      I input,
      WorkflowOptions.StartOptions options) {
    WorkflowSpec<I, D, O> spec = requireRegistered(kind);
    String inputJson = writeJsonChecked(input, "workflow input");
    D initialData = spec.initData(input);
    String dataJson = writeJsonChecked(initialData, "workflow initial state");
    String flagsJson =
        options.pinnedFlags().isEmpty()
            ? null
            : WorkflowJson.MAPPER.writeValueAsString(options.pinnedFlags());
    String runId = ID_PREFIX + "_" + ids.generate();
    ModuleStep step =
        ModuleStep.statement(
            context,
            tx -> {
              List<DispatchJob> jobs =
                  insertRun(tx, context, spec, runId, inputJson, dataJson, flagsJson, options);
              if (!jobs.isEmpty()) {
                sink.inTransaction(tx, context, jobs, List.of());
              }
            });
    return new WorkflowOptions.Started(runId, step);
  }

  /**
   * Directly starts a workflow run in its own transaction — ideal for JVM Functions or standalone
   * workers outside {@code UseCases}.
   */
  public <I, D, O> String startDirect(
      Context context,
      WorkflowKind<I, D, O> kind,
      I input,
      WorkflowOptions.StartOptions options)
      throws SQLException {
    WorkflowSpec<I, D, O> spec = requireRegistered(kind);
    String inputJson = writeJsonChecked(input, "workflow input");
    D initialData = spec.initData(input);
    String dataJson = writeJsonChecked(initialData, "workflow initial state");
    String flagsJson =
        options.pinnedFlags().isEmpty()
            ? null
            : WorkflowJson.MAPPER.writeValueAsString(options.pinnedFlags());
    String runId = ID_PREFIX + "_" + ids.generate();
    List<DispatchJob> jobs;
    try (Connection conn = dataSource.getConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        Tx tx = Tx.of(conn);
        jobs = insertRun(tx, context, spec, runId, inputJson, dataJson, flagsJson, options);
        if (!jobs.isEmpty()) {
          sink.inTransaction(tx, context, jobs, List.of());
        }
        conn.commit();
      } catch (Throwable t) {
        try {
          conn.rollback();
        } catch (SQLException suppressed) {
          t.addSuppressed(suppressed);
        }
        throw t;
      } finally {
        conn.setAutoCommit(prevAuto);
      }
    }
    if (!jobs.isEmpty()) {
      sink.afterCommit(context, jobs, List.of());
    }
    return runId;
  }

  /** Prepares an atomic {@link ModuleStep} that signals a waiting or pre-claimed token. */
  public <T> WorkflowOptions.Resumed resume(Context context, TokenRef<T> token, @Nullable T payload) {
    return resume(context, token, payload, WorkflowOptions.ResumeOptions.create());
  }

  /** Prepares an atomic {@link ModuleStep} that signals a token with {@code options}. */
  public <T> WorkflowOptions.Resumed resume(
      Context context,
      TokenRef<T> token,
      @Nullable T payload,
      WorkflowOptions.ResumeOptions options) {
    String payloadJson = payload == null ? "null" : writeJsonChecked(payload, "signal payload");
    ModuleStep step =
        ModuleStep.statement(
            context,
            tx -> {
              List<DispatchJob> jobs =
                  deliverSignalInTx(tx, context, token.raw(), payloadJson, options.isRequireActive());
              if (!jobs.isEmpty()) {
                sink.inTransaction(tx, context, jobs, List.of());
              }
            });
    return new WorkflowOptions.Resumed(token.raw(), step);
  }

  /** Directly delivers a typed signal in its own transaction (for JVM Functions / webhooks). */
  public <T> void resumeDirect(
      Context context,
      TokenRef<T> token,
      @Nullable T payload,
      WorkflowOptions.ResumeOptions options)
      throws SQLException {
    String payloadJson = payload == null ? "null" : writeJsonChecked(payload, "signal payload");
    List<DispatchJob> jobs;
    try (Connection conn = dataSource.getConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        Tx tx = Tx.of(conn);
        jobs = deliverSignalInTx(tx, context, token.raw(), payloadJson, options.isRequireActive());
        if (!jobs.isEmpty()) {
          sink.inTransaction(tx, context, jobs, List.of());
        }
        conn.commit();
      } catch (Throwable t) {
        try {
          conn.rollback();
        } catch (SQLException suppressed) {
          t.addSuppressed(suppressed);
        }
        throw t;
      } finally {
        conn.setAutoCommit(prevAuto);
      }
    }
    if (!jobs.isEmpty()) {
      sink.afterCommit(context, jobs, List.of());
    }
  }

  /**
   * Prepares an atomic {@link ModuleStep} that cancels an active workflow run. The step marks the
   * run ({@code cancel_requested_at}, {@code cancel_requested_by}, {@code cancel_reason}) and
   * writes an immediate wake job in the same transaction; the run ends CANCELLED at its next turn,
   * so the ending is the engine's own, with the same record in every language.
   */
  public ModuleStep cancel(Context context, String runId, String reason) {
    return ModuleStep.statement(
        context,
        tx -> {
          List<DispatchJob> jobs = markCancelInTx(tx, context, runId, reason);
          if (!jobs.isEmpty()) {
            sink.inTransaction(tx, context, jobs, List.of());
          }
        });
  }

  /** Directly cancels an active workflow run in its own transaction. */
  public void cancelDirect(Context context, String runId, String reason) throws SQLException {
    List<DispatchJob> jobs;
    try (Connection conn = dataSource.getConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        Tx tx = Tx.of(conn);
        jobs = markCancelInTx(tx, context, runId, reason);
        if (!jobs.isEmpty()) {
          sink.inTransaction(tx, context, jobs, List.of());
        }
        conn.commit();
      } catch (Throwable t) {
        try {
          conn.rollback();
        } catch (SQLException suppressed) {
          t.addSuppressed(suppressed);
        }
        throw t;
      } finally {
        conn.setAutoCommit(prevAuto);
      }
    }
    if (!jobs.isEmpty()) {
      sink.afterCommit(context, jobs, List.of());
    }
  }

  // ---- Delivery engine --------------------------------------------------------------------------

  /**
   * Processes one workflow dispatch delivery (called by {@code WorkflowReceiver} or directly inside
   * a JVM Function handler). Advances states within {@link #DELIVERY_BUDGET} and hands over via a
   * follow-up dispatch job when budget is spent.
   */
  public WorkflowDisposition deliver(Context context, WorkflowDelivery delivery) {
    return Trace.call(
        "workflow.deliver",
        span -> {
          span.set(Attr.string("fw.workflow.run_id", delivery.run()));
          span.set(Attr.string("fw.workflow.action", delivery.deadline() ? "deadline" : "wake"));
          try {
            return deliverInternal(context, delivery);
          } catch (SQLException e) {
            throw new RuntimeException("workflow delivery failed for " + delivery.run(), e);
          }
        });
  }

  private WorkflowDisposition deliverInternal(Context context, WorkflowDelivery delivery)
      throws SQLException {
    Instant began = clock.instant();
    boolean deadline = delivery.deadline();
    long currentSeq = delivery.seq();

    while (true) {
      TurnResult turn = executeOneTurn(context, delivery.run(), deadline, currentSeq, began);
      if (turn.deferred) {
        return WorkflowDisposition.retry(turn.deferFor);
      }
      if (!turn.dispatchJobs.isEmpty() || !turn.domainEvents.isEmpty()) {
        sink.afterCommit(context, turn.dispatchJobs, turn.domainEvents);
      }
      if (!turn.keepGoing) {
        return WorkflowDisposition.ACK;
      }
      // The transition stayed inside this delivery's budget: the next state is the next turn, with
      // no new dispatch job (a hand-over writes one in the transition's own transaction).
      deadline = false;
      currentSeq = turn.nextSeq;
    }
  }

  private record TurnResult(
      boolean deferred,
      Duration deferFor,
      boolean keepGoing,
      String workflow,
      long nextSeq,
      List<DispatchJob> dispatchJobs,
      List<DomainEvent> domainEvents) {
    static TurnResult deferredResult() {
      return new TurnResult(true, LOCK_RETRY_DELAY, false, "", 0, List.of(), List.of());
    }

    /** A run of a workflow this process has no definition for: left for another instance to take. */
    static TurnResult unknownWorkflow() {
      return new TurnResult(true, UNKNOWN_WORKFLOW_DELAY, false, "", 0, List.of(), List.of());
    }

    static TurnResult done(List<DispatchJob> jobs, List<DomainEvent> events) {
      return new TurnResult(false, Duration.ZERO, false, "", 0, jobs, events);
    }

    static TurnResult continueWith(
        String wf, long seq, List<DispatchJob> jobs, List<DomainEvent> events) {
      return new TurnResult(false, Duration.ZERO, true, wf, seq, jobs, events);
    }
  }

  private record RunRow(
      String id,
      ClientId client,
      String workflow,
      int version,
      RunState state,
      StateName currentState,
      String stage,
      @Nullable String startedBy,
      String correlationId,
      long dispatchSeq,
      int transitions,
      int stateAttempts,
      @Nullable Instant wakeAt,
      @Nullable Instant deadlineAt,
      boolean purgeWhenFinished,
      Instant createdAt,
      @Nullable Instant startedAt,
      Instant updatedAt,
      @Nullable Instant finishedAt,
      @Nullable String inputJson,
      @Nullable String dataJson,
      @Nullable String outputJson,
      @Nullable String pinnedFlagsJson,
      @Nullable String errorCode,
      @Nullable String errorMessage,
      @Nullable Instant pushedAt,
      @Nullable Instant cancelRequestedAt,
      @Nullable String cancelRequestedBy,
      @Nullable String cancelReason) {

    /** This row after the QUEUED to RUNNING turn: running, started and pushed at {@code now}. */
    RunRow started(Instant now) {
      return new RunRow(
          id, client, workflow, version, RunState.RUNNING, currentState, stage, startedBy,
          correlationId, dispatchSeq, transitions, stateAttempts, wakeAt, deadlineAt,
          purgeWhenFinished, createdAt, now, updatedAt, finishedAt, inputJson, dataJson, outputJson,
          pinnedFlagsJson, errorCode, errorMessage, now, cancelRequestedAt, cancelRequestedBy,
          cancelReason);
    }
  }

  private TurnResult executeOneTurn(
      Context context, String runId, boolean deadline, long expectedSeq, Instant began)
      throws SQLException {
    // Phase 1: Acquire advisory lock in a short transaction to inspect state or run TX/WAIT state.
    ExternalPlan<?> externalPlan = null;
    try (Connection conn = dataSource.getConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        if (!tryAdvisoryLock(conn, runId)) {
          conn.rollback();
          return TurnResult.deferredResult();
        }
        RunRow rec = loadRunForUpdate(conn, runId, context.client().value());
        if (rec == null || rec.state().isTerminal()) {
          conn.commit();
          return TurnResult.done(List.of(), List.of());
        }

        Instant now = clock.instant();
        Context runCx = contextForRun(context, rec);
        Tx tx = Tx.of(conn);

        // Handle deadline expiration (or re-hop if deadline is still in the future).
        if (deadline) {
          if (rec.deadlineAt() != null && now.isBefore(rec.deadlineAt())) {
            List<DispatchJob> hopJobs =
                List.of(deadlineJob(rec.workflow(), rec.id(), hopTime(now, rec.deadlineAt())));
            sink.inTransaction(tx, runCx, hopJobs, List.of());
            conn.commit();
            return TurnResult.done(hopJobs, List.of());
          }
          if (rec.deadlineAt() != null) {
            List<DomainEvent> ended = endForDeadline(tx, runCx, rec, now);
            conn.commit();
            return TurnResult.done(List.of(), ended);
          }
          conn.commit();
          return TurnResult.done(List.of(), List.of());
        }

        // Ignore stale wake deliveries superseded by a newer dispatch_seq.
        if (expectedSeq > 0 && rec.dispatchSeq() > expectedSeq) {
          conn.commit();
          return TurnResult.done(List.of(), List.of());
        }

        // A cancel mark takes priority over running another state, then the overall deadline.
        if (rec.cancelRequestedAt() != null) {
          List<DomainEvent> ended =
              finishRunInTx(
                  tx, runCx, rec, RunState.CANCELLED, null, rec.dataJson(), null, null, now,
                  rec.transitions(), rec.stateAttempts(), rec.cancelRequestedBy());
          sink.inTransaction(tx, runCx, List.of(), ended);
          conn.commit();
          return TurnResult.done(List.of(), ended);
        }
        if (rec.deadlineAt() != null && !now.isBefore(rec.deadlineAt())) {
          List<DomainEvent> ended = endForDeadline(tx, runCx, rec, now);
          conn.commit();
          return TurnResult.done(List.of(), ended);
        }

        // Handle SLEEPING / RETRYING wake_at horizon.
        if ((rec.state() == RunState.SLEEPING || rec.state() == RunState.RETRYING)
            && rec.wakeAt() != null
            && now.isBefore(rec.wakeAt())) {
          long nextSeq = rec.dispatchSeq() + 1;
          updateDispatchSeq(conn, rec.id(), rec.client().value(), nextSeq, now);
          List<DispatchJob> hopJobs =
              List.of(wakeJob(rec.workflow(), rec.id(), nextSeq, hopTime(now, rec.wakeAt())));
          sink.inTransaction(tx, runCx, hopJobs, List.of());
          conn.commit();
          return TurnResult.done(hopJobs, List.of());
        }

        WorkflowSpec<?, ?, ?> spec = specs.get(rec.workflow());
        if (spec == null) {
          // A rolling deploy: an instance that has not got this workflow yet leaves the run to one
          // that has (Go and TypeScript do the same). Nothing is written.
          LOG.warn("workflow: this process has no definition for workflow; deferred run={} workflow={}", rec.id(), rec.workflow());
          conn.rollback();
          return TurnResult.unknownWorkflow();
        }

        if (rec.startedAt() == null && startedCounter != null) {
          startedCounter.labels(rec.workflow()).inc();
        }

        TurnOutcome outcome = dispatchStateInTx(conn, tx, runCx, rec, spec, now, began);
        if (outcome.externalPlan != null) {
          // Commit the RUNNING transition before executing the external handler outside the DB tx!
          conn.commit();
          externalPlan = outcome.externalPlan;
        } else {
          conn.commit();
          return Objects.requireNonNull(outcome.result);
        }
      } catch (Throwable t) {
        try {
          conn.rollback();
        } catch (SQLException suppressed) {
          t.addSuppressed(suppressed);
        }
        throw t;
      } finally {
        conn.setAutoCommit(prevAuto);
      }
    }

    // Phase 2: Execute EXTERNAL state outside any PostgreSQL transaction!
    return executeExternalPlan(context, externalPlan);
  }

  /** The run is past its overall deadline: it ends FAILED with a counted SYSTEM ledger row. */
  private List<DomainEvent> endForDeadline(Tx tx, Context runCx, RunRow rec, Instant now)
      throws SQLException {
    List<DomainEvent> ended =
        finishRunInTx(
            tx, runCx, rec, RunState.FAILED, null, rec.dataJson(), CODE_TIMED_OUT,
            "Workflow exceeded its overall deadline.", now);
    sink.inTransaction(tx, runCx, List.of(), ended);
    return ended;
  }

  private record TurnOutcome(
      @Nullable TurnResult result, @Nullable ExternalPlan<?> externalPlan) {}

  private record ExternalPlan<D>(
      RunRow rec,
      Context runCx,
      WorkflowSpec<?, D, ?> spec,
      WorkflowSpec.StateDef<D> stateDef,
      D data,
      RunMeta meta,
      int attempt,
      Instant startedAt,
      Instant began) {}

  private <I, D, O> TurnOutcome dispatchStateInTx(
      Connection conn,
      Tx tx,
      Context runCx,
      RunRow rec,
      WorkflowSpec<I, D, O> spec,
      Instant now,
      Instant began)
      throws SQLException {
    // The first turn of a run: QUEUED to RUNNING is a change of state, so it is always pushed. In
    // Go and TypeScript the push is its own turn and the next one reads the instant it recorded; the
    // copy of the row stands for that, so the first transition's push is throttled.
    if (rec.state() == RunState.QUEUED) {
      publishPushInTx(tx, runCx, rec, RunState.RUNNING, rec.currentState().value(), rec.stage(), rec.transitions(), now, true);
      rec = rec.started(now);
    }

    // Guard the maximum number of transitions.
    if (rec.transitions() >= spec.kind().maxTransitions()) {
      List<DomainEvent> ended =
          finishRunInTx(
              tx, runCx, rec, RunState.FAILED, null, rec.dataJson(), CODE_MAX_TRANSITIONS,
              "Workflow exceeded its maximum number of transitions.", now);
      sink.inTransaction(tx, runCx, List.of(), ended);
      return new TurnOutcome(TurnResult.done(List.of(), ended), null);
    }

    WorkflowSpec.StateDef<D> sd = spec.state(rec.currentState());
    if (sd == null) {
      List<DomainEvent> ended =
          finishRunInTx(
              tx,
              runCx,
              rec,
              RunState.FAILED,
              null,
              rec.dataJson(),
              CODE_UNKNOWN_STATE,
              "State \"" + rec.currentState() + "\" is not defined.",
              now);
      sink.inTransaction(tx, runCx, List.of(), ended);
      return new TurnOutcome(TurnResult.done(List.of(), ended), null);
    }

    D data = decodeData(rec.dataJson(), spec.kind().dataType());
    Map<String, String> attrs = loadAttributes(conn, rec.id(), rec.client().value());
    RunMeta meta = buildMeta(rec, now, attrs, null);

    if (sd.kind() == StateKind.TX) {
      Instant startedAt = clock.instant();
      markRunning(conn, rec, now);
      try {
        WorkflowSpec.TxHandler<D> handler = Objects.requireNonNull(sd.txHandler());
        Transition<D> tr = handler.handle(new TxContext<>(data, meta, runCx, tx));
        Instant finishedAt = clock.instant();
        recordTimer(rec.workflow(), sd.name().value(), Duration.between(startedAt, finishedAt));
        return new TurnOutcome(
            applyTransitionInTx(
                conn, tx, runCx, rec, spec, sd, tr, null, null, startedAt, finishedAt, began),
            null);
      } catch (Exception e) {
        Instant finishedAt = clock.instant();
        return new TurnOutcome(
            handleStateFailureInTx(conn, tx, runCx, rec, spec, sd, e, startedAt, finishedAt), null);
      }
    }

    if (sd.kind() == StateKind.WAIT) {
      return new TurnOutcome(handleWaitStateInTx(conn, tx, runCx, rec, spec, sd, data, meta, now, began), null);
    }

    // EXTERNAL state: mark RUNNING in DB, release connection, then invoke handler outside tx.
    markRunning(conn, rec, now);
    int attempt = rec.stateAttempts() + 1;
    return new TurnOutcome(
        null, new ExternalPlan<>(rec, runCx, spec, sd, data, meta, attempt, clock.instant(), began));
  }

  private <D> TurnResult executeExternalPlan(Context callerCx, ExternalPlan<D> plan)
      throws SQLException {
    Transition<D> transition = null;
    Exception failure = null;
    try {
      WorkflowSpec.ExternalHandler<D> handler =
          Objects.requireNonNull(plan.stateDef().externalHandler());
      transition =
          handler.handle(
              new ExternalContext<>(plan.data(), plan.meta(), plan.runCx(), plan.attempt()));
    } catch (Exception e) {
      failure = e;
    }
    Instant finishedAt = clock.instant();
    recordTimer(
        plan.rec().workflow(),
        plan.stateDef().name().value(),
        Duration.between(plan.startedAt(), finishedAt));

    try (Connection conn = dataSource.getConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        if (!tryAdvisoryLock(conn, plan.rec().id())) {
          conn.rollback();
          return TurnResult.deferredResult();
        }
        RunRow fresh = loadRunForUpdate(conn, plan.rec().id(), plan.rec().client().value());
        if (fresh == null || fresh.state().isTerminal()) {
          conn.commit();
          return TurnResult.done(List.of(), List.of());
        }
        Tx tx = Tx.of(conn);
        Context runCx = contextForRun(callerCx, fresh);
        TurnResult res;
        if (failure != null) {
          res =
              handleStateFailureInTx(
                  conn, tx, runCx, fresh, plan.spec(), plan.stateDef(), failure, plan.startedAt(), finishedAt);
        } else {
          res =
              applyTransitionInTx(
                  conn,
                  tx,
                  runCx,
                  fresh,
                  plan.spec(),
                  plan.stateDef(),
                  Objects.requireNonNull(transition),
                  null,
                  null,
                  plan.startedAt(),
                  finishedAt,
                  plan.began());
        }
        conn.commit();
        return res;
      } catch (Throwable t) {
        try {
          conn.rollback();
        } catch (SQLException suppressed) {
          t.addSuppressed(suppressed);
        }
        throw t;
      } finally {
        conn.setAutoCommit(prevAuto);
      }
    }
  }

  private <D> TurnResult handleWaitStateInTx(
      Connection conn,
      Tx tx,
      Context runCx,
      RunRow rec,
      WorkflowSpec<?, D, ?> spec,
      WorkflowSpec.StateDef<D> sd,
      D data,
      RunMeta meta,
      Instant now,
      Instant began)
      throws SQLException {
    WaitSpec<D> waitSpec = Objects.requireNonNull(sd.waitBuilder()).apply(meta, data);

    // A timeout target the state did not declare would fail the run only when the timer fires, which
    // can be days later (workflows contract section 4, item 7): fail it now, before any wait row,
    // timer or ledger row is written.
    if (waitSpec.timeoutTarget() != null && !sd.allowsTarget(waitSpec.timeoutTarget(), true, false)) {
      return failUndeclaredTimeoutTarget(tx, runCx, rec, sd, waitSpec.timeoutTarget(), now);
    }

    // 1. Check if any matching signal already arrived (buffered resume).
    for (WaitSpec.Branch<D, ?> branch : waitSpec.branches()) {
      BufferedResume resume = claimBufferedResume(conn, rec.id(), rec.client().value(), branch.token().raw(), now);
      if (resume != null) {
        endWait(conn, rec.id(), rec.client().value(), waitSpec, now);
        Instant startedAt = clock.instant();
        try {
          Transition<D> tr = invokeBranch(branch, data, meta, runCx, tx, resume);
          Instant finishedAt = clock.instant();
          return applyTransitionInTx(
              conn,
              tx,
              runCx,
              rec,
              spec,
              sd,
              tr,
              branch.token().raw(),
              resume.resumedBy(),
              startedAt,
              finishedAt,
              began);
        } catch (Exception e) {
          Instant finishedAt = clock.instant();
          return handleStateFailureInTx(conn, tx, runCx, rec, spec, sd, e, startedAt, finishedAt);
        }
      }
    }

    // 2. If already WAITING and timeout has expired, fire timeout target.
    if (rec.state() == RunState.WAITING
        && rec.wakeAt() != null
        && !now.isBefore(rec.wakeAt())
        && waitSpec.timeoutTarget() != null) {
      StateName targetState = waitSpec.timeoutTarget();
      if (!sd.allowsTarget(targetState, true, false)) {
        List<DomainEvent> ended =
            finishRunInTx(
                tx,
                runCx,
                rec,
                RunState.FAILED,
                null,
                rec.dataJson(),
                CODE_UNDECLARED_TRANSITION,
                "Timeout target \"" + targetState + "\" is not declared on state \"" + sd.name() + "\".",
                now);
        sink.inTransaction(tx, runCx, List.of(), ended);
        return TurnResult.done(List.of(), ended);
      }
      endWait(conn, rec.id(), rec.client().value(), waitSpec, now);
      D updatedData = waitSpec.timeoutUpdater() != null ? waitSpec.timeoutUpdater().apply(data) : data;
      String nextDataJson = writeJsonChecked(updatedData, "workflow state data");
      return gotoInTx(
          conn, tx, runCx, rec, spec, sd, targetState, nextDataJson, "TIMED_OUT", null, null, now, now,
          began, List.of());
    }

    // 3. If already WAITING with future wakeAt (long timeout hop), schedule next hop.
    if (rec.state() == RunState.WAITING && rec.wakeAt() != null && now.isBefore(rec.wakeAt())) {
      long nextSeq = rec.dispatchSeq() + 1;
      updateDispatchSeq(conn, rec.id(), rec.client().value(), nextSeq, now);
      List<DispatchJob> hopJobs =
          List.of(wakeJob(rec.workflow(), rec.id(), nextSeq, hopTime(now, rec.wakeAt())));
      sink.inTransaction(tx, runCx, hopJobs, List.of());
      return TurnResult.done(hopJobs, List.of());
    }

    // 4. First entry into WaitState: register waits in fw_workflow_waits and park WAITING.
    Instant timeoutAt = null;
    if (waitSpec.timeoutTarget() != null) {
      if (waitSpec.timeoutAt() != null) {
        timeoutAt = waitSpec.timeoutAt();
      } else if (waitSpec.timeoutAfter() != null) {
        timeoutAt = now.plus(waitSpec.timeoutAfter());
      }
    }
    for (WaitSpec.Branch<D, ?> branch : waitSpec.branches()) {
      upsertWaitRow(
          conn,
          rec.client().value(),
          branch.token().raw(),
          rec.id(),
          sd.name().value(),
          timeoutAt,
          branch.meta(),
          now);
    }
    long nextSeq = timeoutAt != null ? rec.dispatchSeq() + 1 : rec.dispatchSeq();
    int waitTrans = rec.transitions() + 1;
    String waitStage = sd.options().stage();
    try (PreparedStatement ps =
        conn.prepareStatement(
            "UPDATE fw_workflow_runs SET state = 'WAITING', stage = ?, wake_at = ?, dispatch_seq = ?, "
                + "transitions = ?, state_attempts = 0, started_at = COALESCE(started_at, ?), updated_at = ? "
                + "WHERE id = ? AND client_id = ?")) {
      setNullableString(ps, 1, waitStage.isEmpty() ? null : waitStage);
      setNullableTimestamp(ps, 2, timeoutAt);
      ps.setLong(3, nextSeq);
      ps.setInt(4, waitTrans);
      ps.setTimestamp(5, Timestamp.from(now));
      ps.setTimestamp(6, Timestamp.from(now));
      ps.setString(7, rec.id());
      ps.setString(8, rec.client().value());
      ps.executeUpdate();
    }
    // Entering WAITING is a transition of the ledger, as in Go and TypeScript: outcome WAIT, the
    // first branch's token, the run's count raised by one.
    insertTransition(
        conn, rec.id(), waitTrans, rec.client().value(), sd.name().value(), sd.kind().name(),
        "WAIT", null, waitSpec.branches().getFirst().token().raw(), 1, null, null, null, now, clock.instant());
    publishPushInTx(tx, runCx, rec, RunState.WAITING, rec.currentState().value(), waitStage, waitTrans, now, true);
    List<DispatchJob> jobs = List.of();
    if (timeoutAt != null) {
      jobs = List.of(wakeJob(rec.workflow(), rec.id(), nextSeq, hopTime(now, timeoutAt)));
      sink.inTransaction(tx, runCx, jobs, List.of());
    }
    return TurnResult.done(jobs, List.of());
  }

  private <D, T> Transition<D> invokeBranch(
      WaitSpec.Branch<D, T> branch,
      D data,
      RunMeta meta,
      Context runCx,
      Tx tx,
      BufferedResume resume)
      throws Exception {
    T payload = null;
    if (resume.payloadJson() != null && !resume.payloadJson().isBlank() && !"null".equals(resume.payloadJson())) {
      payload = WorkflowJson.MAPPER.readValue(resume.payloadJson(), branch.token().payloadType());
    }
    SignalContext<D> sc =
        new SignalContext<>(
            data,
            meta,
            runCx,
            tx,
            branch.token().raw(),
            resume.resumedBy() == null ? "" : resume.resumedBy());
    return branch.handler().handle(sc, payload);
  }

  private <D> TurnResult applyTransitionInTx(
      Connection conn,
      Tx tx,
      Context runCx,
      RunRow rec,
      WorkflowSpec<?, D, ?> spec,
      WorkflowSpec.StateDef<D> sd,
      Transition<D> tr,
      @Nullable String signalToken,
      @Nullable String resumedBy,
      Instant startedAt,
      Instant finishedAt,
      Instant began)
      throws SQLException {
    for (Map.Entry<String, String> entry : tr.attributes().entrySet()) {
      upsertAttribute(conn, rec.id(), entry.getKey(), rec.client().value(), entry.getValue(), finishedAt);
    }
    List<DomainEvent> events = new ArrayList<>(tr.events());

    switch (tr) {
      case Transition.Goto<D> g -> {
        if (!sd.allowsTarget(g.next(), false, false)) {
          return failInvalidTransition(tx, runCx, rec, sd, g.next(), finishedAt);
        }
        String nextData = writeJsonChecked(g.data(), "workflow state data");
        return gotoInTx(
            conn, tx, runCx, rec, spec, sd, g.next(), nextData, signalToken != null ? "RESUMED" : "GOTO",
            signalToken, resumedBy, startedAt, finishedAt, began, events);
      }
      case Transition.Sleep<D> s -> {
        if (!sd.allowsTarget(s.next(), false, false)) {
          return failInvalidTransition(tx, runCx, rec, sd, s.next(), finishedAt);
        }
        return applySleepInTx(
            conn, tx, runCx, rec, spec, sd, s.next(), s.data(), finishedAt.plus(s.delay()),
            signalToken, resumedBy, events, startedAt, finishedAt);
      }
      case Transition.SleepUntil<D> s -> {
        if (!sd.allowsTarget(s.next(), false, false)) {
          return failInvalidTransition(tx, runCx, rec, sd, s.next(), finishedAt);
        }
        return applySleepInTx(
            conn, tx, runCx, rec, spec, sd, s.next(), s.data(), s.wakeAt(),
            signalToken, resumedBy, events, startedAt, finishedAt);
      }
      case Transition.Complete<D> c -> {
        if (!sd.options().terminal()) {
          List<DomainEvent> ended =
              finishRunInTx(
                  tx,
                  runCx,
                  rec,
                  RunState.FAILED,
                  null,
                  rec.dataJson(),
                  CODE_INVALID_TRANSITION,
                  "State \"" + sd.name() + "\" completed without declaring terminal().",
                  finishedAt);
          events.addAll(ended);
          sink.inTransaction(tx, runCx, List.of(), events);
          return TurnResult.done(List.of(), events);
        }
        String outJson = c.output() == null ? null : writeJsonChecked(c.output(), "workflow output");
        String finalData = c.data() == null ? rec.dataJson() : writeJsonChecked(c.data(), "workflow state data");
        int nextTrans = rec.transitions() + 1;
        insertTransition(
            conn, rec.id(), nextTrans, rec.client().value(), sd.name().value(), sd.kind().name(),
            "COMPLETED", null, signalToken, rec.stateAttempts() + 1, null, null, resumedBy,
            startedAt, finishedAt);
        List<DomainEvent> ended =
            finishRunInTx(tx, runCx, rec, RunState.COMPLETED, outJson, finalData, null, null, finishedAt, nextTrans);
        events.addAll(ended);
        sink.inTransaction(tx, runCx, List.of(), events);
        return TurnResult.done(List.of(), events);
      }
      case Transition.Fail<D> f -> {
        String finalData = f.data() == null ? rec.dataJson() : writeJsonChecked(f.data(), "workflow state data");
        int nextTrans = rec.transitions() + 1;
        insertTransition(
            conn, rec.id(), nextTrans, rec.client().value(), sd.name().value(), sd.kind().name(),
            "FAILED", null, signalToken, rec.stateAttempts() + 1, f.errorCode(), f.message(), resumedBy,
            startedAt, finishedAt);
        List<DomainEvent> ended =
            finishRunInTx(
                tx, runCx, rec, RunState.FAILED, null, finalData, f.errorCode(), f.message(), finishedAt, nextTrans);
        events.addAll(ended);
        sink.inTransaction(tx, runCx, List.of(), events);
        return TurnResult.done(List.of(), events);
      }
    }
  }

  /**
   * Moves the run to {@code next} as a RUNNING state. As in Go and TypeScript the run keeps its
   * {@code dispatch_seq} and goes on in this delivery, until the delivery's time budget is spent:
   * then it hands over with a wake job at {@code dispatch_seq + 1}, written in this transaction.
   */
  private <D> TurnResult gotoInTx(
      Connection conn,
      Tx tx,
      Context runCx,
      RunRow rec,
      WorkflowSpec<?, D, ?> spec,
      WorkflowSpec.StateDef<D> sd,
      StateName next,
      String nextData,
      String outcome,
      @Nullable String signalToken,
      @Nullable String resumedBy,
      Instant startedAt,
      Instant finishedAt,
      Instant began,
      List<DomainEvent> events)
      throws SQLException {
    int nextTrans = rec.transitions() + 1;
    WorkflowSpec.StateDef<D> nextDef = spec.state(next);
    String nextStage = nextDef != null ? nextDef.options().stage() : "";
    boolean handOver =
        deliveryBudget.isZero() || Duration.between(began, finishedAt).compareTo(deliveryBudget) >= 0;
    long nextSeq = handOver ? rec.dispatchSeq() + 1 : rec.dispatchSeq();
    insertTransition(
        conn, rec.id(), nextTrans, rec.client().value(), sd.name().value(), sd.kind().name(), outcome, next.value(), signalToken, rec.stateAttempts() + 1, null, null, resumedBy, startedAt,
        finishedAt);
    updateRunTransition(
        conn, rec.id(), rec.client().value(), RunState.RUNNING, next.value(), nextStage, nextData,
        nextSeq, nextTrans, 0, null, finishedAt);
    List<DispatchJob> jobs =
        handOver ? List.of(wakeJob(rec.workflow(), rec.id(), nextSeq, null)) : List.of();
    if (!jobs.isEmpty() || !events.isEmpty()) {
      sink.inTransaction(tx, runCx, jobs, events);
    }
    publishPushInTx(tx, runCx, rec, RunState.RUNNING, next.value(), nextStage, nextTrans, finishedAt, false);
    return handOver
        ? TurnResult.done(jobs, events)
        : TurnResult.continueWith(rec.workflow(), nextSeq, List.of(), events);
  }

  private <D> TurnResult applySleepInTx(
      Connection conn,
      Tx tx,
      Context runCx,
      RunRow rec,
      WorkflowSpec<?, D, ?> spec,
      WorkflowSpec.StateDef<D> sd,
      StateName nextState,
      D nextDataVal,
      Instant wakeAt,
      @Nullable String signalToken,
      @Nullable String resumedBy,
      List<DomainEvent> events,
      Instant startedAt,
      Instant finishedAt)
      throws SQLException {
    String nextData = writeJsonChecked(nextDataVal, "workflow state data");
    long nextSeq = rec.dispatchSeq() + 1;
    int nextTrans = rec.transitions() + 1;
    WorkflowSpec.StateDef<D> nextDef = spec.state(nextState);
    String nextStage = nextDef != null ? nextDef.options().stage() : "";
    insertTransition(
        conn, rec.id(), nextTrans, rec.client().value(), sd.name().value(), sd.kind().name(),
        "SLEEP", nextState.value(), signalToken, rec.stateAttempts() + 1, null, null, resumedBy,
        startedAt, finishedAt);
    updateRunTransition(
        conn, rec.id(), rec.client().value(), RunState.SLEEPING, nextState.value(), nextStage,
        nextData, nextSeq, nextTrans, 0, wakeAt, finishedAt);
    List<DispatchJob> jobs =
        List.of(wakeJob(rec.workflow(), rec.id(), nextSeq, hopTime(finishedAt, wakeAt)));
    sink.inTransaction(tx, runCx, jobs, events);
    publishPushInTx(tx, runCx, rec, RunState.SLEEPING, nextState.value(), nextStage, nextTrans, finishedAt, true);
    return TurnResult.done(jobs, events);
  }

  private <D> TurnResult failInvalidTransition(
      Tx tx,
      Context runCx,
      RunRow rec,
      WorkflowSpec.StateDef<D> sd,
      StateName target,
      Instant now)
      throws SQLException {
    List<DomainEvent> ended =
        finishRunInTx(
            tx,
            runCx,
            rec,
            RunState.FAILED,
            null,
            rec.dataJson(),
            CODE_UNDECLARED_TRANSITION,
            "State \"" + sd.name() + "\" attempted undeclared transition to \"" + target + "\".",
            now);
    sink.inTransaction(tx, runCx, List.of(), ended);
    return TurnResult.done(List.of(), ended);
  }

  private <D> TurnResult failUndeclaredTimeoutTarget(
      Tx tx,
      Context runCx,
      RunRow rec,
      WorkflowSpec.StateDef<D> sd,
      StateName target,
      Instant now)
      throws SQLException {
    List<DomainEvent> ended =
        finishRunInTx(
            tx,
            runCx,
            rec,
            RunState.FAILED,
            null,
            rec.dataJson(),
            CODE_UNDECLARED_TRANSITION,
            "Wait state \"" + sd.name() + "\" names the undeclared timeout target \"" + target + "\".",
            now);
    sink.inTransaction(tx, runCx, List.of(), ended);
    return TurnResult.done(List.of(), ended);
  }

  private <D> TurnResult handleStateFailureInTx(
      Connection conn,
      Tx tx,
      Context runCx,
      RunRow rec,
      WorkflowSpec<?, D, ?> spec,
      WorkflowSpec.StateDef<D> sd,
      Exception err,
      Instant startedAt,
      Instant finishedAt)
      throws SQLException {
    WorkflowExceptions.FatalWorkflowException fatal = findCause(err, WorkflowExceptions.FatalWorkflowException.class);
    WorkflowExceptions.RetryAfterException retryAfter = findCause(err, WorkflowExceptions.RetryAfterException.class);
    boolean isFatal = fatal != null;
    int attempts = rec.stateAttempts() + 1;
    String errCode = fatal != null ? fatal.code() : CODE_STEP_FAILED;
    String errMsg = err.getMessage() == null ? err.getClass().getSimpleName() : err.getMessage();

    LOG.warn(
        "workflow: state attempt failed run={} workflow={} state={} attempt={}/{} fatal={}",
        rec.id(),
        rec.workflow(),
        sd.name().value(),
        attempts,
        sd.options().maxAttempts(),
        isFatal,
        err);

    if (!isFatal && attempts < sd.options().maxAttempts()) {
      Duration delay = retryAfter != null ? retryAfter.delay() : sd.options().backoffFor(attempts);
      Instant wakeAt = finishedAt.plus(delay);
      long nextSeq = rec.dispatchSeq() + 1;
      int nextTrans = rec.transitions() + 1;
      insertTransition(
          conn, rec.id(), nextTrans, rec.client().value(), sd.name().value(), sd.kind().name(),
          "RETRY", null, null, attempts, errCode, null, null, startedAt, finishedAt);
      try (PreparedStatement ps =
          conn.prepareStatement(
              "UPDATE fw_workflow_runs SET state = 'RETRYING', state_attempts = ?, transitions = ?, "
                  + "wake_at = ?, dispatch_seq = ?, updated_at = ? WHERE id = ? AND client_id = ?")) {
        ps.setInt(1, attempts);
        ps.setInt(2, nextTrans);
        ps.setTimestamp(3, Timestamp.from(wakeAt));
        ps.setLong(4, nextSeq);
        ps.setTimestamp(5, Timestamp.from(finishedAt));
        ps.setString(6, rec.id());
        ps.setString(7, rec.client().value());
        ps.executeUpdate();
      }
      List<DispatchJob> jobs =
          List.of(wakeJob(rec.workflow(), rec.id(), nextSeq, hopTime(finishedAt, wakeAt)));
      sink.inTransaction(tx, runCx, jobs, List.of());
      publishPushInTx(tx, runCx, rec, RunState.RETRYING, rec.currentState().value(), rec.stage(), nextTrans, finishedAt, true);
      return TurnResult.done(jobs, List.of());
    }

    // Permanent failure: route to onPermanentFailure compensation state if declared.
    StateName errorTarget = sd.options().errorTarget();
    if (errorTarget != null) {
      long nextSeq = rec.dispatchSeq() + 1;
      int nextTrans = rec.transitions() + 1;
      WorkflowSpec.StateDef<D> nextDef = spec.state(errorTarget);
      String nextStage = nextDef != null ? nextDef.options().stage() : "";
      insertTransition(
          conn, rec.id(), nextTrans, rec.client().value(), sd.name().value(), sd.kind().name(),
          "FAILED", errorTarget.value(), null, attempts, errCode,
          "State failed permanently; entering compensation state.", null, startedAt, finishedAt);
      try (PreparedStatement ps =
          conn.prepareStatement(
              "UPDATE fw_workflow_runs SET state = 'RUNNING', current_state = ?, stage = ?, "
                  + "state_attempts = 0, transitions = ?, wake_at = NULL, dispatch_seq = ?, "
                  + "error_code = ?, error_step = ?, error_message = ?, updated_at = ? "
                  + "WHERE id = ? AND client_id = ?")) {
        ps.setString(1, errorTarget.value());
        setNullableString(ps, 2, nextStage.isEmpty() ? null : nextStage);
        ps.setInt(3, nextTrans);
        ps.setLong(4, nextSeq);
        ps.setString(5, errCode);
        ps.setString(6, sd.name().value());
        ps.setString(7, "State failed permanently.");
        ps.setTimestamp(8, Timestamp.from(finishedAt));
        ps.setString(9, rec.id());
        ps.setString(10, rec.client().value());
        ps.executeUpdate();
      }
      // The compensation state always runs in a delivery of its own.
      List<DispatchJob> jobs = List.of(wakeJob(rec.workflow(), rec.id(), nextSeq, null));
      sink.inTransaction(tx, runCx, jobs, List.of());
      publishPushInTx(tx, runCx, rec, RunState.RUNNING, errorTarget.value(), nextStage, nextTrans, finishedAt, true);
      return TurnResult.done(jobs, List.of());
    }

    // A non-retryable error is told from retries that ran out.
    String failMsg =
        isFatal ? "State failed permanently." : "State failed after exhausting retries.";
    int nextTrans = rec.transitions() + 1;
    insertTransition(
        conn, rec.id(), nextTrans, rec.client().value(), sd.name().value(), sd.kind().name(),
        "FAILED", null, null, attempts, errCode, failMsg, null, startedAt, finishedAt);
    List<DomainEvent> ended =
        finishRunInTx(
            tx, runCx, rec, RunState.FAILED, null, rec.dataJson(), errCode, failMsg, finishedAt,
            nextTrans, attempts, null);
    sink.inTransaction(tx, runCx, List.of(), ended);
    return TurnResult.done(List.of(), ended);
  }

  private List<DomainEvent> finishRunInTx(
      Tx tx,
      Context runCx,
      RunRow rec,
      RunState terminalState,
      @Nullable String outputJson,
      @Nullable String dataJson,
      @Nullable String errorCode,
      @Nullable String errorMessage,
      Instant now)
      throws SQLException {
    return finishRunInTx(
        tx, runCx, rec, terminalState, outputJson, dataJson, errorCode, errorMessage, now,
        rec.transitions(), rec.stateAttempts(), null);
  }

  /** As above, for an end that also recorded a transition: {@code transitions} is the run's new count. */
  private List<DomainEvent> finishRunInTx(
      Tx tx,
      Context runCx,
      RunRow rec,
      RunState terminalState,
      @Nullable String outputJson,
      @Nullable String dataJson,
      @Nullable String errorCode,
      @Nullable String errorMessage,
      Instant now,
      int transitions)
      throws SQLException {
    return finishRunInTx(
        tx, runCx, rec, terminalState, outputJson, dataJson, errorCode, errorMessage, now,
        transitions, rec.stateAttempts(), null);
  }

  /**
   * Ends the run, as Go's and TypeScript's {@code endRun}. The engine's own endings leave a counted
   * SYSTEM row in the ledger, written in this transaction: a cancel (its reason lives only in
   * {@code cancel_reason}, never in {@code error_message}) and a run past its deadline or its
   * maximum number of transitions (no state's own execution failed, so no {@code error_step}).
   * Any other failure names the state it was in as {@code error_step}.
   *
   * @param transitions the run's count before this ending's own SYSTEM row, if it writes one
   * @param actor who asked for the cancel, for the SYSTEM row of a cancel
   */
  private List<DomainEvent> finishRunInTx(
      Tx tx,
      Context runCx,
      RunRow rec,
      RunState terminalState,
      @Nullable String outputJson,
      @Nullable String dataJson,
      @Nullable String errorCode,
      @Nullable String errorMessage,
      Instant now,
      int transitions,
      int stateAttempts,
      @Nullable String actor)
      throws SQLException {
    Connection conn = tx.connection();
    boolean cancelled = terminalState == RunState.CANCELLED;
    boolean systemEnding =
        cancelled || CODE_TIMED_OUT.equals(errorCode) || CODE_MAX_TRANSITIONS.equals(errorCode);
    String code = cancelled ? null : errorCode;
    String message = cancelled ? null : errorMessage;
    int count = transitions;
    if (systemEnding) {
      count = transitions + 1;
      insertTransition(
          conn, rec.id(), count, rec.client().value(), rec.currentState().value(), "SYSTEM",
          cancelled ? "CANCELLED" : "FAILED", null, null, 1, code, message, cancelled ? actor : null,
          now, now);
    }
    String errorStep =
        terminalState == RunState.FAILED && !systemEnding ? rec.currentState().value() : null;
    deleteActiveKeys(conn, rec.id(), rec.client().value());
    boolean purge = rec.purgeWhenFinished() && terminalState == RunState.COMPLETED;
    try (PreparedStatement ps =
        conn.prepareStatement(
            "UPDATE fw_workflow_runs SET state = ?, output = CAST(? AS jsonb), data = CAST(? AS jsonb), "
                + "input = CASE WHEN ? THEN NULL ELSE input END, "
                + "pinned_flags = CASE WHEN ? THEN NULL ELSE pinned_flags END, "
                + "wake_at = NULL, error_code = ?, error_step = ?, error_message = ?, transitions = ?, "
                + "state_attempts = ?, started_at = COALESCE(started_at, ?), finished_at = ?, "
                + "updated_at = ? WHERE id = ? AND client_id = ?")) {
      ps.setString(1, terminalState.name());
      setNullableString(ps, 2, purge ? null : outputJson);
      setNullableString(ps, 3, purge ? null : dataJson);
      ps.setBoolean(4, purge);
      ps.setBoolean(5, purge);
      setNullableString(ps, 6, code);
      setNullableString(ps, 7, errorStep);
      setNullableString(ps, 8, message);
      ps.setInt(9, count);
      ps.setInt(10, stateAttempts);
      ps.setTimestamp(11, Timestamp.from(now));
      ps.setTimestamp(12, Timestamp.from(now));
      ps.setTimestamp(13, Timestamp.from(now));
      ps.setString(14, rec.id());
      ps.setString(15, rec.client().value());
      ps.executeUpdate();
    }
    if (finishedCounter != null) {
      finishedCounter.labels(rec.workflow(), terminalState.name()).inc();
    }
    publishPushInTx(tx, runCx, rec, terminalState, rec.currentState().value(), rec.stage(), count, now, true);

    DeliveryTarget dt = target.get();
    if (dt == null) {
      return List.of();
    }
    AggregateId subjectId = rec::id;
    EventMetadata meta = eventsFactory.metadata(runCx, endedEventType(dt.application()), subjectId);
    WorkflowViews.WorkflowEnded endedEvent =
        new WorkflowViews.WorkflowEnded(
            meta,
            rec.id(),
            rec.workflow(),
            rec.version(),
            terminalState.name(),
            rec.currentState().value(),
            code,
            rec.startedBy(),
            rec.createdAt(),
            rec.startedAt(),
            now);
    return List.of(endedEvent);
  }

  // ---- Reads, Operator Actions, Repair, Client Lifecycle ----------------------------------------

  /** Reads a safe summary view of {@code runId} scoped to {@code context.client()}. */
  public Optional<WorkflowViews.RunView> view(Context context, String runId) throws SQLException {
    try (Connection conn = dataSource.getConnection()) {
      RunRow rec = loadRun(conn, runId, context.client().value());
      if (rec == null) {
        return Optional.empty();
      }
      return Optional.of(toRunView(conn, rec));
    }
  }

  /** Reads a safe summary view across clients (for platform operators). */
  public Optional<WorkflowViews.RunView> viewAnyClient(String runId) throws SQLException {
    try (Connection conn = dataSource.getConnection()) {
      RunRow rec = loadRunAnyClient(conn, runId);
      if (rec == null) {
        return Optional.empty();
      }
      return Optional.of(toRunView(conn, rec));
    }
  }

  /** Reads full operator detail (view + transition waterfall + run-highlighted Mermaid). */
  public Optional<WorkflowViews.RunDetail> detail(Context context, String runId, boolean anyClient)
      throws SQLException {
    try (Connection conn = dataSource.getConnection()) {
      RunRow rec = anyClient ? loadRunAnyClient(conn, runId) : loadRun(conn, runId, context.client().value());
      if (rec == null) {
        return Optional.empty();
      }
      WorkflowViews.RunView rv = toRunView(conn, rec);
      List<WorkflowViews.TransitionView> transitions = loadTransitions(conn, rec.id(), rec.client().value());
      WorkflowSpec<?, ?, ?> sp = specs.get(rec.workflow());
      String mermaid = sp != null ? sp.mermaidForRun(rv, transitions) : "";
      return Optional.of(new WorkflowViews.RunDetail(rv, transitions, mermaid));
    }
  }

  /** Reveals raw payloads for {@code runId} (caller must enforce {@code inspect-payload} RBAC). */
  public Optional<WorkflowViews.PayloadView> payload(
      Context context, String runId, boolean anyClient) throws SQLException {
    try (Connection conn = dataSource.getConnection()) {
      RunRow rec = anyClient ? loadRunAnyClient(conn, runId) : loadRun(conn, runId, context.client().value());
      if (rec == null) {
        return Optional.empty();
      }
      LOG.info(
          "workflow: operator inspected payload run={} workflow={} principal={}",
          rec.id(),
          rec.workflow(),
          principalValue(context));
      return Optional.of(
          new WorkflowViews.PayloadView(
              rec.id(),
              rec.inputJson(),
              rec.dataJson(),
              rec.outputJson(),
              rec.pinnedFlagsJson(),
              rec.errorMessage()));
    }
  }

  /** Lists runs with optional workflow, state, attribute, overdue, and cursor filters. */
  public WorkflowViews.RunPage list(
      Context context, WorkflowViews.ListFilter filter, boolean anyClient) throws SQLException {
    int limit = Math.clamp(filter.limit() <= 0 ? 20 : filter.limit(), 1, 100);
    StringBuilder sql =
        new StringBuilder(
            "SELECT r.id, r.client_id, r.workflow, r.version, r.state, r.current_state, "
                + "COALESCE(r.stage,''), r.started_by, r.correlation_id, r.dispatch_seq, r.transitions, "
                + "r.state_attempts, r.wake_at, r.deadline_at, r.purge_when_finished, r.created_at, "
                + "r.started_at, r.updated_at, r.finished_at, r.input::text, r.data::text, "
                + "r.output::text, r.pinned_flags::text, r.error_code, r.error_message, r.progress_pushed_at, "
                + "r.cancel_requested_at, r.cancel_requested_by, r.cancel_reason "
                + "FROM fw_workflow_runs r WHERE 1=1");
    List<Object> args = new ArrayList<>();
    if (!anyClient) {
      sql.append(" AND r.client_id = ?");
      args.add(context.client().value());
    }
    if (filter.workflow() != null && !filter.workflow().isBlank()) {
      sql.append(" AND r.workflow = ?");
      args.add(filter.workflow());
    }
    if (filter.state() != null) {
      sql.append(" AND r.state = ?");
      args.add(filter.state().name());
    }
    if (filter.attrKey() != null && !filter.attrKey().isBlank()) {
      sql.append(
          " AND EXISTS (SELECT 1 FROM fw_workflow_attributes a WHERE a.run_id = r.id AND a.client_id = r.client_id AND a.name = ?");
      args.add(filter.attrKey());
      if (filter.attrValue() != null && !filter.attrValue().isBlank()) {
        sql.append(" AND a.value = ?");
        args.add(filter.attrValue());
      }
      sql.append(')');
    }
    if (filter.overdueOnly()) {
      sql.append(" AND r.state IN ('SLEEPING','WAITING','RETRYING') AND r.wake_at IS NOT NULL AND r.wake_at < ?");
      args.add(Timestamp.from(clock.instant()));
    }
    if (filter.after() != null && !filter.after().isBlank()) {
      sql.append(" AND r.id < ?");
      args.add(filter.after());
    }
    sql.append(" ORDER BY r.id DESC LIMIT ?");
    args.add(limit + 1);

    try (Connection conn = dataSource.getConnection();
        PreparedStatement ps = conn.prepareStatement(sql.toString())) {
      bindArgs(ps, args);
      List<RunRow> rows = new ArrayList<>();
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          rows.add(scanRunRow(rs));
        }
      }
      String nextCursor = null;
      if (rows.size() > limit) {
        nextCursor = rows.get(limit - 1).id();
        rows = rows.subList(0, limit);
      }
      List<WorkflowViews.RunView> views = new ArrayList<>(rows.size());
      for (RunRow r : rows) {
        views.add(toRunView(conn, r));
      }
      return new WorkflowViews.RunPage(views, nextCursor);
    }
  }

  /** Lists pending waits for business inboxes, filtered by optional role and/or principal. */
  public List<WorkflowViews.PendingWait> pendingWaits(
      Context context, @Nullable String role, @Nullable String principal, int limit)
      throws SQLException {
    int cap = Math.clamp(limit <= 0 ? 50 : limit, 1, 200);
    StringBuilder sql =
        new StringBuilder(
            "SELECT w.run_id, r.workflow, r.current_state, w.token, w.assignee_role, "
                + "w.assignee_principal, w.label, w.timeout_at, w.created_at "
                + "FROM fw_workflow_waits w JOIN fw_workflow_runs r "
                + "ON r.id = w.run_id AND r.client_id = w.client_id "
                + "WHERE w.client_id = ? AND w.waiting = true AND r.state = 'WAITING'");
    List<Object> args = new ArrayList<>();
    args.add(context.client().value());
    if (role != null && !role.isBlank()) {
      sql.append(" AND w.assignee_role = ?");
      args.add(role);
    }
    if (principal != null && !principal.isBlank()) {
      sql.append(" AND w.assignee_principal = ?");
      args.add(principal);
    }
    sql.append(" ORDER BY w.created_at ASC LIMIT ?");
    args.add(cap);

    try (Connection conn = dataSource.getConnection();
        PreparedStatement ps = conn.prepareStatement(sql.toString())) {
      bindArgs(ps, args);
      List<WorkflowViews.PendingWait> out = new ArrayList<>();
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          String runId = rs.getString(1);
          Map<String, String> attrs = loadAttributes(conn, runId, context.client().value());
          out.add(
              new WorkflowViews.PendingWait(
                  runId,
                  rs.getString(2),
                  rs.getString(3),
                  rs.getString(4),
                  rs.getString(5),
                  rs.getString(6),
                  rs.getString(7),
                  getNullableInstant(rs, 8),
                  rs.getTimestamp(9).toInstant(),
                  attrs));
        }
      }
      return out;
    }
  }

  /** Operator action: retries a {@code FAILED} run from its failed state. */
  public Optional<WorkflowViews.RunView> operatorRetry(
      Context context, String runId, String reason, boolean anyClient) throws SQLException {
    Instant now = clock.instant();
    List<DispatchJob> jobs;
    WorkflowViews.RunView view;
    Context runCx;
    try (Connection conn = dataSource.getConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        RunRow rec = anyClient ? loadRunAnyClient(conn, runId) : loadRun(conn, runId, context.client().value());
        if (rec == null) {
          conn.rollback();
          return Optional.empty();
        }
        if (rec.state() != RunState.FAILED) {
          conn.rollback();
          throw new IllegalStateException("only FAILED runs can be retried");
        }
        long nextSeq = rec.dispatchSeq() + 1;
        try (PreparedStatement ps =
            conn.prepareStatement(
                "UPDATE fw_workflow_runs SET state = 'QUEUED', state_attempts = 0, "
                    + "error_code = NULL, error_message = NULL, finished_at = NULL, wake_at = NULL, "
                    + "dispatch_seq = ?, updated_at = ? WHERE id = ? AND client_id = ?")) {
          ps.setLong(1, nextSeq);
          ps.setTimestamp(2, Timestamp.from(now));
          ps.setString(3, rec.id());
          ps.setString(4, rec.client().value());
          ps.executeUpdate();
        }
        runCx = contextForRun(context, rec);
        jobs = List.of(wakeJob(rec.workflow(), rec.id(), nextSeq, null));
        sink.inTransaction(Tx.of(conn), runCx, jobs, List.of());
        view = toRunView(conn, Objects.requireNonNull(loadRun(conn, rec.id(), rec.client().value())));
        conn.commit();
      } catch (Throwable t) {
        try {
          conn.rollback();
        } catch (SQLException suppressed) {
          t.addSuppressed(suppressed);
        }
        throw t;
      } finally {
        conn.setAutoCommit(prevAuto);
      }
    }
    LOG.info(
        "workflow: operator retried run={} principal={} reason={}",
        runId,
        principalValue(context),
        reason);
    sink.afterCommit(runCx, jobs, List.of());
    return Optional.of(view);
  }

  /** Operator action: immediately wakes a {@code SLEEPING} or {@code RETRYING} run. */
  public Optional<WorkflowViews.RunView> operatorWake(
      Context context, String runId, String reason, boolean anyClient) throws SQLException {
    Instant now = clock.instant();
    List<DispatchJob> jobs;
    WorkflowViews.RunView view;
    Context runCx;
    try (Connection conn = dataSource.getConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        RunRow rec = anyClient ? loadRunAnyClient(conn, runId) : loadRun(conn, runId, context.client().value());
        if (rec == null) {
          conn.rollback();
          return Optional.empty();
        }
        if (rec.state() != RunState.SLEEPING && rec.state() != RunState.RETRYING) {
          conn.rollback();
          throw new IllegalStateException("only SLEEPING or RETRYING runs can be woken");
        }
        long nextSeq = rec.dispatchSeq() + 1;
        try (PreparedStatement ps =
            conn.prepareStatement(
                "UPDATE fw_workflow_runs SET wake_at = ?, dispatch_seq = ?, updated_at = ? "
                    + "WHERE id = ? AND client_id = ?")) {
          ps.setTimestamp(1, Timestamp.from(now));
          ps.setLong(2, nextSeq);
          ps.setTimestamp(3, Timestamp.from(now));
          ps.setString(4, rec.id());
          ps.setString(5, rec.client().value());
          ps.executeUpdate();
        }
        runCx = contextForRun(context, rec);
        jobs = List.of(wakeJob(rec.workflow(), rec.id(), nextSeq, null));
        sink.inTransaction(Tx.of(conn), runCx, jobs, List.of());
        view = toRunView(conn, Objects.requireNonNull(loadRun(conn, rec.id(), rec.client().value())));
        conn.commit();
      } catch (Throwable t) {
        try {
          conn.rollback();
        } catch (SQLException suppressed) {
          t.addSuppressed(suppressed);
        }
        throw t;
      } finally {
        conn.setAutoCommit(prevAuto);
      }
    }
    LOG.info(
        "workflow: operator woke run={} principal={} reason={}",
        runId,
        principalValue(context),
        reason);
    sink.afterCommit(runCx, jobs, List.of());
    return Optional.of(view);
  }

  /** Operator action: cancels an active run with an audited reason. */
  public Optional<WorkflowViews.RunView> operatorCancel(
      Context context, String runId, String reason, boolean anyClient) throws SQLException {
    List<DispatchJob> jobs;
    WorkflowViews.RunView view;
    Context runCx;
    try (Connection conn = dataSource.getConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        RunRow rec = anyClient ? loadRunAnyClient(conn, runId) : loadRun(conn, runId, context.client().value());
        if (rec == null) {
          conn.rollback();
          return Optional.empty();
        }
        runCx = contextForRun(context, rec);
        jobs = markCancelInTx(Tx.of(conn), runCx, rec.id(), reason);
        if (!jobs.isEmpty()) {
          sink.inTransaction(Tx.of(conn), runCx, jobs, List.of());
        }
        view = toRunView(conn, Objects.requireNonNull(loadRun(conn, rec.id(), rec.client().value())));
        conn.commit();
      } catch (Throwable t) {
        try {
          conn.rollback();
        } catch (SQLException suppressed) {
          t.addSuppressed(suppressed);
        }
        throw t;
      } finally {
        conn.setAutoCommit(prevAuto);
      }
    }
    LOG.info(
        "workflow: operator cancelled run={} principal={} reason={}",
        runId,
        principalValue(context),
        reason);
    if (!jobs.isEmpty()) {
      sink.afterCommit(runCx, jobs, List.of());
    }
    return Optional.of(view);
  }

  /**
   * Runs one repair pass finding overdue {@code QUEUED}, {@code SLEEPING}, {@code RETRYING}, or
   * {@code WAITING} runs past {@link #REPAIR_GRACE} and re-emitting wake/deadline jobs.
   */
  public int repair() throws SQLException {
    Instant cutoff = clock.instant().minus(repairGrace);
    List<RunRow> overdue = new ArrayList<>();
    try (Connection conn = dataSource.getConnection();
        PreparedStatement ps =
            conn.prepareStatement(
                "SELECT id, client_id, workflow, version, state, current_state, COALESCE(stage,''), "
                    + "started_by, correlation_id, dispatch_seq, transitions, state_attempts, wake_at, "
                    + "deadline_at, purge_when_finished, created_at, started_at, updated_at, finished_at, "
                    + "NULL, NULL, NULL, NULL, error_code, error_message, progress_pushed_at, "
                    + "cancel_requested_at, cancel_requested_by, cancel_reason "
                    + "FROM fw_workflow_runs "
                    + "WHERE (state IN ('SLEEPING','WAITING','RETRYING') AND wake_at IS NOT NULL AND wake_at < ?) "
                    + "OR (state = 'QUEUED' AND created_at < ?) "
                    + "OR (state IN ('QUEUED','RUNNING','SLEEPING','WAITING','RETRYING') AND deadline_at IS NOT NULL AND deadline_at < ?) "
                    + "ORDER BY id ASC LIMIT 100")) {
      Timestamp ts = Timestamp.from(cutoff);
      ps.setTimestamp(1, ts);
      ps.setTimestamp(2, ts);
      ps.setTimestamp(3, ts);
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          overdue.add(scanRunRow(rs));
        }
      }
    }
    int count = 0;
    for (RunRow rec : overdue) {
      Context svcCx =
          Context.of(rec.client())
              .withPrincipal(new PrincipalId("svc_workflow_repair"), PrincipalKind.SERVICE)
              .withCorrelationId(new CorrelationId(rec.correlationId()));
      boolean pastDeadline = rec.deadlineAt() != null && !clock.instant().isBefore(rec.deadlineAt());
      deliver(
          svcCx,
          pastDeadline
              ? WorkflowDelivery.deadline(rec.id())
              : WorkflowDelivery.wake(rec.id(), rec.dispatchSeq()));
      if (repairedCounter != null) {
        repairedCounter.labels(rec.workflow()).inc();
      }
      count++;
    }
    return count;
  }

  private record LifecycleCheckpoint(@Nullable String afterId, long total) {}

  /** Registers {@code OnExport} (NDJSON) and {@code OnPurge} (all 6 workflow tables) hooks on {@code registry}. */
  public void registerClientLifecycle(ClientRegistry registry) {
    Objects.requireNonNull(registry, "registry");
    registry.onExport(
        "workflows",
        LifecycleCheckpoint.class,
        (cx, step, files) -> {
          String after = step.checkpoint() != null && step.checkpoint().afterId() != null ? step.checkpoint().afterId() : "";
          long prevTotal = step.checkpoint() != null ? step.checkpoint().total() : 0;
          StringBuilder ndjson = new StringBuilder();
          String lastId = after;
          long count = 0;
          try (PreparedStatement ps =
              step.tx()
                  .connection()
                  .prepareStatement(
                      "SELECT id, workflow, version, state, current_state, COALESCE(started_by,''), "
                          + "correlation_id, created_at, started_at, finished_at, COALESCE(error_code,'') "
                          + "FROM fw_workflow_runs WHERE client_id = ? AND id > ? ORDER BY id ASC LIMIT ?")) {
            ps.setString(1, cx.client().value());
            ps.setString(2, after);
            ps.setInt(3, LIFECYCLE_BATCH_SIZE);
            try (ResultSet rs = ps.executeQuery()) {
              while (rs.next()) {
                Map<String, Object> row = new LinkedHashMap<>();
                row.put("id", rs.getString(1));
                row.put("workflow", rs.getString(2));
                row.put("version", rs.getInt(3));
                row.put("state", rs.getString(4));
                row.put("currentState", rs.getString(5));
                String sb = rs.getString(6);
                if (!sb.isEmpty()) {
                  row.put("startedBy", sb);
                }
                row.put("correlationId", rs.getString(7));
                row.put("createdAt", rs.getTimestamp(8).toInstant().toString());
                Instant st = getNullableInstant(rs, 9);
                if (st != null) {
                  row.put("startedAt", st.toString());
                }
                Instant fin = getNullableInstant(rs, 10);
                if (fin != null) {
                  row.put("finishedAt", fin.toString());
                }
                String ec = rs.getString(11);
                if (!ec.isEmpty()) {
                  row.put("errorCode", ec);
                }
                ndjson.append(WorkflowJson.MAPPER.writeValueAsString(row)).append('\n');
                lastId = rs.getString(1);
                count++;
              }
            }
          }
          if (count > 0) {
            String fileName = String.format("runs-%04d.ndjson", step.number());
            files.write(
                fileName,
                "application/x-ndjson",
                new ByteArrayInputStream(ndjson.toString().getBytes(StandardCharsets.UTF_8)));
          }
          long total = prevTotal + count;
          if (count == LIFECYCLE_BATCH_SIZE) {
            return step.continueWith(new LifecycleCheckpoint(lastId, total));
          }
          return step.done(total);
        });

    registry.onPurge(
        "workflows",
        LifecycleCheckpoint.class,
        (cx, step) -> {
          Connection conn = step.tx().connection();
          String client = cx.client().value();
          for (String tbl :
              List.of(
                  "fw_workflow_waits",
                  "fw_workflow_unique_keys",
                  "fw_workflow_attributes",
                  "fw_workflow_resumes",
                  "fw_workflow_transitions")) {
            try (PreparedStatement ps = conn.prepareStatement("DELETE FROM " + tbl + " WHERE client_id = ?")) {
              ps.setString(1, client);
              ps.executeUpdate();
            }
          }
          long deletedRuns;
          try (PreparedStatement ps =
              conn.prepareStatement("DELETE FROM fw_workflow_runs WHERE client_id = ?")) {
            ps.setString(1, client);
            deletedRuns = ps.executeUpdate();
          }
          return step.done(deletedRuns);
        });
  }

  // ---- Internal SQL & dispatch helpers ----------------------------------------------------------

  @SuppressWarnings("unchecked")
  private <I, D, O> WorkflowSpec<I, D, O> requireRegistered(WorkflowKind<I, D, O> kind) {
    WorkflowSpec<?, ?, ?> sp = specs.get(kind.name());
    if (sp == null) {
      throw new IllegalStateException("workflow \"" + kind.name() + "\" is not registered");
    }
    return (WorkflowSpec<I, D, O>) sp;
  }

  private <I, D, O> List<DispatchJob> insertRun(
      Tx tx,
      Context context,
      WorkflowSpec<I, D, O> spec,
      String runId,
      String inputJson,
      String dataJson,
      @Nullable String flagsJson,
      WorkflowOptions.StartOptions options)
      throws SQLException {
    Connection conn = tx.connection();
    Instant now = clock.instant();
    String client = context.client().value();
    WorkflowKind<I, D, O> kind = spec.kind();

    if (options.uniqueKey() != null) {
      try (PreparedStatement ps =
          conn.prepareStatement(
              "INSERT INTO fw_workflow_unique_keys (client_id, workflow, unique_key, run_id, created_at) "
                  + "VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")) {
        ps.setString(1, client);
        ps.setString(2, kind.name());
        ps.setString(3, options.uniqueKey());
        ps.setString(4, runId);
        ps.setTimestamp(5, Timestamp.from(now));
        if (ps.executeUpdate() == 0) {
          if (options.uniqueSkipIfActive()) {
            return List.of();
          }
          throw new RefusedWriteException(
              UseCaseError.businessRule(
                  CODE_ALREADY_ACTIVE,
                  "An active workflow run already exists for this unique key."));
        }
      }
    }

    if (kind.maxActive() > 0) {
      try (PreparedStatement ps =
          conn.prepareStatement(
              "SELECT COUNT(*) FROM fw_workflow_runs WHERE client_id = ? AND workflow = ? "
                  + "AND state IN ('QUEUED','RUNNING','SLEEPING','WAITING','RETRYING')")) {
        ps.setString(1, client);
        ps.setString(2, kind.name());
        try (ResultSet rs = ps.executeQuery()) {
          if (rs.next() && rs.getInt(1) >= kind.maxActive()) {
            throw new RefusedWriteException(
                UseCaseError.businessRule(
                    CODE_LIMIT, "Maximum active workflow runs reached for this workflow."));
          }
        }
      }
    }

    Duration limit = options.runTimeout() != null ? options.runTimeout() : kind.timeLimit();
    Instant deadline = limit != null ? now.plus(limit) : null;
    WorkflowSpec.StateDef<D> initDef = spec.state(kind.initialState());
    String stage = initDef != null ? initDef.options().stage() : "";

    try (PreparedStatement ps =
        conn.prepareStatement(
            "INSERT INTO fw_workflow_runs ("
                + "id, client_id, workflow, version, state, current_state, stage, started_by, "
                + "correlation_id, dispatch_seq, created_at, updated_at, deadline_at, "
                + "purge_when_finished, input, data, pinned_flags"
                + ") VALUES (?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?, 1, ?, ?, ?, ?, CAST(? AS jsonb), CAST(? AS jsonb), CAST(? AS jsonb))")) {
      ps.setString(1, runId);
      ps.setString(2, client);
      ps.setString(3, kind.name());
      ps.setInt(4, kind.version());
      ps.setString(5, kind.initialState().value());
      setNullableString(ps, 6, stage.isEmpty() ? null : stage);
      setNullableString(ps, 7, nullablePrincipalValue(context));
      ps.setString(8, context.correlationId().value());
      ps.setTimestamp(9, Timestamp.from(now));
      ps.setTimestamp(10, Timestamp.from(now));
      setNullableTimestamp(ps, 11, deadline);
      ps.setBoolean(12, kind.purgeWhenFinished());
      ps.setString(13, inputJson);
      ps.setString(14, dataJson);
      setNullableString(ps, 15, flagsJson);
      ps.executeUpdate();
    }

    for (String tok : options.claims()) {
      try (PreparedStatement ps =
          conn.prepareStatement(
              "INSERT INTO fw_workflow_waits (client_id, token, run_id, waiting, created_at) "
                  + "VALUES (?, ?, ?, false, ?) ON CONFLICT DO NOTHING")) {
        ps.setString(1, client);
        ps.setString(2, tok);
        ps.setString(3, runId);
        ps.setTimestamp(4, Timestamp.from(now));
        if (ps.executeUpdate() == 0) {
          throw new RefusedWriteException(
              UseCaseError.businessRule(
                  CODE_TOKEN_IN_USE, "Another active workflow already owns this wait token."));
        }
      }
    }

    for (Map.Entry<String, String> entry : options.attrs().entrySet()) {
      upsertAttribute(conn, runId, entry.getKey(), client, entry.getValue(), now);
    }

    List<DispatchJob> jobs = new ArrayList<>(2);
    jobs.add(wakeJob(kind.name(), runId, 1, null));
    if (deadline != null) {
      jobs.add(deadlineJob(kind.name(), runId, hopTime(now, deadline)));
    }
    return jobs;
  }

  private List<DispatchJob> deliverSignalInTx(
      Tx tx, Context context, String rawToken, String payloadJson, boolean requireActive)
      throws SQLException {
    Connection conn = tx.connection();
    Instant now = clock.instant();
    String client = context.client().value();

    String runId = null;
    boolean waiting = false;
    try (PreparedStatement ps =
        conn.prepareStatement(
            "SELECT run_id, waiting FROM fw_workflow_waits WHERE client_id = ? AND token = ?")) {
      ps.setString(1, client);
      ps.setString(2, rawToken);
      try (ResultSet rs = ps.executeQuery()) {
        if (rs.next()) {
          runId = rs.getString(1);
          waiting = rs.getBoolean(2);
        }
      }
    }
    if (runId == null) {
      if (requireActive) {
        throw new RefusedWriteException(
            UseCaseError.notFound(
                CODE_WAIT_NOT_FOUND, "No active workflow run is waiting on this token."));
      }
      return List.of();
    }

    try (PreparedStatement ps =
        conn.prepareStatement(
            "INSERT INTO fw_workflow_resumes (run_id, seq, client_id, token, payload, resumed_by, created_at) "
                + "VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM fw_workflow_resumes WHERE run_id = ? AND client_id = ?), "
                + "?, ?, CAST(? AS jsonb), ?, ?)")) {
      ps.setString(1, runId);
      ps.setString(2, runId);
      ps.setString(3, client);
      ps.setString(4, client);
      ps.setString(5, rawToken);
      ps.setString(6, payloadJson);
      setNullableString(ps, 7, nullablePrincipalValue(context));
      ps.setTimestamp(8, Timestamp.from(now));
      ps.executeUpdate();
    }

    if (!waiting) {
      return List.of();
    }
    RunRow rec = loadRun(conn, runId, client);
    if (rec == null || rec.state().isTerminal()) {
      return List.of();
    }
    long nextSeq = rec.dispatchSeq() + 1;
    updateDispatchSeq(conn, runId, client, nextSeq, now);
    return List.of(wakeJob(rec.workflow(), runId, nextSeq, null));
  }

  private List<DispatchJob> markCancelInTx(Tx tx, Context context, String runId, String reason)
      throws SQLException {
    Instant now = clock.instant();
    String actor = context.findPrincipal().map(PrincipalId::value).orElse(null);
    String workflowName;
    long seq;
    try (PreparedStatement ps =
        tx.connection()
            .prepareStatement(
                "UPDATE fw_workflow_runs SET cancel_requested_at = COALESCE(cancel_requested_at, ?), "
                    + "cancel_requested_by = COALESCE(cancel_requested_by, ?), "
                    + "cancel_reason = COALESCE(NULLIF(?, ''), cancel_reason), "
                    + "dispatch_seq = dispatch_seq + 1, updated_at = ? "
                    + "WHERE id = ? AND client_id = ? AND state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED') "
                    + "RETURNING workflow, dispatch_seq")) {
      ps.setTimestamp(1, Timestamp.from(now));
      setNullableString(ps, 2, actor);
      ps.setString(3, reason == null ? "" : reason.strip());
      ps.setTimestamp(4, Timestamp.from(now));
      ps.setString(5, runId);
      ps.setString(6, context.client().value());
      try (ResultSet rs = ps.executeQuery()) {
        if (!rs.next()) {
          return List.of();
        }
        workflowName = rs.getString(1);
        seq = rs.getLong(2);
      }
    }
    return target.get() == null ? List.of() : List.of(wakeJob(workflowName, runId, seq, null));
  }

  private DispatchJob wakeJob(
      String workflowName, String runId, long seq, @Nullable Instant scheduledFor) {
    DeliveryTarget dt = target.get();
    if (dt == null) {
      throw new IllegalStateException(
          "workflow delivery target not configured; mount WorkflowReceiver or call deliverTo(...)");
    }
    // Intentionally NO messageGroup: flowcatalyst-go group_hold holds a messageGroup whenever a
    // future-scheduled job exists in PENDING, which would block immediate resume wake jobs.
    DispatchJob.Builder b =
        DispatchJob.builder(dt.application() + ":workflow:" + workflowName, dt.targetUrl())
            .externalId(runId)
            .payload(WorkflowDelivery.wake(runId, seq).toJson(), "application/json")
            .idempotencyKey(runId + ":w:" + seq);
    if (scheduledFor != null) {
      b.scheduledFor(scheduledFor);
    }
    if (dispatchPoolCode != null) {
      b.dispatchPoolCode(dispatchPoolCode);
    } else if (dispatchPoolId != null) {
      b.dispatchPoolId(dispatchPoolId);
    }
    return b.build();
  }

  private DispatchJob deadlineJob(String workflowName, String runId, Instant scheduledFor) {
    DeliveryTarget dt = target.get();
    if (dt == null) {
      throw new IllegalStateException(
          "workflow delivery target not configured; mount WorkflowReceiver or call deliverTo(...)");
    }
    DispatchJob.Builder b =
        DispatchJob.builder(dt.application() + ":workflow:" + workflowName, dt.targetUrl())
            .externalId(runId)
            .payload(WorkflowDelivery.deadline(runId).toJson(), "application/json")
            .scheduledFor(scheduledFor)
            .idempotencyKey(runId + ":dl:" + scheduledFor.getEpochSecond());
    if (dispatchPoolCode != null) {
      b.dispatchPoolCode(dispatchPoolCode);
    } else if (dispatchPoolId != null) {
      b.dispatchPoolId(dispatchPoolId);
    }
    return b.build();
  }

  private Instant hopTime(Instant now, Instant targetTime) {
    Instant maxHorizon = now.plus(maxSleepHop);
    return targetTime.isAfter(maxHorizon) ? maxHorizon : targetTime;
  }

  /**
   * Publishes the {@code workflow.changed} push of one run in the caller's transaction and records
   * the instant in {@code progress_pushed_at}. Unless {@code always}, a push is skipped when the
   * run was pushed less than {@code workflow.progress-interval} before {@code now}; the instant
   * compared is the one the run was loaded with, as in Go.
   */
  private void publishPushInTx(
      Tx tx,
      Context cx,
      RunRow rec,
      RunState state,
      String currentState,
      String stage,
      int transitions,
      Instant now,
      boolean always)
      throws SQLException {
    if (pushes == null) {
      return;
    }
    DeliveryTarget dt = target.get();
    if (dt == null) {
      return;
    }
    if (!always && rec.pushedAt() != null && Duration.between(rec.pushedAt(), now).compareTo(pushEvery) < 0) {
      return;
    }
    String topic = dt.application() + ":workflow:" + rec.id();
    Map<String, Object> data = new LinkedHashMap<>();
    data.put("id", rec.id());
    data.put("workflow", rec.workflow());
    data.put("state", state.name());
    data.put("currentState", currentState);
    if (!stage.isEmpty()) {
      data.put("stage", stage);
    }
    data.put("transitions", transitions);
    pushes.publish(tx, cx, Push.of(topic, PUSH_EVENT, data));
    try (PreparedStatement ps =
        tx.connection()
            .prepareStatement(
                "UPDATE fw_workflow_runs SET progress_pushed_at = ? WHERE id = ? AND client_id = ?")) {
      ps.setTimestamp(1, Timestamp.from(now));
      ps.setString(2, rec.id());
      ps.setString(3, rec.client().value());
      ps.executeUpdate();
    }
  }

  private static boolean tryAdvisoryLock(Connection conn, String runId) throws SQLException {
    try (PreparedStatement ps = conn.prepareStatement("SELECT pg_try_advisory_xact_lock(hashtext(?))")) {
      ps.setString(1, "fw_wf:" + runId);
      try (ResultSet rs = ps.executeQuery()) {
        return rs.next() && rs.getBoolean(1);
      }
    }
  }

  private static @Nullable RunRow loadRunForUpdate(Connection conn, String runId, String clientId)
      throws SQLException {
    try (PreparedStatement ps =
        conn.prepareStatement(
            "SELECT id, client_id, workflow, version, state, current_state, COALESCE(stage,''), "
                + "started_by, correlation_id, dispatch_seq, transitions, state_attempts, wake_at, "
                + "deadline_at, purge_when_finished, created_at, started_at, updated_at, finished_at, "
                + "input::text, data::text, output::text, pinned_flags::text, error_code, error_message, progress_pushed_at, "
                + "cancel_requested_at, cancel_requested_by, cancel_reason "
                + "FROM fw_workflow_runs WHERE id = ? AND client_id = ? FOR UPDATE")) {
      ps.setString(1, runId);
      ps.setString(2, clientId);
      try (ResultSet rs = ps.executeQuery()) {
        return rs.next() ? scanRunRow(rs) : null;
      }
    }
  }

  private static @Nullable RunRow loadRun(Connection conn, String runId, String clientId)
      throws SQLException {
    try (PreparedStatement ps =
        conn.prepareStatement(
            "SELECT id, client_id, workflow, version, state, current_state, COALESCE(stage,''), "
                + "started_by, correlation_id, dispatch_seq, transitions, state_attempts, wake_at, "
                + "deadline_at, purge_when_finished, created_at, started_at, updated_at, finished_at, "
                + "input::text, data::text, output::text, pinned_flags::text, error_code, error_message, progress_pushed_at, "
                + "cancel_requested_at, cancel_requested_by, cancel_reason "
                + "FROM fw_workflow_runs WHERE id = ? AND client_id = ?")) {
      ps.setString(1, runId);
      ps.setString(2, clientId);
      try (ResultSet rs = ps.executeQuery()) {
        return rs.next() ? scanRunRow(rs) : null;
      }
    }
  }

  private static @Nullable RunRow loadRunAnyClient(Connection conn, String runId) throws SQLException {
    try (PreparedStatement ps =
        conn.prepareStatement(
            "SELECT id, client_id, workflow, version, state, current_state, COALESCE(stage,''), "
                + "started_by, correlation_id, dispatch_seq, transitions, state_attempts, wake_at, "
                + "deadline_at, purge_when_finished, created_at, started_at, updated_at, finished_at, "
                + "input::text, data::text, output::text, pinned_flags::text, error_code, error_message, progress_pushed_at, "
                + "cancel_requested_at, cancel_requested_by, cancel_reason "
                + "FROM fw_workflow_runs WHERE id = ?")) {
      ps.setString(1, runId);
      try (ResultSet rs = ps.executeQuery()) {
        return rs.next() ? scanRunRow(rs) : null;
      }
    }
  }

  private static RunRow scanRunRow(ResultSet rs) throws SQLException {
    return new RunRow(
        rs.getString(1),
        new ClientId(rs.getString(2)),
        rs.getString(3),
        rs.getInt(4),
        RunState.valueOf(rs.getString(5)),
        StateName.of(rs.getString(6)),
        rs.getString(7),
        rs.getString(8),
        rs.getString(9),
        rs.getLong(10),
        rs.getInt(11),
        rs.getInt(12),
        getNullableInstant(rs, 13),
        getNullableInstant(rs, 14),
        rs.getBoolean(15),
        rs.getTimestamp(16).toInstant(),
        getNullableInstant(rs, 17),
        rs.getTimestamp(18).toInstant(),
        getNullableInstant(rs, 19),
        rs.getString(20),
        rs.getString(21),
        rs.getString(22),
        rs.getString(23),
        rs.getString(24),
        rs.getString(25),
        getNullableInstant(rs, 26),
        getNullableInstant(rs, 27),
        rs.getString(28),
        rs.getString(29));
  }

  private WorkflowViews.RunView toRunView(Connection conn, RunRow rec) throws SQLException {
    Map<String, String> attrs = loadAttributes(conn, rec.id(), rec.client().value());
    List<WorkflowViews.WaitView> waits = loadWaits(conn, rec.id(), rec.client().value());
    WorkflowSpec<?, ?, ?> sp = specs.get(rec.workflow());
    List<Stage> stages = sp != null ? sp.kind().stages() : List.of();
    DeliveryTarget dt = target.get();
    String topic = dt != null && pushes != null ? dt.application() + ":workflow:" + rec.id() : null;
    return new WorkflowViews.RunView(
        rec.id(),
        rec.client().value(),
        rec.workflow(),
        rec.version(),
        rec.state(),
        rec.currentState().value(),
        rec.stage().isEmpty() ? null : rec.stage(),
        stages,
        rec.startedBy(),
        rec.correlationId(),
        rec.transitions(),
        rec.stateAttempts(),
        rec.wakeAt(),
        rec.deadlineAt(),
        rec.createdAt(),
        rec.startedAt(),
        rec.updatedAt(),
        rec.finishedAt(),
        rec.cancelRequestedAt() != null,
        rec.cancelReason(),
        rec.errorCode(),
        rec.errorMessage(),
        attrs,
        waits,
        topic);
  }

  private static Map<String, String> loadAttributes(Connection conn, String runId, String clientId)
      throws SQLException {
    Map<String, String> out = new LinkedHashMap<>();
    try (PreparedStatement ps =
        conn.prepareStatement(
            "SELECT name, value FROM fw_workflow_attributes WHERE run_id = ? AND client_id = ? ORDER BY name ASC")) {
      ps.setString(1, runId);
      ps.setString(2, clientId);
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          out.put(rs.getString(1), rs.getString(2));
        }
      }
    }
    return out;
  }

  private static List<WorkflowViews.WaitView> loadWaits(Connection conn, String runId, String clientId)
      throws SQLException {
    List<WorkflowViews.WaitView> out = new ArrayList<>();
    try (PreparedStatement ps =
        conn.prepareStatement(
            "SELECT token, state_name, waiting, timeout_at, assignee_role, assignee_principal, label, created_at "
                + "FROM fw_workflow_waits WHERE run_id = ? AND client_id = ? ORDER BY created_at ASC")) {
      ps.setString(1, runId);
      ps.setString(2, clientId);
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          out.add(
              new WorkflowViews.WaitView(
                  rs.getString(1),
                  rs.getString(2),
                  rs.getBoolean(3),
                  getNullableInstant(rs, 4),
                  rs.getString(5),
                  rs.getString(6),
                  rs.getString(7),
                  rs.getTimestamp(8).toInstant()));
        }
      }
    }
    return out;
  }

  private static List<WorkflowViews.TransitionView> loadTransitions(
      Connection conn, String runId, String clientId) throws SQLException {
    List<WorkflowViews.TransitionView> out = new ArrayList<>();
    try (PreparedStatement ps =
        conn.prepareStatement(
            "SELECT seq, state_name, state_kind, outcome, next_state, signal_token, attempts, "
                + "error_code, error_message, actor_id, started_at, finished_at, duration_ms "
                + "FROM fw_workflow_transitions WHERE run_id = ? AND client_id = ? ORDER BY seq ASC")) {
      ps.setString(1, runId);
      ps.setString(2, clientId);
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          out.add(
              new WorkflowViews.TransitionView(
                  rs.getInt(1),
                  rs.getString(2),
                  StateKind.valueOf(rs.getString(3)),
                  rs.getString(4),
                  rs.getString(5),
                  rs.getString(6),
                  rs.getInt(7),
                  rs.getString(8),
                  rs.getString(9),
                  null,
                  rs.getString(10),
                  rs.getTimestamp(11).toInstant(),
                  rs.getTimestamp(12).toInstant(),
                  rs.getLong(13)));
        }
      }
    }
    return out;
  }

  private record BufferedResume(int seq, @Nullable String payloadJson, @Nullable String resumedBy) {}

  private static @Nullable BufferedResume claimBufferedResume(
      Connection conn, String runId, String clientId, String token, Instant now)
      throws SQLException {
    try (PreparedStatement ps =
        conn.prepareStatement(
            "SELECT seq, payload::text, resumed_by FROM fw_workflow_resumes "
                + "WHERE run_id = ? AND client_id = ? AND token = ? AND consumed_at IS NULL "
                + "ORDER BY seq ASC LIMIT 1 FOR UPDATE")) {
      ps.setString(1, runId);
      ps.setString(2, clientId);
      ps.setString(3, token);
      try (ResultSet rs = ps.executeQuery()) {
        if (!rs.next()) {
          return null;
        }
        int seq = rs.getInt(1);
        String payload = rs.getString(2);
        String resumedBy = rs.getString(3);
        try (PreparedStatement upd =
            conn.prepareStatement(
                "UPDATE fw_workflow_resumes SET consumed_at = ? WHERE run_id = ? AND token = ? AND seq = ?")) {
          upd.setTimestamp(1, Timestamp.from(now));
          upd.setString(2, runId);
          upd.setString(3, token);
          upd.setInt(4, seq);
          upd.executeUpdate();
        }
        return new BufferedResume(seq, payload, resumedBy);
      }
    }
  }

  private static void upsertWaitRow(
      Connection conn,
      String clientId,
      String token,
      String runId,
      String stateName,
      @Nullable Instant timeoutAt,
      WaitMeta meta,
      Instant now)
      throws SQLException {
    try (PreparedStatement ps =
        conn.prepareStatement(
            "INSERT INTO fw_workflow_waits ("
                + "client_id, token, run_id, state_name, waiting, timeout_at, assignee_role, "
                + "assignee_principal, label, created_at"
                + ") VALUES (?, ?, ?, ?, true, ?, ?, ?, ?, ?) "
                + "ON CONFLICT (client_id, token) DO UPDATE SET "
                + "state_name = EXCLUDED.state_name, waiting = true, timeout_at = EXCLUDED.timeout_at, "
                + "assignee_role = EXCLUDED.assignee_role, assignee_principal = EXCLUDED.assignee_principal, "
                + "label = EXCLUDED.label WHERE fw_workflow_waits.run_id = EXCLUDED.run_id")) {
      ps.setString(1, clientId);
      ps.setString(2, token);
      ps.setString(3, runId);
      ps.setString(4, stateName);
      setNullableTimestamp(ps, 5, timeoutAt);
      setNullableString(ps, 6, meta.assigneeRole());
      setNullableString(ps, 7, meta.assigneePrincipal());
      setNullableString(ps, 8, meta.label());
      ps.setTimestamp(9, Timestamp.from(now));
      if (ps.executeUpdate() == 0) {
        throw new IllegalStateException("wait token \"" + token + "\" is already owned by another run");
      }
    }
  }

  /**
   * Ends a wait (a signal taken, or its timeout), in the turn's transaction. By default a token
   * belongs to its wait: every token of the wait (and any row of the run still marked waiting) is
   * released, and every other unconsumed signal stored for those tokens on this run is discarded —
   * marked consumed without running a handler — so a stale or repeated decision never answers a
   * later wait. A wait declared with {@link WaitSpec#keepTokens()} keeps its tokens with the run
   * instead (row kept, {@code waiting = false}) and leaves their stored signals for its next visit;
   * the run's end releases them ({@link #deleteActiveKeys}).
   */
  private static void endWait(
      Connection conn, String runId, String clientId, WaitSpec<?> waitSpec, Instant now)
      throws SQLException {
    List<String> tokens = new ArrayList<>(waitSpec.branches().size());
    for (WaitSpec.Branch<?, ?> branch : waitSpec.branches()) {
      tokens.add(branch.token().raw());
    }
    Array tokenArray = conn.createArrayOf("varchar", tokens.toArray());
    if (waitSpec.keepsTokens()) {
      try (PreparedStatement ps =
          conn.prepareStatement(
              "UPDATE fw_workflow_waits SET waiting = false, timeout_at = NULL, "
                  + "assignee_role = NULL, assignee_principal = NULL, label = NULL "
                  + "WHERE run_id = ? AND client_id = ? AND (waiting = true OR token = ANY(?))")) {
        ps.setString(1, runId);
        ps.setString(2, clientId);
        ps.setArray(3, tokenArray);
        ps.executeUpdate();
      }
      // A token of the wait the run did not hold yet (a branch never registered because a stored
      // signal for a claimed token was taken at once) is held from now on, unless another run has it.
      try (PreparedStatement ps =
          conn.prepareStatement(
              "INSERT INTO fw_workflow_waits (client_id, token, run_id, waiting, created_at) "
                  + "SELECT ?, t, ?, false, ? FROM unnest(?::varchar[]) AS t "
                  + "ON CONFLICT (client_id, token) DO NOTHING")) {
        ps.setString(1, clientId);
        ps.setString(2, runId);
        ps.setTimestamp(3, Timestamp.from(now));
        ps.setArray(4, tokenArray);
        ps.executeUpdate();
      }
      return;
    }
    Set<String> released = new LinkedHashSet<>(tokens);
    try (PreparedStatement ps =
        conn.prepareStatement(
            "DELETE FROM fw_workflow_waits WHERE run_id = ? AND client_id = ? "
                + "AND (waiting = true OR token = ANY(?)) RETURNING token")) {
      ps.setString(1, runId);
      ps.setString(2, clientId);
      ps.setArray(3, tokenArray);
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          released.add(rs.getString(1));
        }
      }
    }
    try (PreparedStatement ps =
        conn.prepareStatement(
            "UPDATE fw_workflow_resumes SET consumed_at = ? "
                + "WHERE run_id = ? AND client_id = ? AND token = ANY(?) AND consumed_at IS NULL")) {
      ps.setTimestamp(1, Timestamp.from(now));
      ps.setString(2, runId);
      ps.setString(3, clientId);
      ps.setArray(4, conn.createArrayOf("varchar", released.toArray()));
      ps.executeUpdate();
    }
  }

  private static void deleteActiveKeys(Connection conn, String runId, String clientId)
      throws SQLException {
    try (PreparedStatement ps =
        conn.prepareStatement("DELETE FROM fw_workflow_waits WHERE run_id = ? AND client_id = ?")) {
      ps.setString(1, runId);
      ps.setString(2, clientId);
      ps.executeUpdate();
    }
    try (PreparedStatement ps =
        conn.prepareStatement(
            "DELETE FROM fw_workflow_unique_keys WHERE run_id = ? AND client_id = ?")) {
      ps.setString(1, runId);
      ps.setString(2, clientId);
      ps.executeUpdate();
    }
  }

  private static void upsertAttribute(
      Connection conn, String runId, String key, String clientId, String value, Instant now)
      throws SQLException {
    try (PreparedStatement ps =
        conn.prepareStatement(
            "INSERT INTO fw_workflow_attributes (run_id, name, client_id, value, updated_at) "
                + "VALUES (?, ?, ?, ?, ?) ON CONFLICT (run_id, name) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at")) {
      ps.setString(1, runId);
      ps.setString(2, key);
      ps.setString(3, clientId);
      ps.setString(4, value);
      ps.setTimestamp(5, Timestamp.from(now));
      ps.executeUpdate();
    }
  }

  private static void markRunning(Connection conn, RunRow rec, Instant now) throws SQLException {
    try (PreparedStatement ps =
        conn.prepareStatement(
            "UPDATE fw_workflow_runs SET state = 'RUNNING', wake_at = NULL, "
                + "started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ? AND client_id = ?")) {
      ps.setTimestamp(1, Timestamp.from(now));
      ps.setTimestamp(2, Timestamp.from(now));
      ps.setString(3, rec.id());
      ps.setString(4, rec.client().value());
      ps.executeUpdate();
    }
  }

  private static void updateDispatchSeq(
      Connection conn, String runId, String clientId, long seq, Instant now) throws SQLException {
    try (PreparedStatement ps =
        conn.prepareStatement(
            "UPDATE fw_workflow_runs SET dispatch_seq = ?, updated_at = ? WHERE id = ? AND client_id = ?")) {
      ps.setLong(1, seq);
      ps.setTimestamp(2, Timestamp.from(now));
      ps.setString(3, runId);
      ps.setString(4, clientId);
      ps.executeUpdate();
    }
  }

  private static void updateRunTransition(
      Connection conn,
      String runId,
      String clientId,
      RunState state,
      String currentState,
      String stage,
      String dataJson,
      long dispatchSeq,
      int transitions,
      int stateAttempts,
      @Nullable Instant wakeAt,
      Instant now)
      throws SQLException {
    try (PreparedStatement ps =
        conn.prepareStatement(
            "UPDATE fw_workflow_runs SET state = ?, current_state = ?, stage = ?, "
                + "data = CAST(? AS jsonb), dispatch_seq = ?, transitions = ?, state_attempts = ?, "
                + "wake_at = ?, error_code = NULL, error_step = NULL, error_message = NULL, "
                + "started_at = COALESCE(started_at, ?), updated_at = ? "
                + "WHERE id = ? AND client_id = ?")) {
      ps.setString(1, state.name());
      ps.setString(2, currentState);
      setNullableString(ps, 3, stage.isEmpty() ? null : stage);
      ps.setString(4, dataJson);
      ps.setLong(5, dispatchSeq);
      ps.setInt(6, transitions);
      ps.setInt(7, stateAttempts);
      setNullableTimestamp(ps, 8, wakeAt);
      ps.setTimestamp(9, Timestamp.from(now));
      ps.setTimestamp(10, Timestamp.from(now));
      ps.setString(11, runId);
      ps.setString(12, clientId);
      ps.executeUpdate();
    }
  }

  private static void insertTransition(
      Connection conn,
      String runId,
      int seq,
      String clientId,
      String stateName,
      String stateKind,
      String outcome,
      @Nullable String nextState,
      @Nullable String token,
      int attempt,
      @Nullable String errorCode,
      @Nullable String errorMessage,
      @Nullable String actorId,
      Instant startedAt,
      Instant finishedAt)
      throws SQLException {
    long durationMs = Math.max(0L, Duration.between(startedAt, finishedAt).toMillis());
    try (PreparedStatement ps =
        conn.prepareStatement(
            "INSERT INTO fw_workflow_transitions ("
                + "run_id, seq, client_id, state_name, state_kind, outcome, next_state, "
                + "signal_token, attempts, error_code, error_message, actor_id, started_at, "
                + "finished_at, duration_ms"
                + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")) {
      ps.setString(1, runId);
      ps.setInt(2, seq);
      ps.setString(3, clientId);
      ps.setString(4, stateName);
      ps.setString(5, stateKind);
      ps.setString(6, outcome);
      setNullableString(ps, 7, nextState);
      setNullableString(ps, 8, token);
      ps.setInt(9, attempt);
      setNullableString(ps, 10, errorCode);
      setNullableString(ps, 11, errorMessage);
      setNullableString(ps, 12, actorId);
      ps.setTimestamp(13, Timestamp.from(startedAt));
      ps.setTimestamp(14, Timestamp.from(finishedAt));
      ps.setLong(15, durationMs);
      ps.executeUpdate();
    }
  }

  private RunMeta buildMeta(
      RunRow rec,
      Instant now,
      Map<String, String> attrs,
      WorkflowExceptions.@Nullable LastError overrideError) {
    Map<String, Object> pinned = Map.of();
    if (rec.pinnedFlagsJson() != null && !rec.pinnedFlagsJson().isBlank()) {
      pinned = WorkflowJson.MAPPER.readValue(rec.pinnedFlagsJson(), MAP_OBJ_TYPE);
    }
    WorkflowExceptions.LastError lastErr = overrideError;
    if (lastErr == null && rec.errorCode() != null && !rec.errorCode().isBlank()) {
      lastErr =
          new WorkflowExceptions.LastError(
              rec.currentState(),
              rec.errorCode(),
              rec.errorMessage() == null ? "" : rec.errorMessage());
    }
    return new RunMeta(
        rec.id(),
        rec.workflow(),
        rec.version(),
        rec.currentState(),
        rec.startedBy() == null ? "" : rec.startedBy(),
        rec.transitions(),
        now,
        rec.createdAt(),
        pinned,
        lastErr,
        attrs);
  }

  private static String principalValue(Context cx) {
    PrincipalId p = cx.principal();
    return p == null ? "" : p.value();
  }

  private static @Nullable String nullablePrincipalValue(Context cx) {
    PrincipalId p = cx.principal();
    return p == null ? null : p.value();
  }

  private static Context contextForRun(Context base, RunRow rec) {
    Context cx =
        Context.of(rec.client())
            .withCorrelationId(new CorrelationId(rec.correlationId()))
            .withExecutionId(rec.id());
    PrincipalId p = base.principal();
    if (p != null) {
      PrincipalKind pk = base.principalKind();
      cx = pk != null ? cx.withPrincipal(p, pk) : cx.withPrincipal(p);
    }
    return cx;
  }

  private String writeJsonChecked(Object value, String label) {
    String json = WorkflowJson.MAPPER.writeValueAsString(value);
    if (json.getBytes(StandardCharsets.UTF_8).length > maxPayloadBytes) {
      throw new RefusedWriteException(
          UseCaseError.validation(
              CODE_PAYLOAD_TOO_LARGE, "The " + label + " exceeds the maximum allowed size."));
    }
    return json;
  }

  private static <D> D decodeData(@Nullable String json, Class<D> dataType) {
    String raw = json == null || json.isBlank() ? "{}" : json;
    return WorkflowJson.MAPPER.readValue(raw, dataType);
  }

  private void recordTimer(String workflowName, String stateName, Duration duration) {
    if (stateTimer != null) {
      stateTimer.labels(workflowName, stateName).record(duration);
    }
  }

  private static <T extends Throwable> @Nullable T findCause(Throwable err, Class<T> type) {
    Throwable cur = err;
    while (cur != null) {
      if (type.isInstance(cur)) {
        return type.cast(cur);
      }
      cur = cur.getCause();
    }
    return null;
  }

  private static @Nullable Instant getNullableInstant(ResultSet rs, int idx) throws SQLException {
    Timestamp ts = rs.getTimestamp(idx);
    return ts == null ? null : ts.toInstant();
  }

  private static void setNullableTimestamp(PreparedStatement ps, int idx, @Nullable Instant value)
      throws SQLException {
    if (value == null) {
      ps.setNull(idx, Types.TIMESTAMP_WITH_TIMEZONE);
    } else {
      ps.setTimestamp(idx, Timestamp.from(value));
    }
  }

  private static void setNullableString(PreparedStatement ps, int idx, @Nullable String value)
      throws SQLException {
    if (value == null) {
      ps.setNull(idx, Types.VARCHAR);
    } else {
      ps.setString(idx, value);
    }
  }

  private static void bindArgs(PreparedStatement ps, List<Object> args) throws SQLException {
    for (int i = 0; i < args.size(); i++) {
      Object v = args.get(i);
      if (v instanceof String s) {
        ps.setString(i + 1, s);
      } else if (v instanceof Integer n) {
        ps.setInt(i + 1, n);
      } else if (v instanceof Timestamp ts) {
        ps.setTimestamp(i + 1, ts);
      } else {
        ps.setObject(i + 1, v);
      }
    }
  }
}
