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
  type Result,
  type Secret,
  type SettingHandle,
  type StartupError,
  type StartupProblem,
  type TimerFamily,
} from "@seroni/core";
import type { Db } from "@seroni/db";
import type { HttpMiddleware, Route } from "@seroni/http";
import { Events, OutboxWriter, internalUseCaseError, type UseCaseError } from "@seroni/usecase";
import {
  DEFAULT_WEBHOOK_PREFIX,
  ENDPOINT_NAME,
  LOCAL_LOOP_NAME,
  LOCAL_POLL_INTERVAL_MS,
  LOCAL_TARGET,
  MODULE_ID,
  PARTITIONED_TABLES,
  REPAIR_FIRST_DELAY_MS,
  REPAIR_LOOP_NAME,
  jobCodePattern,
} from "./constants.ts";
import type { EngineCore } from "./core.ts";
import type { TokenRef, WorkflowBuilder, WorkflowKind } from "./definition.ts";
import { registerLifecycle, type LifecycleHooks } from "./lifecycle.ts";
import { LocalDriver } from "./local.ts";
import { WORKFLOW_MIGRATIONS } from "./migrations.ts";
import { cancelRun, resumeToken, startRun, type Cancelled, type Resumed, type StartOptions, type Started } from "./plan.ts";
import {
  definitionSummaries,
  detailRun,
  listRuns,
  operatorCancel,
  operatorRetry,
  operatorSignal,
  operatorWake,
  payloadOf,
  pendingWaits,
  viewRun,
  type DefinitionSummary,
  type ListFilter,
  type ListPage,
  type PayloadView,
  type PendingWait,
  type PendingWaitsFilter,
  type RunDetail,
  type RunView,
} from "./read.ts";
import { repairPass } from "./repair.ts";
import { parseDelivery, type Delivery } from "./jobs.ts";
import type { WorkflowPushes } from "./push.ts";
import { mermaidOf } from "./definition.ts";
import { buildWebhookRoutes, mintWebhookUrl, type SignedWebhookURL, type WebhookConfig } from "./webhook.ts";
import { deliverRun, type DeliverFailure, type Disposition } from "./worker.ts";
import { toJson } from "./json.ts";

const NS_PER_MS = 1_000_000n;
const ms = (ns: bigint): number => Number(ns / NS_PER_MS);
const range = (loMs: number, hiMs: number, what: string) => (ns: bigint): string | undefined => {
  const v = ms(ns);
  return v < loMs || v > hiMs ? `must be ${what}` : undefined;
};

const POOL_ID_RE = /^[0-9A-Za-z_-]{1,17}$/;
const POOL_CODE_RE = /^[0-9A-Za-z_-]{1,100}$/;
const LITERAL_PATH_RE = /^(\/[A-Za-z0-9._~-]+)+$/;
const LOCAL_SIGNING_KEY = "local-dev-workflow-webhook-signing-key";

/** Declared configuration settings of the `workflow` component. */
export const WorkflowSettings = {
  DELIVERY_BUDGET: Setting.duration(
    "workflow.delivery-budget",
    "How long one dispatch delivery keeps advancing goto transitions before handing over.",
  )
    .checked(range(0, 10 * 60_000, "from 0s to 10m"))
    .default(10_000_000_000n),
  MAX_SLEEP_HOP: Setting.duration(
    "workflow.max-sleep-hop",
    "Maximum delay of a single scheduled wake-up dispatch job; longer sleeps chain hops to stay in recent platform partitions.",
  )
    .checked(range(3_600_000, 720 * 3_600_000, "from 1h to 720h"))
    .default(168n * 3_600_000_000_000n),
  MAX_PAYLOAD_BYTES: Setting.integer(
    "workflow.max-payload-bytes",
    "Maximum serialized JSON size in bytes for workflow input, state data, output, and resume payloads.",
  )
    .checked((v) => (v < 1024 || v > 1 << 20 ? "must be from 1024 to 1048576" : undefined))
    .default(65536),
  PROGRESS_INTERVAL: Setting.duration(
    "workflow.progress-interval",
    "Shortest interval between progress pushes for one run on non-state-change transitions.",
  )
    .checked(range(0, 60_000, "from 0s to 1m"))
    .default(1_000_000_000n),
  DISPATCH_POOL_ID: Setting.string(
    "workflow.dispatch-pool-id",
    "Optional platform dispatch pool id for workflow jobs ([0-9A-Za-z_-]{1,17}).",
  ).optional(),
  DISPATCH_POOL_CODE: Setting.string(
    "workflow.dispatch-pool-code",
    "Optional platform dispatch pool code for workflow jobs ([0-9A-Za-z_-]{1,100}); cannot be combined with workflow.dispatch-pool-id.",
  ).optional(),
  REPAIR_INTERVAL: Setting.duration(
    "workflow.repair-interval",
    "How often the repair loop checks for overdue runs whose wake-up job was lost (0s disables, otherwise 30s to 24h).",
  )
    .checked((ns) => {
      const v = ms(ns);
      return v === 0 || (v >= 30_000 && v <= 24 * 3_600_000) ? undefined : "must be 0s (disabled) or between 30s and 24h";
    })
    .default(300_000_000_000n),
  REPAIR_GRACE: Setting.duration(
    "workflow.repair-grace",
    "How long past wake_at an active run must be before the repair loop intervenes.",
  )
    .checked(range(10_000, 24 * 3_600_000, "from 10s to 24h"))
    .default(120_000_000_000n),
  WEBHOOK_PUBLIC_BASE_URL: Setting.string(
    "workflow.webhook-public-base-url",
    "Public base URL used when minting signed POST webhook callback URLs for external systems.",
  ).optional(),
  WEBHOOK_SIGNING_KEY: Setting.secret(
    "workflow.webhook-signing-key",
    "HMAC-SHA256 signing key for signed POST webhook callback URLs (required outside local and test when webhooks are enabled).",
  ).optional(),
} as const;

export interface WorkflowModuleOptions {
  /** Literal path prefix of the signed webhook route (default `/workflow-webhooks`). */
  readonly webhookPrefix?: string;
}

/** Structural interface satisfied by `@seroni/partitions`'s `Partitions`. */
export interface PartitionRegistry {
  tables(): readonly string[];
}

/** What `build` works with. */
export interface BuildWorkflowsOptions {
  /** The database the `fw_workflow_*` tables are in (the default instance). */
  readonly db?: Db;
  /** The partition manager, which must have been given `tables(retention)`. */
  readonly partitions?: PartitionRegistry;
  /** Puts the repair loop behind a service lock (`lockGate(store, LockKey.service(REPAIR_LOCK_NAME), REPAIR_LEASE_MS)`). */
  readonly lockGate?: LoopGate;
  /** Delivers the workflows' jobs in this process; allowed only when APP_ENV is `local` or `test`. */
  readonly localDelivery?: boolean;
  /** Enables signed POST webhook callbacks behind this required rate-limiting middleware. */
  readonly webhooks?: { readonly limit: HttpMiddleware };
  /** Pushes `workflow.changed` when a run moves: `pushes.forModules()` of `@seroni/push-server`. */
  readonly pushes?: WorkflowPushes;
  /** The longest wait before the repair loop's first pass (default one minute). */
  readonly repairFirstDelayMs?: number;
}

/** Handles returned when `workflowModule()` is registered with `App.declare(...).module(...)`. */
export interface WorkflowDeclared {
  readonly deliveryBudget: SettingHandle<bigint, "present">;
  readonly maxSleepHop: SettingHandle<bigint, "present">;
  readonly maxPayloadBytes: SettingHandle<number, "present">;
  readonly progressInterval: SettingHandle<bigint, "present">;
  readonly dispatchPoolId: SettingHandle<string, "optional">;
  readonly dispatchPoolCode: SettingHandle<string, "optional">;
  readonly repairInterval: SettingHandle<bigint, "present">;
  readonly repairGrace: SettingHandle<bigint, "present">;
  readonly webhookPublicBaseUrl: SettingHandle<string, "optional">;
  readonly webhookSigningKey: SettingHandle<Secret, "optional">;
  build(boot: Boot, opts: BuildWorkflowsOptions): Promise<Result<Workflows, StartupError>>;
}

/** Declares the `workflow` module: its migration set and the `workflow.*` settings. */
export function workflowModule(opts: WorkflowModuleOptions = {}): Module<WorkflowDeclared> {
  return {
    id: MODULE_ID,
    declare(d: Declarations): WorkflowDeclared {
      d.claimComponent("workflow");
      d.migrations(WORKFLOW_MIGRATIONS);
      const declared: WorkflowDeclared = {
        deliveryBudget: d.setting(WorkflowSettings.DELIVERY_BUDGET),
        maxSleepHop: d.setting(WorkflowSettings.MAX_SLEEP_HOP),
        maxPayloadBytes: d.setting(WorkflowSettings.MAX_PAYLOAD_BYTES),
        progressInterval: d.setting(WorkflowSettings.PROGRESS_INTERVAL),
        dispatchPoolId: d.setting(WorkflowSettings.DISPATCH_POOL_ID),
        dispatchPoolCode: d.setting(WorkflowSettings.DISPATCH_POOL_CODE),
        repairInterval: d.setting(WorkflowSettings.REPAIR_INTERVAL),
        repairGrace: d.setting(WorkflowSettings.REPAIR_GRACE),
        webhookPublicBaseUrl: d.setting(WorkflowSettings.WEBHOOK_PUBLIC_BASE_URL),
        webhookSigningKey: d.setting(WorkflowSettings.WEBHOOK_SIGNING_KEY),
        build: (boot, buildOpts) => buildWorkflows(declared, opts, boot, buildOpts),
      };
      return declared;
    },
  };
}

/** The default module (webhook prefix `/workflow-webhooks`). */
export const WorkflowModule: Module<WorkflowDeclared> = workflowModule();

function counter(boot: Boot, add: (m: string) => void, name: string, help: string, ...labels: string[]): CounterFamily {
  try {
    return boot.metrics.counter(name, help, ...labels);
  } catch (e: unknown) {
    add(e instanceof Error ? e.message : String(e));
    return boot.metrics.counter("fw_workflow_unregistered_total", "Never used.");
  }
}

function timer(boot: Boot, add: (m: string) => void, name: string, help: string): TimerFamily {
  try {
    return boot.metrics.timer(name, help, ["workflow", "state"]);
  } catch (e: unknown) {
    add(e instanceof Error ? e.message : String(e));
    return boot.metrics.timer("fw_workflow_unregistered_seconds", "Never used.");
  }
}

function validBaseUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname !== "" && u.username === "" && u.password === "";
  } catch {
    return false;
  }
}

async function buildWorkflows(
  declared: WorkflowDeclared,
  mod: WorkflowModuleOptions,
  boot: Boot,
  opts: BuildWorkflowsOptions,
): Promise<Result<Workflows, StartupError>> {
  const problems: StartupProblem[] = [];
  const add = (key: string, message: string): void => {
    problems.push({ module: MODULE_ID, key, message });
  };
  const addMetric = (message: string): void => add("metrics", message);

  if (opts.db === undefined) add("database", "build needs the default database instance");
  if (opts.partitions === undefined) {
    add("partitions", "build needs the partition manager with tables(...) registered");
  } else {
    const managed = opts.partitions.tables();
    for (const t of PARTITIONED_TABLES) {
      if (!managed.includes(t)) {
        add("partitions", `table ${t} must be registered with the partition manager (add tables(retention) to buildPartitions, and build the partitions before this module)`);
      }
    }
  }

  const poolId = boot.read(declared.dispatchPoolId);
  const poolCode = boot.read(declared.dispatchPoolCode);
  if (poolId !== undefined && poolId !== "" && !POOL_ID_RE.test(poolId)) {
    add("workflow.dispatch-pool-id", "must match [0-9A-Za-z_-]{1,17}");
  }
  if (poolCode !== undefined && poolCode !== "" && !POOL_CODE_RE.test(poolCode)) {
    add("workflow.dispatch-pool-code", "must match [0-9A-Za-z_-]{1,100}");
  }
  if (poolId !== undefined && poolId !== "" && poolCode !== undefined && poolCode !== "") {
    add("workflow.dispatch-pool-code", "cannot be set together with workflow.dispatch-pool-id");
  }

  const env = boot.appEnv;
  const isLocal = env === "local" || env === "test";
  const local = opts.localDelivery === true;
  if (local && !isLocal) {
    add(
      "localDelivery",
      `local workflow delivery is allowed only when APP_ENV is local or test (it is '${env}'); in every other environment the platform delivers the jobs to the integration module's receivers (serveWorkflows)`,
    );
  }

  let webhook: WebhookConfig | undefined;
  if (opts.webhooks !== undefined) {
    const prefix = mod.webhookPrefix ?? DEFAULT_WEBHOOK_PREFIX;
    if (!LITERAL_PATH_RE.test(prefix)) add("webhookPrefix", `the prefix ${JSON.stringify(prefix)} must be literal path segments`);
    const base = boot.read(declared.webhookPublicBaseUrl) ?? "";
    if (base !== "") {
      if (!validBaseUrl(base)) {
        add("workflow.webhook-public-base-url", "must be an absolute http(s) URL with a host and no user info");
      }
    } else if (!isLocal) {
      add("workflow.webhook-public-base-url", "required outside local and test when workflow webhooks are enabled");
    }
    const secret = boot.read(declared.webhookSigningKey);
    let key = "";
    if (secret !== undefined && !secret.isEmpty()) key = secret.reveal();
    else if (!isLocal) add("workflow.webhook-signing-key", "required outside local and test when workflow webhooks are enabled");
    else key = LOCAL_SIGNING_KEY;
    webhook = { baseUrl: base === "" ? "http://localhost" : base, prefix, key: Buffer.from(key, "utf8"), limit: opts.webhooks.limit };
  }

  const metrics = {
    started: counter(boot, addMetric, "fw_workflow_started_total", "Workflow runs that started executing.", "workflow"),
    finished: counter(boot, addMetric, "fw_workflow_finished_total", "Workflow runs that reached a terminal state.", "workflow", "state"),
    transitions: counter(boot, addMetric, "fw_workflow_transitions_total", "Workflow state transitions by outcome.", "workflow", "state", "outcome"),
    stateTime: timer(boot, addMetric, "fw_workflow_state_duration_seconds", "Duration of workflow state executions."),
    waitTime: timer(boot, addMetric, "fw_workflow_wait_duration_seconds", "How long workflow runs spent waiting before resume or timeout."),
    repaired: counter(boot, addMetric, "fw_workflow_repaired_total", "Stranded workflow runs advanced by the repair loop.", "workflow"),
  };

  if (problems.length > 0) return err(startupError(problems));

  const repairEveryMs = ms(boot.read(declared.repairInterval));
  const core: EngineCore = {
    appName: boot.appName,
    env,
    db: opts.db as Db,
    clock: boot.clock,
    ids: boot.ids,
    logger: boot.logger,
    outbox: new OutboxWriter(boot.ids, boot.clock),
    events: new Events(boot.ids, boot.clock),
    budgetMs: ms(boot.read(declared.deliveryBudget)),
    maxSleepHopMs: ms(boot.read(declared.maxSleepHop)),
    maxPayload: boot.read(declared.maxPayloadBytes),
    poolId: poolId === "" ? undefined : poolId,
    poolCode: poolCode === "" ? undefined : poolCode,
    repairGraceMs: ms(boot.read(declared.repairGrace)),
    pushes: opts.pushes,
    pushEveryMs: ms(boot.read(declared.progressInterval)),
    metrics,
    defs: new Map(),
    application: boot.appName,
    target: "",
  };

  let driver: LocalDriver | undefined;
  if (local) {
    core.target = LOCAL_TARGET;
    driver = new LocalDriver(core);
    boot.logger.info(
      "workflows are delivered in this process by the local driver (workflow localDelivery): in production the platform delivers them",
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
        const pass = await repairPass(core, tick.signal);
        return pass.failures.length === 0 ? ok(undefined) : err(pass.failures.join("; "));
      },
    );
  }
  return ok(new Workflows(core, driver, webhook));
}

/**
 * The built durable-workflow engine: registers kinds, starts, resumes and cancels runs as plan
 * steps, runs the states (`deliver`), reads runs, and carries the operator interventions.
 */
export class Workflows implements DispatchConsumer {
  readonly module = MODULE_ID;
  readonly endpoint = ENDPOINT_NAME;
  readonly #core: EngineCore;
  readonly #driver: LocalDriver | undefined;
  readonly #webhook: WebhookConfig | undefined;
  readonly #routes: readonly Route[];

  /** @internal */
  constructor(core: EngineCore, driver: LocalDriver | undefined, webhook: WebhookConfig | undefined) {
    this.#core = core;
    this.#driver = driver;
    this.#webhook = webhook;
    this.#routes = webhook === undefined ? [] : buildWebhookRoutes(core, webhook);
  }

  /** @internal */
  get _core(): EngineCore {
    return this.#core;
  }

  /**
   * Validates and registers a workflow definition. Every graph, naming and limit problem is
   * reported at once; a name registered twice is a problem too.
   */
  register<I, D, O>(builder: WorkflowBuilder<I, D, O>): Result<void, StartupError> {
    const compiled = builder.compile();
    const probs = compiled.validate();
    const name = compiled.def.spec.name;
    if (this.#core.defs.has(name)) probs.push(`workflow ${JSON.stringify(name)} is already registered`);
    if (probs.length > 0) {
      return err(startupError(probs.map((message) => ({ module: MODULE_ID, key: "register", message }))));
    }
    this.#core.defs.set(name, compiled.def);
    return ok(undefined);
  }

  /** The signed webhook route (empty unless built with `webhooks`); mount it in `compileApp`. */
  routes(): readonly Route[] {
    return this.#routes;
  }

  /** The application's code: its name until `deliverTo` gives the code on the platform. */
  get application(): string {
    return this.#core.application;
  }

  /**
   * Prepares a run for `ctx`'s client, started by `ctx`'s principal. Call it in a use case's
   * `execute` and add the result to the plan with `started.addTo(plan)`; it writes nothing itself.
   */
  start<I, D, O>(ctx: Context, kind: WorkflowKind<I, D, O>, input: I, opts?: StartOptions): Result<Started, UseCaseError> {
    return startRun(this.#core, ctx, kind, input, opts);
  }

  /** Prepares a typed signal; `resumed.addTo(plan)` commits it with the use case's own change. */
  resume<T>(
    ctx: Context,
    token: TokenRef<T> | string,
    payload: T,
    opts?: { readonly requireActive?: boolean },
  ): Result<Resumed, UseCaseError> {
    return resumeToken(this.#core, ctx, token, payload, opts);
  }

  /** Prepares a cancel mark for a run of `ctx`'s client. */
  cancel(ctx: Context, runId: string, reason = ""): Result<Cancelled, UseCaseError> {
    return cancelRun(this.#core, ctx, runId, reason);
  }

  /**
   * Runs what one dispatch job asks for. An error
   * means the delivery could not be recorded (the platform delivers the job again).
   */
  async deliver(ctx: Context, delivery: Delivery, signal?: AbortSignal): Promise<Result<Disposition, DeliverFailure>> {
    const res = await deliverRun(this.#core, ctx, delivery, signal);
    return res.ok ? ok(res.value.answer) : err(res.error);
  }

  jobPattern(application: string): string {
    return jobCodePattern(application);
  }

  /**
   * Handles the body of one dispatch job: `deliver` behind the checks of the payload. In production
   * the platform delivers the jobs to the integration module's receivers, which call it (`serveWorkflows`).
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
    const delayMs = out.value.retryInMs ?? 0;
    return ok(delayMs > 0 ? { kind: "defer", delayMs } : { kind: "ack" });
  }

  /** Tells the engine where the platform delivers its jobs; refused when it delivers them itself. */
  deliverTo(application: string, targetUrl: string): Result<void, string> {
    if (this.#driver !== undefined) {
      return err("the module was built with localDelivery and delivers the workflows' dispatch jobs in this process; the platform cannot deliver them too");
    }
    if (application === "" || targetUrl === "") return err("deliverTo needs the application code and the target URL");
    try {
      const u = new URL(targetUrl);
      if ((u.protocol !== "http:" && u.protocol !== "https:") || u.hostname === "") throw new Error("not http(s)");
    } catch {
      return err("the target URL must be an absolute http(s) URL");
    }
    this.#core.application = application;
    this.#core.target = targetUrl;
    return ok(undefined);
  }

  /**
   * Registers the `workflows` hooks of a client's offboarding: the export writes its runs and their
   * transitions as NDJSON, the purge clears its rows from all six tables. Call it while building.
   */
  registerClientLifecycle(registry: LifecycleHooks): Result<void, StartupError> {
    return registerLifecycle(registry);
  }

  /** Whether the engine delivers its own jobs (APP_ENV local or test). */
  deliversLocally(): boolean {
    return this.#driver !== undefined;
  }

  /** One poll of the local driver now: delivers every due job; how many deliveries. */
  async pollLocal(): Promise<Result<number, string>> {
    if (this.#driver === undefined) return err("the module was not built with localDelivery");
    return this.#driver.poll();
  }

  /** One pass of the repair loop now. */
  repair(): Promise<{ readonly repaired: number; readonly failures: readonly string[] }> {
    return repairPass(this.#core);
  }

  // ---- reads and operator operations ----

  view(ctx: Context, runId: string): Promise<Result<RunView | undefined, UseCaseError>> {
    return viewRun(this.#core, ctx, runId);
  }

  /** The same across clients, for platform operators; the caller checks the permission. */
  viewAnyClient(ctx: Context, runId: string): Promise<Result<RunView | undefined, UseCaseError>> {
    return viewRun(this.#core, ctx, runId, true);
  }

  detail(ctx: Context, runId: string, allClients = false): Promise<Result<RunDetail | undefined, UseCaseError>> {
    return detailRun(this.#core, ctx, runId, allClients);
  }

  /** Input, data, pinned flags and output: the caller holds the inspect-payload permission; audited. */
  payload(ctx: Context, runId: string, allClients = false): Promise<Result<PayloadView | undefined, UseCaseError>> {
    return payloadOf(this.#core, ctx, runId, allClients);
  }

  list(ctx: Context, filter: ListFilter = {}): Promise<Result<ListPage, UseCaseError>> {
    return listRuns(this.#core, ctx, filter);
  }

  pendingWaits(ctx: Context, filter: PendingWaitsFilter = {}): Promise<Result<readonly PendingWait[], UseCaseError>> {
    return pendingWaits(this.#core, ctx, filter);
  }

  operatorRetry(ctx: Context, runId: string, reason = "", allClients = false): Promise<Result<RunView, UseCaseError>> {
    return operatorRetry(this.#core, ctx, runId, reason, allClients);
  }

  operatorCancel(ctx: Context, runId: string, reason = "", allClients = false): Promise<Result<RunView, UseCaseError>> {
    return operatorCancel(this.#core, ctx, runId, reason, allClients);
  }

  operatorWake(ctx: Context, runId: string, allClients = false): Promise<Result<RunView, UseCaseError>> {
    return operatorWake(this.#core, ctx, runId, allClients);
  }

  operatorSignal(
    ctx: Context,
    runId: string,
    token: string,
    payload: unknown,
    reason = "",
    allClients = false,
  ): Promise<Result<RunView, UseCaseError>> {
    return operatorSignal(this.#core, ctx, runId, token, toJson(payload), reason, allClients);
  }

  /** Summaries of the registered workflows, in registration order, with their Mermaid diagrams. */
  definitions(): readonly DefinitionSummary[] {
    return definitionSummaries(this.#core);
  }

  /** The deterministic Mermaid `stateDiagram-v2` of a registered workflow; empty for an unknown one. */
  mermaid(workflow: string): string {
    const def = this.#core.defs.get(workflow);
    return def === undefined ? "" : mermaidOf(def.spec, def.stateOrder, def.states);
  }

  /** Mints a signed POST callback URL that resumes `token` of `ctx`'s client; needs `webhooks`. */
  webhookUrl(ctx: Context, token: string, expiresMs: number): Result<SignedWebhookURL, UseCaseError> {
    if (this.#webhook === undefined) {
      return err(internalUseCaseError("WORKFLOW_NOT_ENABLED", "workflow: webhookUrl needs the module built with webhooks"));
    }
    return mintWebhookUrl(this.#core, this.#webhook, ctx, token, expiresMs);
  }
}
