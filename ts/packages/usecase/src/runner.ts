import {
  Ids,
  NoopMetrics,
  err,
  noopLogger,
  ok,
  startChildSpan,
  systemClock,
  withActiveSpan,
  type ActiveSpan,
  type Clock,
  type Context,
  type CounterFamily,
  type Logger,
  type Metrics,
  type PreciseInstant,
  type Result,
  type TimerFamily,
  type UseCaseName,
} from "@seroni/core";
import { openTx, type Db, type DbError, type Tx } from "@seroni/db";
import { OutboxWriter, type OutboxSink } from "./outbox.ts";
import {
  _extractAuditData,
  _isAuthorized,
  _isGrant,
  _sealAuthorized,
  _sealCommitted,
  _sealUnchanged,
  _sealValid,
  _withCause,
  authorizationError,
  conflictError,
  internalUseCaseError,
  type AuditRow,
  type AuditSpec,
  type Authorized,
  type Committed,
  type ConflictPolicy,
  type DomainEvent,
  type ExecutionDecision,
  type Grant,
  type ModuleStep,
  type Plan,
  type RunOutcome,
  type UseCaseError,
  type Valid,
  type WriteStep,
} from "./types.ts";

export interface UseCase<C, E extends DomainEvent, L = undefined> {
  readonly name: UseCaseName;
  validate?(ctx: Context, cmd: C): Result<void, UseCaseError>;
  authorize(ctx: Context, cmd: Valid<C>): Promise<Result<Grant, UseCaseError>> | Result<Grant, UseCaseError>;
  load?(
    ctx: Context,
    cmd: Authorized<C>,
    db: Db | Tx,
  ): Promise<Result<L | undefined, UseCaseError | DbError>>;
  /** Required beside `load`: the error of a missing record, conventionally `NOT_FOUND` with a code of its own. */
  whenMissing?(ctx: Context, cmd: Authorized<C>): UseCaseError;
  authorizeLoaded?(
    ctx: Context,
    cmd: Authorized<C>,
    loaded: L,
  ): Promise<Result<Grant, UseCaseError>> | Result<Grant, UseCaseError>;
  execute(
    ctx: Context,
    cmd: Authorized<C>,
    db: Db | Tx,
    loaded: L,
  ): Promise<Result<ExecutionDecision<E>, UseCaseError | DbError>>;
  /**
   * Required explicit audit specification (`auditCommand<C>({ ... })` or `auditNone()`).
   * Prevents silently drifting from command fields or accidentally omitting audit classification.
   */
  readonly auditData: AuditSpec<C>;
}

/** The INTERNAL step codes (write-path contract section 4; `SAVEPOINT` is the release of a joined run's savepoint). */
type StepCode =
  | "VALIDATE"
  | "AUTHORIZE"
  | "LOAD"
  | "EXECUTE"
  | "BEGIN"
  | "PERSIST"
  | "PUSH"
  | "OUTBOX"
  | "AUDIT"
  | "COMMIT"
  | "SAVEPOINT";

const STAGE_CODES = { persist: "PERSIST", outbox: "OUTBOX", push: "PUSH" } as const satisfies Record<string, StepCode>;

function isUseCaseError(e: unknown): e is UseCaseError {
  return typeof e === "object" && e !== null && "httpStatus" in e && "code" in e && "details" in e;
}

const DB_ERROR_KINDS: ReadonlySet<unknown> = new Set([
  "unique-violation",
  "serialization",
  "deadlock",
  "connection",
  "other",
] satisfies DbError["kind"][]);

function isDbError(e: unknown): e is DbError {
  return typeof e === "object" && e !== null && "message" in e && "kind" in e && DB_ERROR_KINDS.has(e.kind);
}

/**
 * Marks the error of an attempt that met a conflict (a stale aggregate, 40001, 40P01), which the
 * conflict policy may run again. A `STALE_AGGREGATE` a use case made itself has no mark and is never
 * retried. Not enumerable, so a copy loses it.
 */
const CONFLICT_SYM: unique symbol = Symbol("seroni.AttemptConflict");

function staleAggregate(): UseCaseError {
  return conflictError("STALE_AGGREGATE", "The record was changed by someone else; reload it and try again.");
}

function attemptConflict(): UseCaseError {
  return Object.defineProperty(staleAggregate(), CONFLICT_SYM, { value: true, enumerable: false });
}

function causeText(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "object" && cause !== null && "message" in cause) return String(cause.message);
  return String(cause);
}

function causeType(cause: unknown): string {
  if (cause instanceof Error) return cause.constructor.name || cause.name;
  if (isUseCaseError(cause)) return "UseCaseError";
  return isDbError(cause) ? "DbError" : typeof cause;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function instantToPrecise(ms: number): PreciseInstant {
  const m = Math.trunc(ms);
  const secs = Math.floor(m / 1000);
  const remMs = m - secs * 1000;
  return { epochSeconds: BigInt(secs), nanos: remMs * 1_000_000 };
}

function deriveEntityTypeFromEvent(event: DomainEvent): string {
  const parts = event.type.split(":");
  return parts[2] ?? "Entity";
}

/**
 * Records how a run ended. Only an INTERNAL failure is an error on the span: a validation failure, a
 * refusal, a business rule, NotFound, a conflict and NoChange are outcomes (tracing contract section
 * 6.3). The message is fixed; the error's own text never reaches the span.
 */
function endRunSpan<E extends DomainEvent>(span: ActiveSpan, res: Result<RunOutcome<E>, UseCaseError>): void {
  if (res.ok) {
    span.setAttributes({ "fw.usecase.outcome": res.value.kind === "no-change" ? "no_change" : "committed" });
  } else {
    span.setAttributes({
      "fw.usecase.outcome": res.error.kind.toLowerCase(),
      "fw.usecase.code": res.error.code,
    });
    if (res.error.kind === "INTERNAL") span.markFailed("the run failed", "UseCaseError");
  }
  span.end();
}

export interface UseCaseRunnerOptions {
  readonly db: Db;
  readonly sink?: OutboxSink;
  readonly clock?: Clock;
  readonly ids?: Ids;
  readonly metrics?: Metrics;
  readonly logger?: Logger;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>;
}

export interface RunOptions {
  /** Conflict policy for this run; defaults to `failOnConflict()`. Owned by the runner, not the use case. */
  readonly conflict?: ConflictPolicy;
  readonly signal?: AbortSignal;
  /** Optional observer for conformance testing of retries/waits. */
  readonly onAttempt?: (attempt: number) => void;
  readonly onWait?: (ms: number) => void;
}

/**
 * Executes Seroni use cases inside the full contract envelope:
 * validate -> authorize -> [load -> authorizeLoaded] -> execute -> single READ COMMITTED tx
 * (writes and pushes in plan order -> outbox events -> dispatch jobs -> audit row -> commit)
 * with ConflictPolicy (fail or retry with 0.5x..1.5x jitter) and savepoint-based `runJoined`.
 */
export class UseCaseRunner {
  readonly #db: Db;
  readonly #sink: OutboxSink;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #runsTotal: CounterFamily;
  readonly #durationSeconds: TimerFamily;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<boolean>;
  #savepointCounter = 0;

  constructor(opts: UseCaseRunnerOptions) {
    this.#db = opts.db;
    this.#clock = opts.clock ?? systemClock();
    const ids = opts.ids ?? new Ids(this.#clock);
    this.#sink = opts.sink ?? new OutboxWriter(ids, this.#clock);
    this.#logger = opts.logger ?? noopLogger();
    const metrics = opts.metrics ?? new NoopMetrics();
    this.#runsTotal = metrics.counter(
      "fw_usecase_runs_total",
      "Use case runs by use case and outcome: committed, or the failure's kind.",
      "usecase",
      "outcome",
    );
    this.#durationSeconds = metrics.timer(
      "fw_usecase_duration_seconds",
      "Use case run duration, all attempts included.",
      ["usecase"],
    );
    this.#sleep = opts.sleep ?? defaultSleep;
  }

  /**
   * Runs a use case. A use case that answered `noChange` succeeds too, with `changed` false and no
   * event (`committedEvent` is `undefined`).
   */
  async run<C, E extends DomainEvent, L = undefined>(
    uc: UseCase<C, E, L>,
    ctx: Context,
    cmd: C,
    runOpts?: RunOptions,
  ): Promise<Result<Committed<E>, UseCaseError>> {
    const res = await this.runDecision(uc, ctx, cmd, runOpts);
    if (!res.ok) return res;
    return ok(res.value.kind === "no-change" ? _sealUnchanged(res.value.reason) : res.value.committed);
  }

  /** Runs a use case that may return `Plan<E>` or `NoChange`. */
  async runDecision<C, E extends DomainEvent, L = undefined>(
    uc: UseCase<C, E, L>,
    ctx: Context,
    cmd: C,
    runOpts?: RunOptions,
  ): Promise<Result<RunOutcome<E>, UseCaseError>> {
    return this.#executeWithPolicy(uc, ctx, cmd, undefined, runOpts);
  }

  /**
   * Runs a use case joined onto an existing caller transaction `tx`, isolated by a PostgreSQL `SAVEPOINT`
   * so any failure rolls back only the joined use case and keeps the caller's transaction usable.
   */
  async runJoined<C, E extends DomainEvent, L = undefined>(
    uc: UseCase<C, E, L>,
    ctx: Context,
    cmd: C,
    tx: Tx,
    runOpts?: RunOptions,
  ): Promise<Result<RunOutcome<E>, UseCaseError>> {
    return this.#executeWithPolicy(uc, ctx, cmd, tx, runOpts);
  }

  /**
   * Plans a use case without opening or committing a transaction: runs `validate`, optional
   * `load` + `authorizeLoaded`, and `execute`, returning the `ExecutionDecision<E>` to inspect or
   * combine with other plans via `andPlan(...)`.
   *
   * Requires the outer command's sealed `Authorized` proof (fails closed if missing/forged). The
   * outer command owns coarse authorization; use `planAuthorized` to also run this use case's own
   * `authorize` phase.
   */
  async plan<C, E extends DomainEvent, L = undefined>(
    uc: UseCase<C, E, L>,
    ctx: Context,
    auth: Authorized<unknown>,
    cmd: C,
  ): Promise<Result<ExecutionDecision<E>, UseCaseError>> {
    if (!_isAuthorized(auth)) {
      return err(authorizationError("NOT_AUTHORIZED", "Not authorized."));
    }
    return this.#planned(uc, ctx, cmd, false);
  }

  /**
   * Plans a use case without opening or committing a transaction, running all planning phases
   * including `authorize` (`validate -> authorize -> [load -> authorizeLoaded] -> execute`).
   */
  async planAuthorized<C, E extends DomainEvent, L = undefined>(
    uc: UseCase<C, E, L>,
    ctx: Context,
    cmd: C,
  ): Promise<Result<ExecutionDecision<E>, UseCaseError>> {
    return this.#planned(uc, ctx, cmd, true);
  }

  async #planned<C, E extends DomainEvent, L>(
    uc: UseCase<C, E, L>,
    ctx: Context,
    cmd: C,
    runAuthorize: boolean,
  ): Promise<Result<ExecutionDecision<E>, UseCaseError>> {
    const bad = this.#misconfigured(uc, ctx);
    return bad !== undefined ? err(bad) : this.#planPhases(uc, ctx, cmd, undefined, runAuthorize);
  }

  #misconfigured<C, E extends DomainEvent, L>(uc: UseCase<C, E, L>, ctx: Context): UseCaseError | undefined {
    if (uc.load === undefined || uc.whenMissing !== undefined) return undefined;
    return this.#internal(uc.name, "USECASE_MISCONFIGURED", "a use case with load needs whenMissing", ctx);
  }

  async #executeWithPolicy<C, E extends DomainEvent, L>(
    uc: UseCase<C, E, L>,
    ctx: Context,
    cmd: C,
    joinedTx: Tx | undefined,
    runOpts?: RunOptions,
  ): Promise<Result<RunOutcome<E>, UseCaseError>> {
    const bad = this.#misconfigured(uc, ctx);
    if (bad !== undefined) return err(bad);
    // One span per run; a conflict retry is an event on it, not a new span (tracing contract section 6.1).
    const span = startChildSpan("INTERNAL", `usecase ${uc.name}`);
    if (span === undefined) return this.#executeRun(uc, ctx, cmd, joinedTx, runOpts, undefined);
    try {
      const res = await withActiveSpan(span, () =>
        this.#executeRun(uc, ctx, cmd, joinedTx, runOpts, span),
      );
      endRunSpan(span, res);
      return res;
    } catch (e: unknown) {
      span.markFailed("the run failed", e instanceof Error ? e.constructor.name || e.name : typeof e);
      span.end();
      throw e;
    }
  }

  async #executeRun<C, E extends DomainEvent, L>(
    uc: UseCase<C, E, L>,
    ctx: Context,
    cmd: C,
    joinedTx: Tx | undefined,
    runOpts: RunOptions | undefined,
    span: ActiveSpan | undefined,
  ): Promise<Result<RunOutcome<E>, UseCaseError>> {
    const startMs = this.#clock.monotonicMs();
    const policy: ConflictPolicy = runOpts?.conflict ?? { kind: "fail" };
    const maxAttempts = policy.kind === "retry" ? policy.maxAttempts : 1;

    let finalResult: Result<RunOutcome<E>, UseCaseError> = err(staleAggregate());

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      runOpts?.onAttempt?.(attempt);
      const attemptRes = await this.#runOneAttempt(uc, ctx, cmd, joinedTx);

      if (attemptRes.ok) {
        finalResult = attemptRes;
        break;
      }

      if (!(CONFLICT_SYM in attemptRes.error)) {
        finalResult = attemptRes;
        break;
      }

      if (policy.kind === "retry" && attempt < maxAttempts) {
        span?.recordEvent("retry", { attempt });
        const jitterFactor = 0.5 + Math.random(); // 0.5x to 1.5x
        const waitMs = Math.max(1, Math.round(policy.backoffMs * jitterFactor));
        runOpts?.onWait?.(waitMs);
        const completed = await this.#sleep(waitMs, runOpts?.signal);
        if (!completed) {
          finalResult = err(
            this.#internal(uc.name, "INTERRUPTED", runOpts?.signal?.reason ?? "the wait was interrupted", ctx),
          );
          break;
        }
        continue;
      }

      this.#logger.info("use case conflicted; giving up", { usecase: uc.name, attempt, attempts: maxAttempts }, ctx);
      break;
    }

    const durationMs = this.#clock.monotonicMs() - startMs;
    const outcomeLabel = finalResult.ok
      ? finalResult.value.kind === "no-change"
        ? "no_change"
        : "committed"
      : finalResult.error.kind.toLowerCase();

    this.#runsTotal.labels(uc.name, outcomeLabel).inc();
    this.#durationSeconds.labels(uc.name).recordMs(durationMs);

    return finalResult;
  }

  async #planPhases<C, E extends DomainEvent, L>(
    uc: UseCase<C, E, L>,
    ctx: Context,
    cmd: C,
    joinedTx: Tx | undefined,
    runAuthorize: boolean,
  ): Promise<Result<ExecutionDecision<E>, UseCaseError>> {
    let step: StepCode = "VALIDATE";
    try {
      const validated = uc.validate?.(ctx, cmd);
      if (validated !== undefined && !validated.ok) return err(this.#failure(uc.name, step, validated.error, ctx));

      if (runAuthorize) {
        step = "AUTHORIZE";
        const refused = this.#refusal(uc.name, await uc.authorize(ctx, _sealValid(cmd)), ctx);
        if (refused !== undefined) return err(refused);
      }
      const authorized = _sealAuthorized(cmd);
      const readTarget: Db | Tx = joinedTx ?? this.#db;

      let loadedVal: L = undefined as L;
      if (uc.load) {
        step = "LOAD";
        const found = await uc.load(ctx, authorized, readTarget);
        if (!found.ok) return err(this.#failure(uc.name, step, found.error, ctx));
        if (found.value === undefined) {
          const missing = uc.whenMissing?.(ctx, authorized) ?? "whenMissing returned no error";
          return err(this.#failure(uc.name, step, missing, ctx));
        }
        loadedVal = found.value;

        if (uc.authorizeLoaded) {
          step = "AUTHORIZE";
          const refused = this.#refusal(uc.name, await uc.authorizeLoaded(ctx, authorized, loadedVal), ctx);
          if (refused !== undefined) return err(refused);
        }
      }

      step = "EXECUTE";
      const decided = await uc.execute(ctx, authorized, readTarget, loadedVal);
      return decided.ok ? decided : err(this.#failure(uc.name, step, decided.error, ctx));
    } catch (e: unknown) {
      return err(this.#failure(uc.name, step, e, ctx));
    }
  }

  /** The error of an access check that did not grant; a missing grant is a refusal. */
  #refusal(name: string, res: Result<Grant, UseCaseError>, ctx: Context): UseCaseError | undefined {
    if (!res.ok) return this.#failure(name, "AUTHORIZE", res.error, ctx);
    if (_isGrant(res.value)) return undefined;
    this.#logger.warn("an access check returned no Grant and no error; refusing", { usecase: name }, ctx);
    return authorizationError("NOT_AUTHORIZED", "Not authorized.");
  }

  async #runOneAttempt<C, E extends DomainEvent, L>(
    uc: UseCase<C, E, L>,
    ctx: Context,
    cmd: C,
    joinedTx: Tx | undefined,
  ): Promise<Result<RunOutcome<E>, UseCaseError>> {
    const decisionRes = await this.#planPhases(uc, ctx, cmd, joinedTx, true);
    if (!decisionRes.ok) return decisionRes;

    const decision = decisionRes.value;
    if (decision.kind === "no-change") {
      return ok(decision);
    }

    const plan: Plan<E> = decision;

    // 5. Mistakes found before the transaction opens (never retried)
    let aggregates = 0;
    let appends = 0;
    for (const write of plan.writes) {
      if (write.kind === "append") {
        appends++;
        continue;
      }
      const client = write.kind === "module" ? write.step.client : write.aggregate.client;
      if (client !== ctx.client) {
        return err(this.#internal(uc.name, "CROSS_CLIENT_WRITE", `the plan writes a record of client ${client}`, ctx));
      }
      if (write.kind !== "module") {
        aggregates++;
        continue;
      }
      try {
        const checked = write.step.check?.();
        if (checked !== undefined && !checked.ok) return err(this.#failure(uc.name, "EXECUTE", checked.error, ctx));
      } catch (e: unknown) {
        return err(this.#failure(uc.name, "EXECUTE", e, ctx));
      }
    }
    if (appends > 0 && aggregates === 0) {
      return err(this.#internal(uc.name, "APPEND_ONLY_PLAN", "a plan of appends only: add the aggregate they belong to", ctx));
    }

    // 6. Persist + Outbox + Audit in one READ COMMITTED transaction (or savepoint if joined)
    if (joinedTx) {
      return this.#applyInJoinedTx(uc, ctx, cmd, plan, joinedTx);
    }
    return this.#applyInOwnTx(uc, ctx, cmd, plan);
  }

  async #applyInOwnTx<C, E extends DomainEvent, L>(
    uc: UseCase<C, E, L>,
    ctx: Context,
    cmd: C,
    plan: Plan<E>,
  ): Promise<Result<RunOutcome<E>, UseCaseError>> {
    const txRes = await openTx(this.#db);
    if (!txRes.ok) return err(this.#failure(uc.name, "BEGIN", txRes.error, ctx));
    const tx = txRes.value;

    const applied = await this.#applyPlanSteps(uc, ctx, cmd, plan, tx);
    if (!applied.ok) {
      await tx.rollback();
      return applied;
    }

    const commitRes = await tx.commit();
    if (!commitRes.ok) {
      await tx.rollback();
      return err(this.#failure(uc.name, "COMMIT", commitRes.error, ctx));
    }

    this.#runAfterCommit(uc.name, plan, ctx);
    return ok({ kind: "committed", committed: _sealCommitted(plan.primaryEvent) });
  }

  async #applyInJoinedTx<C, E extends DomainEvent, L>(
    uc: UseCase<C, E, L>,
    ctx: Context,
    cmd: C,
    plan: Plan<E>,
    tx: Tx,
  ): Promise<Result<RunOutcome<E>, UseCaseError>> {
    const sp = `fw_sp_${++this.#savepointCounter}`;
    const spRes = await tx.execSimple(`SAVEPOINT ${sp}`);
    if (!spRes.ok) return err(this.#failure(uc.name, "BEGIN", spRes.error, ctx));

    const rollback = async (): Promise<void> => {
      const rb = await tx.execSimple(`ROLLBACK TO SAVEPOINT ${sp}`);
      if (!rb.ok) {
        this.#logger.warn("rollback to savepoint failed", { usecase: uc.name, error: rb.error.message }, ctx);
        return;
      }
      await tx.execSimple(`RELEASE SAVEPOINT ${sp}`);
    };

    const applied = await this.#applyPlanSteps(uc, ctx, cmd, plan, tx);
    if (!applied.ok) {
      await rollback();
      return applied;
    }

    const relRes = await tx.execSimple(`RELEASE SAVEPOINT ${sp}`);
    if (!relRes.ok) {
      await rollback();
      return err(this.#failure(uc.name, "SAVEPOINT", relRes.error, ctx));
    }

    this.#runAfterCommit(uc.name, plan, ctx);
    return ok({ kind: "committed", committed: _sealCommitted(plan.primaryEvent) });
  }

  async #applyPlanSteps<C, E extends DomainEvent, L>(
    uc: UseCase<C, E, L>,
    ctx: Context,
    cmd: C,
    plan: Plan<E>,
    tx: Tx,
  ): Promise<Result<void, UseCaseError>> {
    let step: StepCode = "PERSIST";
    try {
      // 6a. Writes, in plan order
      for (const write of plan.writes) {
        step = write.kind === "module" ? STAGE_CODES[write.step.stage ?? "persist"] : "PERSIST";
        const r = await writeStep(write, tx, ctx);
        if (!r.ok) return err(this.#failure(uc.name, step, r.error, ctx));
        if (r.value === 0) return err(attemptConflict());
        if (r.value > 1) {
          return err(this.#failure(uc.name, step, `${write.kind} affected more than one aggregate row`, ctx));
        }
      }

      // 6b. Events and dispatch jobs
      step = "OUTBOX";
      const now = instantToPrecise(this.#clock.now());
      const events = await this.#sink.writeEvents(tx, ctx, plan.events, now);
      if (!events.ok) return err(this.#failure(uc.name, step, events.error, ctx));
      if (plan.dispatchJobs.length > 0) {
        const jobs = await this.#sink.writeDispatchJobs(tx, ctx, plan.dispatchJobs, now);
        if (!jobs.ok) return err(this.#failure(uc.name, step, jobs.error, ctx));
      }

      // 6c. Audit row
      step = "AUDIT";
      const data = _extractAuditData(uc.auditData, cmd);
      const audit: AuditRow = {
        entityType:
          plan.auditEntityType ??
          plan.primaryEvent.meta.entityType ??
          deriveEntityTypeFromEvent(plan.primaryEvent),
        entityId: plan.auditEntityId ?? plan.primaryEvent.meta.subjectId,
        operation: uc.name,
        source: plan.primaryEvent.meta.source,
        ...(data !== undefined ? { data } : {}),
      };
      const audited = await this.#sink.writeAudit(tx, ctx, audit, now);
      return audited.ok ? ok(undefined) : err(this.#failure(uc.name, step, audited.error, ctx));
    } catch (e: unknown) {
      return err(this.#failure(uc.name, step, e, ctx));
    }
  }

  #runAfterCommit(name: string, plan: Plan<DomainEvent>, ctx: Context): void {
    for (const write of plan.writes) {
      if (write.kind !== "module" || !write.step.afterCommit) continue;
      try {
        write.step.afterCommit();
      } catch (e: unknown) {
        this.#logger.error(
          "an after-commit function threw; the run stays committed",
          { usecase: name, error: e instanceof Error ? e.message : String(e) },
          ctx,
        );
      }
    }
  }

  /**
   * The one classification of a failed step (write-path contract section 4), whatever the step: a
   * `UseCaseError` is the result, a serialization failure or deadlock is a conflict, a unique
   * violation is `CONFLICT` / `UNIQUE_VIOLATION`, anything else is `INTERNAL` with the step's code.
   * An `INTERNAL` is logged here, once.
   */
  #failure(name: string, step: StepCode, cause: unknown, ctx: Context): UseCaseError {
    if (isUseCaseError(cause)) {
      if (cause.kind !== "INTERNAL" || cause.logged === true) return cause;
      this.#logFailure(name, step, cause, ctx);
      return _withCause({ ...cause, logged: true }, cause.cause);
    }
    if (isDbError(cause)) {
      if (cause.kind === "serialization" || cause.kind === "deadlock") return attemptConflict();
      if (cause.kind === "unique-violation") {
        return conflictError(
          "UNIQUE_VIOLATION",
          "A record with the same unique value already exists.",
          cause.constraint.length > 0 ? { constraint: cause.constraint } : {},
        );
      }
    }
    this.#logFailure(name, step, cause, ctx);
    return _withCause({ ...internalUseCaseError(step), logged: true }, cause);
  }

  /** An `INTERNAL` with a code of the runner's own, logged. */
  #internal(name: string, code: string, cause: unknown, ctx: Context): UseCaseError {
    this.#logFailure(name, code, cause, ctx);
    return _withCause({ ...internalUseCaseError(code), logged: true }, cause);
  }

  /** The fields are those of the tracing contract's section 9, rule 7. */
  #logFailure(name: string, step: string, failure: unknown, ctx: Context): void {
    const error = isUseCaseError(failure) ? failure : undefined;
    this.#logger.error(
      "use case failed",
      {
        usecase: name,
        step,
        error: error !== undefined ? `${error.kind} ${error.code}: ${error.message}` : causeText(failure),
        error_type: causeType(failure),
        ...(error !== undefined ? { error_kind: error.kind, error_code: error.code } : {}),
        ...(error?.cause !== undefined
          ? { error_cause: causeText(error.cause), error_cause_type: causeType(error.cause) }
          : {}),
      },
      ctx,
    );
  }
}

/** Runs one planned write. The value is the number of rows an aggregate step changed; 1 for any other. */
async function writeStep(
  write: WriteStep,
  tx: Tx,
  ctx: Context,
): Promise<Result<number, UseCaseError | DbError>> {
  switch (write.kind) {
    case "module": {
      const r = write.step.write === undefined ? ok(undefined) : await write.step.write(tx);
      return r.ok ? ok(1) : r;
    }
    case "append": {
      const r = await write.appender.append(tx, write.row);
      return r.ok ? ok(1) : r;
    }
    case "insert": {
      const r = await write.repo.insert(tx, ctx.client, write.aggregate.value);
      return r.ok ? ok(1) : r;
    }
    case "update":
    case "delete": {
      const { version: expected, value } = write.aggregate;
      return write.repo[write.kind](tx, ctx.client, value, { expected, next: expected + 1 });
    }
  }
}
