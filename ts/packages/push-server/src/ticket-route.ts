import { err, ok, serviceError, type Context, type Logger, type Result, type ServiceError } from "@seroni/core";
import { route, type Route } from "@seroni/http";
import { Arr, Obj, Str } from "@seroni/schema";
import { MAX_TICKET_TOPICS } from "./tickets.ts";

/** Why the checked mint signed nothing (push contract 6.4a). */
export const TicketRefusalReason = {
  /** No topic, more than 100, or a topic that is not a well-formed concrete topic of this application. */
  INVALID_TOPIC: "INVALID_TOPIC",
  /** A topic no declared rule allows this Context. */
  TOPIC_FORBIDDEN: "TOPIC_FORBIDDEN",
} as const;
export type TicketRefusalReason = (typeof TicketRefusalReason)[keyof typeof TicketRefusalReason];

/** A refusal of the checked mint. The message never names a topic. */
export interface TicketRefusal {
  readonly reason: TicketRefusalReason;
  readonly message: string;
}

/** What the ticket route needs: the checked mint. */
export interface CheckedMint {
  checkedTicket(ctx: Context, topics: readonly string[]): Result<string, TicketRefusal>;
}

export interface TicketRouteOptions {
  /** The service's API prefix, literal segments (default `/api`): the route is `{prefix}/push/ticket`. */
  readonly prefix?: string;
}

const MODULE = "push";

/** The body limit of a ticket route: 100 topics of 255 characters with their JSON (Go `MaxTicketBody`); a larger body is 413. */
export const MAX_TICKET_BODY = 64 * 1024;

/** The answer of a refused ticket: 400 VALIDATION, or 403 TOPIC_FORBIDDEN. */
export function ticketRefusalError(r: TicketRefusal): ServiceError {
  return r.reason === TicketRefusalReason.TOPIC_FORBIDDEN
    ? serviceError(403, "TOPIC_FORBIDDEN", r.message, {}, { kind: "AUTHORIZATION" })
    : serviceError(400, "VALIDATION", r.message, {}, { kind: "VALIDATION" });
}

/**
 * `POST {prefix}/push/ticket` (push contract 6.4a): body `{"topics": [...]}`, answer
 * `200 {"ticket": "..."}` with `Cache-Control: no-store`. It requires a Context, as the service's
 * other routes do, and calls the checked mint and nothing else. A refusal is logged with the caller
 * and the number of topics, never the topics; the ticket is never logged.
 */
export function ticketRoute(mint: CheckedMint, logger: Logger, opts: TicketRouteOptions = {}): Route {
  const prefix = opts.prefix ?? "/api";
  return route({
    method: "POST",
    path: `${prefix}/push/ticket`,
    module: MODULE,
    auth: { context: true },
    maxBodyBytes: MAX_TICKET_BODY,
    body: Obj({ topics: Arr(Str(), { minItems: 1, maxItems: MAX_TICKET_TOPICS }) }),
    response: { 200: Obj({ ticket: Str() }) },
    handler: (_req, c) => {
      const topics = c.body.topics;
      const minted = mint.checkedTicket(c.ctx, topics);
      if (!minted.ok) {
        logger.info(
          "push: a ticket was refused",
          { reason: minted.error.reason, client: c.ctx.client, principal: c.ctx.principal?.id ?? "", topics: topics.length },
          c.ctx,
        );
        return err(ticketRefusalError(minted.error));
      }
      return ok(
        new Response(JSON.stringify({ ticket: minted.value }), {
          status: 200,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        }),
      );
    },
  });
}
