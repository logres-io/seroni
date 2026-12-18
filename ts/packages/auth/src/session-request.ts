import { createHash } from "node:crypto";
import {
  ClientId,
  PrincipalId,
  err,
  ok,
  permission,
  serviceError,
  type Logger,
  type Permission,
  type Principal,
  type Result,
  type ServiceError,
} from "@seroni/core";
import { csrfCheck, isFormRoute, withHeaders, type HttpMiddleware } from "@seroni/http";
import { mayActForClient, resolveClientForPrincipal } from "./jwt.ts";
import type { AuthPrincipal, SessionManager } from "./session-manager.ts";

// ---------------------------------------------------------------------------
// Cookies (contract 5.3)
// ---------------------------------------------------------------------------

export const DEFAULT_SESSION_COOKIE = "__Host-fw_session";
export const DEFAULT_LOGIN_COOKIE = "__Host-fw_login";

/** Names and attributes of the session and login cookies: `__Host-` and `Secure` only over https. */
export class CookieNames {
  readonly secure: boolean;

  constructor(secure: boolean) {
    this.secure = secure;
  }

  session(): string {
    return this.secure ? "__Host-fw_session" : "fw_session";
  }

  /** The remembered login hint (`login-hint.ts`): it outlives the session, and logout clears it. */
  loginHint(): string {
    return this.secure ? "__Host-fw_login_hint" : "fw_login_hint";
  }

  /** The binding cookie of one login: first 16 hex characters of SHA-256 of the state. */
  login(state: string): string {
    const h = createHash("sha256").update(state, "utf8").digest("hex").slice(0, 16);
    return `${this.secure ? "__Host-fw_login_" : "fw_login_"}${h}`;
  }

  set(name: string, value: string, maxAgeSec: number): string {
    return `${name}=${value}; Path=/; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}; HttpOnly; SameSite=Lax${this.secure ? "; Secure" : ""}`;
  }

  clear(name: string): string {
    return this.set(name, "", 0);
  }
}

/** A cookie sent exactly once, else `""`: a name sent twice is absent, so a sibling host cannot shadow ours. */
export function readCookie(request: Request, name: string): string {
  let count = 0;
  let found = "";
  const header = request.headers.get("cookie");
  if (header === null) return "";
  for (const raw of header.split(";")) {
    const pair = raw.trim();
    const eq = pair.indexOf("=");
    if (eq <= 0 || pair.slice(0, eq).trim() !== name) continue;
    count++;
    let v = pair.slice(eq + 1).trim();
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    found = v;
  }
  return count === 1 ? found : "";
}

// The CSRF rules (contract 7.2) are the HTTP layer's, as in Go; these names stay exported here.
export { csrfCheck, originOf, publicFormGuard, type CsrfGuardOptions } from "@seroni/http";

// ---------------------------------------------------------------------------
// Permission mapping (contract 7.3)
// ---------------------------------------------------------------------------

/** Turns a principal into the permissions its Context carries; called on every request. */
export type PermissionMapper = (p: AuthPrincipal) => readonly string[];

/** The default: the `scope` of a bearer access token. A browser session gets none. */
export const scopesMapper: PermissionMapper = (p) => p.scopes;

/** Grants nothing. */
export const noPermissions: PermissionMapper = () => [];

/** A table from role name (`{application}:{role}`) to permissions. */
export function byRole(table: Readonly<Record<string, readonly string[]>>): PermissionMapper {
  const frozen = new Map(Object.entries(table).map(([k, v]) => [k, [...v]] as const));
  return (p) => {
    const out: string[] = [];
    for (const role of p.roles) {
      for (const perm of frozen.get(role) ?? []) if (!out.includes(perm)) out.push(perm);
    }
    return out;
  };
}

/** The union of mappings. */
export function unionMappers(...mappers: readonly PermissionMapper[]): PermissionMapper {
  return (p) => {
    const out: string[] = [];
    for (const m of mappers) for (const perm of m(p)) if (!out.includes(perm)) out.push(perm);
    return out;
  };
}

/** A principal as the core `Context` holds it; permissions the core cannot hold are left out. */
export function corePrincipal(p: AuthPrincipal, perms: readonly string[], logger?: Logger): Result<Principal, ServiceError> {
  const id = PrincipalId.parse(p.id);
  if (!id.ok) return err(serviceError(500, "INTERNAL", "internal error"));
  const granted: Permission[] = [];
  for (const raw of perms) {
    try {
      granted.push(permission(raw));
    } catch {
      logger?.warn("a permission the mapping granted is not usable and was left out", { permission_length: raw.length });
    }
  }
  return ok(Object.freeze({ id: id.value, kind: p.kind === "SERVICE" ? "service" : "user", permissions: Object.freeze(granted) }));
}

/** Who a browser session request is authenticated as. */
export interface SessionAuthenticated {
  readonly principal: AuthPrincipal;
  readonly client: ClientId;
  readonly permissions: readonly string[];
  readonly source: "SESSION";
  readonly expiresAtMs: number;
  readonly idleExpiresAtMs: number;
  readonly authTimeMs: number;
}

// ---------------------------------------------------------------------------
// Sessions: the browser session of a request (contract 7.1 step 3)
// ---------------------------------------------------------------------------

export interface SessionsOptions {
  readonly manager: SessionManager;
  readonly cookies: CookieNames;
  readonly publicBaseUrl: string;
  readonly permissions?: PermissionMapper;
  /** Request header naming the client to act for (default `X-Client-Id`). */
  readonly clientHeader?: string;
  readonly logger?: Logger;
}

type Current = Result<SessionAuthenticated | null, ServiceError>;

const CURRENT = new WeakMap<Request, Promise<Current>>();
const PENDING_COOKIES = new WeakMap<Request, string[]>();
const SIGNED_IN = new WeakMap<Request, SessionAuthenticated>();

/**
 * The signed-in session of a request, once {@link Sessions.current} has read it (the context resolver does,
 * before a handler runs): Go `auth.Current(r.Context())`, for what has no `await`, such as the app shell's user.
 * `undefined` when the request has no signed-in session or it was not read.
 */
export function sessionOfRequest(request: Request): SessionAuthenticated | undefined {
  return SIGNED_IN.get(request);
}

/**
 * The browser session of a request, read once per request: the CSRF rules first on an unsafe method,
 * then the timeouts, with `lastSeenAt` written back when due. A stale cookie is cleared on the response.
 */
export class Sessions {
  readonly #o: SessionsOptions;
  readonly #permissions: PermissionMapper;
  readonly #clientHeader: string;

  constructor(opts: SessionsOptions) {
    this.#o = opts;
    this.#permissions = opts.permissions ?? scopesMapper;
    this.#clientHeader = opts.clientHeader ?? "X-Client-Id";
  }

  get cookies(): CookieNames {
    return this.#o.cookies;
  }

  get manager(): SessionManager {
    return this.#o.manager;
  }

  /** The CSRF rules for an unsafe request that carries the session cookie. */
  csrf(request: Request): ServiceError | null {
    return csrfCheck(request, {
      publicBaseUrl: this.#o.publicBaseUrl,
      acceptForms: isFormRoute(request),
      ...(this.#o.logger !== undefined ? { logger: this.#o.logger } : {}),
    });
  }

  current(request: Request): Promise<Current> {
    let p = CURRENT.get(request);
    if (p === undefined) {
      p = this.#read(request).then((read) => {
        if (read.ok && read.value !== null) SIGNED_IN.set(request, read.value);
        return read;
      });
      CURRENT.set(request, p);
    }
    return p;
  }

  async #read(request: Request): Promise<Current> {
    const cookies = this.#o.cookies;
    const handle = readCookie(request, cookies.session());
    if (handle === "") return ok(null);
    const refusal = this.csrf(request);
    if (refusal !== null) return err(refusal);
    const live = await this.#o.manager.session(handle);
    if (!live.ok) {
      this.#o.logger?.error("the session store failed", { error: live.error });
      return err(serviceError(500, "INTERNAL", "internal error", {}, { logged: true }));
    }
    if (live.value === null) {
      addPendingCookie(request, cookies.clear(cookies.session()));
      return ok(null);
    }
    const { record, idleExpiresAtMs } = live.value;
    if (live.value.handleChanged) {
      const maxAge = (record.absoluteUntilMs - this.#o.manager.now()) / 1000;
      addPendingCookie(request, cookies.set(cookies.session(), live.value.handle, maxAge));
    }
    const principal = record.principal;
    const selected = resolveClientForPrincipal(
      {
        principal: { id: principal.id as PrincipalId, kind: "user", permissions: [] },
        clients: principal.clients,
        applications: principal.applications,
        ...(principal.homeClient !== undefined ? { homeClient: principal.homeClient } : {}),
      },
      request.headers.get(this.#clientHeader),
    );
    if (!selected.ok) return err(serviceError(403, "CLIENT_NOT_PERMITTED", selected.error));
    if (selected.value !== ClientId.PLATFORM && !mayActForClient(principal.clients, selected.value)) {
      return err(serviceError(403, "CLIENT_NOT_PERMITTED", "the principal may not act for this client"));
    }
    return ok({
      principal,
      client: selected.value,
      permissions: [...this.#permissions(principal)],
      source: "SESSION",
      expiresAtMs: record.absoluteUntilMs,
      idleExpiresAtMs,
      authTimeMs: record.authTimeMs,
    });
  }
}

export function addPendingCookie(request: Request, setCookie: string): void {
  const list = PENDING_COOKIES.get(request) ?? [];
  list.push(setCookie);
  PENDING_COOKIES.set(request, list);
}

export function takePendingCookies(request: Request): readonly string[] {
  const list = PENDING_COOKIES.get(request) ?? [];
  PENDING_COOKIES.delete(request);
  return list;
}

/**
 * Global middleware that writes the cookies the session code asked for while it read the request
 * (a stale cookie cleared, a sealed cookie re-issued). Add it to `compileApp({ globalMiddleware })`.
 */
export function sessionCookieMiddleware(): HttpMiddleware {
  return async (state, next) => {
    const res = await next(state);
    const cookies = takePendingCookies(state.request);
    if (cookies.length === 0) return res;
    return withHeaders(res, (h) => {
      for (const c of cookies) h.append("Set-Cookie", c);
    });
  };
}
