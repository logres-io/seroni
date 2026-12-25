import {
  ClientId,
  CorrelationId,
  LockKey,
  createContext,
  err,
  formatRfc3339,
  instantFromMillis,
  instantToMillis,
  ok,
  startupError,
  type Boot,
  type CheckResult,
  type Clock,
  type Context,
  type Ids,
  type Instant,
  type LoopGate,
  type Metrics,
  type Permission,
  type Result,
  type SettingHandle,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import { withTransaction, type Db, type DbError } from "@seroni/db";
import { lockGate, type LockStore, type Locks } from "@seroni/locks";
import {
  ENDPOINT_NAME as LONGRUN_ENDPOINT_NAME,
  type Disposition,
  type Run,
  type RunView,
  type Runs,
} from "@seroni/longrun";
import { contentTypeOrDefault, readUrl, type ObjectStores } from "@seroni/objectstore";
import type { Protector } from "@seroni/protect";
import {
  Events,
  committed,
  createDispatchJob,
  internalUseCaseError,
  notFoundError,
  retryOnConflict,
  type RunOutcome,
  type UseCase,
  type UseCaseError,
  type UseCaseRunner,
} from "@seroni/usecase";
import {
  Admissions,
  CODE_NOT_READY,
  CODE_NOT_SERVED,
  HttpRefusals,
  ONBOARDING_DEFER_MS,
  UNKNOWN_DEFER_MS,
  dispatchVerdict,
  eachClient,
  forClient,
  httpVerdict,
  isPlatformOperator,
  type Admission,
  type ClientGateChecker,
  type ClientResult,
  type HttpRefusal,
} from "./gate.ts";
import {
  HookPoints,
  HookTable,
  eraseExportHook,
  eraseStepHook,
  type ExportHookStepFn,
  type HookStepFn,
  type Manifest,
  type RegisteredHook,
} from "./hooks.ts";
import type { LifecycleInner } from "./inner.ts";
import { MODULE_ID } from "./migrations.ts";
import {
  DeliveryDispositions,
  EXPORT_KIND_NAME,
  JOB_CLEANUP,
  JOB_PURGE,
  JOB_REPORT,
  TRANSITION_KIND_NAME,
  checkPrefix,
  exportKind,
  exportPrefix,
  manifestKey,
  transitionKind,
  type DeliveryDisposition,
  type LifecycleJob,
} from "./runs.ts";
import {
  APP_CODE_RE,
  DEFAULT_BACKUP_RETENTION_NS,
  DEFAULT_BASE_PATH,
  DEFAULT_CACHE_TTL_NS,
  DEFAULT_EXPORT_LINK_EXPIRY_NS,
  DEFAULT_MIN_WAIT_NS,
  DEFAULT_PURGE_LEAD_NS,
  DEFAULT_RECONCILE_INTERVAL_NS,
  DEFAULT_SUSPENDED_DEFER_NS,
  DEFAULT_TRANSITION_ATTEMPTS,
  DEFAULT_UNKNOWN_RECHECK_NS,
  FILL_INTERVAL_MS,
  FILL_LOOP_NAME,
  LITERAL_PATH_RE,
  LifecycleErrors,
  MAX_CACHE_ENTRIES,
  MAX_STATIC_STEPS,
  NS_PER_DAY,
  NS_PER_HOUR,
  NS_PER_MIN,
  NS_PER_SEC,
  RECONCILE_LOCK_NAME,
  RECONCILE_LOOP_NAME,
  RETRY_LATER_MS,
  UC_RETRY_ATTEMPTS,
  UC_RETRY_BACKOFF_MS,
  lifecycleErrorText,
  type ClientLifecycleDeclared,
  type ExportFileDownload,
  type ExportView,
  type LifecycleError,
  type PurgePrefixConfig,
  type Reconciled,
} from "./settings.ts";
import {
  ClaimAnswers,
  PLATFORM_ACTIVE,
  PLATFORM_GONE,
  platformStateGone,
  type PlatformSource,
  type PlatformState,
  type PurgeProof,
} from "./source.ts";
import {
  ALL_CLIENT_STATES,
  ClientStates,
  FAILURE_CLAIM_REFUSED,
  FAILURE_DATE_TOO_NEAR,
  FAILURE_EXPORT_NOT_DONE,
  FAILURE_GONE_WITHOUT_OFFBOARDING,
  FAILURE_IDENTIFIER_REUSED,
  isNewer,
  TRANSITION_ONBOARD,
  type Client,
  type ClientState,
} from "./state.ts";
import {
  countClientRows,
  countOverdueClients,
  findCodeByPlatformId,
  markProofReported,
  readAllRows,
  readPurgeProof,
  readPurgeProofs,
  readRow,
  readUnreportedProofIds,
  selectActiveClients,
  updateClientRow,
  type PurgeRecord,
} from "./store.ts";
import {
  NO_CHANGE_BUSY,
  NO_CHANGE_PLATFORM_COLUMNS,
  defineUseCases,
  takePlatform,
  type ClientDraft,
  type LifecycleDomainEvent,
  type LifecycleOperations,
  type LifecycleUseCases,
  waitsForConfirmation,
} from "./usecases.ts";
import { deleteExports, exportStep, transitionStep } from "./work.ts";

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

export class ClientRegistryBuilder {
  #declared: ClientLifecycleDeclared | undefined;
  #db: Db | undefined;
  #runs: Runs | undefined;
  #runner: UseCaseRunner | undefined;
  #stores: ObjectStores | undefined;
  #exportStore: string | undefined;
  readonly #prefixes: PurgePrefixConfig[] = [];
  #protector: Protector | undefined;
  #lockStore: LockStore | undefined;
  #adopt = false;
  #staticClients: ClientId[] = [];
  #isStatic = false;
  #platformEnabled: boolean | undefined;
  #basePath = DEFAULT_BASE_PATH;
  #exportPermission: Permission | undefined;
  #application: string | undefined;
  #isOperator: ((ctx: Context) => boolean) | undefined;

  declared(handles: ClientLifecycleDeclared): this {
    this.#declared = handles;
    return this;
  }

  db(db: Db): this {
    this.#db = db;
    return this;
  }

  /** The long-run module: the hooks of a transition and the export run as its runs. Required. */
  longRuns(runs: Runs): this {
    this.#runs = runs;
    return this;
  }

  /** The runner of the module's use cases. Required. */
  runner(runner: UseCaseRunner): this {
    this.#runner = runner;
    return this;
  }

  basePath(path: string): this {
    this.#basePath = path;
    return this;
  }

  exportPermission(perm: Permission): this {
    this.#exportPermission = perm;
    return this;
  }

  exportStore(stores: ObjectStores, storeName: string): this {
    this.#stores = stores;
    this.#exportStore = storeName;
    return this;
  }

  objectStores(stores: ObjectStores): this {
    this.#stores = stores;
    return this;
  }

  purgePrefix(store: string, prefixFn: (client: ClientId) => string): this {
    this.#prefixes.push({ store, of: prefixFn });
    return this;
  }

  withProtector(protector: Protector): this {
    this.#protector = protector;
    return this;
  }

  withLocks(locks: Locks | LockStore): this {
    this.#lockStore = "defaultStore" in locks ? locks.defaultStore() : locks;
    return this;
  }

  adoptExisting(): this {
    this.#adopt = true;
    return this;
  }

  staticClients(clients: readonly ClientId[]): this {
    this.#staticClients = [...clients];
    this.#isStatic = true;
    return this;
  }

  platformEnabled(enabled: boolean): this {
    this.#platformEnabled = enabled;
    return this;
  }

  application(code: string): this {
    this.#application = code;
    return this;
  }

  isOperator(fn: (ctx: Context) => boolean): this {
    this.#isOperator = fn;
    return this;
  }

  async build(boot: Boot): Promise<Result<ClientRegistry, StartupError>> {
    const problems: StartupProblem[] = [];
    const add = (key: string, message: string): void => {
      problems.push({ module: MODULE_ID, key, message });
    };

    if (!LITERAL_PATH_RE.test(this.#basePath)) {
      add(
        MODULE_ID,
        `the base path '${this.#basePath}' must be literal segments such as /api`,
      );
    }
    if (!this.#db) {
      add(MODULE_ID, "ClientRegistryBuilder needs the database fw_clients is in");
    }
    if (!this.#runner) {
      add(MODULE_ID, "build needs the use-case runner (runner): the transitions are use cases");
    }
    if (!this.#runs) {
      add(
        MODULE_ID,
        "the module is built without the long-run module (longRuns): the hooks of a transition and the export run as long runs; declare and build @seroni/longrun first",
      );
    }

    const setting = <T>(
      handle: (d: ClientLifecycleDeclared) => SettingHandle<T, "present">,
      fallback: T,
    ): T => (this.#declared ? boot.read(handle(this.#declared)) : fallback);
    const duration = (
      name: string,
      ns: bigint,
      min: bigint,
      max: bigint,
      rule: string,
    ): number => {
      if (ns < min || ns > max) add(`client-lifecycle.${name}`, rule);
      return Number(ns / 1_000_000n);
    };
    const reconcileIntervalMs = duration(
      "reconcile-interval",
      setting((d) => d.reconcileInterval, DEFAULT_RECONCILE_INTERVAL_NS),
      NS_PER_MIN,
      24n * NS_PER_HOUR,
      "must be from 1m to 24h",
    );
    const cacheTtlMs = duration(
      "cache-ttl",
      setting((d) => d.cacheTtl, DEFAULT_CACHE_TTL_NS),
      NS_PER_SEC,
      5n * NS_PER_MIN,
      "must be from 1s to 5m",
    );
    const unknownRecheckMs = duration(
      "unknown-recheck",
      setting((d) => d.unknownRecheck, DEFAULT_UNKNOWN_RECHECK_NS),
      10n * NS_PER_SEC,
      NS_PER_HOUR,
      "must be from 10s to 1h",
    );
    const suspendedDeferMs = duration(
      "suspended-defer",
      setting((d) => d.suspendedDefer, DEFAULT_SUSPENDED_DEFER_NS),
      NS_PER_MIN,
      24n * NS_PER_HOUR,
      "must be from 1m to 24h",
    );
    const transitionAttempts = setting((d) => d.transitionAttempts, DEFAULT_TRANSITION_ATTEMPTS);
    if (!Number.isInteger(transitionAttempts) || transitionAttempts < 1 || transitionAttempts > 100) {
      add("client-lifecycle.transition-attempts", `must be 1 to 100, was ${transitionAttempts}`);
    }
    const purgeLeadMs = duration(
      "purge-lead",
      setting((d) => d.purgeLead, DEFAULT_PURGE_LEAD_NS),
      NS_PER_HOUR,
      30n * NS_PER_DAY,
      "must be from 1h to 30 days",
    );
    const minWaitMs = duration(
      "min-wait",
      setting((d) => d.minWait, DEFAULT_MIN_WAIT_NS),
      0n,
      90n * NS_PER_DAY,
      "must be 0 to 90 days",
    );
    if (minWaitMs === 0 && boot.appEnv !== "local" && boot.appEnv !== "test") {
      add(
        "client-lifecycle.min-wait",
        `may be 0s only when APP_ENV is local or test (it is '${boot.appEnv}'): one mistaken or stolen account on the platform must not be able to erase a client within the hour`,
      );
    }
    const backupRetentionMs = duration(
      "backup-retention",
      setting((d) => d.backupRetention, DEFAULT_BACKUP_RETENTION_NS),
      0n,
      30n * NS_PER_DAY,
      "must be 0 to 720h (30 days)",
    );
    const linkExpiryMs = duration(
      "export-link-expiry",
      setting((d) => d.exportLinkExpiry, DEFAULT_EXPORT_LINK_EXPIRY_NS),
      NS_PER_SEC,
      NS_PER_HOUR,
      "must be from 1s to 1h",
    );

    const fcRaw = boot.config.getRaw("logres.enabled");
    const fcEnabledFromCfg = fcRaw === true || fcRaw === "true";
    const fcEnabled = this.#platformEnabled ?? fcEnabledFromCfg;
    if (this.#isStatic && fcEnabled) {
      add(
        "static_clients",
        "static_clients cannot be used while FlowCatalyst platform integration is enabled: there would be two sources of clients",
      );
    }

    if (this.#exportStore !== undefined) {
      if (!this.#stores) {
        add(MODULE_ID, "exportStore was given no object stores");
      } else if (!this.#stores.get(this.#exportStore)) {
        add(
          MODULE_ID,
          `the export store '${this.#exportStore}' is not configured in ObjectStores`,
        );
      }
    }

    const probeC1 = ClientId.of("c1");
    const probeC2 = ClientId.of("c2");
    for (const p of this.#prefixes) {
      const key = `purge_prefix ${p.store}`;
      if (!this.#stores) {
        add(key, "a purge prefix needs the object stores (objectStores or exportStore)");
        continue;
      }
      const store = this.#stores.get(p.store);
      if (!store) {
        add(key, `object store '${p.store}' is not configured`);
        continue;
      }
      if (!store.asLister?.()) {
        add(key, "the store cannot list its keys, so the purge cannot find what to delete");
      }
      const refused = checkPrefix(p.of(probeC1), probeC1) ?? checkPrefix(p.of(probeC2), probeC2);
      if (refused !== null) add(key, refused);
    }

    if (problems.length > 0 || !this.#db || !this.#runner || !this.#runs) {
      return err(startupError(problems));
    }

    const runs = this.#runs;
    const existing = await countClientRows(this.#db);
    if (!existing.ok) {
      add("db", `count the registry: ${existing.error.message}`);
      return err(startupError(problems));
    }

    const registry = new ClientRegistry({
      shared: {
        db: this.#db,
        runner: this.#runner,
        runs,
        clock: boot.clock,
        ids: boot.ids,
        events: new Events(boot.ids, boot.clock),
        logger: boot.logger,
        hooks: new HookTable(this.#exportStore !== undefined),
        stores: this.#stores,
        protector: this.#protector,
        exportStore: this.#exportStore,
        prefixes: [...this.#prefixes],
        exportPermission: this.#exportPermission,
        isOperator: this.#isOperator ?? isPlatformOperator,
        transitionAttempts,
        purgeLeadMs,
        minWaitMs,
        backupRetentionMs,
        application: this.#application ?? boot.appName,
        source: undefined,
        target: undefined,
      },
      adopt: this.#adopt,
      staticClients: [...this.#staticClients],
      isStatic: this.#isStatic,
      basePath: this.#basePath,
      reconcileIntervalMs,
      cacheTtlMs,
      unknownRecheckMs,
      suspendedDeferMs,
      linkExpiryMs,
      filled: existing.value > 0,
      metrics: boot.metrics,
    });

    for (const handled of registry._handleRuns()) {
      if (!handled.ok) problems.push(...handled.error.problems);
    }
    if (problems.length > 0) return err(startupError(problems));

    // Health checks: critical fill check + informational freshness check (contract §13).
    boot.health.add(MODULE_ID, "critical", async (): Promise<CheckResult> =>
      registry.isFilled()
        ? { status: "up" }
        : {
            status: "down",
            reason: "the registry of clients has never been filled from the platform",
          },
    );
    boot.health.add(`${MODULE_ID}-freshness`, "informational", () => registry.freshnessCheck());

    if (registry.isStatic) {
      boot.onStarted("client-lifecycle-static", () => registry.startStatic());
      return ok(registry);
    }

    boot.onStarted("client-lifecycle-hooks", async () => {
      registry.seal();
      return ok(undefined);
    });

    if (existing.value > 0) {
      boot.logger.info(
        "client lifecycle: starting with the registry as it is; the platform has not been asked yet",
        { clients: existing.value },
      );
    }

    const reconcile = async (): Promise<Result<void, LifecycleError>> => {
      const res = await registry.reconcile();
      return res.ok ? ok(undefined) : res;
    };
    boot.background.loop(
      FILL_LOOP_NAME,
      { intervalMs: FILL_INTERVAL_MS, critical: false },
      async () => (registry.isFilled() ? ok(undefined) : reconcile()),
    );

    let gate: LoopGate | undefined;
    if (this.#lockStore) {
      const leaseMs = Math.min(reconcileIntervalMs * 2, 24 * 3600 * 1000);
      gate = lockGate(this.#lockStore, LockKey.service(RECONCILE_LOCK_NAME), leaseMs);
    }
    boot.background.loop(
      RECONCILE_LOOP_NAME,
      {
        intervalMs: reconcileIntervalMs,
        initialDelayMs: Math.min(reconcileIntervalMs, 60_000),
        jitterMs: Math.floor(reconcileIntervalMs / 10),
        critical: false,
        ...(gate !== undefined ? { gate } : {}),
      },
      reconcile,
    );

    return ok(registry);
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

interface CachedRow {
  readonly client: Client | undefined;
  readonly atMs: number;
}

type StartPurgeOutcome = "done" | "busy" | "unavailable";

function platformContext(ids: Ids): Context {
  return createContext({
    client: ClientId.PLATFORM,
    correlation: CorrelationId.of(ids.generate()),
  });
}

function overdueAt(c: Client, now: Instant): boolean {
  const nowMs = instantToMillis(now);
  if (c.state === ClientStates.OFFBOARDING) {
    return c.purgeAt !== undefined && instantToMillis(c.purgeAt) <= nowMs;
  }
  if (c.state === ClientStates.PURGING) {
    return c.offboardDate !== undefined && instantToMillis(c.offboardDate) <= nowMs;
  }
  return false;
}

/** The failures only an operator ends. */
const OPERATOR_FAILURES: readonly string[] = [
  FAILURE_DATE_TOO_NEAR,
  FAILURE_EXPORT_NOT_DONE,
  FAILURE_CLAIM_REFUSED,
  FAILURE_GONE_WITHOUT_OFFBOARDING,
];

/** The failure code to record for a transition whose run has ended without it; undefined while the run goes on. */
function failureOf(run: Run | undefined): string | undefined {
  switch (run?.state) {
    case undefined:
      return "RUN_LOST";
    case "FAILED":
      return run?.errorCode || "RUN_FAILED";
    case "CANCELLED":
      return "RUN_CANCELLED";
    case "SUCCEEDED":
      return "RUN_ENDED_UNFINISHED";
    default:
      return undefined;
  }
}

/** The export's run for its reader: nothing about its parameters, and it cannot be cancelled here. */
function exportRunView(run: Run): RunView {
  const at = (ms: number): string => formatRfc3339(instantFromMillis(ms));
  return {
    id: run.id,
    kind: run.kind,
    state: run.state,
    createdAt: at(run.createdAt),
    ...(run.startedAt !== undefined ? { startedAt: at(run.startedAt) } : {}),
    updatedAt: at(run.updatedAt),
    ...(run.finishedAt !== undefined ? { finishedAt: at(run.finishedAt) } : {}),
    cancelRequested: run.cancelRequested,
    canCancel: false,
    steps: run.steps,
    progress: { done: run.done, total: run.total },
    ...(run.errorCode !== undefined
      ? { error: { code: run.errorCode, message: run.errorMessage ?? "" } }
      : {}),
  };
}

function registryMetrics(metrics: Metrics, clock: Clock, lastListedMs: () => number) {
  metrics.callbackGauge(
    "fw_client_lifecycle_platform_age",
    "Seconds since the last successful listing of the platform's clients (0 before the first).",
    () => {
      const last = lastListedMs();
      return last === 0 ? 0 : Math.max(0, instantToMillis(clock.now()) - last) / 1000;
    },
  );
  return {
    reconciled: metrics.counter(
      "fw_client_lifecycle_reconcile_total",
      "Passes of the client-lifecycle reconcile, by outcome.",
      "outcome",
    ),
    transitions: metrics.counter(
      "fw_client_lifecycle_transitions_total",
      "Client state transitions, by the state reached and outcome.",
      "to",
      "outcome",
    ),
    refused: metrics.counter(
      "fw_client_lifecycle_refused_total",
      "Requests and deliveries refused or held for a client that is not served, by edge and code.",
      "edge",
      "code",
    ),
    differences: metrics.counter(
      "fw_client_lifecycle_reconcile_differences_total",
      "Differences between the registry and the platform's listing that the reconcile applied.",
    ),
    clients: metrics.gauge(
      "fw_client_lifecycle_clients",
      "Clients in the registry, by state.",
      "state",
    ),
    stuck: metrics.gauge(
      "fw_client_lifecycle_stuck",
      "Clients whose transition waits for an operator, by state.",
      "state",
    ),
    overdue: metrics.gauge(
      "fw_client_lifecycle_purge_overdue",
      "Clients whose purge_at has passed and that are not PURGED.",
    ),
  };
}

interface RegistryInit {
  readonly shared: Omit<LifecycleInner, "forget" | "changed">;
  readonly adopt: boolean;
  readonly staticClients: readonly ClientId[];
  readonly isStatic: boolean;
  readonly basePath: string;
  readonly reconcileIntervalMs: number;
  readonly cacheTtlMs: number;
  readonly unknownRecheckMs: number;
  readonly suspendedDeferMs: number;
  readonly linkExpiryMs: number;
  readonly filled: boolean;
  readonly metrics: Metrics;
}

// ---------------------------------------------------------------------------
// ClientRegistry
// ---------------------------------------------------------------------------

/** Built client lifecycle runtime handle (`docs/contracts/tenant-lifecycle.md`). */
export class ClientRegistry implements ClientGateChecker {
  readonly #i: LifecycleInner;
  readonly #uc: LifecycleUseCases;
  readonly #init: RegistryInit;
  readonly #metrics: ReturnType<typeof registryMetrics>;
  readonly isStatic: boolean;
  readonly basePath: string;
  readonly exportPermission: Permission | undefined;

  #filled: boolean;
  #lastListedMs = 0;
  readonly #cache = new Map<string, CachedRow>();
  readonly #asked = new Map<string, number>();

  /** @internal Use {@link ClientRegistry.builder} to validate configuration and construct. */
  constructor(init: RegistryInit) {
    this.#init = init;
    this.#i = {
      ...init.shared,
      forget: (client) => this.forget(client),
      changed: (client, from, to, cause) => this.#changed(client, from, to, cause),
    };
    this.#uc = defineUseCases(this.#i);
    this.#metrics = registryMetrics(init.metrics, init.shared.clock, () => this.#lastListedMs);
    this.isStatic = init.isStatic;
    this.basePath = init.basePath;
    this.exportPermission = init.shared.exportPermission;
    this.#filled = init.filled;
  }

  static builder(): ClientRegistryBuilder {
    return new ClientRegistryBuilder();
  }

  /**
   * The use cases an operator's action runs, for an application that composes one with a use case of
   * its own (`runner.plan` and `andPlan`). The methods of the registry run each alone.
   */
  get operations(): LifecycleOperations {
    return this.#uc;
  }

  get applicationCode(): string {
    return this.#i.application;
  }

  get longRuns(): Runs {
    return this.#i.runs;
  }

  /** Whether `ctx` is a platform operator, by the builder's rule. */
  isOperator(ctx: Context): boolean {
    return this.#i.isOperator(ctx);
  }

  isFilled(): boolean {
    return this.#filled;
  }

  /** Stops further hook registrations (called automatically on application start). */
  seal(): void {
    this.#i.hooks.seal();
  }

  /**
   * @internal Gives the long-run module the steps of the two kinds, and the gate that holds back the
   * application's runs of a client that is not served (contract §8).
   */
  _handleRuns(): readonly Result<void, StartupError>[] {
    const { runs } = this.#i;
    runs.gateDeliveries((ctx, kind) => this.#gateRun(ctx, kind));
    return [
      runs.handle(transitionKind, (ctx, s) => transitionStep(this.#i, this.#uc, ctx, s)),
      runs.handle(exportKind, (ctx, s) => exportStep(this.#i, this.#uc, ctx, s)),
    ];
  }

  async #gateRun(
    ctx: Context,
    kind: string,
  ): Promise<Result<Disposition | undefined, { readonly message: string }>> {
    if (kind === TRANSITION_KIND_NAME || kind === EXPORT_KIND_NAME) return ok(undefined);
    const admitted = await this.admit(ctx);
    if (!admitted.ok) return err({ message: lifecycleErrorText(admitted.error) });
    const admission = admitted.value;
    switch (admission.kind) {
      case "admit":
        return ok(undefined);
      case "hold":
        return ok({ retryInMs: admission.delayMs });
      case "drop":
        return ok({});
      case "refuse":
        return ok({ rejected: admission.reason });
    }
  }

  /**
   * Connects this registry to the platform source and its `client-lifecycle` dispatch endpoint.
   * Refused if `staticClients` was configured.
   */
  connectPlatform(
    source: PlatformSource,
    application: string,
    target: string,
  ): Result<void, StartupError> {
    const refuse = (key: string, message: string): Result<void, StartupError> =>
      err(startupError([{ module: MODULE_ID, key, message }]));
    if (this.isStatic) {
      return refuse("connectPlatform", "the clients are named in code (staticClients); the platform cannot be a second source");
    }
    if (!APP_CODE_RE.test(application)) {
      return refuse("application", `application code '${application}' must match [a-z][a-z0-9-]*`);
    }
    const probe = createDispatchJob({
      code: `${application}:client-lifecycle:check`,
      targetUrl: target,
    });
    if (!probe.ok) {
      return refuse("target", `clientlifecycle: ${probe.error}`);
    }
    this.#i.source = source;
    this.#i.application = application;
    this.#i.target = target;
    return ok(undefined);
  }

  // -------------------------------------------------------------------------
  // Hook registration (contract §6)
  // -------------------------------------------------------------------------

  onOnboard<C = Record<string, unknown>>(name: string, step: HookStepFn<C>): Result<void, StartupError> {
    return this.#i.hooks.add(eraseStepHook(name, HookPoints.ON_ONBOARD, step));
  }

  onSuspend<C = Record<string, unknown>>(name: string, step: HookStepFn<C>): Result<void, StartupError> {
    return this.#i.hooks.add(eraseStepHook(name, HookPoints.ON_SUSPEND, step));
  }

  onResume<C = Record<string, unknown>>(name: string, step: HookStepFn<C>): Result<void, StartupError> {
    return this.#i.hooks.add(eraseStepHook(name, HookPoints.ON_RESUME, step));
  }

  onExport<C = Record<string, unknown>>(
    name: string,
    step: ExportHookStepFn<C>,
  ): Result<void, StartupError> {
    return this.#i.hooks.add(eraseExportHook(name, step));
  }

  beforeErase<C = Record<string, unknown>>(
    name: string,
    step: HookStepFn<C>,
  ): Result<void, StartupError> {
    return this.#i.hooks.add(eraseStepHook(name, HookPoints.BEFORE_ERASE, step));
  }

  onPurge<C = Record<string, unknown>>(name: string, step: HookStepFn<C>): Result<void, StartupError> {
    return this.#i.hooks.add(eraseStepHook(name, HookPoints.ON_PURGE, step));
  }

  // -------------------------------------------------------------------------
  // Reading & Gate (contract §§4.4, 7, 8)
  // -------------------------------------------------------------------------

  /** Reads a client's registry row through the per-client TTL cache (`client-lifecycle.cache-ttl`). */
  async state(client: ClientId): Promise<Result<Client | undefined, LifecycleError>> {
    const nowMs = instantToMillis(this.#i.clock.now());
    const cached = this.#cache.get(client);
    if (cached !== undefined && nowMs - cached.atMs < this.#init.cacheTtlMs) {
      return ok(cached.client);
    }

    const rowRes = await readRow(this.#i.db, client);
    if (!rowRes.ok) {
      return err(LifecycleErrors.database(rowRes.error.message));
    }
    const found = rowRes.value?.client;

    if (this.#cache.size >= MAX_CACHE_ENTRIES) {
      for (const [k, v] of this.#cache.entries()) {
        if (nowMs - v.atMs >= this.#init.cacheTtlMs) {
          this.#cache.delete(k);
        }
      }
      if (this.#cache.size >= MAX_CACHE_ENTRIES) {
        this.#cache.clear();
      }
    }
    this.#cache.set(client, { client: found, atMs: nowMs });
    return ok(found);
  }

  /** Drops `client`'s cached row immediately on this replica. */
  forget(client: ClientId): void {
    this.#cache.delete(client);
  }

  /** Lists every client code currently in state `ACTIVE`, in lexicographical code order. */
  async active(): Promise<Result<readonly ClientId[], LifecycleError>> {
    const res = await selectActiveClients(this.#i.db);
    if (!res.ok) return err(LifecycleErrors.database(res.error.message));
    return ok(res.value);
  }

  /** Narrows `clients` to those currently in state `ACTIVE`, preserving input order. */
  async onlyActive(clients: readonly ClientId[]): Promise<Result<readonly ClientId[], LifecycleError>> {
    const activeRes = await this.active();
    if (!activeRes.ok) return activeRes;
    const activeSet = new Set<string>(activeRes.value);
    return ok(clients.filter((c) => activeSet.has(c)));
  }

  /** Runs `task` sequentially for every `ACTIVE` client. */
  async each<R, E = unknown>(
    base: Context,
    task: (ctx: Context) => Promise<Result<R, E>>,
    signal?: AbortSignal,
  ): Promise<Result<readonly ClientResult<R, E>[], LifecycleError>> {
    const activeRes = await this.active();
    if (!activeRes.ok) return activeRes;
    const results = await eachClient(base, activeRes.value, task, signal, this.#i.logger);
    return ok(results);
  }

  /** Lists every client row in code order (for admin views). */
  async listClients(): Promise<Result<readonly Client[], LifecycleError>> {
    const res = await readAllRows(this.#i.db);
    if (!res.ok) return err(LifecycleErrors.database(res.error.message));
    return ok(res.value);
  }

  /** Evaluates the HTTP request gate for `ctx` (contract §8). */
  async check(ctx: Context, openToHeld = false): Promise<Result<void, HttpRefusal>> {
    const client = ctx.client;
    if (ClientId.isPlatform(client)) {
      return ok(undefined);
    }
    const rowRes = await this.state(client);
    if (!rowRes.ok) {
      return err({
        status: 500,
        code: "INTERNAL",
        message: "internal error",
      });
    }
    const row = rowRes.value;
    if (!row) {
      const { served } = await this.#recheckAsked(ctx, client);
      if (served) {
        const refusal = HttpRefusals.notReady();
        this.#metrics.refused.labels("http", refusal.code).inc();
        return err(refusal);
      }
      const refusal = HttpRefusals.notServed();
      this.#metrics.refused.labels("http", refusal.code).inc();
      return err(refusal);
    }
    const refusal = httpVerdict(row.state, this.#i.isOperator(ctx), openToHeld);
    if (refusal !== null) {
      this.#metrics.refused.labels("http", refusal.code).inc();
      return err(refusal);
    }
    return ok(undefined);
  }

  /** Evaluates the dispatch delivery gate for `ctx` (contract §8). */
  async admit(ctx: Context): Promise<Result<Admission, LifecycleError>> {
    const client = ctx.client;
    if (ClientId.isPlatform(client)) {
      return ok(Admissions.admit());
    }
    const rowRes = await this.state(client);
    if (!rowRes.ok) return rowRes;
    const row = rowRes.value;
    if (!row) {
      const { served, asked } = await this.#recheckAsked(ctx, client);
      if (served) {
        this.#metrics.refused.labels("dispatch", CODE_NOT_READY).inc();
        return ok(Admissions.hold(ONBOARDING_DEFER_MS));
      }
      if (asked) {
        this.#metrics.refused.labels("dispatch", CODE_NOT_SERVED).inc();
        return ok(Admissions.refuse("the application does not serve this client"));
      }
      this.#metrics.refused.labels("dispatch", CODE_NOT_SERVED).inc();
      return ok(Admissions.hold(UNKNOWN_DEFER_MS));
    }
    const { admission, code } = dispatchVerdict(row.state, this.#init.suspendedDeferMs);
    if (code !== null) {
      this.#metrics.refused.labels("dispatch", code).inc();
    }
    return ok(admission);
  }

  /** Reports whether a delivery on `endpoint` with `eventType` is exempt from the client gate. */
  isExemptDelivery(endpoint: string, evType: string): boolean {
    if (endpoint === MODULE_ID) return true;
    const own = [TRANSITION_KIND_NAME, EXPORT_KIND_NAME].map((k) => `${this.#i.application}:long-run:${k}`);
    return endpoint === LONGRUN_ENDPOINT_NAME && own.includes(evType);
  }

  async #recheckAsked(
    ctx: Context,
    client: ClientId,
  ): Promise<{ readonly served: boolean; readonly asked: boolean }> {
    const source = this.#i.source;
    if (!source) {
      return { served: false, asked: false };
    }
    const nowMs = instantToMillis(this.#i.clock.now());
    const last = this.#asked.get(client);
    if (last !== undefined && nowMs - last < this.#init.unknownRecheckMs) {
      return { served: false, asked: false };
    }
    if (this.#asked.size >= MAX_CACHE_ENTRIES) {
      for (const [k, v] of this.#asked.entries()) {
        if (nowMs - v >= this.#init.unknownRecheckMs) {
          this.#asked.delete(k);
        }
      }
      if (this.#asked.size >= MAX_CACHE_ENTRIES) {
        this.#asked.clear();
      }
    }
    this.#asked.set(client, nowMs);

    let listRes: Result<readonly PlatformState[], { readonly message: string }>;
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      listRes = await Promise.race([
        source.list(),
        new Promise<Result<readonly PlatformState[], { readonly message: string }>>((resolve) => {
          timer = setTimeout(
            () => resolve(err({ message: "timed out asking the platform" })),
            5_000,
          );
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
    } catch (e: unknown) {
      listRes = err({ message: e instanceof Error ? e.message : String(e) });
    }

    if (!listRes.ok) {
      this.#i.logger.warn(
        "client lifecycle: the platform could not be asked about a client with no row",
        { client, error: listRes.error.message }, ctx,
      );
      return { served: false, asked: false };
    }

    for (const answer of listRes.value) {
      if (answer.client !== client) continue;
      const applyRes = await this.#apply(ctx, client, answer, true, "recheck");
      if (!applyRes.ok) {
        this.#i.logger.warn(
          "client lifecycle: a client found by the recheck could not be applied",
          { client }, ctx,
        );
        return { served: false, asked: true };
      }
      const stRes = await this.state(client);
      const served =
        stRes.ok &&
        stRes.value !== undefined &&
        (stRes.value.state === ClientStates.ONBOARDING ||
          stRes.value.state === ClientStates.ACTIVE);
      return { served, asked: true };
    }
    return { served: false, asked: true };
  }

  // -------------------------------------------------------------------------
  // Announcements, jobs, reconcile, repair, metrics (contract §§4.2, 4.3, 9, 13)
  // -------------------------------------------------------------------------

  /** Handles `platform:lifecycle:client:changed`: reads authoritative state from platform and applies it. */
  async announced(
    base: Context,
    platformId: string,
  ): Promise<Result<DeliveryDisposition, LifecycleError>> {
    if (!this.#i.source) {
      return err(LifecycleErrors.noSource());
    }
    const oneRes = await this.#i.source.one(platformId);
    if (!oneRes.ok) {
      this.#i.logger.warn(
        "client lifecycle: the platform could not be asked about an announced client; deferred",
        { platform_id: platformId, error: oneRes.error.message }, base,
      );
      return ok(DeliveryDispositions.defer(RETRY_LATER_MS));
    }

    let client: ClientId;
    let answer: PlatformState;
    let found: boolean;

    if (oneRes.value !== undefined) {
      if (!oneRes.value.client) {
        return err(LifecycleErrors.internal("platform state missing client code"));
      }
      client = oneRes.value.client;
      answer = oneRes.value;
      found = true;
    } else {
      const codeRes = await findCodeByPlatformId(this.#i.db, platformId);
      if (!codeRes.ok) return err(LifecycleErrors.database(codeRes.error.message));
      if (!codeRes.value) {
        return ok(DeliveryDispositions.ack());
      }
      client = codeRes.value;
      answer = platformStateGone(platformId, client);
      found = false;
    }

    const applyRes = await this.#apply(base, client, answer, found, "announcement");
    if (!applyRes.ok) {
      if (applyRes.error.kind === "use-case") {
        this.#i.logger.warn("client lifecycle: an announced change was refused; deferred", {
          client,
          code: applyRes.error.error.code,
        }, base);
        return ok(DeliveryDispositions.defer(RETRY_LATER_MS));
      }
      return applyRes;
    }
    return ok(DeliveryDispositions.ack());
  }

  /** Handles one of the module's own jobs on the `client-lifecycle` endpoint (`purge`, `cleanup`, `report`). */
  async deliver(
    ctx: Context,
    job: LifecycleJob,
  ): Promise<Result<DeliveryDisposition, LifecycleError>> {
    switch (job.kind) {
      case JOB_PURGE: {
        const res = await this.#startPurge(ctx, ctx.client, job.offboardingId ?? "", "timer");
        if (!res.ok) return res;
        return ok(
          res.value === "done"
            ? DeliveryDispositions.ack()
            : DeliveryDispositions.defer(RETRY_LATER_MS),
        );
      }
      case JOB_CLEANUP: {
        const res = await this.#cleanupExports(ctx.client);
        if (!res.ok) {
          this.#i.logger.warn(
            "client lifecycle: the export of a cancelled offboarding could not be deleted yet",
            { client: ctx.client }, ctx,
          );
          return ok(DeliveryDispositions.defer(RETRY_LATER_MS));
        }
        return ok(DeliveryDispositions.ack());
      }
      case JOB_REPORT: {
        const res = await this.#reportProof(job.proofId ?? "");
        if (!res.ok) {
          this.#i.logger.warn(
            "client lifecycle: the report of a purge did not reach the platform; it is repeated",
            { client: ctx.client }, ctx,
          );
          return ok(DeliveryDispositions.defer(RETRY_LATER_MS));
        }
        return ok(DeliveryDispositions.ack());
      }
      default:
        this.#i.logger.warn("client lifecycle: a job of an unknown kind; acknowledged", {
          kind: job.kind,
        }, ctx);
        return ok(DeliveryDispositions.ack());
    }
  }

  /** Compares the registry with the platform's listing, applies differences, and repairs stuck/overdue work. */
  async reconcile(): Promise<Result<Reconciled, LifecycleError>> {
    let listed = 0;
    let differences = 0;
    let failures = 0;
    let purges = 0;
    let reports = 0;

    if (this.isStatic) {
      return ok({ listed, differences, failures, purges, reports });
    }
    const source = this.#i.source;
    if (!source) {
      return err(
        LifecycleErrors.internal(
          "clientlifecycle: the module is not connected to the platform (serveClientLifecycle)",
        ),
      );
    }

    const rowsRes = await readAllRows(this.#i.db);
    if (!rowsRes.ok) {
      this.#metrics.reconciled.labels("failed").inc();
      return err(LifecycleErrors.database(rowsRes.error.message));
    }
    const rows = rowsRes.value;

    const listRes = await source.list();
    if (!listRes.ok) {
      this.#metrics.reconciled.labels("unavailable").inc();
      return err(LifecycleErrors.platform(listRes.error.message));
    }
    const list = listRes.value;
    listed = list.length;

    const byCode = new Map<string, Client>();
    for (const c of rows) {
      byCode.set(c.code, c);
    }
    const seen = new Set<string>();
    const errors: string[] = [];
    const base = platformContext(this.#i.ids);

    for (const answer of list) {
      const code = answer.client;
      if (!code) continue;
      seen.add(code);
      const existing = byCode.get(code);
      if (
        existing !== undefined &&
        existing.platformId === answer.platformId &&
        !isNewer(answer.revision, existing.platformRevision, existing.platformStatus)
      ) {
        continue;
      }
      const known = existing !== undefined;
      const applyRes = await this.#apply(base, code, answer, true, "reconcile");
      if (applyRes.ok) {
        if (applyRes.value || !known) {
          differences += 1;
          this.#metrics.differences.inc();
        }
      } else {
        errors.push(lifecycleErrorText(applyRes.error));
      }
    }

    for (const row of rows) {
      if (
        seen.has(row.code) ||
        row.platformStatus === PLATFORM_GONE ||
        row.platformId.length === 0
      ) {
        continue;
      }
      // Confirm absence with a direct lookup before marking gone.
      const confirmedRes = await source.one(row.platformId);
      if (!confirmedRes.ok) {
        errors.push(confirmedRes.error.message);
        continue;
      }
      if (confirmedRes.value !== undefined) {
        const answer = confirmedRes.value;
        const code = answer.client;
        if (!code) continue;
        if (row.platformId === answer.platformId && answer.revision <= row.platformRevision) {
          continue;
        }
        const applyRes = await this.#apply(base, code, answer, true, "reconcile");
        if (applyRes.ok) {
          if (applyRes.value) {
            differences += 1;
            this.#metrics.differences.inc();
          }
        } else {
          errors.push(lifecycleErrorText(applyRes.error));
        }
        continue;
      }
      const gone = platformStateGone(row.platformId, row.code);
      const applyRes = await this.#apply(base, row.code, gone, false, "reconcile");
      if (applyRes.ok) {
        differences += 1;
        this.#metrics.differences.inc();
      } else {
        errors.push(lifecycleErrorText(applyRes.error));
      }
    }

    this.#lastListedMs = instantToMillis(this.#i.clock.now());
    this.#filled = true;

    const repairRes = await this.#repair();
    if (repairRes.ok) {
      failures += repairRes.value.failures;
      purges += repairRes.value.purges;
      reports += repairRes.value.reports;
    } else {
      failures += repairRes.error.partial.failures;
      purges += repairRes.error.partial.purges;
      reports += repairRes.error.partial.reports;
      errors.push(repairRes.error.message);
    }

    const measureRes = await this.measure();
    if (!measureRes.ok) {
      errors.push(lifecycleErrorText(measureRes.error));
    }

    if (errors.length > 0) {
      this.#metrics.reconciled.labels("partial").inc();
      const joined = errors.join("; ");
      this.#i.logger.warn(
        "client lifecycle: the reconcile could not apply everything; the next pass tries again",
        { errors: joined },
      );
      return err(LifecycleErrors.internal(joined));
    }

    this.#metrics.reconciled.labels("done").inc();
    return ok({ listed, differences, failures, purges, reports });
  }

  async #repair(): Promise<
    Result<
      { readonly failures: number; readonly purges: number; readonly reports: number },
      { readonly message: string; readonly partial: { readonly failures: number; readonly purges: number; readonly reports: number } }
    >
  > {
    let failures = 0;
    let purges = 0;
    let reports = 0;
    const rowsRes = await readAllRows(this.#i.db);
    if (!rowsRes.ok) {
      return err({
        message: rowsRes.error.message,
        partial: { failures, purges, reports },
      });
    }
    const now = this.#i.clock.now();
    const nowMs = instantToMillis(now);
    const base = platformContext(this.#i.ids);
    const errors: string[] = [];

    for (const c of rowsRes.value) {
      const cx = forClient(base, c.code);
      if (c.runId !== undefined) {
        const runRes = await this.#i.runs.read(cx, c.runId);
        if (!runRes.ok) {
          errors.push(runRes.error.message);
          continue;
        }
        const failureCode = failureOf(runRes.value);
        if (failureCode === undefined) continue;
        const recRes = await this.#run(this.#uc.recordFailure, cx, {
          client: c.code,
          runId: c.runId,
          failureCode,
        });
        if (recRes.ok) {
          if (recRes.value.kind === "committed") {
            failures += 1;
            this.#i.logger.warn("client lifecycle: a transition failed", {
              client: c.code,
              transition: c.runTransition ?? "",
              failure_code: failureCode,
              failures: c.failures + 1,
            });
          }
        } else {
          errors.push(recRes.error.message);
        }
        continue;
      }

      if (
        c.state === ClientStates.OFFBOARDING &&
        c.purgeAt !== undefined &&
        instantToMillis(c.purgeAt) <= nowMs
      ) {
        const purgeRes = await this.#startPurge(base, c.code, c.offboardingId ?? "", "reconcile");
        if (purgeRes.ok && purgeRes.value === "done") {
          const afterRes = await this.state(c.code);
          if (afterRes.ok && afterRes.value?.state === ClientStates.PURGING) {
            purges += 1;
          }
        } else if (!purgeRes.ok) {
          errors.push(lifecycleErrorText(purgeRes.error));
        }
      }
    }

    const unreportedRes = await readUnreportedProofIds(this.#i.db);
    if (!unreportedRes.ok) {
      errors.push(unreportedRes.error.message);
    } else {
      for (const proofId of unreportedRes.value) {
        const repRes = await this.#reportProof(proofId);
        if (repRes.ok) {
          reports += 1;
        } else {
          errors.push(lifecycleErrorText(repRes.error));
        }
      }
    }

    if (errors.length > 0) {
      return err({
        message: errors.join("; "),
        partial: { failures, purges, reports },
      });
    }
    return ok({ failures, purges, reports });
  }

  /** Recomputes `fw_client_lifecycle_clients`, `fw_client_lifecycle_stuck`, and `fw_client_lifecycle_purge_overdue`. */
  async measure(): Promise<Result<void, LifecycleError>> {
    const rowsRes = await readAllRows(this.#i.db);
    if (!rowsRes.ok) return err(LifecycleErrors.database(rowsRes.error.message));
    const now = this.#i.clock.now();

    const per = new Map<ClientState, number>();
    const stuck = new Map<ClientState, number>();
    let overdue = 0;

    for (const c of rowsRes.value) {
      per.set(c.state, (per.get(c.state) ?? 0) + 1);
      if (
        c.runId === undefined &&
        c.failureCode !== undefined &&
        (c.failures >= this.#i.transitionAttempts || OPERATOR_FAILURES.includes(c.failureCode))
      ) {
        stuck.set(c.state, (stuck.get(c.state) ?? 0) + 1);
      }
      if (overdueAt(c, now)) {
        overdue += 1;
      }
    }

    for (const state of ALL_CLIENT_STATES) {
      this.#metrics.clients.labels(state).set(per.get(state) ?? 0);
      this.#metrics.stuck.labels(state).set(stuck.get(state) ?? 0);
    }
    this.#metrics.overdue.set(overdue);
    if (overdue > 0) {
      this.#i.logger.error("client lifecycle: client purges are overdue", { overdue });
    }
    return ok(undefined);
  }

  async freshnessCheck(): Promise<CheckResult> {
    if (this.isStatic) {
      return { status: "up" };
    }
    const lastMs = this.#lastListedMs;
    if (lastMs !== 0) {
      const elapsedMs = Math.max(0, instantToMillis(this.#i.clock.now()) - lastMs);
      if (elapsedMs > this.#init.reconcileIntervalMs * 3) {
        return {
          status: "down",
          reason: "the platform's listing of clients is older than three reconcile intervals",
        };
      }
    }
    const overdueRes = await countOverdueClients(this.#i.db, this.#i.clock.now());
    if (!overdueRes.ok) {
      return { status: "down", reason: "the registry cannot be read" };
    }
    if (overdueRes.value > 0) {
      return { status: "down", reason: `${overdueRes.value} client purges are overdue` };
    }
    return { status: "up" };
  }

  // -------------------------------------------------------------------------
  // Static clients mode (contract §4.5)
  // -------------------------------------------------------------------------

  async startStatic(): Promise<Result<void, StartupError>> {
    this.seal();
    const refuse = (message: string): Result<void, StartupError> =>
      err(startupError([{ module: MODULE_ID, key: "static_clients", message }]));
    for (const client of this.#init.staticClients) {
      const res = await this.#onboardStatic(client);
      if (!res.ok) return refuse(`onboard static client '${client}': ${res.error}`);
    }
    this.#filled = true;
    const measured = await this.measure();
    return measured.ok ? ok(undefined) : refuse(lifecycleErrorText(measured.error));
  }

  async #onboardStatic(client: ClientId): Promise<Result<void, string>> {
    const cx = forClient(platformContext(this.#i.ids), client);
    const answer: PlatformState = {
      platformId: "",
      client,
      status: PLATFORM_ACTIVE,
      enabled: true,
      entitledAt: this.#i.clock.now(),
      revision: 1,
    };
    const applied = await this.#run(this.#uc.apply, cx, {
      client,
      answer,
      found: true,
      adopt: false,
      isStatic: true,
    });
    if (!applied.ok) return err(applied.error.message);

    const row = await readRow(this.#i.db, client);
    if (!row.ok) return err(row.error.message);
    if (!row.value || row.value.client.onboardedAt !== undefined) return ok(undefined);

    for (const hook of this.#i.hooks.at(HookPoints.ON_ONBOARD)) {
      const done = await this.#runHookInProcess(cx, hook);
      if (!done.ok) return done;
    }
    const finished = await this.#run(this.#uc.finish, cx, {
      client,
      transition: TRANSITION_ONBOARD,
      hooks: [],
      cause: "static",
    });
    return finished.ok ? ok(undefined) : err(finished.error.message);
  }

  /** Runs one hook to its end, each step in a transaction of its own. */
  async #runHookInProcess(ctx: Context, hook: RegisteredHook): Promise<Result<void, string>> {
    let checkpoint: unknown;
    for (let number = 1; number <= MAX_STATIC_STEPS; number++) {
      const row = await readRow(this.#i.db, ctx.client);
      if (!row.ok) return err(row.error.message);
      if (!row.value) return err(`client '${ctx.client}' vanished during onboarding`);
      const { client } = row.value;
      const step = await withTransaction(
        this.#i.db,
        async (tx) => {
          const called = await hook.call({ client, ctx, tx, checkpoint, runId: "static", number });
          if (!called.ok) {
            const { error } = called;
            return err(
              error.kind === "fatal"
                ? `hook '${hook.name}' failed (${error.code}): ${error.message}`
                : `hook '${hook.name}' errored: ${error.message}`,
            );
          }
          const out = called.value;
          return out.kind === "fail"
            ? err(`hook '${hook.name}' failed (${out.code}): ${out.message}`)
            : ok(out);
        },
        (e: DbError) => e.message,
      );
      if (!step.ok) return step;
      if (step.value.kind === "done") return ok(undefined);
      checkpoint = step.value.next;
    }
    return err(`hook '${hook.name}' did not finish within ${MAX_STATIC_STEPS} steps`);
  }

  // -------------------------------------------------------------------------
  // Public operator & export actions (contract §§9.2, 13)
  // -------------------------------------------------------------------------

  async proofs(client: ClientId): Promise<Result<readonly PurgeRecord[], LifecycleError>> {
    const res = await readPurgeProofs(this.#i.db, client);
    if (!res.ok) return err(LifecycleErrors.database(res.error.message));
    return ok(res.value);
  }

  async latestExport(ctx: Context): Promise<Result<ExportView | undefined, LifecycleError>> {
    const rowRes = await this.state(ctx.client);
    if (!rowRes.ok) return rowRes;
    const runId = rowRes.value?.latestExportRunId;
    if (!runId) return ok(undefined);

    const runRes = await this.#i.runs.read(ctx, runId);
    if (!runRes.ok) return err(LifecycleErrors.internal(runRes.error.message));
    if (!runRes.value) return ok(undefined);

    const run = runRes.value;
    if (run.state !== "SUCCEEDED") {
      return ok({ run: exportRunView(run), files: [] });
    }
    const manifestRes = await this.#readManifest(ctx.client, run.id);
    if (!manifestRes.ok) {
      return err(LifecycleErrors.internal(manifestRes.error.message));
    }
    return ok({ run: exportRunView(run), files: manifestRes.value.files });
  }

  async readExportFile(
    ctx: Context,
    hookName: string,
    fileName: string,
  ): Promise<Result<ExportFileDownload, UseCaseError>> {
    const rowRes = await this.state(ctx.client);
    if (!rowRes.ok) return err(internalUseCaseError("INTERNAL", lifecycleErrorText(rowRes.error)));
    const runId = rowRes.value?.latestExportRunId;
    if (!runId) {
      return err(notFoundError("NOT_FOUND", "There is no export."));
    }
    const manifestRes = await this.#readManifest(ctx.client, runId);
    if (!manifestRes.ok) return manifestRes;

    const file = manifestRes.value.files.find(
      (f) => f.hook === hookName && f.name === fileName,
    );
    if (!file) {
      return err(notFoundError("NOT_FOUND", "The export has no such file."));
    }
    const expectedPrefix = `${exportPrefix(ctx.client)}${runId}/`;
    if (!file.key.startsWith(expectedPrefix)) {
      return err(notFoundError("NOT_FOUND", "The export has no such file."));
    }
    if (!this.#i.exportStore || !this.#i.stores) {
      return err(internalUseCaseError("INTERNAL", "no export store configured"));
    }
    const store = this.#i.stores.get(this.#i.exportStore);
    if (!store) {
      return err(internalUseCaseError("INTERNAL", "export store not found"));
    }

    const signedRes = await readUrl(store, file.key, {
      expiresMs: this.#init.linkExpiryMs,
      downloadAs: file.name,
    });
    if (signedRes.ok) {
      return ok({ kind: "redirect", location: signedRes.value.url });
    }
    if (signedRes.error.kind === "unsupported") {
      const objRes = await store.getObject(file.key);
      if (!objRes.ok) {
        return err(internalUseCaseError("INTERNAL", objRes.error.message));
      }
      if (!objRes.value) {
        return err(notFoundError("NOT_FOUND", "The export's files are gone."));
      }
      return ok({
        kind: "bytes",
        content: objRes.value.content,
        contentType: contentTypeOrDefault(objRes.value.contentType),
        fileName: file.name,
      });
    }
    return err(internalUseCaseError("INTERNAL", signedRes.error.message));
  }

  /** Starts an export of `ctx`'s client; answers the id of its long run. */
  async startExport(ctx: Context): Promise<Result<string, LifecycleError>> {
    const res = await this.#operate(this.operations.startExport, ctx, ctx.client);
    return res.ok ? ok(res.value?.lifecycle.exportRunId ?? "") : res;
  }

  async retryTransition(ctx: Context, client: ClientId): Promise<Result<void, LifecycleError>> {
    const res = await this.#operate(this.operations.restartTransition, ctx, client);
    return res.ok ? ok(undefined) : res;
  }

  async confirmPurgeDate(ctx: Context, client: ClientId): Promise<Result<void, LifecycleError>> {
    const res = await this.#operate(this.operations.confirmPurgeDate, ctx, client);
    return res.ok ? ok(undefined) : res;
  }

  /** Lets the purge start without the export and, when it is due, starts it at once. */
  async purgeWithoutExport(ctx: Context, client: ClientId): Promise<Result<void, LifecycleError>> {
    const forced = await this.#operate(this.operations.forcePurge, ctx, client);
    if (!forced.ok) return forced;
    if (forced.value === undefined) return ok(undefined);
    const offboardingId = forced.value.lifecycle.offboardingId ?? "";
    const started = await this.#startPurge(platformContext(this.#i.ids), client, offboardingId, "operator");
    return started.ok ? ok(undefined) : started;
  }

  async #readManifest(client: ClientId, runId: string): Promise<Result<Manifest, UseCaseError>> {
    if (!this.#i.exportStore || !this.#i.stores) {
      return err(notFoundError("NOT_FOUND", "There is no export."));
    }
    const store = this.#i.stores.get(this.#i.exportStore);
    if (!store) {
      return err(internalUseCaseError("INTERNAL", "export store not found"));
    }
    const objRes = await store.getObject(manifestKey(client, runId));
    if (!objRes.ok) {
      return err(internalUseCaseError("INTERNAL", objRes.error.message));
    }
    if (!objRes.value) {
      return err(notFoundError("NOT_FOUND", "The export's files are gone."));
    }
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(objRes.value.content);
      return ok(JSON.parse(text) as Manifest);
    } catch {
      return err(internalUseCaseError("INTERNAL", "invalid export manifest JSON"));
    }
  }

  // -------------------------------------------------------------------------
  // Running the use cases (contract §10)
  // -------------------------------------------------------------------------

  async #run<C>(
    uc: UseCase<C, LifecycleDomainEvent>,
    ctx: Context,
    cmd: C,
  ): Promise<Result<RunOutcome<LifecycleDomainEvent>, UseCaseError>> {
    const res = await this.#i.runner.runDecision(uc, ctx, cmd, {
      conflict: retryOnConflict(UC_RETRY_ATTEMPTS, UC_RETRY_BACKOFF_MS),
    });
    // no change often means that another replica made it: the row cached here is then old
    this.forget(ctx.client);
    return res;
  }

  async #operate(
    uc: LifecycleOperations[keyof LifecycleOperations],
    ctx: Context,
    client: ClientId,
  ): Promise<Result<LifecycleDomainEvent | undefined, LifecycleError>> {
    const res = await this.#run(uc, forClient(ctx, client), { client });
    if (!res.ok) return err(LifecycleErrors.useCase(res.error));
    return ok(res.value.kind === "committed" ? committed(res.value.committed) : undefined);
  }

  async #apply(
    base: Context,
    client: ClientId,
    answer: PlatformState,
    found: boolean,
    cause: string,
  ): Promise<Result<boolean, LifecycleError>> {
    const cx = forClient(base, client);
    const cmd = { client, answer, found, adopt: this.#init.adopt && !this.#filled, isStatic: false, cause };
    let res = await this.#run(this.#uc.apply, cx, cmd);
    if (!res.ok && res.error.code === "UNIQUE_VIOLATION") {
      // Concurrent first insert from another replica or fill + announcement: apply once more.
      res = await this.#run(this.#uc.apply, cx, cmd);
    }
    if (!res.ok) {
      this.#metrics.transitions.labels("unknown", "failed").inc();
      return err(LifecycleErrors.useCase(res.error));
    }

    if (res.value.kind === "committed") {
      const { from, state } = committed(res.value.committed).lifecycle;
      if (state === ClientStates.SUSPENDED && from === ClientStates.ACTIVE && !found) {
        this.#logGone(client);
      }
      return ok(true);
    }
    const { reason } = res.value;
    if (reason === FAILURE_IDENTIFIER_REUSED) {
      this.#i.logger.error(
        "client lifecycle: the platform gives a known client code to another client; refused",
        { client, failure_code: FAILURE_IDENTIFIER_REUSED }, base,
      );
    } else if (reason === NO_CHANGE_PLATFORM_COLUMNS) {
      const recorded = await this.#recordPlatformColumns(client, answer, found);
      if (!recorded.ok) return recorded;
    }
    return ok(false);
  }

  #logGone(client: ClientId): void {
    this.#i.logger.error(
      "client lifecycle: the platform no longer knows a client that was not offboarded; it is held until an operator decides",
      { client, failure_code: FAILURE_GONE_WITHOUT_OFFBOARDING },
    );
  }

  async #recordPlatformColumns(
    client: ClientId,
    answer: PlatformState,
    found: boolean,
  ): Promise<Result<void, LifecycleError>> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const loadedRes = await readRow(this.#i.db, client);
      if (!loadedRes.ok) return err(LifecycleErrors.database(loadedRes.error.message));
      if (!loadedRes.value) return ok(undefined);

      const now = this.#i.clock.now();
      const { client: existing, version } = loadedRes.value;
      const before = existing.platformStatus;
      const c: ClientDraft = { ...existing, updatedAt: now };
      takePlatform(c, answer, found, now);
      if (
        !found &&
        before !== PLATFORM_GONE &&
        c.state !== ClientStates.PURGED &&
        c.state !== ClientStates.PURGING &&
        c.state !== ClientStates.OFFBOARDING
      ) {
        c.failureCode = FAILURE_GONE_WITHOUT_OFFBOARDING;
        c.failureAt = now;
        this.#logGone(client);
      }
      const updRes = await updateClientRow(this.#i.db, c, version);
      if (!updRes.ok) return err(LifecycleErrors.database(updRes.error.message));
      if (updRes.value) {
        this.forget(client);
        return ok(undefined);
      }
    }
    return err(
      LifecycleErrors.internal(
        "clientlifecycle: the client's row kept changing while what the platform said was recorded",
      ),
    );
  }

  #changed(client: ClientId, from: ClientState | undefined, to: ClientState, cause: string): void {
    if (from === to) return;
    this.#i.logger.info("client state changed", {
      client,
      from: from ?? "",
      to,
      cause,
    });
    this.#metrics.transitions.labels(to, "done").inc();
  }

  async #startPurge(
    base: Context,
    client: ClientId,
    offboardingId: string,
    cause: string,
  ): Promise<Result<StartPurgeOutcome, LifecycleError>> {
    const loadedRes = await readRow(this.#i.db, client);
    if (!loadedRes.ok) return err(LifecycleErrors.database(loadedRes.error.message));
    if (!loadedRes.value) return ok("done");

    const { client: c, version } = loadedRes.value;
    if (
      c.state !== ClientStates.OFFBOARDING ||
      (offboardingId.length > 0 && c.offboardingId !== offboardingId)
    ) {
      return ok("done");
    }
    if (c.runId !== undefined) {
      return ok("busy");
    }
    const now = this.#i.clock.now();
    if (c.purgeAt !== undefined && c.purgeAt > now) {
      return ok("done");
    }
    if (waitsForConfirmation(this.#i, c)) {
      // an operator of the application confirms the date
      if (c.failureCode !== FAILURE_DATE_TOO_NEAR) {
        const waiting: Client = { ...c, failureCode: FAILURE_DATE_TOO_NEAR, failureAt: now, updatedAt: now };
        const updRes = await updateClientRow(this.#i.db, waiting, version);
        if (!updRes.ok) return err(LifecycleErrors.database(updRes.error.message));
        this.forget(client);
        this.#i.logger.error(
          "client lifecycle: the purge is due and nobody has confirmed its near date; it waits for an operator",
          { client, failure_code: FAILURE_DATE_TOO_NEAR }, base,
        );
      }
      return ok("done");
    }
    if (c.exportedAt === undefined && c.purgeForcedBy === undefined) {
      if (c.failureCode !== FAILURE_EXPORT_NOT_DONE) {
        const updated: Client = {
          ...c,
          failureCode: FAILURE_EXPORT_NOT_DONE,
          failureAt: now,
          updatedAt: now,
        };
        const updRes = await updateClientRow(this.#i.db, updated, version);
        if (!updRes.ok) return err(LifecycleErrors.database(updRes.error.message));
        this.forget(client);
        this.#i.logger.error(
          "client lifecycle: the purge is due and the offboarding export has not succeeded; it waits for an operator",
          { client, failure_code: FAILURE_EXPORT_NOT_DONE }, base,
        );
      }
      return ok("done");
    }

    const source = this.#i.source;
    if (!source) return err(LifecycleErrors.noSource());
    const offId = c.offboardingId ?? "";
    const claimRes = await source.claim(offId);
    if (!claimRes.ok) {
      this.#i.logger.warn("client lifecycle: could not claim offboarding on platform; deferred", {
        client,
        error: claimRes.error.message,
      }, base);
      return ok("unavailable");
    }

    if (claimRes.value !== ClaimAnswers.ACCEPTED) {
      this.#i.logger.warn(
        "client lifecycle: the platform refused the claim of an offboarding; the purge does not start",
        { client, answer: claimRes.value, failure_code: FAILURE_CLAIM_REFUSED }, base,
      );
      const updated: Client = {
        ...c,
        failureCode: FAILURE_CLAIM_REFUSED,
        failureAt: now,
        updatedAt: now,
      };
      const updRes = await updateClientRow(this.#i.db, updated, version);
      if (!updRes.ok) return err(LifecycleErrors.database(updRes.error.message));
      this.forget(client);

      if (c.platformId.length > 0) {
        const oneRes = await source.one(c.platformId);
        if (oneRes.ok) {
          const stateAns = oneRes.value ?? platformStateGone(c.platformId, client);
          const applyRes = await this.#apply(
            base,
            client,
            stateAns,
            oneRes.value !== undefined,
            "claim",
          );
          if (!applyRes.ok) return applyRes;
        }
      }
      return ok("done");
    }

    const started = await this.#run(this.#uc.startPurge, forClient(base, client), {
      client,
      offboardingId: offId,
      cause,
    });
    if (!started.ok) return err(LifecycleErrors.useCase(started.error));
    const busy = started.value.kind === "no-change" && started.value.reason === NO_CHANGE_BUSY;
    return ok(busy ? "busy" : "done");
  }

  /** Deletes the exports of an offboarding that was cancelled; a later offboarding keeps its own. */
  async #cleanupExports(client: ClientId): Promise<Result<void, LifecycleError>> {
    const row = await this.state(client);
    if (!row.ok) return row;
    if (row.value?.state === ClientStates.OFFBOARDING) return ok(undefined);
    try {
      await deleteExports(this.#i, client);
      return ok(undefined);
    } catch (e: unknown) {
      return err(LifecycleErrors.internal(e instanceof Error ? e.message : String(e)));
    }
  }

  async #reportProof(proofId: string): Promise<Result<void, LifecycleError>> {
    const proofRes = await readPurgeProof(this.#i.db, proofId);
    if (!proofRes.ok) return err(LifecycleErrors.database(proofRes.error.message));
    const p = proofRes.value;
    if (!p || p.reportedAt !== undefined) return ok(undefined);

    const source = this.#i.source;
    if (!source) return err(LifecycleErrors.noSource());

    const proof: PurgeProof = {
      purgeStartedAt: p.purgeStartedAt,
      ...(p.keyDestroyedAt !== undefined ? { keyDestroyedAt: p.keyDestroyedAt } : {}),
      purgedAt: p.purgedAt,
      noCopyAfter: p.noCopyAfter,
    };
    const repRes = await source.report(p.offboardingId, proof);
    if (!repRes.ok) return err(LifecycleErrors.platform(repRes.error.message));

    const markRes = await markProofReported(this.#i.db, proofId, repRes.value);
    if (!markRes.ok) return err(LifecycleErrors.database(markRes.error.message));

    this.#i.logger.info("client lifecycle: the purge was reported to the platform", {
      client: p.client,
      proof: p.id,
    });
    return ok(undefined);
  }
}
