/**
 * Module declaration, configuration settings, builder, and `Meters` service
 * (`docs/contracts/metering.md` section 8).
 */

import {
  ClientId,
  Setting,
  err,
  ok,
  startupError,
  type Boot,
  type Clock,
  type Context,
  type CounterFamily,
  type Declarations,
  type Ids,
  type Logger,
  type LoopGate,
  type Module,
  type Result,
  type SettingHandle,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import { withTransaction, type Db, type Tx } from "@seroni/db";
import type {
  Committed,
  DomainEvent,
  RunOptions,
  RunOutcome,
  UseCase,
  UseCaseError,
  UseCaseRunner,
} from "@seroni/usecase";
import {
  CheckCache,
  CheckOutcome,
  WhenUnavailable,
  answerOf,
  createAllowedAnswer,
  createUnavailableAnswer,
  type CheckAnswer,
} from "./check.ts";
import {
  databaseError,
  invalidCorrelationIdError,
  invalidWhenUnavailableError,
  platformClientError,
  platformUnavailableError,
  undeclaredMeterError,
  type MeteringError,
  type PlatformCheckError,
} from "./errors.ts";
import {
  Meter,
  meterDefinitions,
  type MeterDefinition,
  type MeterSyncPayload,
} from "./meter.ts";
import type { CheckQuestion, CheckReply, MeteringPlatform } from "./platform.ts";
import {
  MAX_CORRELATION_LENGTH,
  MeteringDriver,
  createUsageStep,
  validateQuantity,
  validateReference,
  type RecordOptions,
  type UsageStep,
} from "./record.ts";
import {
  LOG_LOOP_NAME,
  LOG_POLL_INTERVAL_MS,
  REFUSALS_LOOP_NAME,
  runLogPass,
  runRefusalsPass,
} from "./refusals.ts";

/** Module identifier and configuration component name (`"metering"`). */
export const MODULE_ID = "metering" as const;

const NS_PER_MS = 1_000_000n;
const NS_PER_SEC = 1_000_000_000n;

/** Default `metering.check.cache-ttl` (`10s` in ms). */
export const DEFAULT_CACHE_TTL_MS = 10_000;
/** Maximum allowed `metering.check.cache-ttl` (`5m` in ms). */
export const MAX_CACHE_TTL_MS = 5 * 60 * 1000;
/** Default `metering.check.timeout` (`500ms` in ms). */
export const DEFAULT_CHECK_TIMEOUT_MS = 500;
/** Minimum allowed `metering.check.timeout` (`50ms` in ms). */
export const MIN_CHECK_TIMEOUT_MS = 50;
/** Maximum allowed `metering.check.timeout` (`5s` in ms). */
export const MAX_CHECK_TIMEOUT_MS = 5 * 1000;
/** Default `metering.refusals.interval` (`1m` in ms). */
export const DEFAULT_REFUSALS_INTERVAL_MS = 60 * 1000;
/** Minimum non-zero `metering.refusals.interval` (`10s` in ms). */
export const MIN_REFUSALS_INTERVAL_MS = 10 * 1000;
/** Maximum allowed `metering.refusals.interval` (`1h` in ms). */
export const MAX_REFUSALS_INTERVAL_MS = 60 * 60 * 1000;

const MAX_CACHE_TTL_NS = BigInt(MAX_CACHE_TTL_MS) * NS_PER_MS;
const MIN_CHECK_TIMEOUT_NS = BigInt(MIN_CHECK_TIMEOUT_MS) * NS_PER_MS;
const MAX_CHECK_TIMEOUT_NS = BigInt(MAX_CHECK_TIMEOUT_MS) * NS_PER_MS;
const MIN_REFUSALS_INTERVAL_NS = BigInt(MIN_REFUSALS_INTERVAL_MS) * NS_PER_MS;
const MAX_REFUSALS_INTERVAL_NS = BigInt(MAX_REFUSALS_INTERVAL_MS) * NS_PER_MS;

/** Configuration settings declared by {@link meteringModule} under component `metering`. */
export const MeteringSettings = {
  /** Metering driver: `platform` (default) or `log` (`local`/`test` only). */
  DRIVER: Setting.enum(
    "metering.driver",
    [MeteringDriver.PLATFORM, MeteringDriver.LOG] as const,
    "Where usage goes: platform (USAGE rows in outbox_messages and platform quota checks) or log (local and test only: logged after commit and every check allowed).",
  ).default(MeteringDriver.PLATFORM),

  /** In-process quota check cache TTL per `(client, meter)` (`0s` to `5m`, default `10s`). */
  CHECK_CACHE_TTL: Setting.duration(
    "metering.check.cache-ttl",
    "How long a quota check's answer is cached per client and meter (0s to 5m; 0s disables caching).",
  ).default(10n * NS_PER_SEC),

  /** Maximum wait for a platform quota check (`50ms` to `5s`, default `500ms`). */
  CHECK_TIMEOUT: Setting.duration(
    "metering.check.timeout",
    "Longest wait for the platform's answer to a quota check (50ms to 5s); a check that takes longer is unavailable.",
  ).default(500n * NS_PER_MS),

  /**
   * How often the `platform` driver scans `outbox_messages` for refused `USAGE` rows
   * (`0s` disables, or `10s` to `1h`; default `1m`).
   */
  REFUSALS_INTERVAL: Setting.duration(
    "metering.refusals.interval",
    "How often the platform driver scans outbox_messages for refused USAGE rows (0s disables, or 10s to 1h).",
  ).default(60n * NS_PER_SEC),
} as const;

/** Handle returned by `app.module(meteringModule(meters))`. */
export interface MeteringDeclared {
  readonly meters: readonly Meter[];
  readonly driver: SettingHandle<MeteringDriver, "present">;
  readonly cacheTtl: SettingHandle<bigint, "present">;
  readonly timeout: SettingHandle<bigint, "present">;
  readonly refusalsInterval: SettingHandle<bigint, "present">;
  /** Returns the declared meter definitions in declaration order. */
  definitions(): readonly MeterDefinition[];
  /** Returns the platform sync payload (category `METERS`) for the declared meters. */
  meterDefinitions(): MeterSyncPayload;
}

/**
 * Declares the application's meters and the `metering.*` settings on `App.declare(...)`.
 * Every meter recorded or checked at runtime must be passed here.
 */
export function meteringModule(meters: readonly Meter[]): Module<MeteringDeclared> {
  const cloned = [...meters];
  return {
    id: MODULE_ID,
    declare(d: Declarations): MeteringDeclared {
      const driver = d.setting(MeteringSettings.DRIVER);
      const cacheTtl = d.setting(MeteringSettings.CHECK_CACHE_TTL);
      const timeout = d.setting(MeteringSettings.CHECK_TIMEOUT);
      const refusalsInterval = d.setting(MeteringSettings.REFUSALS_INTERVAL);
      return {
        meters: cloned,
        driver,
        cacheTtl,
        timeout,
        refusalsInterval,
        definitions: () => cloned.map((m) => m.definition()),
        meterDefinitions: () => meterDefinitions(cloned),
      };
    },
  };
}

/** Options for {@link buildMeters}. */
export interface BuildMetersOptions {
  readonly boot: Boot;
  readonly declared: MeteringDeclared;
  /** Platform adapter (required and enabled when `metering.driver=platform`). */
  readonly platform?: MeteringPlatform;
  /**
   * PostgreSQL database whose `outbox_messages` table the `metering-refusals` loop scans
   * (required under `metering.driver=platform` unless `metering.refusals.interval=0s`;
   * optional under `metering.driver=log`, where providing it enables the `metering-log` loop).
   */
  readonly db?: Db;
  /** Optional `LoopGate` gating `metering-refusals` across replicas (`fw-metering-refusals`). */
  readonly lockGate?: LoopGate;
}

/** One item passed to `Meters.recordBatch`. */
export interface BatchRecordEntry {
  readonly meter: Meter;
  readonly quantity: number;
  readonly options?: RecordOptions;
}

interface MetersInternalConfig {
  readonly driver: MeteringDriver;
  readonly meters: ReadonlyMap<string, Meter>;
  readonly orderedMeters: readonly Meter[];
  readonly platform: MeteringPlatform | undefined;
  readonly hasLogLoop: boolean;
  readonly ids: Ids;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly cacheTtlMs: number;
  readonly timeoutMs: number;
  readonly recorded: CounterFamily;
  readonly checks: CounterFamily;
  readonly refused: CounterFamily;
}

/**
 * Built usage metering service: `record`, `recordInTx`, `recordCommitted`, `recordBatch`,
 * `runUseCase`, `runUseCaseDecision`, `check`, and outbox maintenance passes.
 */
export class Meters {
  readonly #driver: MeteringDriver;
  readonly #meters: ReadonlyMap<string, Meter>;
  readonly #orderedMeters: readonly Meter[];
  readonly #platform: MeteringPlatform | undefined;
  readonly #hasLogLoop: boolean;
  readonly #ids: Ids;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #cacheTtlMs: number;
  readonly #timeoutMs: number;
  readonly #recorded: CounterFamily;
  readonly #checks: CounterFamily;
  readonly #refused: CounterFamily;
  readonly #cache = new CheckCache();

  constructor(cfg: MetersInternalConfig) {
    this.#driver = cfg.driver;
    this.#meters = cfg.meters;
    this.#orderedMeters = cfg.orderedMeters;
    this.#platform = cfg.platform;
    this.#hasLogLoop = cfg.hasLogLoop;
    this.#ids = cfg.ids;
    this.#clock = cfg.clock;
    this.#logger = cfg.logger;
    this.#cacheTtlMs = cfg.cacheTtlMs;
    this.#timeoutMs = cfg.timeoutMs;
    this.#recorded = cfg.recorded;
    this.#checks = cfg.checks;
    this.#refused = cfg.refused;
  }

  /** Active metering driver (`"platform"` or `"log"`). */
  get driver(): MeteringDriver {
    return this.#driver;
  }

  /** Declared meter definitions in declaration order. */
  definitions(): readonly MeterDefinition[] {
    return this.#orderedMeters.map((m) => m.definition());
  }

  /** Platform sync payload (category `METERS`) for the declared meters. */
  meterDefinitions(): MeterSyncPayload {
    return meterDefinitions(this.#orderedMeters);
  }

  /** Clears the in-process quota check cache. */
  clearCache(): void {
    this.#cache.clear();
  }

  #validateContextAndMeter(
    ctx: Context,
    meter: Meter,
    quantity: number,
  ): Result<Meter, MeteringError> {
    if (ctx.client.trim().length === 0) {
      return err(platformClientError("metering: usage requires a non-blank client id"));
    }
    if (ClientId.isPlatform(ctx.client)) {
      return err(platformClientError());
    }
    const declared = this.#meters.get(meter.code);
    if (declared === undefined || !declared.equals(meter)) {
      return err(undeclaredMeterError(meter.code));
    }
    const qtyRes = validateQuantity(declared.code, quantity);
    if (!qtyRes.ok) return qtyRes;
    return ok(declared);
  }

  /**
   * Builds a {@link UsageStep} recording `quantity` on `meter` for `ctx.client`
   * (`docs/contracts/metering.md` section 3).
   *
   * - Under `platform` driver: writes one `USAGE` row to `outbox_messages` (status `0`,
   *   `message_group = null`) and increments `fw_usage_recorded_total{meter}` on `afterCommit()`.
   * - Under `log` driver:
   *   - When built with `db`: writes one `USAGE` row to `outbox_messages` (consumed by
   *     `metering-log` loop which marks status `1` and logs INFO), and increments
   *     `fw_usage_recorded_total{meter}` on `afterCommit()`.
   *   - When built without `db`: logs one `INFO` line and increments
   *     `fw_usage_recorded_total{meter}` on `afterCommit()`.
   *
   * Attach to a `@seroni/usecase` plan via `andRecordUsage(plan, step)`, or write directly in a
   * transaction with `step.write(tx)` followed by `step.afterCommit()` after commit.
   */
  record(
    ctx: Context,
    meter: Meter,
    quantity: number,
    options?: RecordOptions,
  ): Result<UsageStep, MeteringError> {
    const declaredRes = this.#validateContextAndMeter(ctx, meter, quantity);
    if (!declaredRes.ok) return declaredRes;
    const declared = declaredRes.value;

    const refRes = validateReference(options?.reference);
    if (!refRes.ok) return refRes;

    const corr = ctx.correlation;
    if (corr.trim().length === 0 || corr.length > MAX_CORRELATION_LENGTH) {
      return err(invalidCorrelationIdError(corr.trim().length === 0 ? 0 : corr.length, MAX_CORRELATION_LENGTH));
    }

    const id = this.#ids.generate();
    const occurredAt = this.#clock.now();
    const meterCode = declared.code;
    const clientCode = ctx.client;
    const recorded = this.#recorded;
    const logger = this.#logger;
    const writeToOutbox = this.#driver === MeteringDriver.PLATFORM || this.#hasLogLoop;
    const logInAfterCommit = this.#driver === MeteringDriver.LOG && !this.#hasLogLoop;

    const step = createUsageStep({
      id,
      meter: meterCode,
      quantity,
      occurredAt,
      ctx,
      ...(refRes.value !== undefined ? { reference: refRes.value } : {}),
      ...(options?.headers !== undefined ? { headers: options.headers } : {}),
      driver: this.#driver,
      writeToOutbox,
      onCommit: () => {
        recorded.labels(meterCode).inc();
        if (logInAfterCommit) {
          logger.info("usage recorded (log driver)", {
            module: "metering",
            meter: meterCode,
            quantity,
            client: clientCode,
            id,
          });
        }
      },
    });

    return ok(step);
  }

  /**
   * Validates and writes one `USAGE` row inside an existing transaction `tx`.
   * The caller must invoke `step.afterCommit()` only after `tx` has committed.
   */
  async recordInTx(
    tx: Tx,
    ctx: Context,
    meter: Meter,
    quantity: number,
    options?: RecordOptions,
  ): Promise<Result<UsageStep, MeteringError>> {
    const stepRes = this.record(ctx, meter, quantity, options);
    if (!stepRes.ok) return stepRes;
    const writeRes = await stepRes.value.write(tx);
    if (!writeRes.ok) {
      return err(databaseError(writeRes.error.message, writeRes.error));
    }
    return ok(stepRes.value);
  }

  /**
   * Validates, writes, and commits one usage record in its own `READ COMMITTED` transaction,
   * counting `fw_usage_recorded_total{meter}` only after the transaction commits.
   */
  async recordCommitted(
    db: Db,
    ctx: Context,
    meter: Meter,
    quantity: number,
    options?: RecordOptions,
  ): Promise<Result<UsageStep, MeteringError>> {
    const stepRes = this.record(ctx, meter, quantity, options);
    if (!stepRes.ok) return stepRes;
    const step = stepRes.value;

    const txRes = await withTransaction<void, MeteringError>(
      db,
      async (tx) => {
        const w = await step.write(tx);
        if (!w.ok) return err(databaseError(w.error.message, w.error));
        return ok(undefined);
      },
      (dbErr) => databaseError(dbErr.message, dbErr),
    );
    if (!txRes.ok) return txRes;

    step.afterCommit();
    return ok(step);
  }

  /**
   * Validates ALL entries upfront, then writes every `USAGE` row atomically in one
   * `READ COMMITTED` transaction and counts `fw_usage_recorded_total{meter}` only after commit.
   * If any entry is invalid or the transaction fails, zero rows are written and zero metrics are
   * incremented.
   */
  async recordBatch(
    db: Db,
    ctx: Context,
    entries: readonly BatchRecordEntry[],
  ): Promise<Result<readonly UsageStep[], MeteringError>> {
    const steps: UsageStep[] = [];
    for (const entry of entries) {
      const stepRes = this.record(ctx, entry.meter, entry.quantity, entry.options);
      if (!stepRes.ok) return stepRes;
      steps.push(stepRes.value);
    }
    if (steps.length === 0) {
      return ok([]);
    }

    const txRes = await withTransaction<void, MeteringError>(
      db,
      async (tx) => {
        for (const step of steps) {
          const w = await step.write(tx);
          if (!w.ok) return err(databaseError(w.error.message, w.error));
        }
        return ok(undefined);
      },
      (dbErr) => databaseError(dbErr.message, dbErr),
    );
    if (!txRes.ok) return txRes;

    for (const step of steps) {
      step.afterCommit();
    }
    return ok(steps);
  }

  /**
   * Asks whether `ctx.client` may consume `quantity` of `meter` right now
   * (`docs/contracts/metering.md` section 5).
   *
   * The check is advisory, cached per `(client, meter)` for `metering.check.cache-ttl` (capped
   * at the exceeded window's end), and bounded by `metering.check.timeout`. `whenUnavailable` is
   * required on every call with no default.
   *
   * Under the `log` driver, every valid check returns `allowed` without contacting the platform.
   */
  async check(
    ctx: Context,
    meter: Meter,
    quantity: number,
    whenUnavailable: WhenUnavailable,
    signal?: AbortSignal,
  ): Promise<Result<CheckAnswer, MeteringError>> {
    const declaredRes = this.#validateContextAndMeter(ctx, meter, quantity);
    if (!declaredRes.ok) return declaredRes;
    const meterCode = declaredRes.value.code;

    if (
      whenUnavailable !== WhenUnavailable.ALLOW &&
      whenUnavailable !== WhenUnavailable.REFUSE
    ) {
      return err(invalidWhenUnavailableError());
    }

    if (this.#driver === MeteringDriver.LOG) {
      this.#checks.labels(meterCode, CheckOutcome.ALLOWED).inc();
      return ok(createAllowedAnswer(undefined, false, false));
    }

    const client = ctx.client;
    const now = this.#clock.now();
    const cached = this.#cache.lookup(client, meterCode, quantity, this.#cacheTtlMs, now);
    if (cached !== undefined) {
      this.#recordCheckOutcome(meterCode, client, cached);
      return ok(cached);
    }

    if (this.#platform === undefined) {
      return ok(
        this.#handleUnavailable(
          meterCode,
          client,
          whenUnavailable,
          platformUnavailableError("no metering platform configured"),
        ),
      );
    }

    const question: CheckQuestion = {
      meter: meterCode,
      quantity,
      clientCode: client,
    };

    const controller = new AbortController();
    const onParentAbort = (): void => {
      controller.abort();
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        return ok(
          this.#handleUnavailable(
            meterCode,
            client,
            whenUnavailable,
            platformUnavailableError("quota check cancelled"),
          ),
        );
      }
      signal.addEventListener("abort", onParentAbort, { once: true });
    }

    const timeoutMs = this.#timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let replyRes: Result<CheckReply, PlatformCheckError>;
    try {
      const timeoutPromise = new Promise<Result<CheckReply, PlatformCheckError>>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(err(platformUnavailableError(`quota check timed out after ${timeoutMs}ms`)));
        }, Math.max(1, timeoutMs));
      });
      replyRes = await Promise.race([
        this.#platform
          .check(question, timeoutMs, controller.signal)
          .catch((thrown: unknown): Result<CheckReply, PlatformCheckError> => {
            const msg = thrown instanceof Error ? thrown.message : String(thrown);
            return err(platformUnavailableError(msg));
          }),
        timeoutPromise,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    }

    if (!replyRes.ok) {
      return ok(this.#handleUnavailable(meterCode, client, whenUnavailable, replyRes.error));
    }

    const reply = replyRes.value;
    const afterNow = this.#clock.now();
    this.#cache.store(client, meterCode, quantity, reply, this.#cacheTtlMs, afterNow);
    const answer = answerOf(meterCode, reply, afterNow, false);
    this.#recordCheckOutcome(meterCode, client, answer);
    return ok(answer);
  }

  #handleUnavailable(
    meter: string,
    client: string,
    when: WhenUnavailable,
    error: PlatformCheckError,
  ): CheckAnswer {
    this.#checks.labels(meter, CheckOutcome.UNAVAILABLE).inc();
    const allowed = when === WhenUnavailable.ALLOW;
    if (error.kind === "refused") {
      this.#logger.error("usage check refused by the platform; treated as unavailable", {
        module: "metering",
        meter,
        client,
        allowed,
        status: error.status,
        code: error.code,
      });
    } else {
      this.#logger.warn("usage check unavailable: the platform could not be asked", {
        module: "metering",
        meter,
        client,
        allowed,
        reason: error.reason,
      });
    }
    if (when === WhenUnavailable.ALLOW) {
      return createAllowedAnswer(undefined, true, false);
    }
    return createUnavailableAnswer(meter);
  }

  #recordCheckOutcome(meter: string, client: string, answer: CheckAnswer): void {
    if (answer.kind === "allowed") {
      const outcome = answer.cached ? CheckOutcome.ALLOWED_CACHED : CheckOutcome.ALLOWED;
      this.#checks.labels(meter, outcome).inc();
    } else if (answer.kind === "exceeded") {
      const outcome = answer.cached ? CheckOutcome.EXCEEDED_CACHED : CheckOutcome.EXCEEDED;
      this.#checks.labels(meter, outcome).inc();
      this.#logger.info("usage check: quota exceeded", {
        module: "metering",
        meter,
        window: answer.window,
        client,
        cached: answer.cached,
      });
    } else {
      this.#checks.labels(meter, CheckOutcome.UNAVAILABLE).inc();
    }
  }

  /**
   * Runs one pass of the `metering-refusals` loop against `db`: marks up to `REFUSALS_PER_PASS`
   * uncounted refused `USAGE` rows in `outbox_messages` by setting `fw-usage-refusal-counted` in
   * `headers`, increments `fw_usage_refused_total{meter,code}`, logs one `ERROR` line per row,
   * and returns the number of rows counted.
   */
  async runRefusalsPass(db: Db): Promise<Result<number, MeteringError>> {
    return runRefusalsPass(db, this.#clock.now(), this.#meters, this.#refused, this.#logger);
  }

  /**
   * Runs one pass of the `metering-log` loop against `db`: marks up to `LOG_BATCH_SIZE` pending
   * `USAGE` rows handled (`status = 1`), logs one `INFO` line per row, and returns the count.
   */
  async runLogPass(db: Db): Promise<Result<number, MeteringError>> {
    return runLogPass(db, this.#clock.now(), this.#logger);
  }
}

/**
 * Validates all settings, drivers, meters, and metrics, collecting every start-up problem into
 * one {@link StartupError}, registers any required background loops (`metering-refusals` or
 * `metering-log`), and returns the built {@link Meters} service.
 */
export function buildMeters(opts: BuildMetersOptions): Result<Meters, StartupError> {
  const { boot, declared } = opts;
  const driver = boot.read(declared.driver);
  const cacheTtlNs = boot.read(declared.cacheTtl);
  const timeoutNs = boot.read(declared.timeout);
  const refusalsIntervalNs = boot.read(declared.refusalsInterval);

  const problems: StartupProblem[] = [];
  const add = (key: string, message: string): void => {
    problems.push({ module: MODULE_ID, key, message });
  };

  if (cacheTtlNs < 0n || cacheTtlNs > MAX_CACHE_TTL_NS) {
    add(declared.cacheTtl.key, "must be from 0s to 5m");
  }
  if (timeoutNs < MIN_CHECK_TIMEOUT_NS || timeoutNs > MAX_CHECK_TIMEOUT_NS) {
    add(declared.timeout.key, "must be from 50ms to 5s");
  }
  if (
    refusalsIntervalNs !== 0n &&
    (refusalsIntervalNs < MIN_REFUSALS_INTERVAL_NS ||
      refusalsIntervalNs > MAX_REFUSALS_INTERVAL_NS)
  ) {
    add(declared.refusalsInterval.key, "must be 0s (off) or from 10s to 1h");
  }

  let appCode = boot.appName;
  const driverKey = declared.driver.key;
  if (driver === MeteringDriver.LOG) {
    const env = boot.appEnv;
    if (env !== "local" && env !== "test") {
      add(
        driverKey,
        `the log driver is allowed only when APP_ENV is local or test (it is '${env}'); elsewhere usage goes to the platform`,
      );
    }
  } else {
    if (opts.platform !== undefined && opts.platform.enabled()) {
      appCode = opts.platform.application();
    } else {
      add(
        driverKey,
        "the platform driver needs an enabled FlowCatalyst platform (platform option), or set metering.driver to log (APP_ENV local or test only)",
      );
    }
    if (refusalsIntervalNs > 0n && opts.db === undefined) {
      add(
        declared.refusalsInterval.key,
        "the platform driver reads the USAGE rows the platform refused from the outbox: build with db option, or set metering.refusals.interval to 0s",
      );
    }
  }

  const metersMap = new Map<string, Meter>();
  const orderedMeters: Meter[] = [];
  for (const meter of declared.meters) {
    const key = meter.code.length === 0 ? MODULE_ID : `meter ${meter.code}`;
    for (const msg of meter.problems(appCode)) {
      add(key, msg);
    }
    if (meter.code.length > 0) {
      if (metersMap.has(meter.code)) {
        add(key, `two meters have the code '${meter.code}'`);
      } else {
        metersMap.set(meter.code, meter);
        orderedMeters.push(meter);
      }
    }
  }

  let recorded: CounterFamily | undefined;
  let checks: CounterFamily | undefined;
  let refused: CounterFamily | undefined;

  try {
    recorded = boot.metrics.counter(
      "fw_usage_recorded_total",
      "USAGE rows written to the outbox, by meter, counted once the use case has committed.",
      "meter",
    );
  } catch (e: unknown) {
    add(MODULE_ID, e instanceof Error ? e.message : String(e));
  }

  try {
    checks = boot.metrics.counter(
      "fw_usage_checks_total",
      "Quota checks by meter and outcome: allowed, exceeded, unavailable, allowed_cached, exceeded_cached.",
      "meter",
      "outcome",
    );
  } catch (e: unknown) {
    add(MODULE_ID, e instanceof Error ? e.message : String(e));
  }

  try {
    refused = boot.metrics.counter(
      "fw_usage_refused_total",
      "USAGE rows the platform refused (a bug in the application: the row is kept and not retried), by meter and the platform's code; each row once.",
      "meter",
      "code",
    );
  } catch (e: unknown) {
    add(MODULE_ID, e instanceof Error ? e.message : String(e));
  }

  if (problems.length > 0) {
    return err(startupError(problems));
  }

  if (recorded === undefined || checks === undefined || refused === undefined) {
    return err(
      startupError([{ module: MODULE_ID, key: MODULE_ID, message: "failed to register metering metrics" }]),
    );
  }

  const serveRefusals = driver === MeteringDriver.PLATFORM && refusalsIntervalNs > 0n;
  const hasLogLoop = driver === MeteringDriver.LOG && opts.db !== undefined;

  const meters = new Meters({
    driver,
    meters: metersMap,
    orderedMeters,
    platform: opts.platform,
    hasLogLoop,
    ids: boot.ids,
    clock: boot.clock,
    logger: boot.logger,
    cacheTtlMs: Number(cacheTtlNs / NS_PER_MS),
    timeoutMs: Number(timeoutNs / NS_PER_MS),
    recorded,
    checks,
    refused,
  });

  if (serveRefusals && opts.db !== undefined) {
    const db = opts.db;
    const intervalMs = Number(refusalsIntervalNs / NS_PER_MS);
    boot.background.loop(
      REFUSALS_LOOP_NAME,
      {
        intervalMs,
        initialDelayMs: intervalMs,
        jitterMs: Math.floor(intervalMs / 10),
        ...(opts.lockGate !== undefined ? { gate: opts.lockGate } : {}),
      },
      async () => {
        const res = await meters.runRefusalsPass(db);
        if (!res.ok) return err(res.error);
        return ok(undefined);
      },
    );
  }

  if (driver === MeteringDriver.LOG) {
    boot.logger.info(
      "metering: the log driver logs each recorded usage after commit and allows every check; in production usage goes to the platform",
      { module: "metering", environment: boot.appEnv },
    );
    if (opts.db !== undefined) {
      const db = opts.db;
      boot.background.loop(
        LOG_LOOP_NAME,
        { intervalMs: LOG_POLL_INTERVAL_MS },
        async () => {
          const res = await meters.runLogPass(db);
          if (!res.ok) return err(res.error);
          return ok(undefined);
        },
      );
    }
  }

  return ok(meters);
}
