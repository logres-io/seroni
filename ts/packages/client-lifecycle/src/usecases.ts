import {
  eventTypeCode,
  err,
  hasPermission,
  ok,
  permission,
  useCaseName,
  type ClientId,
  type Context,
  type Instant,
  type Permission,
  type Result,
} from "@seroni/core";
import type { Started } from "@seroni/longrun";
import {
  Grant,
  andDispatch,
  andEmit,
  andStep,
  auditNone,
  authorizationError,
  businessRuleError,
  command,
  createDispatchJob,
  freshFor,
  internalUseCaseError,
  mapLoaded,
  noChange,
  notFoundError,
  save,
  validationUseCaseError,
  type DispatchJob,
  type DomainEvent,
  type ExecutionDecision,
  type Loaded,
  type UseCase,
  type UseCaseError,
} from "@seroni/usecase";
import { HookPoints, type HookCount, type HookPoint } from "./hooks.ts";
import { laterInstant, plusMs, type LifecycleInner } from "./inner.ts";
import {
  JOB_CLEANUP,
  JOB_PURGE,
  JOB_REPORT,
  KEY_ERASURE_WAIT_MS,
  compactLifecycleJob,
  exportKind,
  transitionKind,
  type LifecycleJob,
} from "./runs.ts";
import { PROOF_ID_PREFIX } from "./settings.ts";
import { PLATFORM_GONE, type PlatformState } from "./source.ts";
import {
  ClientStates,
  FAILURE_CLAIM_REFUSED,
  FAILURE_DATE_TOO_NEAR,
  FAILURE_EXPORT_NOT_DONE,
  FAILURE_GONE_WITHOUT_OFFBOARDING,
  FAILURE_IDENTIFIER_REUSED,
  TRANSITION_ONBOARD,
  TRANSITION_PURGE,
  TRANSITION_RESUME,
  TRANSITION_SUSPEND,
  clientFacts,
  clientServes,
  decide,
  eventType,
  lifecycleEventFromClient,
  serializeLifecycleEventData,
  type Client,
  type ClientState,
  type LifecycleEvent,
  type LifecycleEventName,
} from "./state.ts";
import { appendPurgeProof, clientRepository, type PurgeRecord } from "./store.ts";

/** The event of a transition (contract section 10), with its typed value for the caller. */
export interface LifecycleDomainEvent extends DomainEvent {
  readonly lifecycle: LifecycleEvent;
}

export interface ClientCommand {
  /** The client of the Context; another one is refused (`CLIENT_MISMATCH`). */
  readonly client: ClientId;
}

export interface ApplyCommand extends ClientCommand {
  readonly answer: PlatformState;
  readonly found: boolean;
  readonly adopt: boolean;
  /** A client named in code: it is onboarded in process, not by a long run. */
  readonly isStatic: boolean;
  /** What brought the change about, for the log; without one it is not logged. */
  readonly cause?: string;
}

export interface FinishCommand extends ClientCommand {
  /** The run that ends; undefined for a client named in code. */
  readonly runId?: string;
  readonly transition: string;
  readonly keyDestroyedAt?: Instant;
  readonly hooks: readonly HookCount[];
  readonly cause: string;
}

export interface StartPurgeCommand extends ClientCommand {
  readonly offboardingId: string;
  readonly cause: string;
}

export interface RecordExportCommand extends ClientCommand {
  readonly offboardingId: string;
  readonly exportRunId: string;
}

export interface RecordFailureCommand extends ClientCommand {
  readonly runId: string;
  readonly failureCode: string;
}

type LifecycleCase<C extends ClientCommand> = UseCase<C, LifecycleDomainEvent>;

/** What an operator, or a holder of the export permission, does. Each answers a plan. */
export interface LifecycleOperations {
  readonly restartTransition: LifecycleCase<ClientCommand>;
  readonly confirmPurgeDate: LifecycleCase<ClientCommand>;
  readonly forcePurge: LifecycleCase<ClientCommand>;
  readonly startExport: LifecycleCase<ClientCommand>;
}

/** With the use cases no route reaches: run from the platform's answers, timers, runs and the reconcile. */
export interface LifecycleUseCases extends LifecycleOperations {
  readonly apply: LifecycleCase<ApplyCommand>;
  readonly finish: LifecycleCase<FinishCommand>;
  readonly startPurge: LifecycleCase<StartPurgeCommand>;
  readonly recordExport: LifecycleCase<RecordExportCommand>;
  readonly recordFailure: LifecycleCase<RecordFailureCommand>;
}

/** Reasons of a decision that changes no state and that the registry acts on. */
export const NO_CHANGE_PLATFORM_COLUMNS = "platform columns";
export const NO_CHANGE_BUSY = "a transition of the client is under way";

/** A client's row while a change of it is made. */
export type ClientDraft = { -readonly [K in keyof Client]: Client[K] };
type Decision = Result<ExecutionDecision<LifecycleDomainEvent>, UseCaseError>;

/** A refusal found while a plan is made; caught where the use case executes. */
class Refused extends Error {
  readonly error: UseCaseError;

  constructor(error: UseCaseError) {
    super(error.message);
    this.error = error;
  }
}

function must<T>(res: Result<T, UseCaseError>): T {
  if (!res.ok) throw new Refused(res.error);
  return res.value;
}

function hookPointOf(transition: string): HookPoint | undefined {
  switch (transition) {
    case TRANSITION_ONBOARD:
      return HookPoints.ON_ONBOARD;
    case TRANSITION_SUSPEND:
      return HookPoints.ON_SUSPEND;
    case TRANSITION_RESUME:
      return HookPoints.ON_RESUME;
    case TRANSITION_PURGE:
      return HookPoints.ON_PURGE;
    default:
      return undefined;
  }
}

/** Copies what the platform said into the row. */
export function takePlatform(c: ClientDraft, answer: PlatformState, found: boolean, now: Instant): void {
  c.platformCheckedAt = now;
  if (!found) {
    c.platformStatus = PLATFORM_GONE;
    c.platformEntitled = false;
    return;
  }
  c.platformId = answer.platformId;
  c.platformStatus = answer.status;
  c.platformEntitled = answer.enabled;
  c.platformRevision = answer.revision;
  if (c.failureCode === FAILURE_GONE_WITHOUT_OFFBOARDING) clearFailure(c);
}

function clearFailure(c: ClientDraft): void {
  c.failureCode = undefined;
  c.failureAt = undefined;
}

/** The failures of an offboarding end with it; a failure of another kind stays for an operator. */
function clearOffboardingFailure(c: ClientDraft): void {
  const code = c.failureCode;
  if (code === FAILURE_DATE_TOO_NEAR || code === FAILURE_EXPORT_NOT_DONE || code === FAILURE_CLAIM_REFUSED) {
    clearFailure(c);
  }
}

/**
 * Whether an operator has to confirm the date of an offboarding first. The date itself decides as
 * well: the row has room for one failure, and that of another run may have taken the place of
 * `DATE_TOO_NEAR`, or cleared it.
 */
export function waitsForConfirmation(i: Pick<LifecycleInner, "purgeLeadMs" | "minWaitMs">, c: Client): boolean {
  if (c.dateConfirmedBy !== undefined) return false;
  if (c.failureCode === FAILURE_DATE_TOO_NEAR) return true;
  return (
    c.offboardDate !== undefined &&
    c.offboardingAnnouncedAt !== undefined &&
    plusMs(c.offboardDate, -i.purgeLeadMs) < plusMs(c.offboardingAnnouncedAt, i.minWaitMs)
  );
}

function servedState(c: Client): ClientState {
  return clientServes(c) ? ClientStates.ACTIVE : ClientStates.SUSPENDED;
}

/**
 * The use cases of the module (contract section 10). Each reads the client's row once, decides and
 * answers a plan; the runner owns the transaction and the retry of a conflict.
 */
export function defineUseCases(i: LifecycleInner): LifecycleUseCases {
  const define = <C extends ClientCommand>(
    name: string,
    authorize: (ctx: Context) => Result<Grant, UseCaseError>,
    decideOn: (ctx: Context, cmd: C, row: Loaded<Client> | undefined, now: Instant) => ExecutionDecision<LifecycleDomainEvent>,
  ): LifecycleCase<C> => ({
    name: useCaseName(name),
    auditData: auditNone(),
    validate: (ctx, cmd) =>
      cmd.client === ctx.client
        ? ok(undefined)
        : err(validationUseCaseError("CLIENT_MISMATCH", "A client's row is changed for its own client only.")),
    authorize: (ctx) => authorize(ctx),
    async execute(ctx, authorized, db) {
      const cmd = command(authorized);
      const row = await clientRepository.find!(db, ctx.client, cmd.client);
      if (!row.ok) return row;
      try {
        return ok(decideOn(ctx, cmd, row.value, i.clock.now())) as Decision;
      } catch (e: unknown) {
        if (e instanceof Refused) return err(e.error);
        throw e;
      }
    },
  });

  // Who may run one ----------------------------------------------------------------------------

  const internal = (): Result<Grant, UseCaseError> => ok(Grant.public());
  const requires = (ctx: Context, perm: Permission): Result<Grant, UseCaseError> =>
    hasPermission(ctx, perm)
      ? ok(Grant.custom())
      : err(authorizationError("PERMISSION_REQUIRED", `The permission ${perm} is required.`));
  const operator = (ctx: Context, refusal = "This is for platform operators only."): Result<Grant, UseCaseError> =>
    i.isOperator(ctx)
      ? requires(ctx, permission(`${i.application}:admin:clients:manage`))
      : err(authorizationError("OPERATORS_ONLY", refusal));
  const exporter = (ctx: Context): Result<Grant, UseCaseError> =>
    i.exportPermission !== undefined && !i.isOperator(ctx)
      ? requires(ctx, i.exportPermission)
      : operator(ctx, "Only an operator starts an export.");

  // Parts of a plan ----------------------------------------------------------------------------

  const eventOf = (
    ctx: Context,
    what: LifecycleEventName,
    c: Client,
    from: ClientState | undefined,
    extra?: Parameters<typeof lifecycleEventFromClient>[4],
  ): LifecycleDomainEvent => {
    const lifecycle = lifecycleEventFromClient(what, c, from, i.clock.now(), extra);
    const type = eventTypeCode(eventType(i.application, what));
    return {
      ...i.events.of(ctx, type, c.code, serializeLifecycleEventData(lifecycle), { entityType: "Client" }),
      lifecycle,
    };
  };

  /** The row (inserted when there was none), then the runs it starts, then the event. */
  const planFor = (
    ctx: Context,
    row: Loaded<Client> | undefined,
    c: Client,
    event: LifecycleDomainEvent,
    runs: readonly Started[] = [],
    cause?: string,
  ) => {
    let plan = save(row === undefined ? freshFor(ctx, c) : mapLoaded(row, () => c), clientRepository, event);
    for (const run of runs) plan = run.addTo(plan);
    return andStep(plan, {
      client: ctx.client,
      afterCommit() {
        i.forget(c.code);
        if (cause !== undefined) i.changed(c.code, event.lifecycle.from, c.state, cause);
      },
    });
  };

  /**
   * Puts the start of a transition's run in the plan or, while another run is under way, marks it
   * pending. A suspension, return or onboarding without hooks starts nothing.
   */
  const startTransition = (ctx: Context, c: ClientDraft, transition: string, runs: Started[]): void => {
    if (transition !== TRANSITION_PURGE) {
      const point = hookPointOf(transition);
      if (point === undefined || !i.hooks.has(point)) {
        // A suspension or return that waited is overtaken all the same.
        if (c.pendingTransition === TRANSITION_SUSPEND || c.pendingTransition === TRANSITION_RESUME) c.pendingTransition = undefined;
        return;
      }
    }
    if (c.runId !== undefined) {
      c.pendingTransition = transition;
      return;
    }
    const offboardingId = transition === TRANSITION_PURGE ? c.offboardingId : undefined;
    const started = must(
      i.runs.start(ctx, transitionKind, { transition, ...(offboardingId !== undefined ? { offboardingId } : {}) }),
    );
    runs.push(started);
    c.runId = started.id;
    c.runTransition = transition;
    c.pendingTransition = undefined;
  };

  /** Without export hooks there is nothing to export: the offboarding's export is done at once. */
  const startExportRun = (
    ctx: Context,
    c: ClientDraft,
    offboardingId: string | undefined,
    now: Instant,
    runs: Started[],
  ): void => {
    if (!i.hooks.has(HookPoints.ON_EXPORT)) {
      if (offboardingId !== undefined) {
        c.exportedAt = now;
        c.exportRunId = undefined;
      }
      return;
    }
    const started = must(i.runs.start(ctx, exportKind, offboardingId !== undefined ? { offboardingId } : {}));
    runs.push(started);
    c.latestExportRunId = started.id;
  };

  const job = (
    payload: LifecycleJob,
    opts: { readonly idempotencyKey?: string; readonly scheduledFor?: Instant; readonly externalId?: string } = {},
  ): DispatchJob => {
    const made = i.target
      ? createDispatchJob({
          code: `${i.application}:client-lifecycle:${payload.kind}`,
          targetUrl: i.target,
          jsonPayload: compactLifecycleJob(payload),
          ...opts,
        })
      : err("clientlifecycle: nothing delivers the module's jobs: call serveClientLifecycle during build");
    if (!made.ok) throw new Refused(internalUseCaseError("INTERNAL", made.error));
    return made.value;
  };

  /** The durable timer of a purge; the offboarding's id is unique on the platform, so it keys it. */
  const purgeTimer = (c: Client, suffix = ""): DispatchJob => {
    const offboardingId = c.offboardingId ?? "";
    return job(
      { kind: JOB_PURGE, offboardingId },
      {
        idempotencyKey: `client-lifecycle:purge:${offboardingId}${suffix}`,
        ...(c.purgeAt !== undefined ? { scheduledFor: c.purgeAt } : {}),
        externalId: offboardingId,
      },
    );
  };

  const cleanupJobs = (): DispatchJob[] => (i.exportStore === undefined ? [] : [job({ kind: JOB_CLEANUP })]);

  const proofOf = (c: Client, cmd: FinishCommand, now: Instant): PurgeRecord => {
    const backupsGone = plusMs(now, i.backupRetentionMs);
    const forcedBy = c.purgeForcedBy ?? c.dateConfirmedBy;
    return {
      id: `${PROOF_ID_PREFIX}_${i.ids.generate()}`,
      client: c.code,
      platformId: c.platformId,
      offboardingId: c.offboardingId ?? "",
      announcedAt: c.offboardingAnnouncedAt ?? now,
      offboardDate: c.offboardDate ?? now,
      ...(c.exportRunId !== undefined ? { exportRunId: c.exportRunId } : {}),
      ...(c.exportedAt !== undefined ? { exportedAt: c.exportedAt } : {}),
      purgeRunId: cmd.runId ?? "",
      purgeStartedAt: c.purgeStartedAt ?? now,
      ...(c.keyDestroyedAt !== undefined ? { keyDestroyedAt: c.keyDestroyedAt } : {}),
      purgedAt: now,
      noCopyAfter:
        c.keyDestroyedAt === undefined
          ? backupsGone
          : laterInstant(backupsGone, plusMs(c.keyDestroyedAt, KEY_ERASURE_WAIT_MS)),
      hooks: cmd.hooks,
      ...(forcedBy !== undefined ? { forcedBy } : {}),
    };
  };

  const known = (row: Loaded<Client> | undefined): Loaded<Client> => {
    if (row === undefined) throw new Refused(notFoundError("CLIENT_NOT_FOUND", "There is no such client."));
    return row;
  };
  const rule = (code: string, message: string): Refused => new Refused(businessRuleError(code, message));

  // The use cases ------------------------------------------------------------------------------

  const apply = define<ApplyCommand>("apply-client-state", internal, (ctx, cmd, row, now) => {
    const d = decide(row && clientFacts(row.value), cmd.answer, cmd.found, cmd.adopt);
    if (d.refused) return noChange(FAILURE_IDENTIFIER_REUSED);
    if (d.stale) return noChange("not newer");
    if (!d.change || d.to === undefined || d.event === undefined) return noChange(NO_CHANGE_PLATFORM_COLUMNS);

    const from = row?.value.state;
    const c: ClientDraft =
      row !== undefined && !d.fresh
        ? { ...row.value }
        : {
            code: cmd.client,
            platformId: "",
            state: d.to,
            platformEntitled: false,
            platformStatus: "",
            platformRevision: 0,
            platformCheckedAt: now,
            firstSeenAt: now,
            failures: 0,
            createdAt: row?.value.createdAt ?? now,
            updatedAt: now,
          };
    takePlatform(c, cmd.answer, cmd.found, now);
    c.state = d.to;
    c.updatedAt = now;
    if (d.failure !== undefined) {
      c.failureCode = d.failure;
      c.failureAt = now;
    }
    const runs: Started[] = [];
    const jobs: DispatchJob[] = [];
    const forgetOffboarding = (): void => {
      c.exportedAt = undefined;
      c.exportRunId = undefined;
      c.dateConfirmedBy = undefined;
      c.purgeForcedBy = undefined;
      clearOffboardingFailure(c);
    };

    const offboarding = cmd.answer.offboarding;
    if (d.to === ClientStates.SUSPENDED) {
      c.suspendedAt = now;
    } else if (d.to === ClientStates.ACTIVE && from === ClientStates.SUSPENDED) {
      c.resumedAt = now;
    } else if (d.to === ClientStates.OFFBOARDING && offboarding !== undefined) {
      const hadExport = c.latestExportRunId !== undefined;
      forgetOffboarding();
      c.offboardingId = offboarding.id;
      c.offboardingAnnouncedAt = offboarding.announcedAt;
      c.offboardDate = offboarding.offboardDate;
      // the purge starts purge-lead before the date, and never sooner than min-wait without an operator
      const lead = plusMs(offboarding.offboardDate, -i.purgeLeadMs);
      const floor = plusMs(offboarding.announcedAt, i.minWaitMs);
      c.purgeAt = laterInstant(lead, floor);
      if (lead < floor) {
        c.failureCode = FAILURE_DATE_TOO_NEAR;
        c.failureAt = now;
      }
      startExportRun(ctx, c, offboarding.id, now, runs);
      jobs.push(purgeTimer(c));
      if (d.cleanup && hadExport) jobs.push(...cleanupJobs());
    }
    if (d.event === "offboarding-cancelled") {
      forgetOffboarding();
      c.offboardingId = undefined;
      c.offboardingAnnouncedAt = undefined;
      c.offboardDate = undefined;
      c.purgeAt = undefined;
      jobs.push(...cleanupJobs());
    }

    let onboarded = false;
    if (d.start !== undefined && !cmd.isStatic) {
      startTransition(ctx, c, d.start, runs);
      if (d.start === TRANSITION_ONBOARD && c.runId === undefined && c.pendingTransition === undefined) {
        // no onboarding hooks: onboarded at once
        if (c.state === ClientStates.ONBOARDING) c.state = servedState(c);
        c.onboardedAt = now;
        onboarded = true;
      }
    }

    let plan = planFor(ctx, row, c, eventOf(ctx, d.event, c, from), runs, cmd.cause);
    if (onboarded) plan = andEmit(plan, eventOf(ctx, "onboarded", c, from));
    for (const j of jobs) plan = andDispatch(plan, j);
    return plan;
  });

  // The last step of a transition's run joins it to its transaction, so "the hooks finished" and
  // "the state changed" commit together.
  const finish = define<FinishCommand>("finish-client-transition", internal, (ctx, cmd, row, now) => {
    if (row === undefined) return noChange("no row");
    const c: ClientDraft = { ...row.value };
    if (cmd.runId !== undefined && c.runId !== cmd.runId) return noChange("another run");
    const from = c.state;
    c.runId = undefined;
    c.updatedAt = now;
    if (c.failures > 0) {
      clearFailure(c);
      c.failures = 0;
    }
    const runs: Started[] = [];
    let what: LifecycleEventName | undefined;
    if (cmd.transition === TRANSITION_PURGE && from === ClientStates.PURGING) {
      c.state = ClientStates.PURGED;
      c.purgedAt = now;
      c.keyDestroyedAt = cmd.keyDestroyedAt;
      const proof = proofOf(c, cmd, now);
      const purged = eventOf(ctx, "purged", c, from, { proofId: proof.id });
      const report = job(
        { kind: JOB_REPORT, offboardingId: c.offboardingId ?? "", proofId: proof.id },
        { idempotencyKey: `client-lifecycle:report:${proof.id}` },
      );
      const plan = andStep(planFor(ctx, row, c, purged, [], cmd.cause), {
        client: ctx.client,
        write: (tx) => appendPurgeProof(tx, proof),
      });
      return andDispatch(plan, report);
    }
    if (cmd.transition === TRANSITION_ONBOARD && from === ClientStates.ONBOARDING) {
      c.state = servedState(c);
      c.onboardedAt = now;
      what = "onboarded";
    }
    const pending = c.pendingTransition;
    if (pending !== undefined) {
      c.pendingTransition = undefined;
      startTransition(ctx, c, pending, runs);
      if (what === undefined && c.runId !== undefined) what = "transition-started";
    }
    if (what === undefined) return noChange("bookkeeping");
    if (cmd.transition === TRANSITION_ONBOARD) c.onboardedAt ??= now; // adopted, or moved on while the hooks ran
    return planFor(ctx, row, c, eventOf(ctx, what, c, from), runs, cmd.cause);
  });

  const startPurge = define<StartPurgeCommand>("start-client-purge", internal, (ctx, cmd, row, now) => {
    if (row === undefined) return noChange("no row");
    const c: ClientDraft = { ...row.value };
    if (c.state !== ClientStates.OFFBOARDING || c.offboardingId !== cmd.offboardingId) {
      return noChange("not offboarding under this announcement");
    }
    if (c.runId !== undefined) return noChange(NO_CHANGE_BUSY);
    const from = c.state;
    c.state = ClientStates.PURGING;
    c.purgeStartedAt = now;
    c.updatedAt = now;
    clearFailure(c);
    c.failures = 0;
    const runs: Started[] = [];
    startTransition(ctx, c, TRANSITION_PURGE, runs);
    return planFor(ctx, row, c, eventOf(ctx, "purge-started", c, from), runs, cmd.cause);
  });

  const recordExport = define<RecordExportCommand>("record-client-export", internal, (ctx, cmd, row, now) => {
    if (row === undefined) return noChange("no row");
    const c: ClientDraft = { ...row.value };
    if (
      c.state !== ClientStates.OFFBOARDING ||
      c.offboardingId !== cmd.offboardingId ||
      c.exportedAt !== undefined
    ) {
      return noChange("not the offboarding export");
    }
    c.exportedAt = now;
    c.exportRunId = cmd.exportRunId;
    c.updatedAt = now;
    if (c.failureCode === FAILURE_EXPORT_NOT_DONE) clearFailure(c);
    return planFor(ctx, row, c, eventOf(ctx, "exported", c, c.state, { exportRunId: cmd.exportRunId }));
  });

  /** Starts a failed transition once more. One that waited for it still waits: the last step of the new run starts it. */
  const startAgain = (ctx: Context, c: ClientDraft, transition: string, runs: Started[]): void => {
    const waiting = c.pendingTransition;
    startTransition(ctx, c, transition, runs);
    c.pendingTransition = waiting;
  };

  const recordFailure = define<RecordFailureCommand>(
    "record-client-transition-failure",
    internal,
    (ctx, cmd, row, now) => {
      if (row === undefined) return noChange("no row");
      const c: ClientDraft = { ...row.value };
      if (c.runId === undefined || c.runId !== cmd.runId) return noChange("another run");
      c.runId = undefined;
      c.failureCode = cmd.failureCode;
      c.failureAt = now;
      c.failures += 1;
      c.updatedAt = now;
      const transition = c.runTransition;
      const runs: Started[] = [];
      if (c.failures < i.transitionAttempts && transition !== undefined) {
        startAgain(ctx, c, transition, runs);
      }
      const event = eventOf(ctx, "transition-failed", c, c.state, {
        failureCode: cmd.failureCode,
        ...(transition !== undefined ? { transition } : {}),
      });
      return planFor(ctx, row, c, event, runs);
    },
  );

  const restartTransition = define<ClientCommand>("restart-client-transition", operator, (ctx, _cmd, row, now) => {
    const loadedRow = known(row);
    const c: ClientDraft = { ...loadedRow.value };
    const transition = c.runTransition;
    if (c.runId !== undefined || transition === undefined || c.failureCode === undefined) {
      throw rule("NOTHING_TO_RESTART", "No failed transition waits for an operator.");
    }
    clearFailure(c);
    c.failures = 0;
    c.updatedAt = now;
    const runs: Started[] = [];
    startAgain(ctx, c, transition, runs);
    const from = c.state;
    let what: "transition-started" | "onboarded" = "transition-started";
    if (c.runId === undefined) {
      // The program no longer has the hooks that failed: a client that arrives has arrived, and what waited starts.
      const pending = c.pendingTransition;
      c.pendingTransition = undefined;
      if (c.state === ClientStates.ONBOARDING) {
        c.state = servedState(c);
        c.onboardedAt = now;
        what = "onboarded";
      } else if (pending !== undefined) {
        startTransition(ctx, c, pending, runs);
      }
    }
    return planFor(ctx, loadedRow, c, eventOf(ctx, what, c, from), runs);
  });

  const operatorName = (ctx: Context): string => ctx.principal?.id ?? "operator";

  const confirmPurgeDate = define<ClientCommand>("confirm-client-purge-date", operator, (ctx, _cmd, row, now) => {
    const loadedRow = known(row);
    const c: ClientDraft = { ...loadedRow.value };
    if (c.state !== ClientStates.OFFBOARDING || !waitsForConfirmation(i, c)) {
      throw rule("NOTHING_TO_CONFIRM", "No offboarding date waits for a confirmation.");
    }
    c.dateConfirmedBy = operatorName(ctx);
    clearFailure(c);
    c.updatedAt = now;
    c.purgeAt = laterInstant(plusMs(c.offboardDate ?? now, -i.purgeLeadMs), now);
    const plan = planFor(ctx, loadedRow, c, eventOf(ctx, "purge-date-confirmed", c, c.state));
    return andDispatch(plan, purgeTimer(c, ":confirmed"));
  });

  const forcePurge = define<ClientCommand>("force-client-purge", operator, (ctx, _cmd, row, now) => {
    const loadedRow = known(row);
    const c: ClientDraft = { ...loadedRow.value };
    if (c.state !== ClientStates.OFFBOARDING || c.exportedAt !== undefined) {
      throw rule("NOTHING_TO_FORCE", "The client is not offboarding without an export.");
    }
    c.purgeForcedBy = operatorName(ctx);
    c.updatedAt = now;
    if (c.failureCode === FAILURE_EXPORT_NOT_DONE) clearFailure(c);
    return planFor(ctx, loadedRow, c, eventOf(ctx, "purge-forced", c, c.state));
  });

  const startExport = define<ClientCommand>("start-client-export", exporter, (ctx, _cmd, row, now) => {
    const loadedRow = known(row);
    const c: ClientDraft = { ...loadedRow.value };
    const exportable: readonly ClientState[] = [
      ClientStates.ACTIVE,
      ClientStates.SUSPENDED,
      ClientStates.OFFBOARDING,
    ];
    if (!exportable.includes(c.state)) {
      throw rule("CLIENT_NOT_EXPORTABLE", "The client's data cannot be exported in its state.");
    }
    if (!i.hooks.has(HookPoints.ON_EXPORT)) {
      throw rule("NOTHING_TO_EXPORT", "This application exports nothing.");
    }
    const offboardingId =
      c.state === ClientStates.OFFBOARDING && c.exportedAt === undefined ? c.offboardingId : undefined;
    const runs: Started[] = [];
    startExportRun(ctx, c, offboardingId, now, runs);
    c.updatedAt = now;
    return planFor(ctx, loadedRow, c, eventOf(ctx, "export-started", c, c.state), runs);
  });

  return {
    apply,
    finish,
    startPurge,
    recordExport,
    recordFailure,
    restartTransition,
    confirmPurgeDate,
    forcePurge,
    startExport,
  };
}
