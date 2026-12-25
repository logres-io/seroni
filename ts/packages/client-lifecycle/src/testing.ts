import {
  ClientId,
  CorrelationId,
  PrincipalId,
  createContext,
  err,
  ok,
  startupError,
  type Clock,
  type Context,
  type Instant,
  type Result,
  type StartupError,
} from "@seroni/core";
import type { Db } from "@seroni/db";
import {
  ENDPOINT_NAME as LONGRUN_ENDPOINT_NAME,
  dueJob,
  parseDelivery,
  readJobRows,
  type JobRow,
  type Runs,
} from "@seroni/longrun";
import { MODULE_ID } from "./migrations.ts";
import { ENDPOINT_NAME } from "./receiver.ts";
import type { ClientRegistry } from "./registry.ts";
import { LifecycleErrors, type LifecycleError } from "./settings.ts";
import type { LifecycleJob } from "./runs.ts";
import {
  ClaimAnswers,
  PLATFORM_ACTIVE,
  PLATFORM_INACTIVE,
  PLATFORM_SUSPENDED,
  sourceProtocolError,
  sourceUnavailableError,
  type ClaimAnswer,
  type PlatformOffboarding,
  type PlatformSource,
  type PlatformState,
  type PurgeProof,
  type SourceError,
} from "./source.ts";

/** Service principal id used by {@link ClientLifecycleTestPlatform} deliveries. */
export const TEST_SERVICE_PRINCIPAL = "svc_clientlifecycletest";

const MAX_DELIVERIES = 10_000;

/** Purge completion report received by {@link ClientLifecycleTestPlatform}. */
export interface TestReport {
  readonly client: ClientId;
  readonly offboardingId: string;
  readonly proof: PurgeProof;
  readonly reportedAt: Instant;
}

interface TestClientEntry {
  state: PlatformState;
  gone: boolean;
  offboardingId?: string;
}

interface TestOffboarding {
  claimedAt?: Instant;
  reportedAt?: Instant;
  cancelled: boolean;
  closed: boolean;
}

/**
 * Deterministic in-process stand-in for the FlowCatalyst platform
 * (`docs/contracts/tenant-lifecycle.md` §15, matching Go `clientlifecycletest` and Rust
 * `ClientLifecycleTestPlatform`).
 */
export class ClientLifecycleTestPlatform {
  #registry: ClientRegistry;
  #runs: Runs;
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #clients = new Map<ClientId, TestClientEntry>();
  readonly #byId = new Map<string, ClientId>();
  readonly #offboardings = new Map<string, TestOffboarding>();
  readonly #announce: string[] = [];
  readonly #claims: string[] = [];
  readonly #reports: TestReport[] = [];
  readonly #done = new Set<string>();
  readonly #notBefore = new Map<string, number>();
  readonly #source: PlatformSource;
  #revision = 0;
  #seq = 0;
  #unreachable = false;

  private constructor(
    registry: ClientRegistry,
    runs: Runs,
    db: Db,
    clock: Clock,
  ) {
    this.#registry = registry;
    this.#runs = runs;
    this.#db = db;
    this.#clock = clock;

    const unreachable = () =>
      err(sourceUnavailableError("clientlifecycletest: the platform cannot be reached"));
    this.#source = {
      list: async (): Promise<Result<readonly PlatformState[], SourceError>> => {
        if (this.#unreachable) return unreachable();
        const out: PlatformState[] = [];
        for (const entry of this.#clients.values()) {
          if (!entry.gone) out.push(entry.state);
        }
        out.sort((a, b) => (a.platformId < b.platformId ? -1 : a.platformId > b.platformId ? 1 : 0));
        return ok(out);
      },
      one: async (platformId: string): Promise<Result<PlatformState | undefined, SourceError>> => {
        if (this.#unreachable) return unreachable();
        const code = this.#byId.get(platformId);
        if (!code) return ok(undefined);
        const entry = this.#clients.get(code);
        if (!entry || entry.gone || entry.state.platformId !== platformId) {
          return ok(undefined);
        }
        return ok(entry.state);
      },
      claim: async (offboardingId: string): Promise<Result<ClaimAnswer, SourceError>> => {
        if (this.#unreachable) return unreachable();
        const now = this.#clock.now();
        const off = this.#offboardings.get(offboardingId);
        if (!off) return ok(ClaimAnswers.UNKNOWN);
        if (off.cancelled) return ok(ClaimAnswers.CANCELLED);
        if (off.claimedAt === undefined) {
          off.claimedAt = now;
          this.#claims.push(offboardingId);
          this.#revision += 1;
          for (const entry of this.#clients.values()) {
            if (entry.offboardingId === offboardingId) {
              const updatedOff: PlatformOffboarding | undefined = entry.state.offboarding
                ? { ...entry.state.offboarding, claimedAt: now }
                : undefined;
              entry.state = {
                ...entry.state,
                ...(updatedOff !== undefined ? { offboarding: updatedOff } : {}),
                revision: this.#revision,
              };
            }
          }
        }
        return ok(ClaimAnswers.ACCEPTED);
      },
      report: async (
        offboardingId: string,
        proof: PurgeProof,
      ): Promise<Result<Instant, SourceError>> => {
        if (this.#unreachable) return unreachable();
        const now = this.#clock.now();
        const off = this.#offboardings.get(offboardingId);
        if (!off) return err(sourceProtocolError("404 OFFBOARDING_NOT_FOUND"));
        if (off.claimedAt === undefined) {
          return err(sourceProtocolError("409 OFFBOARDING_NOT_CLAIMED"));
        }
        if (off.reportedAt !== undefined) return ok(off.reportedAt);

        off.reportedAt = now;
        off.closed = true;

        for (const [code, entry] of this.#clients.entries()) {
          if (entry.offboardingId === offboardingId) {
            entry.gone = true;
            delete entry.offboardingId;
            const { offboarding: _removed, ...rest } = entry.state;
            entry.state = rest;
            this.#revision += 1;
            this.#reports.push({
              client: code,
              offboardingId,
              proof,
              reportedAt: now,
            });
            this.#announce.push(entry.state.platformId);
          }
        }
        return ok(now);
      },
    };
  }

  static target(application: string): string {
    return `https://${application}.test/fc/dispatch/${ENDPOINT_NAME}`;
  }

  static longRunTarget(application: string): string {
    return `https://${application}.test/fc/dispatch/${LONGRUN_ENDPOINT_NAME}`;
  }

  static create(opts: {
    readonly registry: ClientRegistry;
    readonly db: Db;
    readonly clock: Clock;
    readonly application: string;
    readonly runs?: Runs;
  }): Result<ClientLifecycleTestPlatform, StartupError> {
    const runs = opts.runs ?? opts.registry.longRuns;
    const platform = new ClientLifecycleTestPlatform(opts.registry, runs, opts.db, opts.clock);
    const connected = platform.#connect(opts.application);
    return connected.ok ? ok(platform) : connected;
  }

  #connect(application: string): Result<void, StartupError> {
    const target = ClientLifecycleTestPlatform.target(application);
    const connected = this.#registry.connectPlatform(this.#source, application, target);
    if (!connected.ok) return connected;
    const delivered = this.#runs.deliverTo(
      application,
      ClientLifecycleTestPlatform.longRunTarget(application),
    );
    if (delivered.ok) return ok(undefined);
    return err(
      startupError([{ module: MODULE_ID, key: "clientlifecycletest", message: delivered.error }]),
    );
  }

  /**
   * The application was restarted: this platform, with its clients and what it has had acknowledged,
   * goes on with the modules of the new process. A delivery that was not answered is made again.
   */
  restarted(registry: ClientRegistry, runs: Runs = registry.longRuns): Result<void, StartupError> {
    const application = this.#registry.applicationCode;
    this.#registry = registry;
    this.#runs = runs;
    return this.#connect(application);
  }

  get source(): PlatformSource {
    return this.#source;
  }

  setUnreachable(on: boolean): void {
    this.#unreachable = on;
  }

  #change(code: ClientId, mutate: (entry: TestClientEntry) => void): string {
    const now = this.#clock.now();
    let entry = this.#clients.get(code);
    if (!entry || entry.gone) {
      this.#seq += 1;
      const id = `clt_${String(this.#seq).padStart(13, "0")}`;
      entry = {
        state: {
          platformId: id,
          client: code,
          status: PLATFORM_ACTIVE,
          enabled: false,
          entitledAt: now,
          revision: 0,
        },
        gone: false,
      };
      this.#clients.set(code, entry);
      this.#byId.set(id, code);
    }
    mutate(entry);
    this.#revision += 1;
    entry.state = { ...entry.state, revision: this.#revision };
    this.#announce.push(entry.state.platformId);
    return entry.state.platformId;
  }

  serve(code: ClientId): string {
    return this.#change(code, (entry) => {
      entry.state = { ...entry.state, status: PLATFORM_ACTIVE, enabled: true };
    });
  }

  suspend(code: ClientId): string {
    return this.#change(code, (entry) => {
      entry.state = { ...entry.state, status: PLATFORM_SUSPENDED };
    });
  }

  deactivate(code: ClientId): string {
    return this.#change(code, (entry) => {
      entry.state = { ...entry.state, status: PLATFORM_INACTIVE };
    });
  }

  disable(code: ClientId): string {
    return this.#change(code, (entry) => {
      entry.state = { ...entry.state, enabled: false };
    });
  }

  delete(code: ClientId): void {
    const entry = this.#clients.get(code);
    if (!entry || entry.gone) return;
    entry.gone = true;
    this.#revision += 1;
    this.#announce.push(entry.state.platformId);
  }

  /**
   * Undoes `delete`: the platform knows the client again, under its id and at the revision it had. So it is when the application's
   * service account could not reach the client for a while.
   */
  restore(code: ClientId): void {
    const entry = this.#clients.get(code);
    if (!entry?.gone) return;
    entry.gone = false;
    this.#announce.push(entry.state.platformId);
  }

  offboard(code: ClientId, offboardDate: Instant): string {
    let offId = "";
    this.#change(code, (entry) => {
      this.#seq += 1;
      offId = `cof_${String(this.#seq).padStart(13, "0")}`;
      const announcedAt = this.#clock.now();
      this.#offboardings.set(offId, { cancelled: false, closed: false });
      entry.offboardingId = offId;
      entry.state = {
        ...entry.state,
        offboarding: {
          id: offId,
          announcedAt,
          offboardDate,
        },
      };
    });
    return offId;
  }

  cancelOffboarding(code: ClientId): boolean {
    const existing = this.#clients.get(code);
    if (!existing || !existing.offboardingId) return false;
    const off = this.#offboardings.get(existing.offboardingId);
    if (!off || off.claimedAt !== undefined) return false;
    this.#change(code, (entry) => {
      if (entry.offboardingId) {
        const o = this.#offboardings.get(entry.offboardingId);
        if (o) {
          o.cancelled = true;
          o.closed = true;
        }
        delete entry.offboardingId;
      }
      const { offboarding: _removed, ...rest } = entry.state;
      entry.state = rest;
    });
    return true;
  }

  dropAnnouncements(): void {
    this.#announce.length = 0;
  }

  claims(): readonly string[] {
    return [...this.#claims];
  }

  reports(): readonly TestReport[] {
    return [...this.#reports];
  }

  #serviceContext(client: ClientId, correlationId?: string): Context {
    const sent = CorrelationId.parse(correlationId ?? "");
    const corr = sent.ok ? sent.value : CorrelationId.of("cor_test");
    return createContext({
      client,
      correlation: corr,
      principal: {
        id: PrincipalId.of(TEST_SERVICE_PRINCIPAL),
        kind: "service",
        permissions: [],
      },
    });
  }

  /** Delivers queued announcements to `registry.announced` in order. */
  async announce(): Promise<Result<number, LifecycleError>> {
    let count = 0;
    while (this.#announce.length > 0) {
      const platformId = this.#announce[0]!;
      const dispRes = await this.#registry.announced(
        this.#serviceContext(ClientId.PLATFORM),
        platformId,
      );
      if (!dispRes.ok) return dispRes;
      if (dispRes.value.retryInMs !== undefined) {
        return ok(count);
      }
      this.#announce.shift();
      count += 1;
    }
    return ok(count);
  }

  /**
   * Delivers queued announcements and every due dispatch job of `long-runs` and `client-lifecycle`
   * from `outbox_messages` until no due jobs remain.
   */
  async run(): Promise<Result<number, LifecycleError>> {
    const initAnn = await this.announce();
    if (!initAnn.ok) return initAnn;
    let count = initAnn.value;

    const lrSuffix = `/dispatch/${LONGRUN_ENDPOINT_NAME}`;
    const clSuffix = `/dispatch/${ENDPOINT_NAME}`;

    while (count < MAX_DELIVERIES) {
      const ann = await this.announce();
      if (!ann.ok) return ann;
      count += ann.value;

      const jobs = await readJobRows(
        this.#db,
        false,
        (target) => target.endsWith(lrSuffix) || target.endsWith(clSuffix),
      );
      if (!jobs.ok) return err(LifecycleErrors.database(jobs.error));

      const now = this.#clock.now();
      const due = dueJob(
        jobs.value.filter((row) => !this.#done.has(row.id)),
        now,
        this.#notBefore,
      );
      if (!due) return ok(count);

      const delivered = await this.#deliverRow(due, lrSuffix);
      if (!delivered.ok) return delivered;
      const retryMs = delivered.value ?? 0;
      if (retryMs > 0) {
        this.#notBefore.set(due.id, now + retryMs);
      } else {
        this.#done.add(due.id);
        this.#notBefore.delete(due.id);
      }
      count += 1;
    }

    return err(
      LifecycleErrors.internal("clientlifecycletest: the deliveries did not come to rest"),
    );
  }

  /** Delivers one job as the platform would; answers the delay when it is to be delivered again. */
  async #deliverRow(row: JobRow, lrSuffix: string): Promise<Result<number | undefined, LifecycleError>> {
    const client = ClientId.parse(row.clientCode ?? "");
    if (!client.ok) {
      return err(
        LifecycleErrors.internal(
          `clientlifecycletest: outbox row ${row.id} invalid client '${row.clientCode ?? ""}'`,
        ),
      );
    }
    const ctx = this.#serviceContext(client.value, row.correlationId);
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload);
    } catch (e: unknown) {
      return err(
        LifecycleErrors.internal(`invalid job payload: ${e instanceof Error ? e.message : String(e)}`),
      );
    }
    if (!row.targetUrl.endsWith(lrSuffix)) {
      const res = await this.#registry.deliver(ctx, payload as LifecycleJob);
      return res.ok ? ok(res.value.retryInMs) : res;
    }
    const delivery = parseDelivery(payload);
    if (!delivery.ok) return err(LifecycleErrors.internal(delivery.error));
    const res = await this.#runs.deliver(ctx, delivery.value);
    return res.ok ? ok(res.value.retryInMs) : err(LifecycleErrors.internal(res.error.message));
  }
}
