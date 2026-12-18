import {
  ClientId,
  err,
  formatRfc3339,
  ok,
  serviceError,
  type Clock,
  type Context,
  type Ids,
  type Logger,
  type Result,
  type ServiceError,
  type Instant,
} from "@seroni/core";
import { withTransaction, type Db, type DbError, type Tx } from "@seroni/db";
import { json, route, type Route } from "@seroni/http";
import { internalUseCaseError, type ModuleStep, type UseCaseError, andStep, type DomainEvent, type Plan } from "@seroni/usecase";
import {
  CLIENT_FORBIDDEN,
  applicationsOf,
  decide,
  validation,
  type Credentials,
  type Granter,
  type MultiApplication,
} from "./grant.ts";
import { EndReason, Hub, type AppCap, type HubMetrics, type Opening } from "./hub.ts";
import type { Holder, Log } from "./log.ts";
import { MemoryLog } from "./memory-log.ts";
import { clientColumn, insertOutbox, type OutboxPush } from "./outbox-write.ts";
import {
  checkPlatformOptions,
  gatewayRules,
  writePlatformPush,
  type GatewaySync,
  type PushOptions,
} from "./platform.ts";
import { modulePushes, type ModulePushes } from "./module-pushes.ts";
import type { Relay } from "./relay.ts";
import type { Rule } from "./rules.ts";
import { parsePattern, patternApplication } from "./rules.ts";
import { SSE_HEADERS, openSse, parseLastEventId, type SessionDeps } from "./sse.ts";
import {
  MAX_TICKET_TOPICS,
  TICKET_AUDIENCE,
  TICKET_TTL_MS,
  isValidClient,
  type TicketClaims,
  type TicketKeys,
} from "./tickets.ts";
import { type Timers } from "./timers.ts";
import { TOKEN_INVALID, signStreamToken, verifyStreamToken } from "./tokens.ts";
import {
  InvalidPushReason,
  checkPushSize,
  invalidPush,
  isApplication,
  pushOf,
  pushOfJson,
  checkTopic,
  type InvalidPush,
  type Push,
} from "./topics.ts";

export type PushDriver = "memory" | "postgres" | "redis" | "platform";

/** Authenticates a subscribe request: credentials, none (`undefined`), or a refusal (401/403). */
export type Authenticator = (
  request: Request,
  wantClient: string,
) => Promise<Result<Credentials | undefined, ServiceError>>;

/** The refusal of a push: `INTERNAL` / `INVALID_PUSH`, as a use case reports it. */
export const INVALID_PUSH = "INVALID_PUSH";

/** An application's limits on a multi-application host. */
export interface AppLimits {
  /** Open streams of the application (default 20000). */
  readonly maxStreams?: number;
  /** Largest push data of the application (default `push.max-data-bytes`). */
  readonly maxDataBytes?: number;
}
export type AppLimitProvider = (application: string) => AppLimits;

export const DEFAULT_APP_MAX_STREAMS = 20_000;

/** Everything a built module holds. */
export interface PushesInternals {
  readonly driver: PushDriver;
  readonly application: string;
  readonly clock: Clock;
  readonly ids: Ids;
  readonly logger: Logger;
  readonly timers: Timers;
  readonly db: Db | undefined;
  readonly log: Log | undefined;
  readonly memory: MemoryLog | undefined;
  readonly hub: Hub | undefined;
  readonly relay: Relay | undefined;
  readonly metrics: HubMetrics;
  readonly keys: TicketKeys | undefined;
  readonly streamSecret: string | undefined;
  readonly rules: readonly Rule[];
  readonly multi: MultiApplication | undefined;
  readonly appLimits: AppLimitProvider | undefined;
  readonly authenticator: Authenticator | undefined;
  readonly basePath: string;
  readonly cfg: {
    readonly maxData: number;
    readonly maxTopics: number;
    readonly maxLifetimeMs: number;
    readonly heartbeatMs: number | undefined;
    readonly retentionMs: number;
  };
}

/** A push to publish and the Context whose client it is for. */
export interface Publication {
  readonly context: Context;
  readonly push: Push;
  readonly options?: PushOptions;
}

/** A push written in a transaction. `afterCommit()` must run once the transaction has committed. */
export interface PushStep extends ModuleStep {
  readonly stage: "push";
}

export interface TicketOptions {
  /** Binds the ticket to a DPoP key (`cnf.jkt`). */
  readonly proofKey?: string;
  /** The latest the stream may live (`stream-exp`), epoch ms; default exp + `push.stream.max-lifetime`. */
  readonly streamExpiryMs?: number;
}

/** What `watch` reports for each push. */
export interface WatchEntry {
  readonly id: bigint;
  readonly topic: string;
  readonly type: string;
  /** Compact JSON text of the push's object. */
  readonly data: string;
}

export interface WatchOptions {
  /** Called once when the watch is open, before the first entry (not at all if it fails to open). */
  readonly onOpen?: () => void;
  /** Ends the watch. */
  readonly signal?: AbortSignal;
}

/** Why `watch` did not open. */
export type WatchError =
  | { readonly kind: "platform-driver" }
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "draining" }
  | { readonly kind: "limit" };

/** Push to clients: publishing, the stream routes, tickets and the hub. */
export class Pushes {
  readonly #i: PushesInternals;
  #drained = false;
  readonly #drainWatchers = new Set<() => void>();

  constructor(internals: PushesInternals) {
    this.#i = internals;
  }

  get driver(): PushDriver {
    return this.#i.driver;
  }

  get application(): string {
    return this.#i.application;
  }

  /** The hub of this instance; undefined with the platform driver. */
  get hub(): Hub | undefined {
    return this.#i.hub;
  }

  /** The relay; undefined with the `memory` and `platform` drivers. */
  get relay(): Relay | undefined {
    return this.#i.relay;
  }

  get log(): Log | undefined {
    return this.#i.log;
  }

  get usesPlatform(): boolean {
    return this.#i.driver === "platform";
  }

  rules(): readonly Rule[] {
    return this.#i.rules;
  }

  // --- publishing ---

  #limitFor(topic: string): number {
    const i = this.#i;
    if (i.multi !== undefined && i.appLimits !== undefined) {
      const app = topic.split(":")[0] ?? "";
      return i.appLimits(app).maxDataBytes ?? i.cfg.maxData;
    }
    return i.cfg.maxData;
  }

  #checkAll(push: Push, options: PushOptions | undefined): InvalidPush | undefined {
    const size = checkPushSize(push, this.#limitFor(push.topic));
    if (!size.ok) return size.error;
    if (this.#i.driver === "platform") return checkPlatformOptions(options);
    if (options?.pushId !== undefined || options?.clientCode !== undefined) {
      return invalidPush(
        InvalidPushReason.OPTION_UNSUPPORTED,
        "pushId and clientCode are options of the platform driver; this driver ignores them",
      );
    }
    return undefined;
  }

  /**
   * A step publishing one push for `ctx`'s client, for a use case plan (`andPush`). A refused push
   * is `check()`'s `INTERNAL / INVALID_PUSH` before the transaction opens. The step writes in the
   * run's transaction (after the events and the dispatch jobs); a rolled-back run pushes nothing.
   */
  push(ctx: Context, topic: string, type: string, data: unknown, options?: PushOptions): PushStep {
    const made = pushOf(topic, type, data);
    return this.#stepOf(ctx.client, made, options);
  }

  /** {@link Pushes.push} for data that is JSON text. */
  pushJson(ctx: Context, topic: string, type: string, json: string, options?: PushOptions): PushStep {
    return this.#stepOf(ctx.client, pushOfJson(topic, type, json), options);
  }

  /** {@link Pushes.push} for an already checked {@link Push}. */
  pushOf(ctx: Context, p: Push, options?: PushOptions): PushStep {
    return this.#stepOf(ctx.client, ok(p), options);
  }

  #stepOf(client: ClientId, made: Result<Push, InvalidPush>, options: PushOptions | undefined): PushStep {
    const problem = made.ok ? this.#checkAll(made.value, options) : made.error;
    const i = this.#i;
    if (problem !== undefined || !made.ok) {
      const p = problem ?? invalidPush(InvalidPushReason.DATA_INVALID, "invalid push");
      return {
        client,
        stage: "push",
        check: () => err(internalUseCaseError(INVALID_PUSH, `${p.reason}: ${p.message}`)),
      };
    }
    const push = made.value;
    return {
      client,
      stage: "push",
      write: async (tx) => this.#write(tx, client, [{ push, ...(options !== undefined ? { options } : {}) }]),
      afterCommit: () => this.#committed(client, [push]),
    };
  }

  async #write(
    tx: Tx,
    client: string,
    items: readonly { readonly push: Push; readonly options?: PushOptions }[],
  ): Promise<Result<void, UseCaseError | DbError>> {
    const i = this.#i;
    if (i.driver === "memory") return ok(undefined);
    if (i.driver === "platform") {
      for (const it of items) {
        const r = await writePlatformPush(tx, client, it.push, it.options, i.ids, i.clock);
        if (!r.ok) return r;
      }
      return ok(undefined);
    }
    const rows: OutboxPush[] = items.map((it) => ({
      topic: it.push.topic,
      type: it.push.type,
      client: clientColumn(client),
      data: it.push.data,
    }));
    return insertOutbox(tx, rows, i.clock.now());
  }

  /** After the commit: the memory driver logs the pushes; the others wake the relay. */
  #committed(client: string, pushes: readonly Push[]): void {
    const i = this.#i;
    if (i.driver === "memory" && i.memory !== undefined) {
      for (const p of pushes) i.memory.appendPush(p.topic, p.type, clientColumn(client), p.data, i.clock.now());
      i.hub?.poke();
    }
  }

  /** Adds a push step to a use case plan: `andPush(plan, pushes.push(ctx, topic, type, data))`. */
  andPush<E extends DomainEvent>(plan: Plan<E>, step: PushStep): Plan<E> {
    return andStep(plan, step);
  }

  /**
   * Writes a push in a transaction the caller owns. The caller must call `step.afterCommit()` after
   * the transaction commits. The error is an {@link InvalidPush} or the database's.
   */
  async publish(
    tx: Tx,
    ctx: Context,
    push: Push,
    options?: PushOptions,
  ): Promise<Result<PushStep, InvalidPush | DbError>> {
    return this.publishBatch(tx, [{ context: ctx, push, ...(options !== undefined ? { options } : {}) }]).then(
      (r) => (r.ok ? ok(r.value[0] as PushStep) : r),
    );
  }

  /**
   * Writes pushes, each for its own Context's client, in a transaction the caller owns: either every
   * row exists when the transaction commits, or none. Every item is checked first. The caller calls
   * `afterCommit()` of the steps after the commit.
   */
  async publishBatch(
    tx: Tx,
    items: readonly Publication[],
  ): Promise<Result<readonly PushStep[], InvalidPush | DbError>> {
    for (const it of items) {
      const p = this.#checkAll(it.push, it.options);
      if (p !== undefined) return err(p);
    }
    const steps: PushStep[] = [];
    if (items.length === 0) return ok(steps);
    const i = this.#i;
    if (i.driver === "platform") {
      for (const it of items) {
        const r = await writePlatformPush(tx, it.context.client, it.push, it.options, i.ids, i.clock);
        if (!r.ok) return r;
      }
    } else if (i.driver !== "memory") {
      const rows: OutboxPush[] = items.map((it) => ({
        topic: it.push.topic,
        type: it.push.type,
        client: clientColumn(it.context.client),
        data: it.push.data,
      }));
      const r = await insertOutbox(tx, rows, i.clock.now());
      if (!r.ok) return r;
    }
    for (const it of items) {
      steps.push({ client: it.context.client, stage: "push", afterCommit: () => this.#committed(it.context.client, [it.push]) });
    }
    return ok(steps);
  }

  /**
   * This module as the port other framework modules publish through: give it to `longrunModule` and
   * `workflowModule` as `pushes`.
   */
  forModules(): ModulePushes {
    return modulePushes(this);
  }

  /** {@link Pushes.publish} in a transaction of its own. */
  async publishAlone(db: Db, ctx: Context, push: Push, options?: PushOptions): Promise<Result<void, InvalidPush | DbError>> {
    return this.publishBatchAlone(db, [{ context: ctx, push, ...(options !== undefined ? { options } : {}) }]);
  }

  /** {@link Pushes.publishBatch} in a transaction of its own. */
  async publishBatchAlone(db: Db, items: readonly Publication[]): Promise<Result<void, InvalidPush | DbError>> {
    let steps: readonly PushStep[] = [];
    const res = await withTransaction<void, InvalidPush | DbError>(
      db,
      async (tx) => {
        const r = await this.publishBatch(tx, items);
        if (!r.ok) return r;
        steps = r.value;
        return ok(undefined);
      },
      (e) => e,
    );
    if (!res.ok) return res;
    for (const s of steps) await s.afterCommit?.();
    return ok(undefined);
  }

  /** Publishes with the memory driver, no transaction (tests and local development). */
  publishMemory(ctx: Context, push: Push): Result<void, InvalidPush> {
    const p = this.#checkAll(push, undefined);
    if (p !== undefined) return err(p);
    this.#committed(ctx.client, [push]);
    return ok(undefined);
  }

  // --- cursor, tickets, revocation ---

  /** The id of the newest push this instance has dispatched, as a decimal string; "0" for an empty log. */
  cursor(): string {
    return this.#i.hub === undefined ? "" : String(this.#i.hub.lastId);
  }

  /** False with the platform driver: the gateway owns the log. */
  get hasCursor(): boolean {
    return this.#i.hub !== undefined;
  }

  /** Mints a ticket (push contract 6.4) granting topic patterns of this application to whoever holds it. */
  ticket(ctx: Context, topics: readonly string[], options: TicketOptions = {}): Result<string, string> {
    const i = this.#i;
    if (i.keys === undefined) return err("no push.ticket.key is configured; this host mints no tickets");
    if (topics.length === 0 || topics.length > MAX_TICKET_TOPICS) {
      return err(`a ticket grants 1 to ${MAX_TICKET_TOPICS} topic patterns`);
    }
    for (const t of topics) {
      const pat = parsePattern(t);
      if (typeof pat === "string") return err(pat);
      if (patternApplication(pat) !== i.application) {
        return err(`a ticket grants this application's topics (${i.application}) only: ${t}`);
      }
    }
    const nowS = Math.floor(i.clock.now() / 1000);
    const claims: TicketClaims = {
      iss: i.application,
      aud: TICKET_AUDIENCE,
      client: ctx.client,
      topics,
      ...(ctx.principal !== undefined ? { sub: ctx.principal.id } : {}),
      ...(options.proofKey !== undefined && options.proofKey !== "" ? { cnf: { jkt: options.proofKey } } : {}),
      iat: nowS,
      exp: nowS + TICKET_TTL_MS / 1000,
      ...(options.streamExpiryMs !== undefined ? { streamExp: Math.floor(options.streamExpiryMs / 1000) } : {}),
    };
    return ok(i.keys.sign(claims));
  }

  /** The JWKS of the ticket keys (the body of `GET /push/keys`). */
  jwks(): string | undefined {
    return this.#i.keys?.jwks();
  }

  /**
   * Ends the open streams of a holder on every instance, with `auth-expired` (push contract section
   * 7); the clients subscribe again. A revoked field login family, a signed-out session.
   */
  async endStreams(h: Holder): Promise<Result<void, string>> {
    const i = this.#i;
    if (i.hub === undefined || i.log === undefined) {
      return err("the platform ends the streams of a sign-out and of a revoked field login itself");
    }
    if (!h.principal && !h.device && !h.session) return err("a holder that names nobody");
    i.hub.endHolder(h);
    await i.log.end(h);
    return ok(undefined);
  }

  endPrincipal(principal: string): Promise<Result<void, string>> {
    return this.endStreams({ principal });
  }

  /** What the application syncs to the platform's gateway: the declared rules and the JWKS of the ticket keys. */
  gatewaySync(): GatewaySync | undefined {
    const i = this.#i;
    if (i.keys === undefined) return undefined;
    return { rules: gatewayRules(i.rules), keys: JSON.parse(i.keys.jwks()) as unknown };
  }

  /** Starts the hub following the log (`boot.onStarted` does it when the module is built with an app). */
  start(): void {
    this.#i.hub?.start();
  }

  /** Stops the hub's follow loop. */
  async stop(): Promise<void> {
    await this.#i.hub?.stop();
  }

  // --- drain ---

  /**
   * Begins the drain: every open stream ends at once with the reason `drain`, and a subscribe or a
   * listen after it is answered 503. Safe to call more than once.
   */
  drain(): void {
    if (this.#drained) return;
    this.#drained = true;
    this.#i.hub?.drain();
    for (const w of this.#drainWatchers) w();
  }

  get draining(): boolean {
    return this.#drained;
  }

  // --- watch ---

  /**
   * Subscribes in-process to concrete topics for `ctx`'s client, with the same client isolation,
   * limits, principal revocation and drain as `/push/stream`. Resolves when the signal aborts, the
   * watch is revoked or drained, or `onEntry` throws.
   */
  async watch(
    ctx: Context,
    topics: readonly string[],
    onEntry: (e: WatchEntry) => void | Promise<void>,
    options: WatchOptions = {},
  ): Promise<Result<void, WatchError>> {
    const i = this.#i;
    const hub = i.hub;
    if (hub === undefined) return err({ kind: "platform-driver" });
    if (topics.length === 0) return err({ kind: "invalid", message: "watch requires at least one topic" });
    if (topics.length > i.cfg.maxTopics) {
      return err({ kind: "invalid", message: `watch accepts at most ${i.cfg.maxTopics} topics` });
    }
    const cleaned: string[] = [];
    for (const t of topics) {
      const c = checkTopic(t);
      if (!c.ok) return err({ kind: "invalid", message: c.error.message });
      if (!cleaned.includes(t)) cleaned.push(t);
    }
    const sub = {
      topics: cleaned,
      client: ctx.client as string,
      principal: ctx.principal?.id ?? "",
      device: "",
      session: "",
    };
    const opened = hub.open(sub, ClientId.isPlatform(ctx.client), undefined, this.#appCaps(cleaned));
    if (!opened.ok) return err(opened.error.kind === "draining" ? { kind: "draining" } : { kind: "limit" });
    const s = opened.value.stream;
    const stop = new AbortController();
    const onAbort = (): void => {
      stop.abort();
      s.wake.notify();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    s.onEnd = () => s.wake.notify();
    try {
      options.onOpen?.();
      for (;;) {
        for (let f = s.next(); f !== undefined; f = s.next()) {
          await onEntry({ id: f.entry.id, topic: f.entry.topic, type: f.entry.type, data: f.entry.data });
          i.metrics.delivered.inc();
        }
        if (s.ended || stop.signal.aborted || options.signal?.aborted === true) break;
        await s.wake.wait();
      }
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      hub.close(s, EndReason.CLIENT);
    }
    return ok(undefined);
  }

  // --- HTTP ---

  #appCaps(topics: readonly string[]): AppCap[] {
    const i = this.#i;
    if (i.multi === undefined) return [];
    const provider = i.appLimits;
    return applicationsOf(topics).map((app) => ({
      app,
      max: provider?.(app).maxStreams ?? DEFAULT_APP_MAX_STREAMS,
    }));
  }

  #granter(): Granter {
    const i = this.#i;
    return {
      application: i.application,
      rules: i.rules,
      keys: i.keys,
      maxLifetimeMs: i.cfg.maxLifetimeMs,
      multi: i.multi,
    };
  }

  /** `POST {base}/push/subscriptions`, `GET {base}/push/stream`, `GET {base}/push/keys`; none with the platform driver. */
  routes(): readonly Route[] {
    const i = this.#i;
    if (i.driver === "platform") return [];
    const base = i.basePath;
    return [
      route({
        method: "POST",
        path: `${base}/push/subscriptions`,
        module: "push",
        maxBodyBytes: 1 << 20,
        handler: (req) => this.#subscribe(req),
      }),
      route({
        method: "GET",
        path: `${base}/push/stream`,
        module: "push",
        handler: (req) => this.#listen(req),
      }),
      route({
        method: "GET",
        path: `${base}/push/keys`,
        module: "push",
        handler: () => this.#keys(),
      }),
    ];
  }

  #unavailable(): Result<Response, ServiceError> {
    return err(serviceError(503, "UNAVAILABLE", "the server is shutting down; reconnect to another instance"));
  }

  #limit(app: string | undefined): ServiceError {
    return app === undefined
      ? serviceError(429, "PUSH_LIMIT", "too many push streams are open; try again later")
      : serviceError(429, "PUSH_LIMIT", `too many push streams of the application ${app} are open; try again later`, {
          scope: "application",
          application: app,
        });
  }

  #keys(): Result<Response, ServiceError> {
    const body = this.#i.keys?.jwks() ?? JSON.stringify({ keys: [] });
    return ok(new Response(body, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" } }));
  }

  async #subscribe(req: Request): Promise<Result<Response, ServiceError>> {
    const i = this.#i;
    if (this.#drained) return this.#unavailable();
    const hub = i.hub;
    if (hub === undefined || i.streamSecret === undefined) return this.#unavailable();
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return err(validation("the body is not valid JSON"));
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return err(validation("the body must be a JSON object"));
    }
    const b = body as Record<string, unknown>;
    const rawTopics = b["topics"];
    if (!Array.isArray(rawTopics) || !rawTopics.every((t) => typeof t === "string")) {
      return err(validation("topics must be an array of strings"));
    }
    const rawTickets = b["tickets"] ?? [];
    if (!Array.isArray(rawTickets) || !rawTickets.every((t) => typeof t === "string")) {
      return err(validation("tickets must be an array of strings"));
    }
    let want = "";
    if (b["client"] !== undefined && b["client"] !== null) {
      if (typeof b["client"] !== "string" || !isValidClient(b["client"])) {
        return err(validation("client is not a client id: [A-Za-z0-9._-]{1,100}"));
      }
      want = b["client"];
    }
    if (rawTopics.length === 0) return err(validation("topics must name at least one topic"));
    if (rawTopics.length > i.cfg.maxTopics) {
      return err(validation(`at most ${i.cfg.maxTopics} topics per subscribe (push.max-topics)`));
    }
    const topics: string[] = [];
    for (const [n, t] of (rawTopics as string[]).entries()) {
      if (!checkTopic(t).ok) {
        return err(validation(`topics[${n}] is not a topic: {application}:{segment}(:{segment})*`));
      }
      if (!topics.includes(t)) topics.push(t);
    }
    let creds: Credentials | undefined;
    if (i.authenticator !== undefined) {
      const a = await i.authenticator(req, want);
      if (!a.ok) return a;
      creds = a.value;
    }
    const d = decide(this.#granter(), topics, rawTickets as string[], creds, want, i.clock.now());
    if (!d.ok) return err(d.error.error);
    const dec = d.value;
    const admitted = hub.admit(dec.principal, this.#appCaps(dec.granted));
    if (admitted !== undefined) {
      return admitted.kind === "draining" ? this.#unavailable() : err(this.#limit(admitted.app));
    }
    const token = signStreamToken(i.streamSecret, {
      client: dec.client,
      principal: dec.principal,
      device: dec.device,
      session: dec.session,
      topics: dec.granted,
      exp: dec.expiresMs / 1000,
    });
    return ok(
      json(200, {
        streamToken: token,
        expiresAt: formatRfc3339(dec.expiresMs as Instant),
        granted: dec.granted,
        denied: dec.denied,
      }),
    );
  }

  async #listen(req: Request): Promise<Result<Response, ServiceError>> {
    const i = this.#i;
    if (this.#drained) return this.#unavailable();
    const hub = i.hub;
    if (hub === undefined || i.streamSecret === undefined || i.log === undefined) return this.#unavailable();
    const url = new URL(req.url);
    const st = url.searchParams.get("st") ?? "";
    const verified = verifyStreamToken(i.streamSecret, st, i.clock.now());
    if ("code" in verified) {
      return err(
        serviceError(401, verified.code, verified.code === TOKEN_INVALID ? "the stream token is not valid" : "the stream token has expired"),
      );
    }
    const c = verified.claims;
    const raw = req.headers.get("Last-Event-ID") ?? url.searchParams.get("lastEventId");
    const last = parseLastEventId(raw);
    const sub = { topics: c.topics, client: c.client, principal: c.principal, device: c.device, session: c.session };
    const opened = openSse(this.#session(), sub, ClientId.isPlatform(c.client as ClientId), c.exp * 1000, last, this.#appCaps(c.topics));
    if (!opened.ok) {
      return opened.error.kind === "draining"
        ? this.#unavailable()
        : err(this.#limit(opened.error.kind === "limit" ? opened.error.app : undefined));
    }
    return ok(opened.value);
  }

  #session(): SessionDeps {
    const i = this.#i;
    return {
      hub: i.hub as Hub,
      log: i.log as Log,
      metrics: i.metrics,
      timers: i.timers,
      logger: i.logger,
      nowMs: () => i.clock.now(),
      ...(i.cfg.heartbeatMs !== undefined ? { heartbeatMs: i.cfg.heartbeatMs } : {}),
    };
  }

  /** Reads the log until nothing is left to read (tests and start-up); the hub follows the log on its own. */
  async catchUp(): Promise<void> {
    await this.#i.hub?.catchUp();
  }

  /** One run of the relay; returns the rows it moved. */
  async relayOnce(): Promise<number> {
    return (await this.#i.relay?.once()) ?? 0;
  }

  /** Runs the retention pass once: `log.prune(now - push.retention)`. */
  async pruneOnce(): Promise<bigint> {
    const i = this.#i;
    if (i.log === undefined) return 0n;
    return i.log.prune(i.clock.now() - i.cfg.retentionMs);
  }

  /** Throws when the log cannot be reached. */
  async ping(): Promise<void> {
    await this.#i.log?.ping();
  }

  /** Calls `fn` whenever a stream of this instance ends, with the reason (metrics, tests). */
  onStreamEnded(fn: (reason: string) => void): () => void {
    return this.#i.hub?.onEnd((_s, reason) => fn(reason)) ?? (() => {});
  }

  /** Open streams on this instance. */
  get openStreams(): number {
    return this.#i.hub?.openCount ?? 0;
  }
}

