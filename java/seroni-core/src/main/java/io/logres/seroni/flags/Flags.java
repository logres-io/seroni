package io.logres.seroni.flags;

import io.logres.seroni.context.Context;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Criticality;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.flags.FlagEvaluator.IndexedFlag;
import io.logres.seroni.flags.FlagEvaluator.IndexedSnapshot;
import io.logres.seroni.flags.FlagModel.ClientExposedSnapshot;
import io.logres.seroni.flags.FlagModel.FlagSnapshot;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.metrics.Metrics;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * In-memory feature flag evaluator backed by an atomically swapped {@link FlagSnapshot} (flags
 * contract sections 4, 5 and 8).
 */
public final class Flags implements AutoCloseable {

  /**
   * The switch an operator turns on to keep every trace of one client, or of all (tracing
   * contract, section 7): off by default, operators only, never exposed to a client. Every
   * application with the flags module has it: the module declares it and gives it to the
   * application's tracer, so no application code reads it, and an application cannot declare the
   * key itself. It has no expiry: switch it off when done. {@code fw_tracing_capture_clients} says
   * for how many clients it is on.
   */
  public static final BoolFlag TRACING_CAPTURE =
      BoolFlag.of("tracing-capture", false)
          .description("Keep every trace of the client it is on for. Switch it off again when done.")
          .lifecycle(FlagDefinition.Lifecycle.PERMANENT);

  public static final Duration DEFAULT_POLL_INTERVAL = Duration.ofSeconds(30);
  public static final Duration DEFAULT_STALE_THRESHOLD = Duration.ofMinutes(5);

  private static final Logger LOG = LoggerFactory.getLogger(Flags.class);

  private final List<FlagDefinition> definitions;
  private final Map<String, FlagDefinition> byKey;
  private final SnapshotSource source;
  private final @Nullable FlagManager manager;
  private final String driverName;
  private final InstantSource clock;
  private final Duration pollInterval;
  private final Duration staleThreshold;

  private final AtomicReference<IndexedSnapshot> snapshot = new AtomicReference<>(IndexedSnapshot.EMPTY);
  private final AtomicReference<@Nullable Instant> lastLoaded = new AtomicReference<>(null);
  private final ReentrantLock refreshLock = new ReentrantLock();

  private final @Nullable Counter evalCounter;
  private final @Nullable Counter errCounter;
  private final @Nullable Counter refreshErrCounter;

  private final AtomicBoolean running = new AtomicBoolean(false);
  private final BlockingQueue<Object> wakeQueue = new LinkedBlockingQueue<>(1);
  private @Nullable Thread pollThread;
  private @Nullable Thread watchThread;

  public Flags(
      List<FlagDefinition> definitions,
      SnapshotSource source,
      @Nullable FlagManager manager,
      String driverName,
      InstantSource clock,
      @Nullable Metrics metrics,
      Duration pollInterval,
      Duration staleThreshold) {
    if (pollInterval.isZero() || pollInterval.isNegative()) {
      throw new IllegalArgumentException("flags: pollInterval must be positive");
    }
    if (staleThreshold.isZero() || staleThreshold.isNegative()) {
      throw new IllegalArgumentException("flags: staleThreshold must be positive");
    }
    Map<String, FlagDefinition> map = new LinkedHashMap<>();
    for (FlagDefinition d : definitions) {
      if (map.putIfAbsent(d.key(), d) != null) {
        throw new IllegalArgumentException("flags: duplicate flag key '" + d.key() + "'");
      }
    }
    this.definitions = List.copyOf(definitions);
    this.byKey = Map.copyOf(map);
    this.source = source;
    this.manager = manager;
    this.driverName = driverName;
    this.clock = clock;
    this.pollInterval = pollInterval;
    this.staleThreshold = staleThreshold;

    if (metrics != null) {
      this.evalCounter = metrics.counter("fw_flags_evaluations_total", "Feature flag evaluations by flag and reason.", "flag", "reason");
      this.errCounter = metrics.counter("fw_flags_eval_errors_total", "Feature flag fallback errors caused by invalid stored values.", "flag");
      this.refreshErrCounter = metrics.counter("fw_flags_refresh_errors_total", "Feature flag snapshot refresh failures by driver.", "driver");
      metrics.gauge("fw_flags_snapshot_age", "Age in seconds of the active feature flag snapshot.", this::snapshotAgeSeconds);
    } else {
      this.evalCounter = null;
      this.errCounter = null;
      this.refreshErrCounter = null;
    }
  }

  public List<FlagDefinition> definitions() {
    return definitions;
  }

  public Optional<FlagDefinition> definition(String key) {
    return Optional.ofNullable(byKey.get(key));
  }

  public Optional<FlagManager> manager() {
    return Optional.ofNullable(manager);
  }

  public String revision() {
    return snapshot.get().revision();
  }

  public double snapshotAgeSeconds() {
    Instant ts = lastLoaded.get();
    if (ts == null) {
      return -1.0;
    }
    double secs = Duration.between(ts, clock.instant()).toNanos() / 1_000_000_000.0;
    return Math.max(0.0, secs);
  }

  /** Informational health check: returns normally when loaded and fresh; throws when degraded. */
  public void healthCheck() {
    Instant ts = lastLoaded.get();
    if (ts == null) {
      throw new IllegalStateException("feature flag snapshot has not loaded yet");
    }
    Duration age = Duration.between(ts, clock.instant());
    if (age.compareTo(staleThreshold) > 0) {
      throw new IllegalStateException("feature flag snapshot is stale (" + age.toSeconds() + "s old)");
    }
  }

  /** Pulls the latest snapshot. On failure, retains the previous snapshot (staleIfError). */
  public void refresh() {
    refreshLock.lock();
    try {
      String curRev = snapshot.get().revision();
      Optional<FlagSnapshot> next = source.load(curRev);
      next.ifPresent(s -> snapshot.set(FlagEvaluator.index(s)));
      lastLoaded.set(clock.instant());
    } catch (RuntimeException e) {
      if (refreshErrCounter != null) {
        refreshErrCounter.labels(driverName).inc();
      }
      LOG.warn("feature flag snapshot refresh failed (driver={}); keeping previous snapshot", driverName, e);
      throw e;
    } finally {
      refreshLock.unlock();
    }
  }

  /** Starts background watch + fallback poll threads. */
  public synchronized void start() {
    if (!running.compareAndSet(false, true)) {
      return;
    }
    Runnable trigger = () -> wakeQueue.offer(Boolean.TRUE);

    watchThread =
        Thread.ofVirtual()
            .name("fw-flags-watch-" + driverName)
            .start(
                () -> {
                  long backoffMs = 1000L;
                  while (running.get()) {
                    try {
                      boolean supported = source.watch(running::get, trigger);
                      if (!supported || !running.get()) {
                        return;
                      }
                    } catch (RuntimeException e) {
                      if (!running.get()) {
                        return;
                      }
                      LOG.warn("feature flag watch failed (driver={}); reconnecting", driverName, e);
                    }
                    trigger.run();
                    try {
                      Thread.sleep(backoffMs);
                    } catch (InterruptedException ie) {
                      Thread.currentThread().interrupt();
                      return;
                    }
                    backoffMs = Math.min(backoffMs * 2L, 30_000L);
                  }
                });

    pollThread =
        Thread.ofVirtual()
            .name("fw-flags-poll-" + driverName)
            .start(
                () -> {
                  while (running.get()) {
                    try {
                      wakeQueue.poll(pollInterval.toMillis(), TimeUnit.MILLISECONDS);
                      if (!running.get()) {
                        return;
                      }
                      refresh();
                    } catch (InterruptedException ie) {
                      Thread.currentThread().interrupt();
                      return;
                    } catch (RuntimeException ignored) {
                      // Logged and metered by refresh()
                    }
                  }
                });
  }

  @Override
  public synchronized void close() {
    if (!running.compareAndSet(true, false)) {
      return;
    }
    wakeQueue.offer(Boolean.FALSE);
    if (watchThread != null) {
      watchThread.interrupt();
      watchThread = null;
    }
    if (pollThread != null) {
      pollThread.interrupt();
      pollThread = null;
    }
  }

  // ---- the capture switch (tracing contract, section 7) -------------------------------------

  /** Whether capturing is switched on for a client, from the snapshot in memory. */
  boolean capturing(String client) {
    return evalBool(EvalContext.forClient(client), TRACING_CAPTURE).value();
  }

  /**
   * The clients capturing is switched on for by a client override. A killed flag is on for none.
   */
  int captureClients() {
    IndexedFlag flag = snapshot.get().byKey().get(TRACING_CAPTURE.key());
    if (flag == null || flag.state().killed()) {
      return 0;
    }
    int clients = 0;
    for (FlagModel.ClientOverride override : flag.state().clientOverrides().values()) {
      if (Boolean.TRUE.equals(override.value())) {
        clients++;
      }
    }
    return clients;
  }

  /** Whether capturing is on for every client. A killed flag is on for none. */
  boolean captureAll() {
    IndexedFlag flag = snapshot.get().byKey().get(TRACING_CAPTURE.key());
    return flag != null && !flag.state().killed() && Boolean.TRUE.equals(flag.state().defaultValue());
  }

  /** Fast path: evaluates a boolean flag from an explicit framework Context. */
  public boolean enabled(Context context, BoolFlag flag) {
    return evalBool(EvalContext.from(context), flag).value();
  }

  /** Evaluates a boolean flag and returns the full explainable result. */
  public EvalResult<Boolean> evalBool(EvalContext evalCtx, BoolFlag flag) {
    EvalResult<Object> res = evalRaw(flag.definition(), evalCtx);
    if (res.value() instanceof Boolean b) {
      return new EvalResult<>(b, res.reason(), res.ruleId());
    }
    return new EvalResult<>(flag.defaultValue(), EvalReason.FALLBACK_ERROR, "");
  }

  /** Fast path: evaluates a closed-enum flag from an explicit framework Context. */
  public <T> T variant(Context context, EnumFlag<T> flag) {
    return evalEnum(EvalContext.from(context), flag).value();
  }

  /** Evaluates a closed-enum flag and returns the full explainable result. */
  public <T> EvalResult<T> evalEnum(EvalContext evalCtx, EnumFlag<T> flag) {
    EvalResult<Object> res = evalRaw(flag.definition(), evalCtx);
    if (res.value() instanceof String s) {
      T parsed = flag.fromWire(s);
      if (parsed != null) {
        return new EvalResult<>(parsed, res.reason(), res.ruleId());
      }
    }
    return new EvalResult<>(flag.defaultValue(), EvalReason.FALLBACK_ERROR, "");
  }

  /** Simulates any declared flag by key (for admin UIs). */
  public Optional<EvalResult<Object>> simulate(String key, EvalContext evalCtx) {
    FlagDefinition def = byKey.get(key);
    if (def == null) {
      return Optional.empty();
    }
    return Optional.of(evalRaw(def, evalCtx));
  }

  /** Evaluates all code-declared flags marked {@code exposeToClient} for mobile/browser bootstrap. */
  public ClientExposedSnapshot evaluateClientExposed(EvalContext evalCtx) {
    IndexedSnapshot snap = snapshot.get();
    Map<String, Object> out = new LinkedHashMap<>();
    for (FlagDefinition def : definitions) {
      if (!def.exposeToClient()) {
        continue;
      }
      IndexedFlag f = snap.byKey().get(def.key());
      EvalResult<Object> res = FlagEvaluator.evalIndexed(def, f, evalCtx);
      recordMetrics(def.key(), res.reason());
      out.put(def.key(), res.value());
    }
    return new ClientExposedSnapshot(snap.revision(), out);
  }

  private EvalResult<Object> evalRaw(FlagDefinition def, EvalContext evalCtx) {
    IndexedSnapshot snap = snapshot.get();
    IndexedFlag f = snap.byKey().get(def.key());
    EvalResult<Object> res = FlagEvaluator.evalIndexed(def, f, evalCtx);
    recordMetrics(def.key(), res.reason());
    return res;
  }

  /** Module id. */
  public static final String ID = "flags";

  /** Cold-start error handling policy. */
  public enum BootErrorPolicy {
    USE_DEFAULTS_AND_RETRY,
    FAIL_BOOT
  }

  /** Driver result pairing a SnapshotSource, optional FlagManager, and driver name. */
  public record Driver(SnapshotSource source, @Nullable FlagManager manager, String name) {}

  /** Linear factory building a {@link Driver} given {@link Boot} and code-declared definitions. */
  @FunctionalInterface
  public interface BootDriverFactory {
    Driver create(Boot boot, List<FlagDefinition> definitions);
  }

  /** Options for {@link #build(Boot, Declared, BootDriverFactory, Options)}. */
  public record Options(
      Duration pollInterval, Duration staleThreshold, BootErrorPolicy bootErrorPolicy) {
    public static Options defaults() {
      return new Options(
          DEFAULT_POLL_INTERVAL, DEFAULT_STALE_THRESHOLD, BootErrorPolicy.USE_DEFAULTS_AND_RETRY);
    }

    public Options withPollInterval(Duration interval) {
      return new Options(interval, staleThreshold, bootErrorPolicy);
    }

    public Options withStaleThreshold(Duration threshold) {
      return new Options(pollInterval, threshold, bootErrorPolicy);
    }

    public Options withBootErrorPolicy(BootErrorPolicy policy) {
      return new Options(pollInterval, staleThreshold, policy);
    }
  }

  /** Declared feature flags returned by {@link #declare(App)}. */
  public static final class Declared {
    private final Declarer declarer;
    private final List<FlagDefinition> definitions = new ArrayList<>();
    private final Set<String> keys = new LinkedHashSet<>();

    private Declared(Declarer declarer) {
      this.declarer = declarer;
    }

    public Declared flag(BoolFlag flag) {
      return flag(flag.definition());
    }

    public Declared flag(EnumFlag<?> flag) {
      return flag(flag.definition());
    }

    public Declared flag(FlagDefinition def) {
      if (def.key().equals(TRACING_CAPTURE.key())) {
        throw new IllegalArgumentException(
            "flags: '"
                + def.key()
                + "' is the framework's own flag, declared by the flags module; an application does not declare it");
      }
      if (!keys.add(def.key())) {
        throw new IllegalArgumentException("flags: duplicate flag key '" + def.key() + "'");
      }
      definitions.add(def);
      declarer.contribute(FlagDefinition.class, def);
      return this;
    }

    /** All declared definitions including the framework's {@link #TRACING_CAPTURE} flag. */
    public List<FlagDefinition> definitions() {
      List<FlagDefinition> all = new ArrayList<>(definitions);
      all.add(TRACING_CAPTURE.definition());
      return List.copyOf(all);
    }
  }

  /** Declares the {@code flags} component on an application. */
  public static Declared declare(App app) {
    Declarer d = app.module(ID);
    d.claimComponent("flags");
    d.contribute(FlagDefinition.class, TRACING_CAPTURE.definition());
    return new Declared(d);
  }

  /** Memory driver backed by a fresh {@link FakeFlags}. */
  public static BootDriverFactory memory() {
    return memory(null);
  }

  /** Memory driver backed by the given {@link FakeFlags}. */
  public static BootDriverFactory memory(@Nullable FakeFlags fake) {
    return (boot, defs) -> {
      FakeFlags f = fake != null ? fake : new FakeFlags(boot.clock());
      f.syncDefinitions(defs);
      return new Driver(f, f, "memory");
    };
  }

  /** Builds {@link Flags} with default options and registers health, tracing capture, metrics, and lifecycle. */
  public static Flags build(Boot boot, Declared declared, BootDriverFactory driverFactory) {
    return build(boot, declared, driverFactory, Options.defaults());
  }

  /** Builds {@link Flags} with explicit options and registers health, tracing capture, metrics, and lifecycle. */
  public static Flags build(
      Boot boot, Declared declared, BootDriverFactory driverFactory, Options options) {
    List<FlagDefinition> defs = declared.definitions();
    Driver drv = driverFactory.create(boot, defs);
    Metrics metrics = boot.metrics();
    Flags flags =
        new Flags(
            defs,
            drv.source(),
            drv.manager(),
            drv.name(),
            boot.clock(),
            metrics,
            options.pollInterval(),
            options.staleThreshold());
    try {
      flags.refresh();
    } catch (RuntimeException e) {
      if (options.bootErrorPolicy() == BootErrorPolicy.FAIL_BOOT) {
        throw e;
      }
      LOG.warn(
          "feature flags cold-start refresh failed (driver={}); serving code defaults",
          drv.name(),
          e);
    }
    boot.health().add(ID, flags::healthCheck, Criticality.INFORMATIONAL);
    boot.tracer().captureWhen(flags::capturing);
    metrics.gauge(
        "fw_tracing_capture_clients",
        "Clients the tracing-capture flag is switched on for by a client override.",
        flags::captureClients);
    metrics.gauge(
        "fw_tracing_capture_all",
        "1 when the tracing-capture flag is on for every client, else 0.",
        () -> flags.captureAll() ? 1 : 0);
    boot.onStarted(ID, flags::start);
    boot.onClose(ID, flags);
    return flags;
  }

  private void recordMetrics(String key, EvalReason reason) {
    if (evalCounter != null) {
      evalCounter.labels(key, reason.name()).inc();
    }
    if (reason == EvalReason.FALLBACK_ERROR) {
      if (errCounter != null) {
        errCounter.labels(key).inc();
      }
      LOG.error("feature flag stored value invalid; falling back to code default (flag={})", key);
    }
  }
}
