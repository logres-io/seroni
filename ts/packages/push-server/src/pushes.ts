import { ClientId, err, ok, type Clock, type Context, type Ids, type Logger, type Result } from "@seroni/core";
import type { Route } from "@seroni/http";
import { withTransaction, type Db, type DbError, type Tx } from "@seroni/db";
import { andStep, internalUseCaseError, type DomainEvent, type ModuleStep, type Plan } from "@seroni/usecase";
import { modulePushes, type ModulePushes } from "./module-pushes.ts";
import { checkPushOptions, gatewayRules, writePushRow, type GatewaySync, type PushOptions } from "./outbox-row.ts";
import { anyRuleAllows, parsePattern, patternApplication, type Rule } from "./rules.ts";
import { TicketRefusalReason, ticketRoute, type TicketRefusal, type TicketRouteOptions } from "./ticket-route.ts";
import { MAX_TICKET_TOPICS, TICKET_AUDIENCE, TICKET_TTL_MS, type TicketClaims, type TicketKeys } from "./tickets.ts";
import {
  InvalidPushReason,
  checkPushSize,
  checkTopic,
  invalidPush,
  pushOf,
  pushOfJson,
  type InvalidPush,
  type Push,
} from "./topics.ts";

/** The refusal of a push in a use case: `INTERNAL` / `INVALID_PUSH`. */
export const INVALID_PUSH = "INVALID_PUSH";

/** Everything a built module holds. */
export interface PushesInternals {
  readonly application: string;
  readonly clock: Clock;
  readonly ids: Ids;
  readonly logger: Logger;
  readonly keys: TicketKeys;
  readonly rules: readonly Rule[];
  /** `push.max-data-bytes`. */
  readonly maxData: number;
}

/** A push to publish and the Context whose client it is for. */
export interface Publication {
  readonly context: Context;
  readonly push: Push;
  readonly options?: PushOptions;
}

/** A push as a step of a use case plan: it writes the `PUSH` row in the run's transaction. */
export interface PushStep extends ModuleStep {
  readonly stage: "push";
}

export interface TicketOptions {
  /** Binds the ticket to a DPoP key (`cnf.jkt`, the key's thumbprint). */
  readonly proofKey?: string;
  /**
   * The latest the stream may live (`stream-exp`), epoch ms. Absent: no `stream-exp` claim, and the
   * gateway's own longest stream lifetime applies.
   */
  readonly streamExpiryMs?: number;
}

/**
 * Push to clients from a service (push contract section 18): a push is a `PUSH` row in the
 * application's outbox, written in the transaction of the change, and the Logres push gateway
 * delivers it. With no platform running, the rows wait in the outbox, as events do.
 *
 * The service also mints the tickets a reader subscribes with (`checkedTicket` and its route
 * `routes()`, or the plain `ticket`), and hands the gateway its
 * declared rules and the JWKS of its ticket keys (`gatewaySync`, sent by the `@seroni/logres` module).
 *
 * The gateway owns the streams, so a service has no stream routes, no cursor (a snapshot is read
 * again when the client's stream reports `subscribed`), no way to end streams (the gateway ends those
 * of a platform sign-out and of a revoked field login) and no in-process watch.
 */
export class Pushes {
  readonly #i: PushesInternals;

  constructor(internals: PushesInternals) {
    this.#i = internals;
  }

  /** The application code: the first segment of every topic and the `iss` of the tickets. */
  get application(): string {
    return this.#i.application;
  }

  /** The declared topic rules, as the gateway receives them. */
  rules(): readonly Rule[] {
    return this.#i.rules;
  }

  // --- publishing ---

  #check(push: Push, options: PushOptions | undefined): InvalidPush | undefined {
    const size = checkPushSize(push, this.#i.maxData);
    if (!size.ok) return size.error;
    return checkPushOptions(options);
  }

  /**
   * A step publishing one push for `ctx`'s client, for a use case plan (`andPush`). A refused push
   * is `check()`'s `INTERNAL / INVALID_PUSH` before the transaction opens. The step writes the `PUSH`
   * row in the run's transaction, in plan order; a rolled-back run leaves no row.
   */
  push(ctx: Context, topic: string, type: string, data: unknown, options?: PushOptions): PushStep {
    return this.#stepOf(ctx.client, pushOf(topic, type, data), options);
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
    const problem = made.ok ? this.#check(made.value, options) : made.error;
    if (problem !== undefined || !made.ok) {
      const p = problem ?? invalidPush(InvalidPushReason.DATA_INVALID, "invalid push");
      return {
        client,
        stage: "push",
        check: () => err(internalUseCaseError(INVALID_PUSH, `${p.reason}: ${p.message}`)),
      };
    }
    const push = made.value;
    const i = this.#i;
    return {
      client,
      stage: "push",
      write: (tx) => writePushRow(tx, client, push, options, i.ids, i.clock),
    };
  }

  /** Adds a push step to a use case plan: `pushes.andPush(plan, pushes.push(ctx, topic, type, data))`. */
  andPush<E extends DomainEvent>(plan: Plan<E>, step: PushStep): Plan<E> {
    return andStep(plan, step);
  }

  /**
   * Writes a push's `PUSH` row in a transaction the caller owns: the push exists exactly when that
   * transaction commits. The error is an {@link InvalidPush} or the database's.
   */
  async publish(tx: Tx, ctx: Context, push: Push, options?: PushOptions): Promise<Result<void, InvalidPush | DbError>> {
    return this.publishBatch(tx, [{ context: ctx, push, ...(options !== undefined ? { options } : {}) }]);
  }

  /**
   * Writes the `PUSH` rows of several pushes, each for its own Context's client, in a transaction
   * the caller owns: either every row exists when the transaction commits, or none. Every item is
   * checked before the first row is written.
   */
  async publishBatch(tx: Tx, items: readonly Publication[]): Promise<Result<void, InvalidPush | DbError>> {
    for (const it of items) {
      const p = this.#check(it.push, it.options);
      if (p !== undefined) return err(p);
    }
    const i = this.#i;
    for (const it of items) {
      const r = await writePushRow(tx, it.context.client, it.push, it.options, i.ids, i.clock);
      if (!r.ok) return r;
    }
    return ok(undefined);
  }

  /** {@link Pushes.publish} in a transaction of its own. */
  async publishAlone(db: Db, ctx: Context, push: Push, options?: PushOptions): Promise<Result<void, InvalidPush | DbError>> {
    return this.publishBatchAlone(db, [{ context: ctx, push, ...(options !== undefined ? { options } : {}) }]);
  }

  /** {@link Pushes.publishBatch} in a transaction of its own. */
  async publishBatchAlone(db: Db, items: readonly Publication[]): Promise<Result<void, InvalidPush | DbError>> {
    return withTransaction<void, InvalidPush | DbError>(db, (tx) => this.publishBatch(tx, items), (e) => e);
  }

  /**
   * This module as the port other framework modules publish through: give it to `longrunModule` and
   * `workflowModule` as `pushes`.
   */
  forModules(): ModulePushes {
    return modulePushes(this);
  }

  // --- tickets and the gateway ---

  /**
   * Mints a ticket (push contract 6.4) granting 1 to 100 topic patterns of this application to
   * whoever holds it, signed with the first key of `push.ticket.key`; the gateway verifies it with
   * the synced JWKS. The error says why nothing was signed.
   */
  ticket(ctx: Context, topics: readonly string[], options: TicketOptions = {}): Result<string, string> {
    const i = this.#i;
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

  /**
   * The checked mint (push contract 6.4a): a ticket for 1 to 100 concrete topics of this application,
   * signed only when at least one declared rule allows `ctx` each of them. One topic that no rule
   * allows refuses the whole request, and nothing is signed. The ticket route
   * ({@link Pushes.routes}) calls this and nothing else; use the plain {@link Pushes.ticket} only when
   * the application checks access itself (a pattern, a key-bound ticket, a stream expiry).
   */
  checkedTicket(ctx: Context, topics: readonly string[]): Result<string, TicketRefusal> {
    const i = this.#i;
    const invalid = (message: string): Result<string, TicketRefusal> =>
      err({ reason: TicketRefusalReason.INVALID_TOPIC, message });
    if (topics.length === 0 || topics.length > MAX_TICKET_TOPICS) {
      return invalid(`a ticket grants 1 to ${MAX_TICKET_TOPICS} topics`);
    }
    for (const [n, t] of topics.entries()) {
      // the messages count the topics and never quote one: a topic may hold an identifier
      if (!checkTopic(t).ok || t.split(":")[0] !== i.application) {
        return invalid(`topic ${n + 1} is not a concrete topic of this application (${i.application})`);
      }
    }
    if (!topics.every((t) => anyRuleAllows(i.rules, ctx, t))) {
      return err({ reason: TicketRefusalReason.TOPIC_FORBIDDEN, message: "a topic is not allowed to this caller" });
    }
    const minted = this.ticket(ctx, topics);
    return minted.ok ? minted : invalid(minted.error);
  }

  /**
   * The route of the checked mint, `POST {prefix}/push/ticket` (contract 6.4a), for a browser front
   * end: mount it in `compileApp` with the service's other routes.
   */
  routes(opts: TicketRouteOptions = {}): readonly Route[] {
    return [ticketRoute(this, this.#i.logger, opts)];
  }

  /** The JWKS of the ticket keys, current first. */
  jwks(): string {
    return this.#i.keys.jwks();
  }

  /**
   * What the `@seroni/logres` module sends the gateway with `POST /api/applications/{app}/push/sync`:
   * the declared rules and the JWKS of the ticket keys. The private seeds never leave the service.
   */
  gatewaySync(): GatewaySync {
    return { rules: gatewayRules(this.#i.rules), keys: JSON.parse(this.#i.keys.jwks()) as unknown };
  }
}
