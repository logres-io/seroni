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
import { problem, type HttpMiddleware } from "@seroni/http";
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

// ---------------------------------------------------------------------------
// CSRF (contract 7.2): Fetch Metadata, then Origin, then JSON-only bodies; no token
// ---------------------------------------------------------------------------

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The origin of a URL as browsers compare it: scheme and host in lower case, the port unless it is the default. */
export function originOf(u: URL): string {
  const scheme = u.protocol.slice(0, -1).toLowerCase();
  let host = u.hostname.toLowerCase();
  if (host.includes(":") && !host.startsWith("[")) host = `[${host}]`;
  const port = u.port;
  const isDefault = port === "" || (scheme === "https" && port === "443") || (scheme === "http" && port === "80");
  return isDefault ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
}

/** An Origin header value as an origin; `""` when it is not one (no scheme or host, or it has a path). */
function normalisedOrigin(value: string): string {
  const v = value.trim();
  try {
    const u = new URL(v);
    if (u.hostname === "" || v.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "") !== "") return "";
    return originOf(u);
  } catch {
    return "";
  }
}

function isJsonMedia(contentType: string | null): boolean {
  if (contentType === null || contentType === "") return false;
  const media = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  return media === "application/json" || (media.startsWith("application/") && media.endsWith("+json"));
}

function isFormMedia(contentType: string | null): boolean {
  const media = (contentType?.split(";")[0] ?? "").trim().toLowerCase();
  return media === "application/x-www-form-urlencoded" || media === "multipart/form-data";
}

function hasBody(request: Request): boolean {
  const length = request.headers.get("content-length");
  if (length !== null && length !== "") {
    const n = Number(length.trim());
    if (!Number.isFinite(n) || n > 0) return true;
  }
  return request.headers.has("transfer-encoding") || request.body !== null;
}

export interface CsrfGuardOptions {
  /** `auth.public-base-url`. */
  readonly publicBaseUrl: string;
  /** A request with neither `Sec-Fetch-Site` nor `Origin` is refused (default true: the sessions guard). */
  readonly refuseWithoutProvenance?: boolean;
  /** A form body is accepted too (a server-rendered form route). */
  readonly acceptForms?: boolean;
  readonly logger?: Logger;
}

/**
 * The platform's F16 rules for unsafe requests authenticated by the session cookie. Returns the
 * refusal (`403 CROSS_ORIGIN_REQUEST` or `415 UNSUPPORTED_MEDIA_TYPE`) or `null`.
 */
export function csrfCheck(request: Request, opts: CsrfGuardOptions): ServiceError | null {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return null;
  const origin = originOf(new URL(opts.publicBaseUrl));
  const site = request.headers.get("sec-fetch-site");
  const sent = request.headers.get("origin") ?? "";
  let allowed: boolean;
  if (site !== null) {
    // present, even empty: an empty value is not "none"
    const s = site.trim().toLowerCase();
    allowed = s === "same-origin" || s === "none";
  } else if (sent !== "") {
    allowed = normalisedOrigin(sent) === origin;
  } else {
    allowed = opts.refuseWithoutProvenance === false;
  }
  if (!allowed) {
    const clean = (v: string | null): string =>
      v === null || v === "" ? "-" : v.slice(0, 100).replace(/[\u0000-\u001f\u007f]/g, "?");
    opts.logger?.info("refused a cross-origin request", {
      method: request.method,
      path: new URL(request.url).pathname,
      sec_fetch_site: clean(site),
      origin: clean(sent),
    });
    return serviceError(403, "CROSS_ORIGIN_REQUEST", "cross-origin requests are not allowed here");
  }
  if (hasBody(request)) {
    const ct = request.headers.get("content-type");
    if (!isJsonMedia(ct) && !(opts.acceptForms === true && isFormMedia(ct))) {
      return serviceError(415, "UNSUPPORTED_MEDIA_TYPE", "content type must be application/json");
    }
  }
  return null;
}

/** Route middleware for an application's own public unsafe routes (a sign-up form): the same rules, but a request with neither header passes. */
export function publicFormGuard(opts: Omit<CsrfGuardOptions, "refuseWithoutProvenance" | "acceptForms">): HttpMiddleware {
  return async (state, next) => {
    const refusal = csrfCheck(state.request, { ...opts, refuseWithoutProvenance: false });
    if (refusal !== null) {
      state.errorCode = refusal.code;
      return problem(refusal);
    }
    return next(state);
  };
}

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
      ...(this.#o.logger !== undefined ? { logger: this.#o.logger } : {}),
    });
  }

  current(request: Request): Promise<Current> {
    let p = CURRENT.get(request);
    if (p === undefined) {
      p = this.#read(request);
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
      return err(serviceError(500, "INTERNAL", "internal error"));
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
    const headers = new Headers(res.headers);
    for (const c of cookies) headers.append("Set-Cookie", c);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
}
