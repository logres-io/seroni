import { Secret, err, type Result } from "@seroni/core";
import { readAnswer, type AnswerReader } from "./platform-answer.ts";
import type { PlatformClient, PlatformExchangeOptions } from "./platform.ts";
import { transportPlatformError, type PlatformError } from "./platform-http.ts";

// What the platform holds about this application, read into named fields: a field the platform adds
// is not copied, a text it leaves out or sends blank is absent, and a value of the wrong type is a
// failed read.

/** An event type as the platform holds it. */
export interface PlatformEventType {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly description?: string;
  readonly application: string;
  readonly subdomain: string;
  readonly aggregate: string;
  readonly event: string;
  readonly status: string;
  /** `schema` is JSON text, indented. */
  readonly versions: readonly { readonly version: string; readonly status: string; readonly schema?: string }[];
}

/** A role as the platform holds it. */
export interface PlatformRole {
  readonly id: string;
  /** The full name, `{application}:{role}`. */
  readonly name: string;
  readonly application: string;
  readonly displayName: string;
  readonly description?: string;
  readonly source: string;
  readonly clientManaged: boolean;
  readonly permissions: readonly string[];
}

/** One of the application's users. */
export interface PlatformUser {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly active: boolean;
  readonly clientId: string;
  /** `INTERNAL` (a platform password) or `OIDC` (federated). */
  readonly idpType: string;
  readonly roles: readonly string[];
  /** `PENDING` or `EXPIRED` while the user has not accepted an invitation. */
  readonly invitation?: string;
  readonly lastLoginAt?: string;
  readonly createdAt: string;
}

/** Which users, and the page. */
export interface PlatformUserQuery {
  /** A part of the name or the email. */
  readonly q?: string;
  readonly active?: boolean;
  readonly clientId?: string;
  /** The application's roles: users who hold any of them. */
  readonly roles?: readonly string[];
  readonly sortField?: "name" | "email" | "createdAt";
  readonly sortOrder?: "asc" | "desc";
  /** From 0. */
  readonly page?: number;
  /** 1 to 200; 50 when left out. */
  readonly pageSize?: number;
}

export interface PlatformPage<T> {
  readonly items: readonly T[];
  readonly total: number;
}

/** An invitation that has not been accepted. It never carries the link. */
export interface PlatformInvitation {
  /** The invited user's id: what `resendInvitation` and `revokeInvitation` take. */
  readonly userId: string;
  readonly email: string;
  readonly name: string;
  readonly clientId: string;
  readonly roles: readonly string[];
  readonly status: string;
  readonly createdAt: string;
  readonly expiresAt?: string;
}

/** An invitation to send. */
export interface PlatformInviteRequest {
  readonly email: string;
  readonly name: string;
  /** The client's id or its identifier. */
  readonly clientId: string;
  readonly roles: readonly string[];
  /** The platform emails the invitation; `true` when left out. */
  readonly sendInvitation?: boolean;
  /** The platform answers with the link. */
  readonly returnInviteLink?: boolean;
}

export interface PlatformInviteResult {
  readonly id: string;
  readonly invitationSent: boolean;
  /** A credential: give it to the person who asked for it, and to nobody else. */
  readonly inviteLink?: Secret;
}

export interface PlatformResendResult {
  readonly expiresAt?: string;
  /** A credential, as in `PlatformInviteResult`. */
  readonly inviteLink?: Secret;
}

/** An event in a list. */
export interface PlatformEvent {
  readonly id: string;
  readonly type: string;
  readonly source: string;
  readonly subject?: string;
  readonly time: string;
  readonly messageGroup?: string;
  readonly correlationId?: string;
  readonly clientId?: string;
}

/** An event with its payload. */
export interface PlatformEventDetail {
  readonly event: PlatformEvent;
  /** The payload as JSON text, indented, its numbers as they were written. */
  readonly data?: string;
  readonly context: readonly { readonly key: string; readonly value: string }[];
  readonly causationId?: string;
}

/** Which events, newest first. `since` and `until` are RFC 3339 text. */
export interface PlatformEventQuery {
  readonly type?: string;
  readonly subject?: string;
  readonly correlationId?: string;
  readonly clientId?: string;
  readonly since?: string;
  readonly until?: string;
  /** 50 when left out. */
  readonly limit?: number;
  readonly offset?: number;
}

/** A dispatch job. The members after `attemptCount` are in the read of one job, not in a list. */
export interface PlatformDispatchJob {
  readonly id: string;
  readonly eventId?: string;
  readonly subscriptionId?: string;
  readonly clientId?: string;
  readonly code: string;
  readonly status: string;
  readonly kind: string;
  /** It can hold the subscriber's credential: show it without its user info and query. */
  readonly targetUrl: string;
  readonly mode: string;
  readonly messageGroup?: string;
  readonly descriptor?: string;
  readonly createdAt: string;
  readonly lastAttemptAt?: string;
  readonly completedAt?: string;
  readonly attemptCount: number;
  readonly protocol?: string;
  readonly retryStrategy?: string;
  readonly lastError?: string;
  readonly timeoutSeconds?: number;
  readonly maxRetries?: number;
}

/** Which dispatch jobs, newest first. `since` and `until` are RFC 3339 text. */
export interface PlatformDispatchJobQuery {
  readonly statuses?: readonly string[];
  readonly code?: string;
  readonly clientId?: string;
  readonly messageGroup?: string;
  readonly since?: string;
  readonly until?: string;
  /** 50 when left out. */
  readonly limit?: number;
  readonly offset?: number;
}

/** One delivery attempt of a dispatch job. */
export interface PlatformDispatchAttempt {
  readonly attemptNumber: number;
  readonly attemptedAt: string;
  readonly completedAt?: string;
  readonly durationMillis?: number;
  readonly responseCode?: number;
  /** What the subscriber answered, as it was. */
  readonly responseBody: string;
  readonly success: boolean;
  readonly errorMessage?: string;
  readonly errorType?: string;
}

const optInt = <K extends string>(a: AnswerReader, key: K): { readonly [P in K]?: number } => {
  const n = a.optInt(key);
  return (n === undefined ? {} : { [key]: n }) as { readonly [P in K]?: number };
};

const readEventType = (a: AnswerReader): PlatformEventType => ({
  id: a.str("id"),
  code: a.str("code"),
  name: a.str("name"),
  ...a.opt("description"),
  application: a.str("application"),
  subdomain: a.str("subdomain"),
  aggregate: a.str("aggregate"),
  event: a.str("eventName"),
  status: a.str("status"),
  versions: a.list("specVersions", (v) => {
    const schema = v.jsonText("schema");
    return { version: v.str("version"), status: v.str("status"), ...(schema.trim() === "" ? {} : { schema }) };
  }),
});

const readRole = (a: AnswerReader): PlatformRole => ({
  id: a.str("id"),
  name: a.str("name"),
  application: a.str("applicationCode"),
  displayName: a.str("displayName"),
  ...a.opt("description"),
  source: a.str("source"),
  clientManaged: a.bool("clientManaged"),
  permissions: a.strings("permissions"),
});

const readUser = (a: AnswerReader): PlatformUser => ({
  id: a.str("id"),
  email: a.str("email"),
  name: a.str("name"),
  active: a.bool("active"),
  clientId: a.str("clientId"),
  idpType: a.str("idpType"),
  roles: a.strings("roles"),
  ...a.opt("invitation"),
  ...a.opt("lastLoginAt"),
  createdAt: a.str("createdAt"),
});

const readInvitation = (a: AnswerReader): PlatformInvitation => ({
  userId: a.str("userId"),
  email: a.str("email"),
  name: a.str("name"),
  clientId: a.str("clientId"),
  roles: a.strings("roles"),
  status: a.str("status"),
  createdAt: a.str("createdAt"),
  ...a.opt("expiresAt"),
});

const readLink = (a: AnswerReader): { readonly inviteLink?: Secret } => {
  const { inviteLink } = a.opt("inviteLink");
  return inviteLink === undefined ? {} : { inviteLink: Secret.of(inviteLink) };
};

const readEvent = (a: AnswerReader): PlatformEvent => ({
  id: a.str("id"),
  type: a.str("type"),
  source: a.str("source"),
  ...a.opt("subject"),
  time: a.str("time"),
  ...a.opt("messageGroup"),
  ...a.opt("correlationId"),
  ...a.opt("clientId"),
});

const readJob = (a: AnswerReader): PlatformDispatchJob => ({
  id: a.str("id"),
  ...a.opt("eventId"),
  ...a.opt("subscriptionId"),
  ...a.opt("clientId"),
  code: a.str("code"),
  status: a.str("status"),
  kind: a.str("kind"),
  targetUrl: a.str("targetUrl"),
  mode: a.str("mode"),
  ...a.opt("messageGroup"),
  ...a.opt("descriptor"),
  createdAt: a.str("createdAt"),
  ...a.opt("lastAttemptAt"),
  ...a.opt("completedAt"),
  attemptCount: a.int("attemptCount"),
  ...a.opt("protocol"),
  ...a.opt("retryStrategy"),
  ...a.opt("lastError"),
  ...optInt(a, "timeoutSeconds"),
  ...optInt(a, "maxRetries"),
});

const readAttempt = (a: AnswerReader): PlatformDispatchAttempt => ({
  attemptNumber: a.int("attemptNumber"),
  attemptedAt: a.str("attemptedAt"),
  ...a.opt("completedAt"),
  ...optInt(a, "durationMillis"),
  ...optInt(a, "responseCode"),
  responseBody: a.str("responseBody"),
  success: a.bool("success"),
  ...a.opt("errorMessage"),
  ...a.opt("errorType"),
});

interface Call<T> {
  readonly query?: Readonly<Record<string, string | number | undefined>>;
  readonly pathParams?: Readonly<Record<string, string>>;
  readonly json?: unknown;
  readonly read: (a: AnswerReader) => T;
  /** The catalog reads: a refusal there carries nothing for the caller. */
  readonly plain?: true;
}

const APP = "/api/applications/{app}";
type Answer<T> = Promise<Result<T, PlatformError>>;

/**
 * The platform's records of this application, with the application's own service account: its event
 * types, roles, users, invitations, events and dispatch jobs. Every call fails with `disabled` when
 * the module is. A record that is not there is `not_found`; a refusal the platform explained
 * (`EMAIL_EXISTS`, `ROLE_APP_FORBIDDEN`) is `rejected` with its code.
 *
 * ```ts
 * const directory = new PlatformAdminClient(logres.platform);
 * const page = await directory.users({ roles: ["orders:clerk"] });
 * ```
 */
export class PlatformAdminClient {
  readonly #platform: Pick<PlatformClient, "exchange" | "application">;

  constructor(platform: Pick<PlatformClient, "exchange" | "application">) {
    this.#platform = platform;
  }

  async #call<T>(method: "GET" | "POST" | "DELETE", path: string, call: Call<T>): Answer<T> {
    const query = Object.entries(call.query ?? {}).flatMap(([k, v]) =>
      v === undefined || String(v).trim() === "" ? [] : [[k, String(v)] as const],
    );
    const pathParams = {
      ...call.pathParams,
      ...(path.startsWith(APP) ? { app: this.#platform.application } : {}),
    };
    const options: PlatformExchangeOptions = {
      query: Object.fromEntries(query),
      pathParams,
      classifyRejected: call.plain !== true,
      // Read here from the text: parsed numbers would lose digits.
      expectJson: false,
      ...(call.json !== undefined ? { json: call.json } : {}),
    };
    const raw = await this.#platform.exchange(method, path, options);
    if (!raw.ok) return raw;
    const read = readAnswer(typeof raw.value === "string" ? raw.value : null, call.read);
    return read.ok ? read : err(transportPlatformError(read.error));
  }

  eventTypes(query: { readonly status?: string; readonly subdomain?: string; readonly aggregate?: string } = {}): Answer<readonly PlatformEventType[]> {
    const { status, subdomain, aggregate } = query;
    return this.#call("GET", "/api/event-types", {
      query: { application: this.#platform.application, subdomain, aggregate, status },
      read: (a) => a.list("items", readEventType),
      plain: true,
    });
  }

  eventType(id: string): Answer<PlatformEventType> {
    return this.#call("GET", "/api/event-types/{id}", { pathParams: { id }, read: readEventType, plain: true });
  }

  /** Every role the platform shows this application; other applications' roles may be among them. */
  roles(): Answer<readonly PlatformRole[]> {
    return this.#call("GET", "/api/roles", { read: (a) => a.list("roles", readRole), plain: true });
  }

  /** One role by its full name, `{application}:{role}`. */
  role(name: string): Answer<PlatformRole> {
    return this.#call("GET", "/api/roles/{name}", { pathParams: { name }, read: readRole, plain: true });
  }

  users(query: PlatformUserQuery = {}): Answer<PlatformPage<PlatformUser>> {
    const { q, active, clientId, roles, sortField, sortOrder, page = 0, pageSize = 50 } = query;
    return this.#call("GET", `${APP}/users`, {
      query: {
        q,
        active: active === undefined ? undefined : String(active),
        clientId,
        roles: roles?.join(","),
        page,
        pageSize,
        sortField,
        sortOrder,
      },
      read: (a) => ({ items: a.list("users", readUser), total: a.int("total") }),
    });
  }

  user(id: string): Answer<PlatformUser> {
    return this.#call("GET", `${APP}/users/{id}`, { pathParams: { id }, read: readUser });
  }

  /** Invites a person into the application with its roles. */
  invite(request: PlatformInviteRequest): Answer<PlatformInviteResult> {
    const { email, name, clientId, roles, sendInvitation = true, returnInviteLink = false } = request;
    return this.#call("POST", `${APP}/users`, {
      json: { email, name, clientId, roles, sendInvitation, returnInviteLink },
      read: (a) => ({ id: a.str("id"), invitationSent: a.bool("invitationSent"), ...readLink(a) }),
    });
  }

  /** The invitations that have not been accepted. */
  invitations(
    query: { readonly status?: "PENDING" | "EXPIRED"; readonly page?: number; readonly pageSize?: number } = {},
  ): Answer<PlatformPage<PlatformInvitation>> {
    const { status, page = 0, pageSize = 50 } = query;
    return this.#call("GET", `${APP}/invitations`, {
      query: { status, page, pageSize },
      read: (a) => ({ items: a.list("invitations", readInvitation), total: a.int("total") }),
    });
  }

  /** Sends an invitation again; the earlier link stops working. */
  resendInvitation(
    userId: string,
    options: { readonly sendInvitation?: boolean; readonly returnInviteLink?: boolean } = {},
  ): Answer<PlatformResendResult> {
    const { sendInvitation = true, returnInviteLink = false } = options;
    return this.#call("POST", `${APP}/invitations/{userId}/resend`, {
      pathParams: { userId },
      json: { sendInvitation, returnInviteLink },
      read: (a) => ({ ...a.opt("expiresAt"), ...readLink(a) }),
    });
  }

  /** Revokes an invitation: the user is deactivated and the links stop working. */
  async revokeInvitation(userId: string): Answer<void> {
    const done = await this.#platform.exchange("DELETE", `${APP}/invitations/{userId}`, {
      pathParams: { app: this.#platform.application, userId },
      expectJson: false,
    });
    return done.ok ? { ok: true, value: undefined } : done;
  }

  /** The application's events, newest first. */
  events(query: PlatformEventQuery = {}): Answer<readonly PlatformEvent[]> {
    const { type, subject, correlationId, clientId, since, until, limit = 50, offset = 0 } = query;
    const applications = this.#platform.application;
    return this.#call("GET", "/api/events", {
      query: { applications, type, subject, correlationId, clientId, since, until, limit, offset },
      read: (a) => a.items(readEvent),
    });
  }

  event(id: string): Answer<PlatformEventDetail> {
    return this.#call("GET", "/api/events/{id}", {
      pathParams: { id },
      read: (a) => {
        const data = a.jsonText("data");
        return {
          event: readEvent(a),
          ...(data === "" ? {} : { data }),
          context: a.list("contextData", (c) => ({ key: c.str("key"), value: c.str("value") })),
          ...a.opt("causationId"),
        };
      },
    });
  }

  /** The dispatch jobs of the application's events, newest first. */
  dispatchJobs(query: PlatformDispatchJobQuery = {}): Answer<readonly PlatformDispatchJob[]> {
    const { statuses, code, clientId, messageGroup, since, until, limit = 50, offset = 0 } = query;
    const applications = this.#platform.application;
    return this.#call("GET", "/api/dispatch-jobs", {
      query: { applications, statuses: statuses?.join(","), code, clientId, messageGroup, since, until, limit, offset },
      read: (a) => a.items(readJob),
    });
  }

  dispatchJob(id: string): Answer<PlatformDispatchJob> {
    return this.#call("GET", "/api/dispatch-jobs/{id}", { pathParams: { id }, read: readJob });
  }

  dispatchJobAttempts(id: string): Answer<readonly PlatformDispatchAttempt[]> {
    return this.#call("GET", "/api/dispatch-jobs/{id}/attempts", {
      pathParams: { id },
      read: (a) => a.items(readAttempt),
    });
  }

  /** The dispatch jobs an event raised. */
  dispatchJobsOfEvent(eventId: string): Answer<readonly PlatformDispatchJob[]> {
    return this.#call("GET", "/api/dispatch-jobs/event/{eventId}", {
      pathParams: { eventId },
      read: (a) => a.items(readJob),
    });
  }
}
