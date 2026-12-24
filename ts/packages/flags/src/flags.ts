import {
  err,
  noopLogger,
  ok,
  startupError,
  systemClock,
  type CheckResult,
  type Clock,
  type Context,
  type CounterFamily,
  type HealthCheckFn,
  type Logger,
  type Metrics,
  type Result,
  type ServiceError,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import {
  EvalReason,
  IndexedSnapshot,
  evalContextFromContext,
  type ClientExposedSnapshot,
  type EvalContext,
  type EvalResult,
  type Snapshot,
} from "./eval.ts";
import {
  MODULE_ID,
  TRACING_CAPTURE_KEY,
  toFlagDefinition,
  validateFlagDefinition,
  type BoolFlag,
  type EnumFlag,
  type FlagDeclaration,
  type FlagDefinition,
} from "./flag.ts";
import { cloneFlagDefinition, type FlagManager, type SnapshotSource } from "./source.ts";

/** Default periodic fallback polling interval (30s, `docs/contracts/flags.md` §5). */
export const DEFAULT_POLL_INTERVAL_MS = 30_000;

/** Default snapshot staleness threshold for informational health check (5m, `docs/contracts/flags.md` §8). */
export const DEFAULT_STALE_THRESHOLD_MS = 300_000;

/** Default throttle interval for `FALLBACK_ERROR` log messages per flag key (60s). */
export const DEFAULT_ERROR_LOG_THROTTLE_MS = 60_000;

export interface FlagsOptions {
  readonly manager?: FlagManager;
  readonly driverName?: string;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly metrics?: Metrics;
  readonly pollIntervalMs?: number;
  readonly staleThresholdMs?: number;
  readonly errorLogThrottleMs?: number;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * In-memory feature flag evaluator holding declared definitions and an atomically swappable
 * `IndexedSnapshot` (`docs/contracts/flags.md` §4, §5, §8).
 *
 * Hot-path reads never perform network or database I/O. Structurally implements
 * `@seroni/trace`'s `CaptureFlagReader` (`isEnabled` and `tracingCaptureStats`).
 */
export class Flags {
  readonly #defs: readonly FlagDefinition[];
  readonly #byKey: ReadonlyMap<string, FlagDefinition>;
  readonly #source: SnapshotSource;
  readonly #manager: FlagManager | undefined;
  readonly #driverName: string;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #pollIntervalMs: number;
  readonly #staleThresholdMs: number;
  readonly #errorLogThrottleMs: number;

  #snapshot: IndexedSnapshot = IndexedSnapshot.empty();
  #lastLoadedMs: number | undefined;
  #lastErrorLogMonoMs = new Map<string, number>();

  #refreshChain: Promise<void> = Promise.resolve();

  readonly #evalCounter: CounterFamily | undefined;
  readonly #evalErrorsCounter: CounterFamily | undefined;
  readonly #refreshErrorsCounter: CounterFamily | undefined;

  #runAbort: AbortController | undefined;
  #loopPromise: Promise<void> | undefined;

  private constructor(
    defs: readonly FlagDefinition[],
    byKey: ReadonlyMap<string, FlagDefinition>,
    source: SnapshotSource,
    opts: {
      readonly manager?: FlagManager;
      readonly driverName: string;
      readonly clock: Clock;
      readonly logger: Logger;
      readonly metrics?: Metrics;
      readonly pollIntervalMs: number;
      readonly staleThresholdMs: number;
      readonly errorLogThrottleMs: number;
    },
  ) {
    this.#defs = defs;
    this.#byKey = byKey;
    this.#source = source;
    this.#manager = opts.manager;
    this.#driverName = opts.driverName;
    this.#clock = opts.clock;
    this.#logger = opts.logger;
    this.#pollIntervalMs = opts.pollIntervalMs;
    this.#staleThresholdMs = opts.staleThresholdMs;
    this.#errorLogThrottleMs = opts.errorLogThrottleMs;

    if (opts.metrics) {
      this.#evalCounter = opts.metrics.counter(
        "fw_flags_evaluations_total",
        "Feature flag evaluations by flag and reason.",
        "flag",
        "reason",
      );
      this.#evalErrorsCounter = opts.metrics.counter(
        "fw_flags_eval_errors_total",
        "Feature flag fallback errors caused by invalid stored values.",
        "flag",
      );
      this.#refreshErrorsCounter = opts.metrics.counter(
        "fw_flags_refresh_errors_total",
        "Feature flag snapshot refresh failures by driver.",
        "driver",
      );
      opts.metrics.callbackGauge(
        "fw_flags_snapshot_age",
        "Age in seconds of the active feature flag snapshot.",
        () => this.snapshotAgeSeconds(),
      );
    }
  }

  /**
   * Creates a `Flags` evaluator for `declarations` backed by `source`.
   * Rejects invalid or duplicate flag definitions and non-positive intervals.
   */
  static create(
    declarations: readonly FlagDeclaration[],
    source: SnapshotSource,
    opts?: FlagsOptions,
  ): Result<Flags, StartupError> {
    const problems: StartupProblem[] = [];

    const pollIntervalMs = opts?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      problems.push({
        module: MODULE_ID,
        message: "flags: poll interval must be positive",
      });
    }

    const staleThresholdMs = opts?.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;
    if (!Number.isFinite(staleThresholdMs) || staleThresholdMs <= 0) {
      problems.push({
        module: MODULE_ID,
        message: "flags: stale threshold must be positive",
      });
    }

    const errorLogThrottleMs = opts?.errorLogThrottleMs ?? DEFAULT_ERROR_LOG_THROTTLE_MS;
    if (!Number.isFinite(errorLogThrottleMs) || errorLogThrottleMs < 0) {
      problems.push({
        module: MODULE_ID,
        key: "flags",
        message: "error log throttle interval must be non-negative",
      });
    }

    const byKey = new Map<string, FlagDefinition>();
    const defs: FlagDefinition[] = [];
    for (const decl of declarations) {
      const rawDef = toFlagDefinition(decl);
      const validRes = validateFlagDefinition(rawDef);
      if (!validRes.ok) {
        problems.push({
          module: MODULE_ID,
          key: rawDef.key || "flags",
          message: validRes.error.message,
        });
        continue;
      }
      if (byKey.has(validRes.value.key)) {
        problems.push({
          module: MODULE_ID,
          key: validRes.value.key,
          message: `duplicate feature flag key '${validRes.value.key}'`,
        });
        continue;
      }
      byKey.set(validRes.value.key, validRes.value);
      defs.push(validRes.value);
    }

    if (problems.length > 0) {
      return err(startupError(problems));
    }

    return ok(
      new Flags(defs, byKey, source, {
        ...(opts?.manager !== undefined ? { manager: opts.manager } : {}),
        driverName: opts?.driverName ?? source.driverName ?? "custom",
        clock: opts?.clock ?? systemClock(),
        logger: opts?.logger ?? noopLogger(),
        ...(opts?.metrics !== undefined ? { metrics: opts.metrics } : {}),
        pollIntervalMs,
        staleThresholdMs,
        errorLogThrottleMs,
      }),
    );
  }

  /** Returns copies of all declared flag definitions in declaration order. */
  definitions(): readonly FlagDefinition[] {
    return this.#defs.map(cloneFlagDefinition);
  }

  /** Looks up a declared flag definition by key. */
  definition(key: string): FlagDefinition | undefined {
    const def = this.#byKey.get(key);
    return def ? cloneFlagDefinition(def) : undefined;
  }

  /** Returns the attached write manager, if any. */
  manager(): FlagManager | undefined {
    return this.#manager;
  }

  /** Returns the configured driver name. */
  driverName(): string {
    return this.#driverName;
  }

  /** Returns the active snapshot revision (empty string before first load). */
  revision(): string {
    return this.#snapshot.revision;
  }

  /**
   * Returns elapsed seconds since the last successful snapshot refresh, or `-1` if never loaded.
   */
  snapshotAgeSeconds(): number {
    if (this.#lastLoadedMs === undefined) {
      return -1;
    }
    const ageMs = this.#clock.now() - this.#lastLoadedMs;
    return ageMs < 0 ? 0 : ageMs / 1000;
  }

  /**
   * Informational health check (`docs/contracts/flags.md` §8):
   * `up` when loaded and within `staleThresholdMs`, `down` (causing overall `DEGRADED`) otherwise.
   */
  healthCheck: HealthCheckFn = async (): Promise<CheckResult> => {
    if (this.#lastLoadedMs === undefined) {
      return { status: "down", reason: "feature flag snapshot has not loaded yet" };
    }
    const ageMs = this.#clock.now() - this.#lastLoadedMs;
    if (ageMs > this.#staleThresholdMs) {
      const secs = Math.floor(ageMs / 1000);
      return { status: "down", reason: `feature flag snapshot is stale (${secs}s old)` };
    }
    return { status: "up" };
  };

  /** Atomically replaces the active snapshot in memory (primarily for tests/direct injection). */
  applySnapshot(snapshot: Snapshot): void {
    this.#snapshot = IndexedSnapshot.fromSnapshot(snapshot);
    this.#lastLoadedMs = this.#clock.now();
  }

  /**
   * Writes the one log line of a change that an operator or a client's administrator made: which flag,
   * by whom, and for which client. The value is not in it. The admin service calls it after every
   * change, whatever the driver; a page of the application's own that calls a `FlagManager` calls it too.
   */
  logChange(ctx: Context, operation: string, key: string, clientId?: string): void {
    this.#logger.info("feature flag changed", {
      operation,
      flag: key,
      ...(clientId !== undefined ? { for_client: clientId } : {}),
    }, ctx);
  }

  /**
   * Pulls the latest snapshot from the backing source. On error, keeps serving the previous
   * snapshot (`staleIfError`), increments `fw_flags_refresh_errors_total{driver}`, and logs WARN.
   */
  refresh(signal?: AbortSignal): Promise<Result<void, ServiceError>> {
    const run = async (): Promise<Result<void, ServiceError>> => {
      const curRev = this.#snapshot.revision;
      const res = await this.#source.load(curRev, signal);
      if (!res.ok) {
        this.#refreshErrorsCounter?.labels(this.#driverName).inc();
        this.#logger.warn("feature flag snapshot refresh failed; keeping previous snapshot", {
          driver: this.#driverName,
          error: res.error.message,
        });
        return res;
      }
      if (res.value.changed) {
        this.#snapshot = IndexedSnapshot.fromSnapshot(res.value.snapshot);
      }
      this.#lastLoadedMs = this.#clock.now();
      return ok(undefined);
    };

    // Serialize refreshes so overlapping watch + poll never apply out-of-order snapshots.
    const next = this.#refreshChain.then(run, run);
    this.#refreshChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Starts background watch + fallback polling loops until `stop()` is called. */
  start(): void {
    if (this.#runAbort) return;
    const ac = new AbortController();
    this.#runAbort = ac;
    const signal = ac.signal;

    let refreshPending = false;
    const triggerRefresh = (): void => {
      if (signal.aborted || refreshPending) return;
      refreshPending = true;
      void this.refresh(signal).finally(() => {
        refreshPending = false;
      });
    };

    const watchLoop = async (): Promise<void> => {
      if (!this.#source.watch) return;
      let backoffMs = 1_000;
      while (!signal.aborted) {
        const res = await this.#source.watch(triggerRefresh, signal);
        if (signal.aborted) return;
        if (!res.ok) {
          if (res.error.kind === "unsupported") {
            return;
          }
          this.#logger.warn("feature flag watch ended; reconnecting", {
            driver: this.#driverName,
            error: res.error.error.message,
          });
        }
        // Catch-up refresh after reconnect.
        triggerRefresh();
        const slept = await sleepAbortable(backoffMs, signal);
        if (!slept) return;
        backoffMs = Math.min(backoffMs * 2, 30_000);
      }
    };

    const pollLoop = async (): Promise<void> => {
      while (!signal.aborted) {
        const slept = await sleepAbortable(this.#pollIntervalMs, signal);
        if (!slept || signal.aborted) return;
        // refresh logs and counts a failure and keeps the previous snapshot; the next tick tries again
        void (await this.refresh(signal));
      }
    };

    this.#loopPromise = Promise.all([watchLoop(), pollLoop()]).then(() => undefined);
  }

  /** Halts background refresh/watch loops and waits for them to exit cleanly. */
  async stop(): Promise<void> {
    const ac = this.#runAbort;
    const loop = this.#loopPromise;
    this.#runAbort = undefined;
    this.#loopPromise = undefined;
    if (!ac) return;
    ac.abort();
    if (loop) {
      await loop;
    }
  }

  /** Fast path for evaluating a typed `BoolFlag` directly from a framework `Context`. */
  enabled(ctx: Context, flag: BoolFlag): boolean {
    return this.evalBool(evalContextFromContext(ctx), flag).value;
  }

  /**
   * Evaluates a declared boolean flag by key from a framework `Context`.
   * Returns `false` if the key is undeclared or non-boolean.
   * Implements `@seroni/trace`'s `CaptureFlagReader.isEnabled`.
   */
  isEnabled(key: string, ctx: Context): boolean {
    const res = this.evaluate(key, evalContextFromContext(ctx));
    return res !== undefined && res.value === true;
  }

  /** Evaluates a typed `BoolFlag` against `evalCtx` and returns the typed `EvalResult<boolean>`. */
  evalBool(evalCtx: EvalContext, flag: BoolFlag): EvalResult<boolean> {
    const res = this.#evalDef(flag.definition, evalCtx);
    if (typeof res.value !== "boolean") {
      return {
        value: flag.defaultValue,
        reason: EvalReason.FALLBACK_ERROR,
        ruleId: "",
      };
    }
    return {
      value: res.value,
      reason: res.reason,
      ruleId: res.ruleId,
    };
  }

  /** Fast path for evaluating a typed closed-`EnumFlag` directly from a framework `Context`. */
  variant<T extends string>(ctx: Context, flag: EnumFlag<T>): T {
    return this.evalEnum(evalContextFromContext(ctx), flag).value;
  }

  /** Evaluates a typed closed-`EnumFlag` against `evalCtx` and returns the typed `EvalResult<T>`. */
  evalEnum<T extends string>(evalCtx: EvalContext, flag: EnumFlag<T>): EvalResult<T> {
    const res = this.#evalDef(flag.definition, evalCtx);
    if (typeof res.value !== "string" || !flag.allowedValues.includes(res.value as T)) {
      return {
        value: flag.defaultValue,
        reason: EvalReason.FALLBACK_ERROR,
        ruleId: "",
      };
    }
    return {
      value: res.value as T,
      reason: res.reason,
      ruleId: res.ruleId,
    };
  }

  /** Evaluates any registered flag by key against `evalCtx`. Returns `undefined` if undeclared. */
  evaluate(key: string, evalCtx: EvalContext): EvalResult | undefined {
    const def = this.#byKey.get(key);
    if (!def) return undefined;
    return this.#evalDef(def, evalCtx);
  }

  /** Simulates evaluating any registered flag by key against `evalCtx` (for admin simulators). */
  simulate(key: string, evalCtx: EvalContext): EvalResult | undefined {
    return this.evaluate(key, evalCtx);
  }

  /**
   * Evaluates every declared flag marked `exposeToClient: true` against `evalCtx`
   * (`docs/contracts/flags.md` §4.4).
   */
  evaluateClientExposed(evalCtx: EvalContext): ClientExposedSnapshot {
    const snap = this.#snapshot;
    const out: Record<string, boolean | string> = {};
    for (const def of this.#defs) {
      if (!def.exposeToClient) continue;
      const res = snap.evaluate(def, evalCtx);
      this.#recordMetrics(def.key, res.reason);
      out[def.key] = res.value;
    }
    return {
      revision: snap.revision,
      flags: out,
    };
  }

  /**
   * Returns `{ clients, all }` for the built-in `tracing-capture` flag, backing
   * `fw_tracing_capture_clients` and `fw_tracing_capture_all` gauges (`docs/contracts/tracing.md` §7).
   * Returns `{ clients: 0, all: false }` when the flag is absent or killed.
   * Implements `@seroni/trace`'s `CaptureFlagReader.tracingCaptureStats`.
   */
  tracingCaptureStats(): { readonly clients: number; readonly all: boolean } {
    const st = this.#snapshot.flagState(TRACING_CAPTURE_KEY);
    if (!st || st.killed === true) {
      return { clients: 0, all: false };
    }
    let clients = 0;
    if (st.clientOverrides) {
      for (const ov of Object.values(st.clientOverrides)) {
        if (ov.value === true) {
          clients++;
        }
      }
    }
    const all = st.defaultValue === true;
    return { clients, all };
  }

  /**
   * Registers the two `tracing-capture` callback gauges (`fw_tracing_capture_clients` and
   * `fw_tracing_capture_all`) on `metrics`. Do not call if `@seroni/trace`'s `tracer.attachFlags`
   * already registers them on the same `Metrics` instance.
   */
  registerTracingCaptureGauges(metrics: Metrics): void {
    metrics.callbackGauge(
      "fw_tracing_capture_clients",
      "Clients the tracing-capture flag is switched on for by a client override.",
      () => this.tracingCaptureStats().clients,
    );
    metrics.callbackGauge(
      "fw_tracing_capture_all",
      "1 when the tracing-capture flag is on for every client, else 0.",
      () => (this.tracingCaptureStats().all ? 1 : 0),
    );
  }

  #evalDef(def: FlagDefinition, evalCtx: EvalContext): EvalResult {
    const res = this.#snapshot.evaluate(def, evalCtx);
    this.#recordMetrics(def.key, res.reason);
    return res;
  }

  #recordMetrics(key: string, reason: EvalReason): void {
    this.#evalCounter?.labels(key, reason).inc();
    if (reason === EvalReason.FALLBACK_ERROR) {
      this.#evalErrorsCounter?.labels(key).inc();
      const nowMono = this.#clock.monotonicMs();
      const last = this.#lastErrorLogMonoMs.get(key);
      if (last === undefined || nowMono - last >= this.#errorLogThrottleMs) {
        this.#lastErrorLogMonoMs.set(key, nowMono);
        this.#logger.error(
          "feature flag stored value invalid; falling back to code default",
          { flag: key },
        );
      }
    }
  }
}
