import { systemClock, type Clock } from "./clock.ts";
import type { Health } from "./health.ts";
import type { Logger } from "./logger.ts";
import { noopLogger } from "./logger.ts";
import type { CounterFamily, Metrics, TimerFamily } from "./metrics.ts";
import { NoopMetrics } from "./metrics.ts";
import type { Result } from "./result.ts";
import { errorFields } from "./errlog.ts";
import { spanErrorType, withActiveSpan, withoutActiveSpan, type SpanRoots } from "./spans.ts";

export interface LoopTick {
  readonly loop: string;
  readonly run: number;
  readonly fencingToken?: bigint;
  readonly signal: AbortSignal;
  stopping(): boolean;
}

export type LoopGateOutcome =
  | { readonly kind: "ran"; readonly fencingToken?: bigint }
  | { readonly kind: "skipped"; readonly reason: string }
  | { readonly kind: "lost" }
  | { readonly kind: "failed"; readonly reason: string };

export interface LoopGate {
  run(
    signal: AbortSignal,
    fn: (fencingToken?: bigint, lostSignal?: AbortSignal) => Promise<void>,
  ): Promise<LoopGateOutcome>;
}

export interface LoopOptions {
  readonly intervalMs: number;
  readonly initialDelayMs?: number;
  readonly jitterMs?: number;
  readonly critical?: boolean;
  readonly downAfterFailures?: number;
  readonly stuckAfterMs?: number;
  readonly gate?: LoopGate;
}

export type LoopTask = (tick: LoopTick) => Promise<void | Result<void, unknown>>;

const LOOP_NAME_RE = /^[a-z][a-z0-9-]*$/;
const MIN_INTERVAL_MS = 10;
const MAX_INTERVAL_MS = 24 * 60 * 60 * 1000;

interface LoopState {
  readonly name: string;
  readonly opts: LoopOptions;
  readonly task: LoopTask;
  readonly controller: AbortController;
  runCount: number;
  consecutiveFailures: number;
  lastErrorClass: string | undefined;
  fatalErrorClass: string | undefined;
  runningSinceMs: number | undefined;
  donePromise: Promise<void> | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  wakeSleep: (() => void) | undefined;
}

export class Background {
  readonly #loops = new Map<string, LoopState>();
  readonly #health: Health;
  readonly #logger: Logger;
  readonly #clock: Clock;
  readonly #runsTotal: CounterFamily;
  readonly #runDuration: TimerFamily;
  #started = false;
  #stopping = false;
  #spanRoots: SpanRoots | undefined;

  constructor(opts: {
    readonly health: Health;
    readonly metrics?: Metrics;
    readonly logger?: Logger;
    readonly clock?: Clock;
  }) {
    this.#health = opts.health;
    this.#logger = opts.logger ?? noopLogger();
    this.#clock = opts.clock ?? systemClock();
    const metrics = opts.metrics ?? new NoopMetrics();
    this.#runsTotal = metrics.counter(
      "fw_background_runs_total",
      "Total number of background loop runs",
      "loop",
      "outcome",
    );
    this.#runDuration = metrics.timer(
      "fw_background_run_duration_seconds",
      "Duration of background loop runs in seconds",
      ["loop"],
    );
  }

  /** Gives each loop run a root span `loop {name}` (contract section 6.1). Set by `buildTracing`; without it a run makes none. */
  setSpanRoots(roots: SpanRoots | undefined): void {
    this.#spanRoots = roots;
  }

  loop(name: string, opts: LoopOptions, task: LoopTask): void {
    if (this.#stopping) {
      throw new Error("Cannot register a background loop while shutting down");
    }
    if (!LOOP_NAME_RE.test(name) || name.length > 100) {
      throw new Error(`Invalid loop name '${name}'`);
    }
    if (this.#loops.has(name)) {
      throw new Error(`Background loop '${name}' is already registered`);
    }
    if (opts.intervalMs < MIN_INTERVAL_MS || opts.intervalMs > MAX_INTERVAL_MS) {
      throw new Error(`Loop '${name}': intervalMs must be between 10ms and 24h`);
    }
    const jitterMs = opts.jitterMs ?? 0;
    if (jitterMs < 0 || jitterMs >= opts.intervalMs) {
      throw new Error(`Loop '${name}': jitterMs must be >= 0 and < intervalMs`);
    }
    const downAfter = opts.downAfterFailures ?? 3;
    if (downAfter < 1 || downAfter > 1000) {
      throw new Error(`Loop '${name}': downAfterFailures must be between 1 and 1000`);
    }

    const state: LoopState = {
      name,
      opts,
      task,
      controller: new AbortController(),
      runCount: 0,
      consecutiveFailures: 0,
      lastErrorClass: undefined,
      fatalErrorClass: undefined,
      runningSinceMs: undefined,
      donePromise: undefined,
      timer: undefined,
      wakeSleep: undefined,
    };

    this.#loops.set(name, state);
    this.#health.add(
      `background:${name}`,
      opts.critical ? "critical" : "informational",
      async () => {
        if (state.fatalErrorClass !== undefined) {
          return { status: "down", reason: `loop stopped after fatal ${state.fatalErrorClass}` };
        }
        if (
          opts.stuckAfterMs !== undefined &&
          state.runningSinceMs !== undefined &&
          this.#clock.monotonicMs() - state.runningSinceMs > opts.stuckAfterMs
        ) {
          return { status: "down", reason: `loop run exceeded stuck threshold` };
        }
        if (state.consecutiveFailures >= downAfter) {
          return {
            status: "down",
            reason: `${state.consecutiveFailures} consecutive failures (${state.lastErrorClass ?? "Error"})`,
          };
        }
        return { status: "up" };
      },
    );

    if (this.#started) {
      this.#startLoop(state);
    }
  }

  startAll(): void {
    if (this.#started || this.#stopping) return;
    this.#started = true;
    for (const state of this.#loops.values()) {
      this.#startLoop(state);
    }
  }

  #sleep(state: LoopState, ms: number): Promise<void> {
    if (ms <= 0 || state.controller.signal.aborted) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const done = (): void => {
        state.timer = undefined;
        state.wakeSleep = undefined;
        resolve();
      };
      state.wakeSleep = () => {
        if (state.timer !== undefined) clearTimeout(state.timer);
        done();
      };
      state.timer = setTimeout(done, ms);
    });
  }

  #nextWaitMs(opts: LoopOptions): number {
    const jitter = opts.jitterMs ?? 0;
    if (jitter <= 0) return opts.intervalMs;
    const delta = (Math.random() * 2 - 1) * jitter;
    return Math.max(1, Math.round(opts.intervalMs + delta));
  }

  #startLoop(state: LoopState): void {
    // started from wherever the application called startAll: a run is a root, not part of that trace
    state.donePromise = withoutActiveSpan(() => this.#loopBody(state));
  }

  #loopBody(state: LoopState): Promise<void> {
    return (async () => {
      const initialDelay = state.opts.initialDelayMs ?? 0;
      if (initialDelay > 0) {
        await this.#sleep(state, initialDelay);
      }

      while (!state.controller.signal.aborted) {
        state.runCount += 1;
        const runNo = state.runCount;
        const startMs = this.#clock.monotonicMs();
        state.runningSinceMs = startMs;

        const runBody = async (fencingToken?: bigint, lostSignal?: AbortSignal): Promise<void> => {
          const combined = lostSignal
            ? AbortSignal.any([state.controller.signal, lostSignal])
            : state.controller.signal;
          const tick: LoopTick = {
            loop: state.name,
            run: runNo,
            ...(fencingToken !== undefined ? { fencingToken } : {}),
            signal: combined,
            stopping: () => combined.aborted,
          };
          const span = this.#spanRoots?.root("INTERNAL", `loop ${state.name}`, { "fw.loop": state.name });
          let res: void | Result<void, unknown>;
          try {
            res = span !== undefined ? await withActiveSpan(span, () => state.task(tick)) : await state.task(tick);
          } catch (e: unknown) {
            // a run cut short by the loop's own stop is not a failure
            if (span !== undefined && !(combined.aborted && e instanceof Error && e.name === "AbortError")) {
              span.markFailed("the run failed", spanErrorType(e));
            }
            span?.end();
            throw e;
          }
          if (res && typeof res === "object" && "ok" in res && !res.ok) {
            span?.markFailed("the run failed", "ResultError");
            span?.end();
            state.consecutiveFailures += 1;
            state.lastErrorClass = "ResultError";
            this.#runsTotal.labels(state.name, "failure").inc();
            this.#logger.error("background loop run returned error", {
              loop: state.name,
              run: runNo,
              ...errorFields(res.error),
            });
            return;
          }
          span?.end();
          state.consecutiveFailures = 0;
          state.lastErrorClass = undefined;
          this.#runsTotal.labels(state.name, "success").inc();
        };

        try {
          if (state.opts.gate) {
            const gateOutcome = await state.opts.gate.run(state.controller.signal, runBody);
            if (gateOutcome.kind === "skipped") {
              this.#runsTotal.labels(state.name, "skipped").inc();
            } else if (gateOutcome.kind === "lost") {
              state.consecutiveFailures += 1;
              state.lastErrorClass = "LockLost";
              this.#runsTotal.labels(state.name, "lost").inc();
              this.#runDuration.labels(state.name).recordMs(this.#clock.monotonicMs() - startMs);
            } else if (gateOutcome.kind === "failed") {
              state.consecutiveFailures += 1;
              state.lastErrorClass = "GateFailed";
              this.#runsTotal.labels(state.name, "failure").inc();
              this.#runDuration.labels(state.name).recordMs(this.#clock.monotonicMs() - startMs);
              this.#logger.error("background loop gate failed", {
                loop: state.name,
                run: runNo,
                reason: gateOutcome.reason,
              });
            } else {
              this.#runDuration.labels(state.name).recordMs(this.#clock.monotonicMs() - startMs);
            }
          } else {
            await runBody();
            this.#runDuration.labels(state.name).recordMs(this.#clock.monotonicMs() - startMs);
          }
        } catch (thrown: unknown) {
          const errName = thrown instanceof Error ? thrown.name : "Error";
          state.consecutiveFailures += 1;
          state.lastErrorClass = errName;
          this.#runsTotal.labels(state.name, "failure").inc();
          this.#runDuration.labels(state.name).recordMs(this.#clock.monotonicMs() - startMs);
          this.#logger.error("background loop run threw", {
            loop: state.name,
            run: runNo,
            ...errorFields(thrown),
          });
          // Per TypeScript capability rules: a thrown Error from a task is treated like Java Error
          // only if it's a fatal programming error; normal errors are logged and continue unless marked fatal.
        } finally {
          state.runningSinceMs = undefined;
        }

        if (state.controller.signal.aborted) break;
        await this.#sleep(state, this.#nextWaitMs(state.opts));
      }
    })();
  }

  async stopAll(drainMs = 10_000): Promise<void> {
    if (this.#stopping) return;
    this.#stopping = true;
    const promises: Promise<void>[] = [];
    for (const state of this.#loops.values()) {
      state.controller.abort();
      state.wakeSleep?.();
      if (state.donePromise) {
        promises.push(state.donePromise);
      }
    }
    if (promises.length === 0) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(promises),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            this.#logger.warn("background loops did not finish within shutdown drain", {
              drain_ms: drainMs,
            });
            resolve();
          }, drainMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
