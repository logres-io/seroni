import {
  ApplicationCode,
  LockKey,
  Setting,
  between,
  err,
  formatNanos,
  formatRfc3339,
  instantFromMillis,
  ok,
  startupError,
  type Boot,
  type Clock,
  type Command,
  type Declarations,
  type Module,
  type Principal,
  type Result,
  Secret,
  type SettingHandle,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import { tableExists, type Db } from "@seroni/db";
import type { Route } from "@seroni/http";
import { ServiceClient, type HttpTransport } from "@seroni/httpclient";
import { lockGate, type LockStore } from "@seroni/locks";
import { LOGRES_MIGRATION_SET, purgeDispatchOnce } from "./migrations.ts";
import {
  PlatformClient,
  createOutboxHealthCheck,
  type PlatformSyncOptions,
} from "./platform.ts";
import {
  formatSyncReport,
  validateDefinitionsCatalog,
  type DefinitionsCatalog,
  type PushJwks,
  type PushRuleDef,
  type SyncReport,
} from "./definitions.ts";
import { Receivers, servicePrincipalOf, type JobTypeEntry, type ServiceTokenProvider } from "./receivers.ts";
import type { JobType } from "@seroni/usecase";
import type { ContributedDefinitions, ServingPlatform } from "./serve.ts";
import type { ReceiverGateConfig } from "./signature.ts";

export const FLOWCATALYST_MODULE_ID = "flowcatalyst";

const MS = 1_000_000n;
const LITERAL_PATH = /^(\/[A-Za-z0-9._~-]+)+$/;
const positive = (v: bigint): string | undefined => (v > 0n ? undefined : "must be positive");

/**
 * The `logres.*` settings (flowcatalyst contract sections 1 and 4; config-and-code section 3.5). Each is also
 * read as `flowcatalyst.<rest>`, its legacy key (section 8a), with one warning at start-up.
 */
export const flowcatalystSettings = {
  enabled: Setting.boolean(
    "logres.enabled",
    "Whether the Logres module is active; when false no setting below is needed.",
  ).legacy("flowcatalyst.enabled").default(true),
  baseUrl: Setting.url("logres.base-url", "Base URL of the Logres platform. Required while enabled.").legacy("flowcatalyst.base-url").optional(),
  application: Setting.string(
    "logres.application",
    "This application's code on the platform, [a-z][a-z0-9-]*. Required while enabled.",
  ).legacy("flowcatalyst.application").optional(),
  clientId: Setting.string(
    "logres.client-id",
    "OAuth client id of the application's service account. Required while enabled.",
  ).legacy("flowcatalyst.client-id").optional(),
  clientSecret: Setting.secret(
    "logres.client-secret",
    "OAuth client secret of the application's service account. Required while enabled.",
  ).legacy("flowcatalyst.client-secret").optional(),
  timeout: Setting.duration("logres.timeout", "Timeout of requests to the platform.").legacy("flowcatalyst.timeout")
    .checked(positive)
    .default(30_000n * MS),
  subscriptionTargetBaseUrl: Setting.url(
    "logres.subscription-target-base-url",
    "Base URL that subscription targets given as a path resolve against: the address the platform reaches this service at.",
  ).legacy("flowcatalyst.subscription-target-base-url").optional(),
  syncOnBoot: Setting.boolean(
    "logres.sync.on-boot",
    "Sync definitions to the platform at start-up. Normally the deploy runs 'sync' instead.",
  ).legacy("flowcatalyst.sync.on-boot").default(false),
  outboxStaleAfter: Setting.duration(
    "logres.outbox.stale-after",
    "The 'outbox' health check is down when the oldest undelivered outbox row is older than this.",
  ).legacy("flowcatalyst.outbox.stale-after")
    .checked(positive)
    .default(300_000n * MS),
  receiversEnabled: Setting.boolean("logres.receivers.enabled", "Mount the receiver routes.").legacy("flowcatalyst.receivers.enabled").default(true),
  receiversPath: Setting.string(
    "logres.receivers.path",
    "Path prefix of the receivers: {path}/dispatch and {path}/scheduled-jobs.",
  ).legacy("flowcatalyst.receivers.path")
    .checked((p) =>
      LITERAL_PATH.test(p) ? undefined : "must be a path of literal segments starting with '/' and without a trailing '/'",
    )
    .default("/fc"),
  receiversSigningSecret: Setting.secret(
    "logres.receivers.signing-secret",
    "The shared signing secret of the service account that signs deliveries to this application; used by each receiver without its own. Required for a receiver with handlers when require-signature is true and it has no secret of its own.",
  ).legacy("flowcatalyst.receivers.signing-secret").optional(),
  receiversBearerToken: Setting.secret(
    "logres.receivers.bearer-token",
    "Shared bearer token; when set, deliveries must also carry 'Authorization: Bearer <token>' (AND-ed with the signature).",
  ).legacy("flowcatalyst.receivers.bearer-token").optional(),
  receiversDispatchSigningSecret: Setting.secret(
    "logres.receivers.dispatch.signing-secret",
    "Signing secret for deliveries to the dispatch receiver (the subscription's or connection's service account). Falls back to logres.receivers.signing-secret.",
  ).legacy("flowcatalyst.receivers.dispatch.signing-secret").optional(),
  receiversDispatchBearerToken: Setting.secret(
    "logres.receivers.dispatch.bearer-token",
    "Bearer token for the dispatch receiver. Falls back to logres.receivers.bearer-token.",
  ).legacy("flowcatalyst.receivers.dispatch.bearer-token").optional(),
  receiversJobsSigningSecret: Setting.secret(
    "logres.receivers.scheduled-jobs.signing-secret",
    "Signing secret for deliveries to the scheduled-job receiver (the application's service account). Falls back to logres.receivers.signing-secret.",
  ).legacy("flowcatalyst.receivers.scheduled-jobs.signing-secret").optional(),
  receiversJobsBearerToken: Setting.secret(
    "logres.receivers.scheduled-jobs.bearer-token",
    "Bearer token for the scheduled-job receiver. Falls back to logres.receivers.bearer-token.",
  ).legacy("flowcatalyst.receivers.scheduled-jobs.bearer-token").optional(),
  receiversRequireSignature: Setting.boolean(
    "logres.receivers.require-signature",
    "Refuse unsigned deliveries. False accepts them (start-up logs a warning).",
  ).legacy("flowcatalyst.receivers.require-signature").default(true),
  receiversDispatchTimeout: Setting.duration(
    "logres.receivers.dispatch-timeout",
    "How long a dispatch-job handler may run before it is cancelled and the platform is answered 503.",
  ).legacy("flowcatalyst.receivers.dispatch-timeout")
    .checked(positive)
    .default(25_000n * MS),
  receiversJobTimeout: Setting.duration(
    "logres.receivers.job-timeout",
    "How long a scheduled job may run when its firing has no timeoutSeconds.",
  ).legacy("flowcatalyst.receivers.job-timeout")
    .checked(positive)
    .default(600_000n * MS),
  receiversJobLockLease: Setting.duration(
    "logres.receivers.job-lock-lease",
    "Lease of the scheduled-job overlap lock: how long a crashed run blocks the next one (1s to 24h).",
  ).legacy("flowcatalyst.receivers.job-lock-lease")
    .checked(between(1_000n * MS, 86_400_000n * MS, formatNanos))
    .default(600_000n * MS),
  receiversCompletionRetryDelay: Setting.duration(
    "logres.receivers.completion-retry-delay",
    "Wait before the first retry of a failed scheduled-job completion call (0 to 1m).",
  ).legacy("flowcatalyst.receivers.completion-retry-delay")
    .checked(between(0n, 60_000n * MS, formatNanos))
    .default(1_000n * MS),
  receiversOnceRetention: Setting.duration(
    "logres.receivers.once-retention",
    "How long Once keeps its records; older rows are purged.",
  ).legacy("flowcatalyst.receivers.once-retention")
    .checked(positive)
    .default(2_592_000_000n * MS),
  receiversOncePurgeInterval: Setting.duration(
    "logres.receivers.once-purge-interval",
    "How often the background purge of old fw_dispatch_once rows runs.",
  ).legacy("flowcatalyst.receivers.once-purge-interval")
    .checked(positive)
    .default(3_600_000n * MS),
} as const;

/** What the module needs of the push module; `Pushes` of `@seroni/push-server` is one. */
export interface PushGatewaySource {
  /** The declared topic rules and the JWKS of the public ticket keys. */
  gatewaySync(): { readonly rules: readonly PushRuleDef[]; readonly keys: unknown };
}

export interface FlowCatalystBuildOptions {
  /** What the platform is told (`sync`); the application comes from `logres.application`. */
  readonly definitions?: Omit<DefinitionsCatalog, "application">;
  /** The push module: `sync` and the sync on boot also send the Logres push gateway its rules and keys. */
  readonly pushes?: PushGatewaySource;
  /** Gives the `outbox` health check and the purge of old `fw_dispatch_once` rows. */
  readonly db?: Db;
  /** The overlap lock of scheduled jobs and the gate of the purge. */
  readonly lockStore?: LockStore;
  readonly syncOptions?: PlatformSyncOptions;
  /** Test seam: the transport to the platform. */
  readonly transport?: HttpTransport;
}

/** The `serve*` functions of the sub-paths (`@seroni/logres/longrun`, ...) connect a module to it. */
export interface FlowCatalystBuilt extends ServingPlatform {
  readonly platform: PlatformClient;
  /**
   * The base URL of the platform's push gateway, `{logres.base-url}/api`: where a push reader subscribes and
   * listens (`POST {base}/push/subscriptions`, `GET {base}/push/stream`). A server-rendered page listens there from the
   * browser, so the build function hands it to the UI module, `ui.build(boot, { pushGateway: platform.pushBaseUrl })`,
   * which does not depend on this module (Go `Platform.PushBaseURL`). `undefined` while the module is disabled: the
   * UI module is then built without a gateway and its pages use the polling bridge.
   *
   * It is the address this service calls the platform at. A deployment whose service reaches the platform over an
   * internal address gives the UI module the public one from its own configuration instead: a browser has to reach it.
   */
  readonly pushBaseUrl: string | undefined;
  /** The application's client-credentials token, cached until shortly before it expires. */
  accessToken(): Promise<Result<Secret, string>>;
  hasSubscription(code: string): boolean;
  /** The receivers' routes; none when the platform or the receivers are off. */
  readonly routes: readonly Route[];
  /** Runs the `sync` command in process (what `sync [--dry-run]` calls). */
  sync(args?: readonly string[]): Promise<number>;
  /**
   * The application's declared job types (write-path contract section 7b), sorted by code: those `definitions.jobTypes`
   * declares (none while the module is disabled, as for the other definitions) and those the receivers take
   * (`receivers.onJob`), one entry per code. Complete once every handler is registered.
   */
  jobTypes(): readonly JobTypeEntry[];
}

export interface FlowCatalystDeclared {
  build(boot: Boot, opts?: FlowCatalystBuildOptions): Result<FlowCatalystBuilt, StartupError>;
}

type H<T, P extends "present" | "optional"> = SettingHandle<T, P>;

interface Handles {
  readonly enabled: H<boolean, "present">;
  readonly baseUrl: H<string, "optional">;
  readonly application: H<string, "optional">;
  readonly clientId: H<string, "optional">;
  readonly clientSecret: H<Secret, "optional">;
  readonly timeout: H<bigint, "present">;
  readonly target: H<string, "optional">;
  readonly syncOnBoot: H<boolean, "present">;
  readonly staleAfter: H<bigint, "present">;
  readonly rEnabled: H<boolean, "present">;
  readonly rPath: H<string, "present">;
  readonly rSecret: H<Secret, "optional">;
  readonly rBearer: H<Secret, "optional">;
  readonly rDispatchSecret: H<Secret, "optional">;
  readonly rDispatchBearer: H<Secret, "optional">;
  readonly rJobsSecret: H<Secret, "optional">;
  readonly rJobsBearer: H<Secret, "optional">;
  readonly rRequire: H<boolean, "present">;
  readonly rDispatchTimeout: H<bigint, "present">;
  readonly rJobTimeout: H<bigint, "present">;
  readonly rLockLease: H<bigint, "present">;
  readonly rRetryDelay: H<bigint, "present">;
  readonly rOnceRetention: H<bigint, "present">;
  readonly rOncePurge: H<bigint, "present">;
}

const ms = (ns: bigint): number => Number(ns / MS);

function isHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname !== "";
  } catch {
    return false;
  }
}

/** A client-credentials access token, cached until a little before it expires; never logged. */
function serviceTokenProvider(
  client: ServiceClient,
  clientId: string,
  secret: () => string,
  clock: Clock,
): ServiceTokenProvider {
  let cached: { readonly token: string; readonly untilMs: number } | undefined;
  return async () => {
    const now = clock.monotonicMs();
    if (cached !== undefined && now < cached.untilMs) return ok(cached.token);
    const res = await client.post("/oauth/token", {
      form: { grant_type: "client_credentials", client_id: clientId, client_secret: secret() },
    });
    if (!res.ok) return err(`platform token request failed: ${res.error.kind}`);
    if (res.value.status < 200 || res.value.status >= 300) {
      return err(`platform token request returned HTTP ${res.value.status}`);
    }
    const body = res.value.json<{ access_token?: unknown; expires_in?: unknown }>();
    if (!body.ok || typeof body.value.access_token !== "string" || body.value.access_token === "") {
      return err("platform token response is not a token");
    }
    const ttlSec = typeof body.value.expires_in === "number" && body.value.expires_in > 0 ? body.value.expires_in : 300;
    cached = {
      token: body.value.access_token,
      untilMs: now + Math.max(1_000, ttlSec * 1_000 - Math.min(30_000, (ttlSec * 1_000) / 10)),
    };
    return ok(cached.token);
  };
}

function buildFlowCatalyst(
  h: Handles,
  boot: Boot,
  opts: FlowCatalystBuildOptions,
): Result<FlowCatalystBuilt, StartupError> {
  const problems: StartupProblem[] = [];
  const bad = (key: string, message: string): void => {
    problems.push({
      module: FLOWCATALYST_MODULE_ID,
      ...(key !== "" ? { key } : {}),
      message: `module '${FLOWCATALYST_MODULE_ID}'${key !== "" ? `: key '${key}'` : ""}: ${message}`,
    });
  };
  const enabled = boot.read(h.enabled);
  const baseUrl = boot.read(h.baseUrl)?.trim().replace(/\/+$/, "") ?? "";
  const application = boot.read(h.application)?.trim() ?? "";
  const clientId = boot.read(h.clientId)?.trim() ?? "";
  const clientSecret = boot.read(h.clientSecret)?.reveal() ?? "";
  const target = boot.read(h.target)?.trim() ?? "";
  const prefix = boot.read(h.rPath);

  if (target !== "" && !isHttpUrl(target)) {
    bad("logres.subscription-target-base-url", "must be an absolute http or https URL");
  }
  const gateway = opts.pushes?.gatewaySync();
  if (gateway !== undefined && opts.definitions?.push !== undefined) {
    bad("", "the push rules are given twice: by the push module (pushes) and in definitions.push; keep one");
  }
  if (enabled) {
    if (baseUrl === "") bad("logres.base-url", "required while logres.enabled is true");
    else if (!isHttpUrl(baseUrl)) bad("logres.base-url", "must be an absolute http or https URL");
    if (application === "") bad("logres.application", "required while logres.enabled is true");
    else if (!ApplicationCode.parse(application).ok) bad("logres.application", "must match [a-z][a-z0-9-]*");
    if (clientId === "") bad("logres.client-id", "required while logres.enabled is true");
    if (clientSecret === "") bad("logres.client-secret", "required while logres.enabled is true");
  }

  const app = ApplicationCode.parse(application).ok ? application : "app";
  let catalog: DefinitionsCatalog = {
    application: app,
    ...(opts.definitions ?? {}),
    ...(gateway !== undefined ? { push: { rules: gateway.rules, keys: gateway.keys as PushJwks } } : {}),
  };
  let declaredJobTypes: readonly JobType<unknown>[] = [];
  if (enabled && problems.length === 0) {
    const valid = validateDefinitionsCatalog(catalog, {
      subscriptionTargetBaseUrl: target === "" ? null : target,
      receiversPath: prefix,
      receiversEnabled: boot.read(h.rEnabled),
      hasAnyScheduledJobHandler: true,
      ...(opts.syncOptions ?? {}),
    });
    if (!valid.ok) for (const m of valid.error) bad("", m);
    else declaredJobTypes = valid.value.jobTypes;
  }
  if (problems.length > 0) return err(startupError(problems));

  const timeoutMs = ms(boot.read(h.timeout));
  const requireSignature = boot.read(h.rRequire);
  /** The receiver's own value, else the shared one; a blank value counts as unset. */
  const effective = (own: H<Secret, "optional">, shared: H<Secret, "optional">): string | null => {
    for (const handle of [own, shared]) {
      const v = boot.read(handle)?.reveal() ?? "";
      if (v.trim() !== "") return v;
    }
    return null;
  };
  const gateOf = (secret: H<Secret, "optional">, bearer: H<Secret, "optional">): ReceiverGateConfig => ({
    signingSecret: effective(secret, h.rSecret),
    bearerToken: effective(bearer, h.rBearer),
    requireSignature,
    clock: boot.clock,
  });
  const dispatchGate = gateOf(h.rDispatchSecret, h.rDispatchBearer);
  const scheduledJobsGate = gateOf(h.rJobsSecret, h.rJobsBearer);
  const receiversOn = enabled && boot.read(h.rEnabled);

  const httpBase = enabled ? baseUrl : "http://flowcatalyst.invalid";
  const http = new ServiceClient({
    name: "flowcatalyst",
    baseUrl: httpBase,
    requestTimeoutMs: timeoutMs,
    clock: boot.clock,
    metrics: boot.metrics,
    logger: boot.logger,
    ...(opts.transport !== undefined ? { transport: opts.transport } : {}),
    ...(enabled
      ? {
          auth: {
            kind: "client-credentials" as const,
            options: { tokenUrl: `${baseUrl}/oauth/token`, clientId, clientSecret: () => clientSecret },
          },
        }
      : {}),
  });
  const tokenClient = new ServiceClient({
    name: "flowcatalyst-token",
    baseUrl: httpBase,
    requestTimeoutMs: timeoutMs,
    clock: boot.clock,
    logger: boot.logger,
    ...(opts.transport !== undefined ? { transport: opts.transport } : {}),
  });
  boot.onShutdown("flowcatalyst-http", async () => {
    http.close();
    tokenClient.close();
  });
  const tokens = serviceTokenProvider(tokenClient, clientId, () => clientSecret, boot.clock);

  const platform = new PlatformClient({
    application: app,
    httpClient: http,
    enabled,
    subscriptionTargetBaseUrl: target === "" ? null : target,
    receiversPath: prefix,
    receiversEnabled: boot.read(h.rEnabled),
    clock: boot.clock,
    logger: boot.logger,
  });
  const receivers = new Receivers({
    application: app,
    prefix,
    ...(target !== "" ? { subscriptionTargetBaseUrl: target } : {}),
    gate: dispatchGate,
    scheduledJobsGate,
    ...(enabled ? { tokenProvider: tokens } : {}),
    ...(opts.lockStore !== undefined ? { lockStore: opts.lockStore } : {}),
    completionReporter: platform,
    dispatchTimeoutMs: ms(boot.read(h.rDispatchTimeout)),
    jobTimeoutMs: ms(boot.read(h.rJobTimeout)),
    jobLockLeaseMs: ms(boot.read(h.rLockLease)),
    completionRetryDelayMs: ms(boot.read(h.rRetryDelay)),
    clock: boot.clock,
    ids: boot.ids,
    logger: boot.logger,
    ready: false,
  });
  receivers.declareJobTypes(declaredJobTypes);

  const runSync = (dryRun: boolean): Promise<Result<SyncReport, readonly string[]>> =>
    platform.sync(catalog, {
      ...(opts.syncOptions ?? {}),
      mode: dryRun ? "DRY_RUN" : "APPLY",
      hasAnyScheduledJobHandler: receivers.hasScheduledJobHandlers() && boot.read(h.rEnabled),
    });
  const sync = async (args: readonly string[] = []): Promise<number> => {
    const dryRun = args.includes("--dry-run");
    const unknown = args.filter((a) => a !== "--dry-run");
    if (unknown.length > 0) {
      process.stderr.write(`sync: unknown argument '${unknown[0]}'; use: sync [--dry-run]\n`);
      return 2;
    }
    if (!enabled) {
      process.stderr.write("sync: logres is disabled (logres.enabled=false); nothing to sync\n");
      return 2;
    }
    const res = await runSync(dryRun);
    if (!res.ok) {
      for (const m of res.error) process.stderr.write(`sync: ${m}\n`);
      return 1;
    }
    for (const line of formatSyncReport(res.value)) process.stdout.write(`${line}\n`);
    return res.value.ok ? 0 : 1;
  };
  const command: Command = {
    name: "sync",
    description: "Sends the definitions to the platform: sync [--dry-run]",
    run: sync,
  };
  boot.command(command);

  /** What the registered handlers need and the configuration lacks; known only once everything is registered. */
  const registrationProblems = (): StartupProblem[] => {
    const found: StartupProblem[] = [];
    const add = (key: string, message: string): void => {
      found.push({ module: FLOWCATALYST_MODULE_ID, ...(key !== "" ? { key } : {}), message });
    };
    for (const [kind, used, gate, own] of [
      ["dispatch", receivers.dispatchPatterns().length > 0, dispatchGate, h.rDispatchSecret],
      ["scheduled-job", receivers.hasScheduledJobHandlers(), scheduledJobsGate, h.rJobsSecret],
    ] as const) {
      if (!used || !requireSignature || gate.signingSecret !== null) continue;
      add(
        own.key,
        `required while ${kind} handlers are registered and ${h.rRequire.key} is true (or set the shared ${h.rSecret.key})`,
      );
    }
    const exclusive = receivers.exclusiveJobCodes();
    if (exclusive.length > 0 && opts.lockStore === undefined) {
      add(
        "",
        `scheduled-job handlers [${exclusive.join(", ")}] need the overlap lock, but no lock store is given: pass lockStore, or register them with alwaysConcurrent`,
      );
    }
    return found;
  };

  if (!enabled) {
    boot.logger.info("logres: disabled (logres.enabled=false)");
    if (opts.pushes !== undefined) {
      boot.logger.warn(
        "logres: the module is disabled; the push rules and ticket keys are not synced to the gateway",
      );
    }
  } else {
    const hasHandlers = (): boolean => receivers.dispatchPatterns().length > 0 || receivers.hasScheduledJobHandlers();
    const principal = async (): Promise<Result<Principal, string>> => {
      const t = await tokens();
      return t.ok ? servicePrincipalOf(t.value) : t;
    };
    let open = false;
    let checking: Promise<void> = Promise.resolve();
    // with receiver handlers open the check also needs the service principal: without one no handler runs
    boot.health.add("flowcatalyst", "informational", async () => {
      const t = open && hasHandlers() ? await principal() : await tokens();
      return t.ok ? { status: "up" } : { status: "down", reason: t.error };
    });
    /** Learns early, and in the log, whether the credentials work; start-up never waits for it or fails by it. */
    const checkCredentials = async (): Promise<void> => {
      const t = await tokens();
      if (!t.ok) {
        boot.logger.warn(
          "logres: platform not usable at start-up; the application continues and the 'flowcatalyst' health check reports it",
          { error: t.error },
        );
        return;
      }
      boot.logger.info("logres: platform reachable, credentials accepted");
      if (!open || !hasHandlers()) return;
      const p = await principal();
      if (p.ok) {
        boot.logger.info("logres: receiver handlers run as the application's service principal", { principal: p.value.id });
      } else {
        boot.logger.warn(
          "logres: cannot run receiver handlers yet; deliveries are answered 503 until the platform token names the application's service principal",
          { error: p.error },
        );
      }
    };
    /** Runs before the loops start: which tables this database has decides what is watched and purged. */
    const watchDatabase = async (db: Db): Promise<void> => {
      const outbox = await tableExists(db, "outbox_messages");
      if (!outbox.ok) {
        // unknown: the check reports the database error rather than hiding it
        boot.logger.warn("logres: could not look for table outbox_messages", { error: outbox.error.message });
      }
      if (outbox.ok && !outbox.value) {
        boot.logger.info("logres: the database has no outbox_messages table, so no 'outbox' health check");
      } else {
        boot.health.add(
          "outbox",
          "informational",
          createOutboxHealthCheck(db, { staleAfterMs: ms(boot.read(h.staleAfter)), clock: boot.clock }),
        );
      }

      const once = await tableExists(db, "fw_dispatch_once");
      if (!once.ok) {
        boot.logger.warn("logres: could not look for table fw_dispatch_once; no purge task", { error: once.error.message });
        return;
      }
      if (!once.value) {
        boot.logger.info("logres: no fw_dispatch_once table, so no purge task");
        return;
      }
      const retentionMs = ms(boot.read(h.rOnceRetention));
      const gate =
        opts.lockStore !== undefined
          ? lockGate(opts.lockStore, LockKey.service("fw-dispatch-once-purge"), 300_000)
          : undefined;
      boot.background.loop(
        "flowcatalyst-once-purge",
        { intervalMs: ms(boot.read(h.rOncePurge)), ...(gate !== undefined ? { gate } : {}) },
        async () => {
          const res = await purgeDispatchOnce(db, formatRfc3339(instantFromMillis(boot.clock.now() - retentionMs)));
          if (!res.ok) boot.logger.warn("logres: purging fw_dispatch_once failed; will retry", { error: res.error.message });
          else if (res.value > 0) boot.logger.info("logres: purged old fw_dispatch_once rows", { rows: res.value });
        },
      );
    };
    if (receiversOn && !requireSignature) {
      boot.logger.warn(
        "logres: logres.receivers.require-signature is false: unsigned deliveries are accepted; anyone who can reach these routes can run your handlers",
      );
    }
    boot.onStarted("flowcatalyst-open", async () => {
      if (opts.db !== undefined) await watchDatabase(opts.db);
      const patterns = receivers.dispatchPatterns();
      const jobs = receivers.scheduledJobCodes();
      if (!receiversOn) {
        if (patterns.length + jobs.length > 0) {
          boot.logger.warn(
            "logres: handlers are registered but logres.receivers.enabled is false; nothing is mounted, so the platform cannot deliver to them",
            { dispatch: patterns.join(", "), scheduled_jobs: jobs.join(", ") },
          );
        }
      } else {
        const missing = registrationProblems();
        if (missing.length > 0) return err(startupError(missing));
        receivers.setReady(true);
        open = true;
      }
      checking = checkCredentials();
      if (boot.read(h.syncOnBoot)) {
        // the platform is not on the request path: a failed sync is logged, never fatal
        const res = await runSync(false);
        const failed = res.ok
          ? res.value.categories.filter((c) => c.status === "FAILED").map((c) => `${c.category}: ${c.error ?? "failed"}`)
          : res.error;
        if (failed.length > 0) {
          boot.logger.error("logres: sync on boot failed; the application continues", { problems: failed.join("; ") });
        } else if (res.ok) {
          boot.logger.info("logres: synced on boot", { report: formatSyncReport(res.value).join("; ") });
        }
      }
      return ok(undefined);
    });
    boot.onShutdown("flowcatalyst", async () => {
      receivers.setReady(false);
      await receivers.drainBackground();
      await checking;
    });
  }

  /** `more` after `own`, without the codes `own` has. */
  const merged = <T extends { readonly code: string }>(own: readonly T[] = [], more: readonly T[] = []): readonly T[] => {
    const known = new Set(own.map((d) => d.code));
    return [...own, ...more.filter((d) => !known.has(d.code))];
  };
  return ok({
    enabled,
    receiversEnabled: boot.read(h.rEnabled),
    platform,
    pushBaseUrl: enabled ? `${baseUrl}/api` : undefined,
    receivers,
    logger: boot.logger,
    routes: receiversOn ? receivers.routes() : [],
    sync,
    jobTypes: () => receivers.jobTypes(),
    async accessToken() {
      const t = await tokens();
      return t.ok ? ok(Secret.of(t.value)) : t;
    },
    hasSubscription: (code) => (catalog.subscriptions ?? []).some((s) => s.code === code),
    contribute(more: ContributedDefinitions) {
      // a category nobody declares stays absent: an empty one would be synced, and delete what is there
      catalog = {
        ...catalog,
        ...(more.eventTypes !== undefined ? { eventTypes: merged(catalog.eventTypes, more.eventTypes) } : {}),
        ...(more.processes !== undefined && more.processes.length > 0
          ? { processes: merged(catalog.processes, more.processes) }
          : {}),
        ...(more.subscriptions !== undefined ? { subscriptions: merged(catalog.subscriptions, more.subscriptions) } : {}),
      };
    },
  });
}

export const FlowCatalystModule: Module<FlowCatalystDeclared> = {
  id: FLOWCATALYST_MODULE_ID,
  declare(d: Declarations): FlowCatalystDeclared {
    d.claimComponent("logres");
    d.claimLegacyComponent("flowcatalyst");
    d.migrations(LOGRES_MIGRATION_SET.migrations);
    const s = flowcatalystSettings;
    const h: Handles = {
      enabled: d.setting(s.enabled),
      baseUrl: d.setting(s.baseUrl),
      application: d.setting(s.application),
      clientId: d.setting(s.clientId),
      clientSecret: d.setting(s.clientSecret),
      timeout: d.setting(s.timeout),
      target: d.setting(s.subscriptionTargetBaseUrl),
      syncOnBoot: d.setting(s.syncOnBoot),
      staleAfter: d.setting(s.outboxStaleAfter),
      rEnabled: d.setting(s.receiversEnabled),
      rPath: d.setting(s.receiversPath),
      rSecret: d.setting(s.receiversSigningSecret),
      rBearer: d.setting(s.receiversBearerToken),
      rDispatchSecret: d.setting(s.receiversDispatchSigningSecret),
      rDispatchBearer: d.setting(s.receiversDispatchBearerToken),
      rJobsSecret: d.setting(s.receiversJobsSigningSecret),
      rJobsBearer: d.setting(s.receiversJobsBearerToken),
      rRequire: d.setting(s.receiversRequireSignature),
      rDispatchTimeout: d.setting(s.receiversDispatchTimeout),
      rJobTimeout: d.setting(s.receiversJobTimeout),
      rLockLease: d.setting(s.receiversJobLockLease),
      rRetryDelay: d.setting(s.receiversCompletionRetryDelay),
      rOnceRetention: d.setting(s.receiversOnceRetention),
      rOncePurge: d.setting(s.receiversOncePurgeInterval),
    };
    return { build: (boot, opts = {}) => buildFlowCatalyst(h, boot, opts) };
  },
};
