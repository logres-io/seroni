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
  _sealAuthorized,
  _sealCommitted,
  _sealValid,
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
  type NoChange,
  type Plan,
  type RunOutcome,
  type UseCaseError,
  type Valid,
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

function isUseCaseError(e: UseCaseError | DbError): e is UseCaseError {
  return "httpStatus" in e && "code" in e && "details" in e;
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
 * (persist writes in plan order -> outbox events -> dispatch jobs -> audit row -> commit)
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
      "Total use case executions",
      "usecase",
      "outcome",
    );
    this.#durationSeconds = metrics.timer(
      "fw_usecase_duration_seconds",
      "Use case execution duration in seconds",
      ["usecase"],
    );
    this.#sleep = opts.sleep ?? defaultSleep;
  }

  /** Runs a use case and returns `Result<Committed<E>, UseCaseError>` (or `NoChange` via `runDecision`). */
  async run<C, E extends DomainEvent, L = undefined>(
    uc: UseCase<C, E, L>,
    ctx: Context,
    cmd: C,
    runOpts?: RunOptions,
  ): Promise<Result<Committed<E>, UseCaseError>> {
    const res = await this.runDecision(uc, ctx, cmd, runOpts);
    if (!res.ok) return res;
    if (res.value.kind === "no-change") {
      return err(internalUseCaseError("NO_CHANGE", "Use case returned NoChange; call runDecision()"));
    }
    return ok(res.value.committed);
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
    return this.#planPhases(uc, ctx, cmd, undefined, false);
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
    return this.#planPhases(uc, ctx, cmd, undefined, true);
  }

  async #executeWithPolicy<C, E extends DomainEvent, L>(
    uc: UseCase<C, E, L>,
    ctx: Context,
    cmd: C,
    joinedTx: Tx | undefined,
    runOpts?: RunOptions,
  ): Promise<Result<RunOutcome<E>, UseCaseError>> {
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

    let finalResult: Result<RunOutcome<E>, UseCaseError> = err(
      internalUseCaseError("INTERNAL", "unexpected runner state"),
    );

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      runOpts?.onAttempt?.(attempt);
      const attemptRes = await this.#runOneAttempt(uc, ctx, cmd, joinedTx);

      if (attemptRes.ok) {
        finalResult = attemptRes;
        break;
      }

      const error = attemptRes.error;
      const isRetryableConflict =
        error.kind === "CONFLICT" && error.code === "STALE_AGGREGATE";

      if (isRetryableConflict && policy.kind === "retry" && attempt < maxAttempts) {
        span?.recordEvent("retry", { attempt });
        const jitterFactor = 0.5 + Math.random(); // 0.5x to 1.5x
        const waitMs = Math.max(1, Math.round(policy.backoffMs * jitterFactor));
        runOpts?.onWait?.(waitMs);
        const completed = await this.#sleep(waitMs, runOpts?.signal);
        if (!completed) {
          finalResult = err(internalUseCaseError("INTERRUPTED", "retry wait interrupted"));
          break;
        }
        continue;
      }

      finalResult = attemptRes;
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
    // 1. Validate
    if (uc.validate) {
      try {
        const v = uc.validate(ctx, cmd);
        if (!v.ok) return v;
      } catch (e: unknown) {
        this.#logInternal(uc.name, "VALIDATE", e, ctx);
        return err(internalUseCaseError("VALIDATE", "validation failed unexpectedly"));
      }
    }
    const valid = _sealValid(cmd);

    // 2. Authorize (when requested)
    if (runAuthorize) {
      try {
        const auth = await uc.authorize(ctx, valid);
        if (!auth.ok) return auth;
      } catch (e: unknown) {
        this.#logInternal(uc.name, "AUTHORIZE", e, ctx);
        return err(internalUseCaseError("AUTHORIZE", "authorization failed unexpectedly"));
      }
    }
    const authorized = _sealAuthorized(cmd);

    const readTarget: Db | Tx = joinedTx ?? this.#db;

    // 3. Optional Load + AuthorizeLoaded
    let loadedVal: L = undefined as L;
    if (uc.load) {
      let loadRes: Result<L | undefined, UseCaseError | DbError>;
      try {
        loadRes = await uc.load(ctx, authorized, readTarget);
      } catch (e: unknown) {
        this.#logInternal(uc.name, "LOAD", e, ctx);
        return err(internalUseCaseError("LOAD", "load failed unexpectedly"));
      }
      if (!loadRes.ok) {
        if (isUseCaseError(loadRes.error)) return err(loadRes.error);
        this.#logInternal(uc.name, "LOAD", loadRes.error, ctx);
        return err(internalUseCaseError("LOAD", "database error while loading"));
      }
      if (loadRes.value === undefined) {
        const missing = uc.whenMissing
          ? uc.whenMissing(ctx, authorized)
          : {
              kind: "NOT_FOUND" as const,
              httpStatus: 404,
              code: "NOT_FOUND",
              message: "resource not found",
              details: {},
            };
        return err(missing);
      }
      loadedVal = loadRes.value;

      if (uc.authorizeLoaded) {
        try {
          const al = await uc.authorizeLoaded(ctx, authorized, loadedVal);
          if (!al.ok) return al;
        } catch (e: unknown) {
          this.#logInternal(uc.name, "AUTHORIZE", e, ctx);
          return err(internalUseCaseError("AUTHORIZE", "authorization failed unexpectedly"));
        }
      }
    }

    // 4. Execute
    let decisionRes: Result<ExecutionDecision<E>, UseCaseError | DbError>;
    try {
      decisionRes = await uc.execute(ctx, authorized, readTarget, loadedVal);
    } catch (e: unknown) {
      this.#logInternal(uc.name, "EXECUTE", e, ctx);
      return err(internalUseCaseError("EXECUTE", "execution failed unexpectedly"));
    }
    if (!decisionRes.ok) {
      if (isUseCaseError(decisionRes.error)) return err(decisionRes.error);
      this.#logInternal(uc.name, "EXECUTE", decisionRes.error, ctx);
      return err(internalUseCaseError("EXECUTE", "database error during execution"));
    }
    return ok(decisionRes.value);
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
      return ok(decision as NoChange);
    }

    const plan: Plan<E> = decision;

    // 5. Cross-client invariant check (never retried)
    for (const step of plan.writes) {
      const client = step.kind === "module" ? step.step.client : step.aggregate.client;
      if (client !== ctx.client) {
        this.#logger.error("cross-client write refused", {
          usecase: uc.name,
          expected_client: ctx.client,
          actual_client: client,
        }, ctx);
        return err(internalUseCaseError("CROSS_CLIENT_WRITE", "aggregate belongs to another client"));
      }
    }
    for (const step of plan.writes) {
      if (step.kind !== "module" || !step.step.check) continue;
      try {
        const checked = step.step.check();
        if (!checked.ok) return err(this.#reportRefusal(uc.name, "EXECUTE", checked.error, ctx));
      } catch (e: unknown) {
        this.#logInternal(uc.name, "EXECUTE", e, ctx);
        return err(internalUseCaseError("EXECUTE", "a module step's check threw unexpectedly"));
      }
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
    if (!txRes.ok) {
      this.#logInternal(uc.name, "BEGIN", txRes.error, ctx);
      return err(internalUseCaseError("BEGIN", "could not begin database transaction"));
    }
    const tx = txRes.value;

    const applied = await this.#applyPlanSteps(uc, ctx, cmd, plan, tx);
    if (!applied.ok) {
      await tx.rollback();
      return applied;
    }

    const commitRes = await tx.commit();
    if (!commitRes.ok) {
      await tx.rollback();
      if (commitRes.error.kind === "serialization" || commitRes.error.kind === "deadlock") {
        return err(conflictError("STALE_AGGREGATE", "transaction conflict on commit"));
      }
      this.#logInternal(uc.name, "COMMIT", commitRes.error, ctx);
      return err(internalUseCaseError("COMMIT", "could not commit database transaction"));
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
    if (!spRes.ok) {
      this.#logInternal(uc.name, "BEGIN", spRes.error, ctx);
      return err(internalUseCaseError("BEGIN", "could not create savepoint"));
    }

    const applied = await this.#applyPlanSteps(uc, ctx, cmd, plan, tx);
    if (!applied.ok) {
      await tx.execSimple(`ROLLBACK TO SAVEPOINT ${sp}`);
      await tx.execSimple(`RELEASE SAVEPOINT ${sp}`);
      return applied;
    }

    const relRes = await tx.execSimple(`RELEASE SAVEPOINT ${sp}`);
    if (!relRes.ok) {
      this.#logInternal(uc.name, "COMMIT", relRes.error, ctx);
      return err(internalUseCaseError("COMMIT", "could not release savepoint"));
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
    // 6a. Persist writes in plan order
    for (const step of plan.writes) {
      try {
        if (step.kind === "module") {
          if (step.step.stage === "push") continue;
          const r = await this.#writeModuleStep(uc.name, "PERSIST", step.step, tx, ctx);
          if (!r.ok) return r;
        } else if (step.kind === "insert") {
          const r = await step.repo.insert(tx, ctx.client, step.aggregate.value);
          if (!r.ok) return err(this.#mapPersistDbError(uc.name, r.error, ctx));
        } else if (step.kind === "update") {
          const expected = step.aggregate.version;
          const r = await step.repo.update(tx, ctx.client, step.aggregate.value, {
            expected,
            next: expected + 1,
          });
          if (!r.ok) return err(this.#mapPersistDbError(uc.name, r.error, ctx));
          if (r.value === 0) {
            return err(conflictError("STALE_AGGREGATE", "aggregate was modified concurrently"));
          }
          if (r.value > 1) {
            return err(internalUseCaseError("PERSIST", "update affected more than one aggregate row"));
          }
        } else {
          const expected = step.aggregate.version;
          const r = await step.repo.delete(tx, ctx.client, step.aggregate.value, {
            expected,
            next: expected + 1,
          });
          if (!r.ok) return err(this.#mapPersistDbError(uc.name, r.error, ctx));
          if (r.value === 0) {
            return err(conflictError("STALE_AGGREGATE", "aggregate was modified concurrently"));
          }
          if (r.value > 1) {
            return err(internalUseCaseError("PERSIST", "delete affected more than one aggregate row"));
          }
        }
      } catch (e: unknown) {
        this.#logInternal(uc.name, "PERSIST", e, ctx);
        return err(internalUseCaseError("PERSIST", "persist step threw unexpectedly"));
      }
    }

    const now = instantToPrecise(this.#clock.now());

    // 6b. Outbox events
    try {
      const evRes = await this.#sink.writeEvents(tx, ctx, plan.events, now);
      if (!evRes.ok) {
        this.#logInternal(uc.name, "OUTBOX", evRes.error, ctx);
        return err(internalUseCaseError("OUTBOX", "failed to write outbox events"));
      }
    } catch (e: unknown) {
      this.#logInternal(uc.name, "OUTBOX", e, ctx);
      return err(internalUseCaseError("OUTBOX", "outbox event write threw unexpectedly"));
    }

    // 6c. Outbox dispatch jobs
    if (plan.dispatchJobs.length > 0) {
      try {
        const jobRes = await this.#sink.writeDispatchJobs(tx, ctx, plan.dispatchJobs, now);
        if (!jobRes.ok) {
          this.#logInternal(uc.name, "OUTBOX", jobRes.error, ctx);
          return err(internalUseCaseError("OUTBOX", "failed to write dispatch jobs"));
        }
      } catch (e: unknown) {
        this.#logInternal(uc.name, "OUTBOX", e, ctx);
        return err(internalUseCaseError("OUTBOX", "dispatch job write threw unexpectedly"));
      }
    }

    // 6d. Pushes to clients (push contract section 2)
    for (const step of plan.writes) {
      if (step.kind !== "module" || step.step.stage !== "push") continue;
      try {
        const r = await this.#writeModuleStep(uc.name, "PUSH", step.step, tx, ctx);
        if (!r.ok) return r;
      } catch (e: unknown) {
        this.#logInternal(uc.name, "PUSH", e, ctx);
        return err(internalUseCaseError("PUSH", "push write threw unexpectedly"));
      }
    }

    // 6e. Audit row
    const extractedAudit = _extractAuditData(uc.auditData, cmd);
    const auditRow: AuditRow = {
      entityType:
        plan.auditEntityType ??
        plan.primaryEvent.meta.entityType ??
        deriveEntityTypeFromEvent(plan.primaryEvent),
      entityId: plan.auditEntityId ?? plan.primaryEvent.meta.subjectId,
      operation: uc.name,
      source: plan.primaryEvent.meta.source,
      ...(extractedAudit !== undefined ? { data: extractedAudit } : {}),
    };
    try {
      const audRes = await this.#sink.writeAudit(tx, ctx, auditRow, now);
      if (!audRes.ok) {
        this.#logInternal(uc.name, "AUDIT", audRes.error, ctx);
        return err(internalUseCaseError("AUDIT", "failed to write audit row"));
      }
    } catch (e: unknown) {
      this.#logInternal(uc.name, "AUDIT", e, ctx);
      return err(internalUseCaseError("AUDIT", "audit write threw unexpectedly"));
    }

    return ok(undefined);
  }

  async #writeModuleStep(
    name: string,
    code: "PERSIST" | "PUSH",
    step: ModuleStep,
    tx: Tx,
    ctx: Context,
  ): Promise<Result<void, UseCaseError>> {
    if (!step.write) return ok(undefined);
    const r = await step.write(tx);
    if (r.ok) return ok(undefined);
    if (isUseCaseError(r.error)) return err(this.#reportRefusal(name, code, r.error, ctx));
    return err(this.#mapPersistDbError(name, r.error, ctx, code));
  }

  /** An expected refusal is returned as it is; an `INTERNAL` one is also logged, once. */
  #reportRefusal(name: string, step: string, error: UseCaseError, ctx: Context): UseCaseError {
    if (error.kind === "INTERNAL") this.#logInternal(name, step, error, ctx);
    return error;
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

  #mapPersistDbError(
    name: string,
    dbErr: DbError,
    ctx: Context,
    code: "PERSIST" | "PUSH" = "PERSIST",
  ): UseCaseError {
    if (dbErr.kind === "unique-violation") {
      const details: Record<string, string> = {};
      if (dbErr.constraint.length > 0) {
        details["constraint"] = dbErr.constraint;
      }
      return conflictError("UNIQUE_VIOLATION", "unique constraint violated", details);
    }
    if (dbErr.kind === "serialization" || dbErr.kind === "deadlock") {
      return conflictError("STALE_AGGREGATE", "concurrent transaction conflict");
    }
    this.#logInternal(name, code, dbErr, ctx);
    return internalUseCaseError(code, "database error while persisting");
  }

  #logInternal(name: string, step: string, cause: unknown, ctx: Context): void {
    this.#logger.error(
      "use case internal failure",
      {
        usecase: name,
        step,
        error:
          cause instanceof Error
            ? cause.message
            : typeof cause === "object" && cause !== null && "message" in cause
              ? String((cause as { message: unknown }).message)
              : String(cause),
      },
      ctx,
    );
  }
}
