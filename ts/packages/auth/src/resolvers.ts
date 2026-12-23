import {
  createContext,
  err,
  ok,
  serviceError,
  systemClock,
  type Clock,
  type Context,
  type CorrelationId,
  type Logger,
  type Result,
  type ServiceError,
} from "@seroni/core";
import {
  problem,
  route,
  withHeaders,
  type ContextResolver,
  type HttpRequestState,
  type ResourceAudience,
  type ResourceResolver,
  type Route,
} from "@seroni/http";
import { KeyResolvers, normalizeRateLimitKey, type KeyResolver, type RateLimiter } from "@seroni/ratelimit";
import { isDpopRequest, type FieldWorkerContextResolver } from "./field.ts";
import { JwksCache, JwtVerifier, resolveClientForPrincipal, toAuthPrincipal, type ClaimsMapper, type JwtAlgorithm } from "./jwt.ts";
import { decodeLoginHint, encodeLoginHint, LOGIN_HINT_LIFETIME_SEC, sanitizeLoginHint, sanitizePrompt } from "./login-hint.ts";
import { sanitizeReturnTo, type OidcClient } from "./oidc.ts";
import { isSameOriginPath, type AuthPrincipal, type SessionManager } from "./session-manager.ts";
import {
  CookieNames,
  DEFAULT_LOGIN_COOKIE,
  DEFAULT_SESSION_COOKIE,
  Sessions,
  corePrincipal,
  readCookie,
  scopesMapper,
  type PermissionMapper,
} from "./session-request.ts";

export { DEFAULT_LOGIN_COOKIE, DEFAULT_SESSION_COOKIE };

/**
 * Browser navigation detection per `docs/contracts/sessions-and-login.md` §4.1.1 & §8
 * and `conformance/auth/login-failure.json`:
 * GET or HEAD, no Authorization header, and either `Sec-Fetch-Mode: navigate` or
 * (when `Sec-Fetch-Mode` is absent) an `Accept` header containing `text/html`.
 */
export function isBrowserNavigation(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;
  if (req.headers.has("authorization")) return false;
  const secFetchMode = req.headers.get("sec-fetch-mode");
  if (secFetchMode !== null) {
    return secFetchMode.trim().toLowerCase() === "navigate";
  }
  const accept = req.headers.get("accept") ?? "";
  return accept.toLowerCase().includes("text/html");
}

export function parseCookieHeader(header: string | null): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (!header) return map;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name && !map.has(name)) {
      map.set(name, val);
    }
  }
  return map;
}


// ---------------------------------------------------------------------------
// BearerContextResolver
// ---------------------------------------------------------------------------

export interface BearerContextResolverOptions {
  readonly verifier: JwtVerifier;
  readonly clientHeader?: string;
  /** Permissions for a token's principal (default: its `scope`). */
  readonly permissions?: PermissionMapper;
  readonly logger?: Logger;
}

export class BearerContextResolver implements ResourceResolver {
  readonly #verifier: JwtVerifier;
  readonly #clientHeader: string;
  readonly #permissions: PermissionMapper;
  readonly #logger: Logger | undefined;
  #issuerWarned = false;
  /** Whom `#warnUnmappedRoles` named, a thousand at most. */
  readonly #unmapped = new Set<string>();

  constructor(opts: BearerContextResolverOptions) {
    this.#verifier = opts.verifier;
    this.#clientHeader = opts.clientHeader ?? "X-Client-Id";
    this.#permissions = opts.permissions ?? scopesMapper;
    this.#logger = opts.logger;
  }

  resolve(
    request: Request,
    correlationId: CorrelationId,
    _state: HttpRequestState,
  ): Promise<Result<Context, ServiceError>> {
    return this.#resolveWith(this.#verifier, request, correlationId);
  }

  /**
   * For a route marked `forResource` (MCP contract 4.4): only a bearer token issued for the
   * resource (its `aud` is the canonical URI) opens it. A token issued for the platform is refused
   * unless `audience.issuerAllowedBy` names the transition setting; the first one accepted is
   * reported at WARN. A session cookie or a field credential is 401.
   */
  async resolveResource(
    request: Request,
    correlationId: CorrelationId,
    _state: HttpRequestState,
    audience: ResourceAudience,
  ): Promise<Result<Context, ServiceError>> {
    const first = await this.#resolveWith(this.#verifier.forAudience(audience.resource), request, correlationId);
    if (first.ok || audience.issuerAllowedBy === "" || first.error.details["reason"] !== "audience") return first;
    const second = await this.#resolveWith(this.#verifier.forAudience(this.#verifier.audience), request, correlationId);
    if (second.ok && !this.#issuerWarned) {
      this.#issuerWarned = true;
      this.#logger?.warn(
        `a token issued for the platform, not for this resource, was accepted because ${audience.issuerAllowedBy} is true; the agent must ask the platform for a token with resource=${audience.resource}. The setting is a transition and is removed in the release after next`,
        { resource: audience.resource },
      );
    }
    return second.ok ? second : first;
  }

  /**
   * Explains the 403s to come, once for each principal: the platform leaves the permissions out of a
   * token that was requested without scopes, and only its roles remain.
   */
  #warnUnmappedRoles(p: AuthPrincipal, granted: readonly string[]): void {
    if (granted.length > 0 || p.scopes.length > 0 || p.roles.length === 0) return;
    if (this.#unmapped.has(p.id) || this.#unmapped.size >= 1000) return;
    this.#unmapped.add(p.id);
    this.#logger?.warn(
      "a bearer token has roles but gives no permissions here: the caller must ask for its permissions as scopes when it requests the token, or the application must map its roles",
      { token_principal: p.id, token_roles: p.roles },
    );
  }

  async #resolveWith(
    verifier: JwtVerifier,
    request: Request,
    correlationId: CorrelationId,
  ): Promise<Result<Context, ServiceError>> {
    const authHeader = request.headers.get("authorization");
    if (!authHeader) {
      return err(serviceError(401, "UNAUTHENTICATED", "missing Authorization header"));
    }
    const spaceIdx = authHeader.indexOf(" ");
    if (spaceIdx <= 0 || authHeader.slice(0, spaceIdx).toLowerCase() !== "bearer") {
      return err(serviceError(401, "UNAUTHENTICATED", "Authorization header must use Bearer scheme"));
    }
    const token = authHeader.slice(spaceIdx + 1);
    const verified = await verifier.verifyAccessToken(token);
    if (!verified.ok) {
      return err(
        serviceError(401, "INVALID_TOKEN", "bearer token is invalid", {
          reason: verified.error.reason,
        }),
      );
    }

    const mapped = verified.value.mapped;
    const clientRes = resolveClientForPrincipal(mapped, request.headers.get(this.#clientHeader));
    if (!clientRes.ok) {
      return err(serviceError(403, "CLIENT_NOT_PERMITTED", clientRes.error));
    }
    const auth = toAuthPrincipal(mapped);
    const granted = this.#permissions(auth);
    this.#warnUnmappedRoles(auth, granted);
    const principal = corePrincipal(auth, granted, this.#logger);
    if (!principal.ok) return principal;

    return ok(
      createContext({
        client: clientRes.value,
        principal: principal.value,
        correlation: correlationId,
        ...(auth.tier !== undefined ? { tier: auth.tier } : {}),
      }),
    );
  }
}

// ---------------------------------------------------------------------------
// SessionContextResolver (the browser session; CSRF rules inside Sessions)
// ---------------------------------------------------------------------------

export interface SessionContextResolverOptions {
  readonly sessions: Sessions;
  readonly logger?: Logger;
}

export class SessionContextResolver implements ContextResolver {
  readonly #sessions: Sessions;
  readonly #logger: Logger | undefined;

  constructor(opts: SessionContextResolverOptions) {
    this.#sessions = opts.sessions;
    this.#logger = opts.logger;
  }

  async resolve(
    request: Request,
    correlationId: CorrelationId,
    _state: HttpRequestState,
  ): Promise<Result<Context, ServiceError>> {
    const cur = await this.#sessions.current(request);
    if (!cur.ok) return cur;
    if (cur.value === null) return err(serviceError(401, "UNAUTHENTICATED", "no active session"));
    const a = cur.value;
    const principal = corePrincipal(a.principal, a.permissions, this.#logger);
    if (!principal.ok) return principal;
    return ok(
      createContext({
        client: a.client,
        principal: principal.value,
        correlation: correlationId,
        ...(a.principal.tier !== undefined ? { tier: a.principal.tier } : {}),
      }),
    );
  }
}

// ---------------------------------------------------------------------------
// CombinedContextResolver (Bearer / optional DPoP takes precedence; never falls back)
// ---------------------------------------------------------------------------

export class CombinedContextResolver implements ResourceResolver {
  readonly #bearer: BearerContextResolver;
  readonly #session: SessionContextResolver;
  readonly #field: FieldWorkerContextResolver | undefined;

  constructor(
    bearer: BearerContextResolver,
    session: SessionContextResolver,
    field?: FieldWorkerContextResolver,
  ) {
    this.#bearer = bearer;
    this.#session = session;
    this.#field = field;
  }

  /** A protected resource is opened by a bearer token issued for it and by nothing else. */
  resolveResource(
    request: Request,
    correlationId: CorrelationId,
    state: HttpRequestState,
    audience: ResourceAudience,
  ): Promise<Result<Context, ServiceError>> {
    return this.#bearer.resolveResource(request, correlationId, state, audience);
  }

  async resolve(
    request: Request,
    correlationId: CorrelationId,
    state: HttpRequestState,
  ): Promise<Result<Context, ServiceError>> {
    if (this.#field && isDpopRequest(request)) {
      return this.#field.resolve(request, correlationId, state);
    }
    if (request.headers.has("authorization")) {
      return this.#bearer.resolve(request, correlationId, state);
    }
    return this.#session.resolve(request, correlationId, state);
  }
}

// ---------------------------------------------------------------------------
// Login routes (/auth/login, /auth/callback). /auth/session and /auth/logout are the typed
// operations of session-api.ts.
// ---------------------------------------------------------------------------

export interface AuthRoutesOptions {
  readonly oidc: OidcClient;
  readonly manager: SessionManager;
  readonly cookies: CookieNames;
  readonly jwks?: JwksCache;
  readonly allowedAlgs?: readonly JwtAlgorithm[];
  readonly claimsMapper?: ClaimsMapper;
  readonly failurePage?: string;
  readonly rateLimiter?: RateLimiter;
  /**
   * Which client address the login limit counts (contract section 8). Default: the TCP peer
   * (`KeyResolvers.clientAddress()`), which behind a proxy is the proxy; pass
   * `KeyResolvers.forwardedFor(n)` there.
   */
  readonly rateLimitKey?: KeyResolver;
  readonly logger?: Logger;
  readonly clock?: Clock;
  readonly prefix?: string;
}

function loginFailureResponse(
  req: Request,
  code:
    | "RATE_LIMITED"
    | "PLATFORM_UNAVAILABLE"
    | "LOGIN_FAILED"
    | "LOGIN_NOT_STARTED_HERE"
    | "INVALID_STATE"
    | "LOGIN_REFUSED",
  status: number,
  message: string,
  failurePage?: string,
  extraHeaders?: Record<string, string>,
): Response {
  if (failurePage && isBrowserNavigation(req)) {
    const sep = failurePage.includes("?") ? "&" : "?";
    const loc = `${failurePage}${sep}error=${encodeURIComponent(code)}`;
    return new Response(null, {
      status: 302,
      headers: {
        ...(extraHeaders ?? {}),
        Location: loc,
        "Cache-Control": "no-store",
      },
    });
  }
  const headers: Record<string, string> = { ...(extraHeaders ?? {}) };
  if (status === 502) {
    headers["Cache-Control"] = "no-store";
  }
  return problem(serviceError(status, code, message), headers);
}

function extractRequestHost(req: Request): string {
  const fwd = req.headers.get("x-forwarded-host");
  const raw = fwd ? fwd.split(",")[0]?.trim() ?? "" : (req.headers.get("host") ?? "").trim();
  if (!raw) return "";
  try {
    return new URL(`http://${raw}`).hostname.toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

function canonicalLoginRedirect(
  req: Request,
  redirectUri: string,
  loginPath: string,
  query: Record<string, string | undefined>,
): string | null {
  let cb: URL;
  try {
    cb = new URL(redirectUri);
  } catch {
    return null;
  }
  const cbHost = cb.hostname.toLowerCase();
  const reqHost = extractRequestHost(req);
  if (!cbHost || !reqHost || cbHost === reqHost) return null;
  const params = new URLSearchParams();
  for (const key of ["returnTo", "prompt", "login_hint"]) {
    const val = query[key];
    if (typeof val === "string" && val.length > 0) {
      params.set(key, val);
    }
  }
  const qs = params.toString();
  return `${cb.origin}${loginPath}${qs ? `?${qs}` : ""}`;
}

const STATE_RE = /^[A-Za-z0-9_-]{43}$/;
const LOGIN_MAX_AGE_SEC = 600;

export function authRoutes(opts: AuthRoutesOptions): readonly Route[] {
  const prefix = (opts.prefix ?? "/auth").replace(/\/+$/, "");
  const cookies = opts.cookies;
  const manager = opts.manager;
  const clock = opts.clock ?? systemClock();

  const keyOf = opts.rateLimitKey ?? KeyResolvers.clientAddress();
  let warnedForwarded = false;
  const checkRateLimit = async (req: Request, remote?: string): Promise<Response | null> => {
    if (!opts.rateLimiter) return null;
    if (opts.rateLimitKey === undefined && !warnedForwarded && req.headers.has("x-forwarded-for")) {
      warnedForwarded = true;
      opts.logger?.warn(
        "auth: a login request carries X-Forwarded-For but the login limit counts the TCP peer, so behind a proxy every user shares one bucket; pass rateLimitKey: KeyResolvers.forwardedFor(n)",
      );
    }
    // The resolvers read only the request and the peer address.
    const key = normalizeRateLimitKey(
      keyOf({ request: req, ...(remote !== undefined ? { remoteAddress: remote } : {}) } as HttpRequestState),
    );
    const acquired = await opts.rateLimiter.acquire(key);
    if (!acquired.ok) return null;
    if (!acquired.value.allowed) {
      const retrySec = Math.max(1, Math.ceil(Number(acquired.value.retryAfterNanos) / 1_000_000_000));
      return loginFailureResponse(req, "RATE_LIMITED", 429, "too many login attempts", opts.failurePage, {
        "Retry-After": String(retrySec),
      });
    }
    return null;
  };

  return [
    // GET /auth/login
    route({
      method: "GET",
      path: `${prefix}/login`,
      module: "auth",
      auth: "public",
      handler: async (req, c) => {
        const limited = await checkRateLimit(req, c.remote);
        if (limited) return limited;

        // If the browser hit /auth/login on a secondary host whose cookies will not be sent to
        // the canonical callback host, bounce to /auth/login there BEFORE creating state.
        const canonicalLogin = canonicalLoginRedirect(req, opts.oidc.redirectUri, `${prefix}/login`, c.query);
        if (canonicalLogin) {
          return new Response(null, { status: 302, headers: { Location: canonicalLogin, "Cache-Control": "no-store" } });
        }

        const returnTo = c.query["returnTo"];
        const prompt = sanitizePrompt(c.query["prompt"]);
        // the hint the caller gives, else the one remembered from the last sign-in, unless the person is switching account
        let loginHint = sanitizeLoginHint(c.query["login_hint"] ?? "");
        if (loginHint === "" && prompt !== "select_account") loginHint = decodeLoginHint(readCookie(req, cookies.loginHint()));
        const startRes = await opts.oidc.createAuthorizationRequest(returnTo, {
          ...(loginHint ? { loginHint } : {}),
          ...(prompt ? { prompt } : {}),
        });
        if (!startRes.ok) {
          return loginFailureResponse(req, "PLATFORM_UNAVAILABLE", 502, "identity provider is unavailable", opts.failurePage);
        }
        const b = startRes.value.binding;
        const handle = await manager.createLogin({
          state: b.state,
          nonce: b.nonce,
          codeVerifier: b.verifier,
          returnTo: b.returnTo,
          createdAtMs: manager.now(),
        });
        if (!handle.ok) {
          opts.logger?.error("the session store failed", { error: handle.error });
          return problem(serviceError(500, "INTERNAL", "internal error"));
        }
        return new Response(null, {
          status: 302,
          headers: {
            Location: startRes.value.url,
            "Cache-Control": "no-store",
            "Set-Cookie": cookies.set(cookies.login(b.state), handle.value, LOGIN_MAX_AGE_SEC),
          },
        });
      },
    }),

    // GET /auth/callback
    route({
      method: "GET",
      path: `${prefix}/callback`,
      module: "auth",
      auth: "public",
      handler: async (req, c) => {
        const limited = await checkRateLimit(req, c.remote);
        if (limited) return limited;

        const state = c.query["state"] ?? "";
        if (!STATE_RE.test(state)) {
          return loginFailureResponse(req, "LOGIN_FAILED", 400, "the sign-in answer is incomplete", opts.failurePage);
        }
        const binding = cookies.login(state);
        const clearBinding = { "Set-Cookie": cookies.clear(binding) };
        const bindingHandle = readCookie(req, binding);
        if (bindingHandle === "") {
          return loginFailureResponse(
            req,
            "LOGIN_NOT_STARTED_HERE",
            400,
            "This sign-in was not started in this browser. Start the sign-in again.",
            opts.failurePage,
            clearBinding,
          );
        }
        const taken = await manager.takeLogin(bindingHandle);
        if (!taken.ok) {
          opts.logger?.error("the session store failed", { error: taken.error });
          return appendHeaders(problem(serviceError(500, "INTERNAL", "internal error")), clearBinding);
        }
        const login = taken.value;
        if (login === null || login.state !== state) {
          return loginFailureResponse(req, "INVALID_STATE", 400, "this sign-in has expired or was already used; start again", opts.failurePage, clearBinding);
        }

        if (c.query["error"]) {
          return loginFailureResponse(req, "LOGIN_REFUSED", 400, "the sign-in was not completed", opts.failurePage, clearBinding);
        }
        const code = c.query["code"];
        if (!code || code.length > 512) {
          return loginFailureResponse(req, "LOGIN_FAILED", 400, "the sign-in answer is incomplete", opts.failurePage, clearBinding);
        }

        const tokensRes = await opts.oidc.exchangeCode(code, login.codeVerifier);
        if (!tokensRes.ok) {
          return loginFailureResponse(req, "PLATFORM_UNAVAILABLE", 502, "failed to exchange authorization code", opts.failurePage, clearBinding);
        }
        const tokens = tokensRes.value;
        if (!tokens.id_token || !opts.jwks) {
          return loginFailureResponse(req, "LOGIN_FAILED", 502, "missing id_token or JWKS", opts.failurePage, clearBinding);
        }

        const idVerifier = new JwtVerifier({
          issuer: opts.oidc.issuer,
          audience: opts.oidc.clientId,
          jwks: opts.jwks,
          clock,
          allowedAlgs: opts.allowedAlgs,
          claimsMapper: opts.claimsMapper,
          requireTokenUse: "",
        });
        const verified = await idVerifier.verifyIdToken(tokens.id_token, {
          clientId: opts.oidc.clientId,
          expectedNonce: login.nonce,
        });
        if (!verified.ok) {
          return loginFailureResponse(req, "LOGIN_FAILED", 401, "ID token verification failed", opts.failurePage, clearBinding);
        }

        // Rotation: a session cookie present at the callback is deleted first.
        const previous = readCookie(req, cookies.session());
        if (previous !== "") {
          const del = await manager.deleteSession(previous);
          if (!del.ok) {
            opts.logger?.error("the session store failed", { error: del.error });
            return appendHeaders(problem(serviceError(500, "INTERNAL", "internal error")), clearBinding);
          }
        }
        const authTimeClaim = verified.value.claims["auth_time"];
        const authTimeMs =
          typeof authTimeClaim === "number" && Number.isFinite(authTimeClaim) ? Math.floor(authTimeClaim) * 1000 : manager.now();
        const created = await manager.createSession(toAuthPrincipal(verified.value.mapped), authTimeMs);
        if (!created.ok) {
          opts.logger?.error("the session store failed", { error: created.error });
          return appendHeaders(problem(serviceError(500, "INTERNAL", "internal error")), clearBinding);
        }

        const headers = new Headers();
        headers.set("Location", isSameOriginPath(login.returnTo) ? login.returnTo : sanitizeReturnTo(login.returnTo));
        headers.set("Cache-Control", "no-store");
        headers.append("Set-Cookie", cookies.set(cookies.session(), created.value, manager.absoluteMs / 1000));
        headers.append("Set-Cookie", cookies.clear(binding));
        const hint = sanitizeLoginHint(verified.value.mapped.email ?? "");
        if (hint !== "") headers.append("Set-Cookie", cookies.set(cookies.loginHint(), encodeLoginHint(hint), LOGIN_HINT_LIFETIME_SEC));
        return new Response(null, { status: 302, headers });
      },
    }),
  ];
}

function appendHeaders(res: Response, extra: Record<string, string>): Response {
  return withHeaders(res, (h) => {
    for (const [k, v] of Object.entries(extra)) h.append(k, v);
  });
}
