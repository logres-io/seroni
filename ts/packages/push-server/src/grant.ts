import { ClientId, err, ok, serviceError, type Context, type Result, type ServiceError } from "@seroni/core";
import type { Rule } from "./rules.ts";
import {
  MALFORMED_TICKET,
  checkTicket,
  ticketMatches,
  type Ticket,
  type TicketKeys,
} from "./tickets.ts";
import { isApplication } from "./topics.ts";

/** The denial codes of a subscribe answer (push contract 6.1). */
export const TOPIC_FORBIDDEN = "TOPIC_FORBIDDEN";
export const TICKET_INVALID = "TICKET_INVALID";
export const CLIENT_FORBIDDEN = "CLIENT_FORBIDDEN";

/** A topic a subscribe did not get, with why. */
export interface Denial {
  readonly topic: string;
  readonly code: typeof TOPIC_FORBIDDEN | typeof TICKET_INVALID;
}

/** Who a subscribe request authenticated as. */
export interface Credentials {
  /** The request's Context, as the application's resolver makes it. */
  readonly context: Context;
  /** Epoch ms when the credential (session, access token) stops being valid; the stream token expires no later. */
  readonly expiresAtMs?: number;
  /** The thumbprint of the DPoP key the request proved it holds (a field token's `cnf.jkt`); a bound ticket needs it. */
  readonly proofKey?: string;
  /** The field device and login family, for revocation. */
  readonly device?: string;
  readonly session?: string;
}

/** Rules and keys of many applications (push contract 17.16), read for every subscribe. */
export interface MultiApplication {
  rules(application: string): readonly Rule[];
  publicKey(issuer: string, kid: string): Uint8Array | undefined;
}

export interface Granter {
  readonly application: string;
  readonly rules: readonly Rule[];
  readonly keys: TicketKeys | undefined;
  readonly maxLifetimeMs: number;
  readonly multi: MultiApplication | undefined;
}

/** What a subscribe gets. */
export interface Decision {
  readonly client: string;
  readonly principal: string;
  readonly device: string;
  readonly session: string;
  readonly platform: boolean;
  readonly granted: readonly string[];
  readonly denied: readonly Denial[];
  /** Epoch ms, truncated to seconds. */
  readonly expiresMs: number;
  readonly tickets: readonly Ticket[];
}

/** A refused subscribe: the answer, plus what was decided about the topics when that is known. */
export interface Refusal {
  readonly error: ServiceError;
  readonly denied: readonly Denial[];
  readonly tickets: readonly Ticket[];
}

const refuse = (error: ServiceError, denied: readonly Denial[] = [], tickets: readonly Ticket[] = []): Refusal => ({
  error,
  denied,
  tickets,
});

export function validation(message: string): ServiceError {
  return serviceError(400, "VALIDATION", message, {}, { kind: "VALIDATION" });
}

function applicationOf(topic: string): string {
  const i = topic.indexOf(":");
  return i < 0 ? topic : topic.slice(0, i);
}

export function applicationsOf(topics: readonly string[]): string[] {
  const out: string[] = [];
  for (const t of topics) {
    const app = applicationOf(t);
    if (isApplication(app) && !out.includes(app)) out.push(app);
  }
  return out;
}

function ruleAllows(g: Granter, ctx: Context | undefined, topic: string): boolean {
  const rules =
    g.multi === undefined
      ? g.rules
      : g.multi.rules(applicationOf(topic)).filter((r) => r.pattern.split(":")[0] === applicationOf(topic));
  return rules.some((r) => r.allows(ctx, topic));
}

/**
 * Decides a subscribe (push contract 6.1, 6.3, 6.4). `topics` are checked and without duplicates;
 * `want` is the client the body names ("" for none). The refusals are the answers: 400 for a
 * malformed ticket, 403 CLIENT_FORBIDDEN, 401 for a request without credentials and without a valid
 * ticket (it has no client), 403 NO_TOPICS when nothing was granted.
 */
export function decide(
  g: Granter,
  topics: readonly string[],
  rawTickets: readonly string[],
  creds: Credentials | undefined,
  want: string,
  nowMs: number,
): Result<Decision, Refusal> {
  const proofKey = creds?.proofKey ?? "";
  const tickets: Ticket[] = [];
  for (const [i, raw] of rawTickets.entries()) {
    const check = {
      application: g.application,
      nowMs,
      proofKey,
      maxLifetimeMs: g.maxLifetimeMs,
      multi: g.multi !== undefined,
      publicKey: (iss: string, kid: string): Uint8Array | undefined =>
        g.multi !== undefined ? g.multi.publicKey(iss, kid) : g.keys?.publicKeyOf(kid),
    };
    const t = checkTicket(raw, check);
    if (t === MALFORMED_TICKET) {
      return err(refuse(validation(`tickets[${i}] is malformed: not a JWS compact with a JSON header and claims`)));
    }
    tickets.push(t);
  }

  let client = "";
  let principal = "";
  let device = "";
  let session = "";
  const ctx = creds?.context;
  if (creds !== undefined) {
    client = creds.context.client;
    if (want !== "" && want !== client) {
      return err(refuse(serviceError(403, CLIENT_FORBIDDEN, "the credentials cannot subscribe for the client named")));
    }
  } else {
    const first = tickets.find((t) => t.valid && (want === "" || t.client === want));
    if (first === undefined) {
      return err(refuse(serviceError(401, "UNAUTHENTICATED", "a subscribe without credentials needs a valid ticket")));
    }
    client = first.client;
  }
  for (const t of tickets) {
    if (t.valid && t.client !== client) {
      t.valid = false;
      t.reason = "client-mismatch";
    }
  }
  const used: boolean[] = tickets.map(() => false);
  const granted: string[] = [];
  const denied: Denial[] = [];
  for (const topic of topics) {
    if (ruleAllows(g, ctx, topic)) {
      granted.push(topic);
      continue;
    }
    const segs = topic.split(":");
    let code: Denial["code"] = TOPIC_FORBIDDEN;
    let ok_ = false;
    for (const [i, t] of tickets.entries()) {
      if (!ticketMatches(t, segs)) continue;
      if (t.valid) {
        ok_ = true;
        used[i] = true;
        break;
      }
      code = TICKET_INVALID;
    }
    if (ok_) granted.push(topic);
    else denied.push({ topic, code });
  }
  if (granted.length === 0) {
    return err(refuse(serviceError(403, "NO_TOPICS", "no topic was granted"), denied, tickets));
  }
  let expires = nowMs + g.maxLifetimeMs;
  if (creds?.expiresAtMs !== undefined && creds.expiresAtMs > 0 && creds.expiresAtMs < expires) {
    expires = creds.expiresAtMs;
  }
  for (const [i, t] of tickets.entries()) {
    if (!used[i]) continue;
    if (t.streamExpMs < expires) expires = t.streamExpMs;
    if (creds === undefined && principal === "") principal = t.sub;
  }
  if (creds !== undefined) {
    if (creds.context.principal !== undefined) principal = creds.context.principal.id;
    device = creds.device ?? "";
    session = creds.session ?? "";
  }
  return ok({
    client,
    principal,
    device,
    session,
    platform: client === ClientId.PLATFORM,
    granted,
    denied,
    expiresMs: Math.floor(expires / 1000) * 1000,
    tickets,
  });
}
