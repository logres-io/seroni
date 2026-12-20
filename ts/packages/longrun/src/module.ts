import {
  Setting,
  err,
  ok,
  startupError,
  type Boot,
  type Context,
  type CounterFamily,
  type Declarations,
  type DispatchAnswer,
  type DispatchConsumer,
  type LoopGate,
  type Module,
  type Permission,
  type Result,
  type ServiceError,
  type SettingHandle,
  type StartupError,
  type StartupProblem,
  type TimerFamily,
} from "@seroni/core";
import type { Db } from "@seroni/db";
import type { Route } from "@seroni/http";
import type { ObjectStores } from "@seroni/objectstore";
import { Events, OutboxWriter, type UseCaseError } from "@seroni/usecase";
import {
  DEFAULT_BASE_PATH,
  ENDPOINT_NAME,
  LOCAL_LOOP_NAME,
  LOCAL_POLL_INTERVAL_MS,
  LOCAL_TARGET,
  MODULE_ID,
  REPAIR_FIRST_DELAY_MS,
  REPAIR_LOOP_NAME,
  TABLE_NAME,
  jobCodePattern,
} from "./constants.ts";
import type { DeliveryGate, RunPushes, RunsInner } from "./inner.ts";
import { createDispatchJobCheck } from "./jobs-check.ts";
import { erase, kindProblems, type Kind, type Limits, type ResultObject, type StepFunction } from "./kind.ts";
import { LocalDriver } from "./local.ts";
import { LONGRUN_MIGRATIONS } from "./migrations.ts";
import {
  acceptedRun,
  buildRoutes,
  cancelRun,
  listRuns,
  readRun,
  runPath,
  viewRun,
  type ListOptions,
  type RunPage,
  type RunView,
} from "./read.ts";
import { repairPass } from "./repair.ts";
import type { RunRecord, RunState } from "./record.ts";
import { startRun, type Started } from "./start.ts";
import { deliverGated, type DeliverFailure, type Disposition } from "./worker.ts";
import { parseDelivery, type Delivery } from "./jobs.ts";

const NS_PER_MS = 1_000_000n;
const ms = (ns: bigint): number => Number(ns / NS_PER_MS);

/** Declared configuration settings of the `longrun` component (contract section 13). */
export const LongRunSettings = {
  DELIVERY_BUDGET: Setting.duration(
    "longrun.delivery-budget",
    "How long a delivery goes on taking steps of a run before it hands over to a follow-up dispatch job (0 to 10 minutes).",
  ).default(10_000_000_000n),
  RETRY_BACKOFF: Setting.duration(
    "longrun.retry-backoff",
    "The wait before a failed step is tried again; doubled for each failure in a row, at most 5 minutes (0 to 5 minutes).",
  ).default(5_000_000_000n),
  PROGRESS_INTERVAL: Setting.duration(
    "longrun.progress-interval",
    "The shortest time between two progress pushes of one run (0 to 1 minute).",
  ).default(1_000_000_000n),
  MAX_CHECKPOINT_BYTES: Setting.integer(
    "longrun.max-checkpoint-bytes",
    "The largest checkpoint, and the largest parameters, of a run, in bytes of JSON (1,024 to 1,048,576).",
  ).default(65536),
  MAX_RESULT_BYTES: Setting.integer(
    "longrun.max-result-bytes",
    "The largest result stored on a run's record, in bytes of JSON (1,024 to 1,048,576).",
  ).default(65536),
  DISPATCH_POOL_ID: Setting.string(
    "longrun.dispatch-pool-id",
    "The platform's id of the dispatch pool the runs' jobs use ([0-9A-Za-z_-]{1,17}).",
  ).optional(),
  REPAIR_INTERVAL: Setting.duration(
    "longrun.repair-interval",
    "How often the repair loop looks for runs that nothing ended at their deadline (1m to 24h); 0s turns the loop off.",
  ).default(3_600_000_000_000n),
  REPAIR_GRACE: Setting.duration(
    "longrun.repair-grace",
    "How long past its deadline a run must be before the repair loop ends it (1m to 24h).",
  ).default(600_000_000_000n),
} as const;

/** What the module is told in code: the routes' base path and who may read and cancel the runs of others. */
export interface LongRunModuleOptions {
  /** Literal segments such as `/api` (default); the routes are `{base}/long-runs...`. */
  readonly basePath?: string;
  /** Holders may read and list every run of their client; without it only the starter reads a run. */
  readonly readAll?: Permission;
  /** Holders may cancel every run of their client that they may read; without it only the starter cancels. */
  readonly cancelAll?: Permission;
}

/** Structural interface satisfied by `@seroni/partitions`'s `Partitions`. */
export interface PartitionRegistry {
  tables(): readonly string[];
}

/** What `build` works with. */
export interface BuildRunsOptions {
  /** The database `fw_long_runs` is in (the default instance). */
  readonly db?: Db;
  /** The partition manager, which must have been given `table(retention)`. */
  readonly partitions?: PartitionRegistry;
  /** Makes the worker write a push when a run changes; without it a view names no topic. */
  readonly pushes?: RunPushes;
  /** Lets the result route read a run's result object; without it the route does not exist. */
  readonly stores?: ObjectStores;
  /** Makes the result route answer `303` with a signed read URL; needs `stores`. */
  readonly signedResults?: boolean;
  /** Puts the repair loop behind a service lock (e.g. `lockGate(store, LockKey.service(REPAIR_LOCK_NAME), 5 * 60_000)`). */
  readonly lockGate?: LoopGate;
  /**
   * Delivers the runs' dispatch jobs in this process instead of the platform; allowed only when
   * APP_ENV is `local` or `test`.
   */
  readonly localDelivery?: boolean;
  /** The longest wait before the repair loop's first pass (default one minute). */
  readonly repairFirstDelayMs?: number;
}

/** Handles returned when `longRunModule()` is registered with `App.declare(...).module(...)`. */
export interface LongRunDeclared {
  readonly deliveryBudget: SettingHandle<bigint, "present">;
  readonly retryBackoff: SettingHandle<bigint, "present">;
  readonly progressInterval: SettingHandle<bigint, "present">;
  readonly maxCheckpointBytes: SettingHandle<number, "present">;
  readonly maxResultBytes: SettingHandle<number, "present">;
  readonly dispatchPoolId: SettingHandle<string, "optional">;
  readonly repairInterval: SettingHandle<bigint, "present">;
  readonly repairGrace: SettingHandle<bigint, "present">;
  build(boot: Boot, opts: BuildRunsOptions): Promise<Result<Runs, StartupError>>;
}

const LITERAL_PATH_RE = /^(\/[A-Za-z0-9._~-]+)+$/;
const POOL_ID_RE = /^[0-9A-Za-z_-]{1,17}$/;

/**
 * Declares the `longrun` module: its migration set and the settings `longrun.delivery-budget`,
 * `longrun.retry-backoff`, `longrun.progress-interval`, `longrun.max-checkpoint-bytes`,
 * `longrun.max-result-bytes`, `longrun.dispatch-pool-id`, `longrun.repair-interval` and
 * `longrun.repair-grace`.
 */
export function longRunModule(opts: LongRunModuleOptions = {}): Module<LongRunDeclared> {
  return {
    id: MODULE_ID,
    declare(d: Declarations): LongRunDeclared {
      d.migrations(LONGRUN_MIGRATIONS);
      const declared: LongRunDeclared = {
        deliveryBudget: d.setting(LongRunSettings.DELIVERY_BUDGET),
        retryBackoff: d.setting(LongRunSettings.RETRY_BACKOFF),
        progressInterval: d.setting(LongRunSettings.PROGRESS_INTERVAL),
        maxCheckpointBytes: d.setting(LongRunSettings.MAX_CHECKPOINT_BYTES),
        maxResultBytes: d.setting(LongRunSettings.MAX_RESULT_BYTES),
        dispatchPoolId: d.setting(LongRunSettings.DISPATCH_POOL_ID),
        repairInterval: d.setting(LongRunSettings.REPAIR_INTERVAL),
        repairGrace: d.setting(LongRunSettings.REPAIR_GRACE),
        build: (boot, buildOpts) => buildRuns(declared, opts, boot, buildOpts),
      };
      return declared;
    },
  };
}

/** The default module, with the default base path and no read-all or cancel-all permission. */
export const LongRunModule: Module<LongRunDeclared> = longRunModule();

function counter(boot: Boot, add: (m: string) => void, name: string, help: string, ...labels: string[]): CounterFamily {
  try {
    return boot.metrics.counter(name, help, ...labels);
  } catch (e: unknown) {
    add(e instanceof Error ? e.message : String(e));
    return boot.metrics.counter("fw_longrun_unregistered_total", "Never used.");
  }
}

async function buildRuns(
  declared: LongRunDeclared,
  mod: LongRunModuleOptions,
  boot: Boot,
  opts: BuildRunsOptions,
): Promise<Result<Runs, StartupError>> {
  const problems: StartupProblem[] = [];
  const add = (key: string, message: string): void => {
    problems.push({ module: MODULE_ID, key, message });
  };
  const addMetric = (message: string): void => add(MODULE_ID, message);

  let base = mod.basePath ?? DEFAULT_BASE_PATH;
  if (!LITERAL_PATH_RE.test(base)) {
    add(MODULE_ID, `the base path ${JSON.stringify(base)} must be literal segments such as /api`);
    base = DEFAULT_BASE_PATH;
  }
  if (opts.db === undefined) add(MODULE_ID, `build needs the database ${TABLE_NAME} is in`);
  if (opts.partitions === undefined || !opts.partitions.tables().includes(TABLE_NAME)) {
    add(
      TABLE_NAME,
      `the table ${TABLE_NAME} is not registered with the partition manager: add table(retention) to buildPartitions, and build the partitions before this module`,
    );
  }
  if (opts.signedResults === true && opts.stores === undefined) {
    add(MODULE_ID, "signedResults needs the object stores the results are read from (stores)");
  }

  const range = (key: string, value: number, lo: number, hi: number, what: string): void => {
    if (value < lo || value > hi) add(key, `must be ${what}`);
  };
  const budgetMs = ms(boot.read(declared.deliveryBudget));
  const backoffMs = ms(boot.read(declared.retryBackoff));
  const pushEveryMs = ms(boot.read(declared.progressInterval));
  const maxCheckpoint = boot.read(declared.maxCheckpointBytes);
  const maxResult = boot.read(declared.maxResultBytes);
  const repairEveryMs = ms(boot.read(declared.repairInterval));
  const repairGraceMs = ms(boot.read(declared.repairGrace));
  const poolId = boot.read(declared.dispatchPoolId);
  range("longrun.delivery-budget", budgetMs, 0, 10 * 60_000, "from 0s to 10m");
  range("longrun.retry-backoff", backoffMs, 0, 5 * 60_000, "from 0s to 5m");
  range("longrun.progress-interval", pushEveryMs, 0, 60_000, "from 0s to 1m");
  range("longrun.max-checkpoint-bytes", maxCheckpoint, 1024, 1 << 20, "from 1024 to 1048576");
  range("longrun.max-result-bytes", maxResult, 1024, 1 << 20, "from 1024 to 1048576");
  if (repairEveryMs !== 0) {
    range("longrun.repair-interval", repairEveryMs, 60_000, 24 * 3_600_000, "0s (off) or from 1m to 24h");
  }
  range("longrun.repair-grace", repairGraceMs, 60_000, 24 * 3_600_000, "from 1m to 24h");
  if (poolId !== undefined && !POOL_ID_RE.test(poolId)) {
    add("longrun.dispatch-pool-id", "must match [0-9A-Za-z_-]{1,17}");
  }

  const env = boot.appEnv;
  const local = opts.localDelivery === true;
  if (local && env !== "local" && env !== "test") {
    add(
      MODULE_ID,
      `localDelivery delivers the runs' dispatch jobs in this process and is allowed only when APP_ENV is local or test (it is '${env}'); in every other environment the platform delivers them to the integration module's receivers (serveLongRuns)`,
    );
  }

  const metrics = {
    started: counter(boot, addMetric, "fw_longrun_started_total", "Long runs a delivery has reached.", "kind"),
    finished: counter(boot, addMetric, "fw_longrun_finished_total", "Long runs that ended, by state.", "kind", "state"),
    stepped: counter(boot, addMetric, "fw_longrun_steps_total", "Steps of long runs, by outcome.", "kind", "outcome"),
    repaired: counter(
      boot,
      addMetric,
      "fw_longrun_repaired_total",
      "Long runs the repair loop ended because nothing had ended them at their deadline. Above zero means dispatch jobs of the runs were lost.",
      "kind",
    ),
    stepTime: undefined as unknown as TimerFamily,
  };
  try {
    metrics.stepTime = boot.metrics.timer("fw_longrun_step_duration_seconds", "How long a step of a long run took.", ["kind"]);
  } catch (e: unknown) {
    addMetric(e instanceof Error ? e.message : String(e));
  }

  if (problems.length > 0) return err(startupError(problems));

  const inner: RunsInner = {
    db: opts.db!,
    clock: boot.clock,
    ids: boot.ids,
    logger: boot.logger,
    outbox: new OutboxWriter(boot.ids, boot.clock),
    events: new Events(boot.ids, boot.clock),
    pushes: opts.pushes,
    stores: opts.stores,
    signResults: opts.signedResults === true,
    local,
    base,
    readAll: mod.readAll,
    cancelAll: mod.cancelAll,
    budgetMs,
    backoffMs,
    pushEveryMs,
    maxCheckpoint,
    maxResult,
    poolId,
    repairGraceMs,
    metrics,
    kinds: new Map(),
    application: boot.appName,
    target: "",
    gate: undefined,
  };

  let driver: LocalDriver | undefined;
  if (local) {
    inner.target = LOCAL_TARGET;
    driver = new LocalDriver(inner);
    boot.logger.info(
      "long runs are delivered in this process by the local driver (longrun localDelivery): one job at a time, picked up at the next poll; in production the platform delivers them",
      { environment: env },
    );
    const d = driver;
    boot.background.loop(LOCAL_LOOP_NAME, { intervalMs: LOCAL_POLL_INTERVAL_MS }, async (tick) => {
      const polled = await d.poll(tick.signal);
      return polled.ok ? ok(undefined) : err(polled.error);
    });
  }
  if (repairEveryMs > 0) {
    boot.background.loop(
      REPAIR_LOOP_NAME,
      {
        intervalMs: repairEveryMs,
        initialDelayMs: Math.min(repairEveryMs, opts.repairFirstDelayMs ?? REPAIR_FIRST_DELAY_MS),
        jitterMs: Math.floor(repairEveryMs / 10),
        ...(opts.lockGate !== undefined ? { gate: opts.lockGate } : {}),
      },
      async (tick) => {
        const pass = await repairPass(inner, tick.signal);
        return pass.failures.length === 0 ? ok(undefined) : err(pass.failures.join("; "));
      },
    );
  }
  return ok(new Runs(inner, driver));
}

/** A run as the application's own code reads it (a step, a scheduled job, a use case). */
export interface Run {
  readonly id: string;
  readonly client: string;
  readonly kind: string;
  readonly state: RunState;
  /** The principal that started the run; undefined when none did. */
  readonly startedBy: string | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startedAt: number | undefined;
  readonly finishedAt: number | undefined;
  readonly deadlineAt: number;
  readonly cancelRequested: boolean;
  readonly steps: number;
  readonly stepFailures: number;
  readonly nextAttemptAt: number | undefined;
  readonly done: number;
  readonly total: number;
  readonly detail: unknown;
  readonly params: unknown;
  readonly result: unknown;
  readonly object: ResultObject | undefined;
  readonly errorCode: string | undefined;
  readonly errorMessage: string | undefined;
}

function parse(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function toRun(rec: RunRecord): Run {
  return {
    id: rec.id,
    client: rec.client,
    kind: rec.kind,
    state: rec.state,
    startedBy: rec.principal,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    startedAt: rec.startedAt,
    finishedAt: rec.finishedAt,
    deadlineAt: rec.deadlineAt,
    cancelRequested: rec.cancelAt !== undefined,
    steps: rec.steps,
    stepFailures: rec.stepFailures,
    nextAttemptAt: rec.nextAttemptAt,
    done: rec.done,
    total: rec.total,
    detail: parse(rec.detail),
    params: parse(rec.params),
    result: parse(rec.result),
    object:
      rec.objStore !== undefined && rec.objKey !== undefined
        ? {
            store: rec.objStore,
            key: rec.objKey,
            ...(rec.objType !== undefined ? { contentType: rec.objType } : {}),
            ...(rec.objName !== undefined ? { fileName: rec.objName } : {}),
            bytes: rec.objBytes ?? 0,
          }
        : undefined,
    errorCode: rec.errCode,
    errorMessage: rec.errMessage,
  };
}

/**
 * The built module: starts runs (`start`), runs their steps (`deliver`), reads and cancels them
 * (`view`, `list`, `cancel`, `read`, and the `routes()`).
 */
export class Runs implements DispatchConsumer {
  readonly module = MODULE_ID;
  readonly endpoint = ENDPOINT_NAME;
  readonly #r: RunsInner;
  readonly #driver: LocalDriver | undefined;
  readonly #routes: readonly Route[];

  /** @internal */
  constructor(inner: RunsInner, driver: LocalDriver | undefined) {
    this.#r = inner;
    this.#driver = driver;
    this.#routes = buildRoutes(inner);
  }

  /** @internal */
  get _inner(): RunsInner {
    return this.#r;
  }

  /** The HTTP routes to mount in `compileApp`: read, list and cancel, and the result route given object stores. */
  routes(): readonly Route[] {
    return this.#routes;
  }

  /** The object stores results are read from; undefined without them. */
  objectStores(): ObjectStores | undefined {
    return this.#r.stores;
  }

  /** The path of a run's read route: `{base}/long-runs/{id}`. */
  path(id: string): string {
    return runPath(this.#r, id);
  }

  /** The application's code: its name until `deliverTo` gives the code on the platform. */
  get application(): string {
    return this.#r.application;
  }

  /**
   * Registers the step function of a kind: the work. Call it once per kind in the build function.
   * A kind that breaks a rule of section 4, and a kind handled twice, are returned as a
   * `StartupError`.
   */
  handle<P, C, R>(kind: Kind<P, C, R>, step: StepFunction<P, C, R>): Result<void, StartupError> {
    const problem = (message: string): Result<void, StartupError> =>
      err(startupError([{ module: MODULE_ID, key: `kind ${kind.name}`, message }]));
    if (typeof step !== "function") return problem(`the kind '${kind.name}' was given no step function`);
    const ps = kindProblems(kind as unknown as Kind<unknown, unknown, unknown>);
    if (ps.length > 0) {
      return err(startupError(ps.map((message) => ({ module: MODULE_ID, key: `kind ${kind.name}`, message }))));
    }
    if (this.#r.kinds.has(kind.name)) return problem(`the kind '${kind.name}' is handled twice`);
    const limits: Limits = { maxCheckpoint: this.#r.maxCheckpoint, maxResult: this.#r.maxResult };
    this.#r.kinds.set(kind.name, erase(kind, step, limits));
    return ok(undefined);
  }

  /**
   * Prepares a run for `ctx`'s client, started by `ctx`'s principal. Call it in a use case's
   * `execute` and add the result to the plan with `started.addTo(plan)`. It writes nothing itself.
   */
  start<P, C, R>(ctx: Context, kind: Kind<P, C, R>, params: P): Result<Started, UseCaseError> {
    return startRun(this.#r, ctx, kind, params);
  }

  /**
   * Runs what one dispatch job asks for. An error
   * means the delivery could not be recorded (answer 503 and the platform delivers the job again);
   * a step that fails is recorded on the run and tried again by a follow-up job.
   */
  async deliver(
    ctx: Context,
    delivery: Delivery,
    signal?: AbortSignal,
  ): Promise<Result<Disposition, DeliverFailure>> {
    const res = await deliverGated(this.#r, ctx, delivery, signal);
    return res.ok ? ok(res.value.answer) : err(res.error);
  }

  jobPattern(application: string): string {
    return jobCodePattern(application);
  }

  /**
   * Handles the body of one dispatch job: `deliver` behind the checks of the payload. In production
   * the platform delivers the jobs to the integration module's receivers, which call it (`serveLongRuns`).
   */
  async consume(
    ctx: Context,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<Result<DispatchAnswer, { readonly message: string }>> {
    const job = parseDelivery(payload);
    if (!job.ok) return ok({ kind: "reject", reason: job.error });
    const out = await this.deliver(ctx, job.value, signal);
    if (!out.ok) return out;
    if (out.value.rejected !== undefined) return ok({ kind: "reject", reason: out.value.rejected });
    const delayMs = out.value.retryInMs ?? 0;
    return ok(delayMs > 0 ? { kind: "defer", delayMs } : { kind: "ack" });
  }

  /**
   * Tells the module where the platform delivers the runs' dispatch jobs: `application` is the
   * application's code on the platform, `targetUrl` the absolute address of the `long-runs`
   * endpoint. Refused when the module delivers the jobs itself.
   */
  deliverTo(application: string, targetUrl: string): Result<void, string> {
    if (this.#r.local) {
      return err(
        "the module was built with localDelivery and delivers the runs' dispatch jobs in this process; the platform cannot deliver them too",
      );
    }
    const checked = createDispatchJobCheck(application, targetUrl);
    if (!checked.ok) return checked;
    this.#r.application = application;
    this.#r.target = targetUrl;
    return ok(undefined);
  }

  /**
   * Puts `gate` in front of every delivery of the platform and of the local driver. The client
   * lifecycle calls it when it is built; a second gate replaces the first.
   */
  gateDeliveries(gate: DeliveryGate): void {
    this.#r.gate = gate;
  }

  /** Whether the module delivers the runs' dispatch jobs itself (APP_ENV local or test). */
  deliversLocally(): boolean {
    return this.#r.local;
  }

  /** One poll of the local driver now: delivers every job that is due; the number of deliveries. */
  async pollLocal(): Promise<Result<number, string>> {
    if (this.#driver === undefined) return err("the module was not built with localDelivery");
    return this.#driver.poll();
  }

  /** A run of `ctx`'s client as it is stored, for the application's own code; undefined when the client has none. */
  async read(ctx: Context, id: string): Promise<Result<Run | undefined, ServiceError>> {
    const res = await readRun(this.#r, ctx, id);
    if (!res.ok) return res;
    return ok(res.value === undefined ? undefined : toRun(res.value));
  }

  /** The run's view for `ctx`: its starter, or a holder of the read-all permission; 404 for anyone else. */
  view(ctx: Context, id: string): Promise<Result<RunView, ServiceError>> {
    return viewRun(this.#r, ctx, id);
  }

  /**
   * The `202 Accepted` answer of the request that has just started run `id`, with `Location` set:
   * for the application's own route, after it has run the use case.
   */
  accepted(ctx: Context, id: string): Promise<Result<Response, ServiceError>> {
    return acceptedRun(this.#r, ctx, id);
  }

  /** A page of the caller's own runs, newest first; every run of the client with `all` and the read-all permission. */
  list(ctx: Context, options: ListOptions = {}): Promise<Result<RunPage, ServiceError>> {
    return listRuns(this.#r, ctx, options);
  }

  /** Asks for a run to be stopped and answers the run as it now is; safe to repeat. */
  cancel(ctx: Context, id: string): Promise<Result<RunView, ServiceError>> {
    return cancelRun(this.#r, ctx, id);
  }

  /**
   * One pass of the repair loop now: ends the runs still active a grace past their deadline the way
   * the timer would. Returns how many it ended, and the failures of single runs.
   */
  repair(): Promise<{ readonly repaired: number; readonly failures: readonly string[] }> {
    return repairPass(this.#r);
  }
}

