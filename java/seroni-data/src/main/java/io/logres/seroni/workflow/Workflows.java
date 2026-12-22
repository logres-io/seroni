package io.logres.seroni.workflow;

import io.logres.seroni.clientlifecycle.ClientRegistry;
import io.logres.seroni.config.Config;
import io.logres.seroni.config.Setting;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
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
import io.logres.seroni.partitions.Interval;
import io.logres.seroni.partitions.Key;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Retention;
import io.logres.seroni.partitions.Table;
import io.logres.seroni.push.Pushes;
import io.logres.seroni.usecase.DispatchJob;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.ModuleStep;
import io.logres.seroni.usecase.OutboxWriter;
import io.logres.seroni.usecase.Push;
import io.logres.seroni.usecase.Tx;
import java.net.URI;
import java.sql.SQLException;
import java.time.Duration;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;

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
 *       OTel spans, repair loop, and {@code WorkflowReceiver} in {@code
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
          .withDefault(Duration.ofSeconds(10))
          .describedAs("Time budget a delivery spends advancing states before handing over (0s to 10m).");

  public static final Setting<Duration> MAX_SLEEP_HOP =
      Setting.duration("workflow.max-sleep-hop")
          .withDefault(Duration.ofDays(7))
          .describedAs("Maximum single dispatch-job scheduling horizon for sleeps and deadlines (1h to 30d).");

  public static final Setting<Integer> MAX_PAYLOAD_BYTES =
      Setting.integer("workflow.max-payload-bytes")
          .withDefault(64 * 1024)
          .describedAs("Maximum JSON payload size in bytes for input, data, output, and signals (1024 to 1048576).");

  public static final Setting<String> DISPATCH_POOL_ID =
      Setting.string("workflow.dispatch-pool-id")
          .describedAs("Optional platform dispatch pool id for workflow jobs ([0-9A-Za-z_-]{1,17}).");

  public static final Setting<String> DISPATCH_POOL_CODE =
      Setting.string("workflow.dispatch-pool-code")
          .describedAs("Optional portable dispatch pool code for workflow jobs ([0-9A-Za-z_-]{1,100}).");

  public static final Setting<Duration> REPAIR_INTERVAL =
      Setting.duration("workflow.repair-interval")
          .withDefault(Duration.ofMinutes(5))
          .describedAs("How often the repair loop advances overdue runs (30s to 24h); 0s turns the loop off.");

  public static final Setting<Duration> REPAIR_GRACE =
      Setting.duration("workflow.repair-grace")
          .withDefault(Duration.ofMinutes(2))
          .describedAs("Grace period past wake_at/deadline_at before repair acts (10s to 24h).");

  public static final Setting<Duration> PROGRESS_INTERVAL =
      Setting.duration("workflow.progress-interval")
          .withDefault(Duration.ofSeconds(1))
          .describedAs(
              "Shortest interval between progress pushes for one run on non-state-change transitions (0s to 1m).");

  private static final Pattern POOL_ID = Pattern.compile("[0-9A-Za-z_-]{1,17}");
  private static final Pattern POOL_CODE = Pattern.compile("[0-9A-Za-z_-]{1,100}");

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
            new WorkflowSettings(
                defaultOf(DELIVERY_BUDGET),
                defaultOf(MAX_SLEEP_HOP),
                defaultOf(MAX_PAYLOAD_BYTES),
                null,
                null,
                defaultOf(REPAIR_GRACE),
                defaultOf(PROGRESS_INTERVAL)),
            WorkflowMetrics.NONE);
    wf.deliverTo(application, targetUrl);
    return wf;
  }

  private static <T> T defaultOf(Setting<T> setting) {
    return Objects.requireNonNull(setting.defaultValue(), setting.key());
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
      range(problems, DELIVERY_BUDGET, budget, Duration.ZERO, Duration.ofMinutes(10));
      Duration maxHop = cfg.get(MAX_SLEEP_HOP);
      range(problems, MAX_SLEEP_HOP, maxHop, Duration.ofHours(1), Duration.ofDays(30));
      int maxPayload = cfg.get(MAX_PAYLOAD_BYTES);
      if (maxPayload < 1024 || maxPayload > 1024 * 1024) {
        problems.add(
            Problem.of(
                ID, MAX_PAYLOAD_BYTES.key(), "must be 1024 to 1048576, was " + maxPayload));
      }
      String poolId = cfg.find(DISPATCH_POOL_ID).orElse(null);
      if (poolId != null && !POOL_ID.matcher(poolId).matches()) {
        problems.add(Problem.of(ID, DISPATCH_POOL_ID.key(), "must match " + POOL_ID));
      }
      String poolCode = cfg.find(DISPATCH_POOL_CODE).orElse(null);
      if (poolCode != null && !POOL_CODE.matcher(poolCode).matches()) {
        problems.add(Problem.of(ID, DISPATCH_POOL_CODE.key(), "must match " + POOL_CODE));
      }
      if (poolId != null && poolCode != null) {
        problems.add(
            Problem.of(
                ID,
                DISPATCH_POOL_CODE.key(),
                "workflow.dispatch-pool-id and workflow.dispatch-pool-code are mutually exclusive"));
      }
      Duration repairEvery = cfg.get(REPAIR_INTERVAL);
      if (!repairEvery.isZero()
          && (repairEvery.compareTo(Duration.ofSeconds(30)) < 0
              || repairEvery.compareTo(Duration.ofHours(24)) > 0)) {
        problems.add(
            Problem.of(
                ID,
                REPAIR_INTERVAL.key(),
                "must be 0s (off) or from 30s to 24h, was " + repairEvery));
      }
      Duration repairGrace = cfg.get(REPAIR_GRACE);
      range(problems, REPAIR_GRACE, repairGrace, Duration.ofSeconds(10), Duration.ofHours(24));
      Duration pushEvery = cfg.get(PROGRESS_INTERVAL);
      range(problems, PROGRESS_INTERVAL, pushEvery, Duration.ZERO, Duration.ofMinutes(1));
      if (!problems.isEmpty()) {
        throw new StartupException(problems);
      }

      OutboxWriter writer = outbox != null ? outbox : new OutboxWriter(boot.ids(), boot.clock());
      Workflows wf =
          new Workflows(
              database.pooledDataSource(),
              boot.clock(),
              boot.ids(),
              WorkflowSink.outbox(writer),
              pushes,
              new WorkflowSettings(
                  budget, maxHop, maxPayload, poolId, poolCode, repairGrace, pushEvery),
              WorkflowMetrics.of(boot.metrics()));

      if (!repairEvery.isZero()) {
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

  private final DataSource dataSource;
  private final Ids ids;
  private final WorkflowSink sink;
  private final WorkflowSettings settings;
  private final RunJobs jobs;
  private final RunCommands commands;
  private final RunReads reads;
  private final OperatorActions operator;
  private final TurnEngine engine;
  private final RunRepair repair;

  private final Map<String, WorkflowSpec<?, ?, ?>> specs = new ConcurrentHashMap<>();
  private final List<String> specOrder = Collections.synchronizedList(new ArrayList<>());

  private Workflows(
      DataSource dataSource,
      InstantSource clock,
      Ids ids,
      WorkflowSink sink,
      @Nullable Pushes pushes,
      WorkflowSettings settings,
      WorkflowMetrics metrics) {
    this.dataSource = dataSource;
    this.ids = ids;
    this.sink = sink;
    this.settings = settings;
    this.jobs = new RunJobs(settings);
    RunRecorder recorder =
        new RunRecorder(
            sink, jobs, new Events(clock, ids), pushes, settings.progressInterval(), metrics);
    this.commands = new RunCommands(clock, jobs);
    this.reads = new RunReads(dataSource, clock, specs::get, recorder);
    this.operator = new OperatorActions(dataSource, clock, sink, jobs, commands, reads);
    this.engine = new TurnEngine(dataSource, clock, specs::get, sink, recorder, settings, metrics);
    this.repair = new RunRepair(dataSource, clock, settings.repairGrace(), engine, metrics);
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
    jobs.deliverTo(application, Objects.requireNonNull(targetUrl, "targetUrl"));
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
    RunCommands.NewRun<D> run = newRun(kind, input, options);
    ModuleStep step =
        ModuleStep.statement(
            context, tx -> written(tx, context, commands.start(tx.connection(), context, run)));
    return new WorkflowOptions.Started(run.id(), step);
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
    RunCommands.NewRun<D> run = newRun(kind, input, options);
    direct(context, conn -> commands.start(conn, context, run));
    return run.id();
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
    String json = signalJson(payload);
    ModuleStep step =
        ModuleStep.statement(
            context,
            tx ->
                written(
                    tx,
                    context,
                    commands.signal(
                        tx.connection(), context, token.raw(), json, options.isRequireActive())));
    return new WorkflowOptions.Resumed(token.raw(), step);
  }

  /** Directly delivers a typed signal in its own transaction (for JVM Functions / webhooks). */
  public <T> void resumeDirect(
      Context context,
      TokenRef<T> token,
      @Nullable T payload,
      WorkflowOptions.ResumeOptions options)
      throws SQLException {
    String json = signalJson(payload);
    direct(
        context,
        conn -> commands.signal(conn, context, token.raw(), json, options.isRequireActive()));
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
        tx -> written(tx, context, commands.cancel(tx.connection(), context, runId, reason)));
  }

  /** Directly cancels an active workflow run in its own transaction. */
  public void cancelDirect(Context context, String runId, String reason) throws SQLException {
    direct(context, conn -> commands.cancel(conn, context, runId, reason));
  }

  private <I, D, O> RunCommands.NewRun<D> newRun(
      WorkflowKind<I, D, O> kind, I input, WorkflowOptions.StartOptions options) {
    WorkflowSpec<I, D, O> spec = requireRegistered(kind);
    int max = settings.maxPayloadBytes();
    return new RunCommands.NewRun<>(
        ID_PREFIX + "_" + ids.generate(),
        spec,
        Payloads.encode(input, "workflow input", max),
        Payloads.encode(spec.initData(input), "workflow initial state", max),
        options.pinnedFlags().isEmpty()
            ? null
            : WorkflowJson.MAPPER.writeValueAsString(options.pinnedFlags()),
        options);
  }

  private String signalJson(@Nullable Object payload) {
    return payload == null
        ? "null"
        : Payloads.encode(payload, "signal payload", settings.maxPayloadBytes());
  }

  /** Writes the jobs of a command in its transaction. */
  private void written(Tx tx, Context context, List<DispatchJob> wakes) throws SQLException {
    if (!wakes.isEmpty()) {
      sink.inTransaction(tx, context, wakes, List.of());
    }
  }

  /** Runs a command in a transaction of its own. */
  private void direct(Context context, RunStore.Work<List<DispatchJob>> command)
      throws SQLException {
    List<DispatchJob> wakes =
        RunStore.inTransaction(
            dataSource,
            conn -> {
              List<DispatchJob> out = command.run(conn);
              written(Tx.of(conn), context, out);
              return out;
            });
    if (!wakes.isEmpty()) {
      sink.afterCommit(context, wakes, List.of());
    }
  }

  @SuppressWarnings("unchecked")
  private <I, D, O> WorkflowSpec<I, D, O> requireRegistered(WorkflowKind<I, D, O> kind) {
    WorkflowSpec<?, ?, ?> sp = specs.get(kind.name());
    if (sp == null) {
      throw new IllegalStateException("workflow \"" + kind.name() + "\" is not registered");
    }
    return (WorkflowSpec<I, D, O>) sp;
  }

  // ---- Delivery engine --------------------------------------------------------------------------

  /**
   * Processes one workflow dispatch delivery (called by {@code WorkflowReceiver} or directly inside
   * a JVM Function handler). Advances states within {@link #DELIVERY_BUDGET} and hands over via a
   * follow-up dispatch job when budget is spent.
   */
  public WorkflowDisposition deliver(Context context, WorkflowDelivery delivery) {
    return engine.deliver(context, delivery);
  }

  // ---- Reads, Operator Actions, Repair, Client Lifecycle ----------------------------------------

  /** Reads a safe summary view of {@code runId} scoped to {@code context.client()}. */
  public Optional<WorkflowViews.RunView> view(Context context, String runId) throws SQLException {
    return reads.view(context, runId);
  }

  /** Reads a safe summary view across clients (for platform operators). */
  public Optional<WorkflowViews.RunView> viewAnyClient(String runId) throws SQLException {
    return reads.viewAnyClient(runId);
  }

  /** Reads full operator detail (view + transition waterfall + run-highlighted Mermaid). */
  public Optional<WorkflowViews.RunDetail> detail(Context context, String runId, boolean anyClient)
      throws SQLException {
    return reads.detail(context, runId, anyClient);
  }

  /** Reveals raw payloads for {@code runId} (caller must enforce {@code inspect-payload} RBAC). */
  public Optional<WorkflowViews.PayloadView> payload(
      Context context, String runId, boolean anyClient) throws SQLException {
    return reads.payload(context, runId, anyClient);
  }

  /** Lists runs with optional workflow, state, attribute, overdue, and cursor filters. */
  public WorkflowViews.RunPage list(
      Context context, WorkflowViews.ListFilter filter, boolean anyClient) throws SQLException {
    return reads.list(context, filter, anyClient);
  }

  /** Lists pending waits for business inboxes, filtered by optional role and/or principal. */
  public List<WorkflowViews.PendingWait> pendingWaits(
      Context context, @Nullable String role, @Nullable String principal, int limit)
      throws SQLException {
    return reads.pendingWaits(context, role, principal, limit);
  }

  /** Operator action: retries a {@code FAILED} run from its failed state. */
  public Optional<WorkflowViews.RunView> operatorRetry(
      Context context, String runId, String reason, boolean anyClient) throws SQLException {
    return operator.retry(context, runId, reason, anyClient);
  }

  /** Operator action: immediately wakes a {@code SLEEPING} or {@code RETRYING} run. */
  public Optional<WorkflowViews.RunView> operatorWake(
      Context context, String runId, String reason, boolean anyClient) throws SQLException {
    return operator.wake(context, runId, reason, anyClient);
  }

  /** Operator action: cancels an active run with an audited reason. */
  public Optional<WorkflowViews.RunView> operatorCancel(
      Context context, String runId, String reason, boolean anyClient) throws SQLException {
    return operator.cancel(context, runId, reason, anyClient);
  }

  /**
   * Runs one repair pass: advances every active run that is more than {@link #REPAIR_GRACE} past its
   * wake time or its deadline, that is still queued, that has an unanswered signal, or that is
   * running with nothing written for longer than an attempt can take. A run that cannot be advanced
   * is logged and left for the next pass.
   *
   * @return the number of runs advanced
   */
  public int repair() throws SQLException {
    return repair.pass();
  }

  /** Registers {@code OnExport} (NDJSON) and {@code OnPurge} (all 6 workflow tables) hooks on {@code registry}. */
  public void registerClientLifecycle(ClientRegistry registry) {
    RunClientData.register(Objects.requireNonNull(registry, "registry"));
  }

  static String principalValue(Context cx) {
    PrincipalId p = cx.principal();
    return p == null ? "" : p.value();
  }
}
