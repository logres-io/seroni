import { timingSafeEqual } from "node:crypto";
import {
  createContext,
  err,
  ok,
  serviceError,
  systemClock,
  type Clock,
  type Context,
  type CorrelationId,
  type Result,
  type ServiceError,
} from "@seroni/core";
import {
  json,
  noContent,
  problem,
  route,
  type ContextResolver,
  type HttpRequestState,
  type Route,
} from "@seroni/http";
import type { RateLimiter } from "@seroni/ratelimit";
import type { CookieKeys } from "./cookie-keys.ts";
import {
  JwksCache,
  JwtVerifier,
  resolveClientForPrincipal,
  type ClaimsMapper,
  type JwtAlgorithm,
} from "./jwt.ts";
import { sanitizeReturnTo, type LoginBinding, type OidcClient } from "./oidc.ts";
import {
  generateCsrfToken,
  generateSessionId,
  type SessionData,
  type SessionStore,
} from "./sessions.ts";

export const DEFAULT_SESSION_COOKIE = "__Host-fw_session";
export const DEFAULT_LOGIN_COOKIE = "__Host-fw_login";

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const LOGIN_BINDING_MAX_AGE_SEC = 600; // 10 minutes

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

function buildCookieHeader(
  name: string,
  value: string,
  opts: {
    readonly maxAgeSec?: number;
    readonly secure?: boolean;
    readonly sameSite?: "Lax" | "Strict" | "None";
    readonly httpOnly?: boolean;
  },
): string {
  const parts = [`${name}=${value}`, "Path=/"];
  if (opts.httpOnly !== false) parts.push("HttpOnly");
  if (opts.secure !== false) parts.push("Secure");
  parts.push(`SameSite=${opts.sameSite ?? "Lax"}`);
  if (opts.maxAgeSec !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(opts.maxAgeSec))}`);
  return parts.join("; ");
}

function constantTimeEqualsStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.byteLength !== bb.byteLength) return false;
  return timingSafeEqual(ab, bb);
}

// ---------------------------------------------------------------------------
// BearerContextResolver
// ---------------------------------------------------------------------------

export interface BearerContextResolverOptions {
  readonly verifier: JwtVerifier;
  readonly clientHeader?: string;
}

export class BearerContextResolver implements ContextResolver {
  readonly #verifier: JwtVerifier;
  readonly #clientHeader: string;

  constructor(opts: BearerContextResolverOptions) {
    this.#verifier = opts.verifier;
    this.#clientHeader = opts.clientHeader ?? "X-Client-Id";
  }

  async resolve(
    request: Request,
    correlationId: CorrelationId,
    _state: HttpRequestState,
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
    const verified = await this.#verifier.verifyAccessToken(token);
    if (!verified.ok) {
      return err(
        serviceError(401, "INVALID_TOKEN", "bearer token is invalid", {
          reason: verified.error.reason,
        }),
      );
    }

    const clientRes = resolveClientForPrincipal(
      verified.value.mapped,
      request.headers.get(this.#clientHeader),
    );
    if (!clientRes.ok) {
      return err(serviceError(403, "FORBIDDEN", clientRes.error));
    }

    return ok(
      createContext({
        client: clientRes.value,
        principal: verified.value.mapped.principal,
        correlation: correlationId,
      }),
    );
  }
}

// ---------------------------------------------------------------------------
// SessionContextResolver (with CSRF protection on unsafe methods)
// ---------------------------------------------------------------------------

export interface SessionContextResolverOptions {
  readonly sessions: SessionStore;
  readonly cookieName?: string;
  readonly csrfHeader?: string;
  readonly enforceCsrf?: boolean;
  readonly clock?: Clock;
}

export class SessionContextResolver implements ContextResolver {
  readonly #sessions: SessionStore;
  readonly #cookieName: string;
  readonly #csrfHeader: string;
  readonly #enforceCsrf: boolean;

  constructor(opts: SessionContextResolverOptions) {
    this.#sessions = opts.sessions;
    this.#cookieName = opts.cookieName ?? DEFAULT_SESSION_COOKIE;
    this.#csrfHeader = opts.csrfHeader ?? "X-CSRF-Token";
    this.#enforceCsrf = opts.enforceCsrf ?? true;
  }

  async resolve(
    request: Request,
    correlationId: CorrelationId,
    _state: HttpRequestState,
  ): Promise<Result<Context, ServiceError>> {
    const cookies = parseCookieHeader(request.headers.get("cookie"));
    const cookieVal = cookies.get(this.#cookieName);
    if (!cookieVal) {
      return err(serviceError(401, "UNAUTHENTICATED", "no active session"));
    }

    const sessionRes = await this.#sessions.get(cookieVal);
    if (!sessionRes.ok || !sessionRes.value) {
      return err(serviceError(401, "UNAUTHENTICATED", "session is invalid or expired"));
    }

    const session = sessionRes.value;
    if (this.#enforceCsrf && UNSAFE_METHODS.has(request.method.toUpperCase())) {
      const provided = request.headers.get(this.#csrfHeader) ?? "";
      if (!provided || !constantTimeEqualsStr(provided, session.csrfToken)) {
        return err(serviceError(403, "CSRF_INVALID", "missing or invalid CSRF token"));
      }
    }

    return ok(
      createContext({
        client: session.clientId,
        principal: session.principal,
        correlation: correlationId,
      }),
    );
  }
}

// ---------------------------------------------------------------------------
// CombinedContextResolver (Bearer takes precedence; never falls back if sent)
// ---------------------------------------------------------------------------

export class CombinedContextResolver implements ContextResolver {
  readonly #bearer: BearerContextResolver;
  readonly #session: SessionContextResolver;

  constructor(bearer: BearerContextResolver, session: SessionContextResolver) {
    this.#bearer = bearer;
    this.#session = session;
  }

  async resolve(
    request: Request,
    correlationId: CorrelationId,
    state: HttpRequestState,
  ): Promise<Result<Context, ServiceError>> {
    if (request.headers.has("authorization")) {
      return this.#bearer.resolve(request, correlationId, state);
    }
    return this.#session.resolve(request, correlationId, state);
  }
}

// ---------------------------------------------------------------------------
// Auth HTTP Routes (/auth/login, /auth/callback, /auth/logout, /api/me)
// ---------------------------------------------------------------------------

export interface AuthRoutesOptions {
  readonly oidc: OidcClient;
  readonly cookieKeys: CookieKeys;
  readonly sessions: SessionStore;
  readonly jwks?: JwksCache;
  readonly allowedAlgs?: readonly JwtAlgorithm[];
  readonly claimsMapper?: ClaimsMapper;
  readonly sessionCookieName?: string;
  readonly loginCookieName?: string;
  readonly secureCookies?: boolean;
  readonly sessionTtlSec?: number;
  readonly failurePage?: string;
  readonly rateLimiter?: RateLimiter;
  readonly clock?: Clock;
  readonly prefix?: string;
  readonly mePath?: string;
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

function stateCookieName(baseName: string, state: string): string {
  return `${baseName}_${state.slice(0, 8)}`;
}

export function authRoutes(opts: AuthRoutesOptions): readonly Route[] {
  const prefix = (opts.prefix ?? "/auth").replace(/\/+$/, "");
  const mePath = opts.mePath ?? "/api/me";
  const sessionCookieName = opts.sessionCookieName ?? DEFAULT_SESSION_COOKIE;
  const loginCookieName = opts.loginCookieName ?? DEFAULT_LOGIN_COOKIE;
  const secureCookies = opts.secureCookies ?? true;
  const sessionTtlSec = opts.sessionTtlSec ?? 8 * 3600;
  const clock = opts.clock ?? systemClock();
  const decoder = new TextDecoder("utf-8", { fatal: true });

  const checkRateLimit = async (req: Request, remote?: string): Promise<Response | null> => {
    if (!opts.rateLimiter) return null;
    const key = `login:${remote ?? "unknown"}`;
    const acquired = await opts.rateLimiter.acquire(key);
    if (!acquired.ok) return null;
    if (!acquired.value.allowed) {
      const retrySec = Math.max(1, Math.ceil(Number(acquired.value.retryAfterNanos) / 1_000_000_000));
      return loginFailureResponse(
        req,
        "RATE_LIMITED",
        429,
        "too many login attempts",
        opts.failurePage,
        { "Retry-After": String(retrySec) },
      );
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

        // If the browser hit /auth/login on a secondary host whose cookies will
        // not be sent to the canonical callback host, bounce to /auth/login on
        // the callback host BEFORE creating state or setting a binding cookie.
        const canonicalLogin = canonicalLoginRedirect(
          req,
          opts.oidc.redirectUri,
          `${prefix}/login`,
          c.query,
        );
        if (canonicalLogin) {
          return new Response(null, {
            status: 302,
            headers: {
              Location: canonicalLogin,
              "Cache-Control": "no-store",
            },
          });
        }

        const returnTo = c.query["returnTo"];
        const promptRaw = c.query["prompt"];
        const prompt =
          promptRaw === "select_account" || promptRaw === "login" ? promptRaw : undefined;
        const loginHint = c.query["login_hint"];
        const startRes = await opts.oidc.createAuthorizationRequest(returnTo, {
          ...(loginHint ? { loginHint } : {}),
          ...(prompt ? { prompt } : {}),
        });
        if (!startRes.ok) {
          return loginFailureResponse(
            req,
            "PLATFORM_UNAVAILABLE",
            502,
            "identity provider is unavailable",
            opts.failurePage,
          );
        }

        const perAttemptCookie = stateCookieName(loginCookieName, startRes.value.binding.state);
        const sealedBinding = opts.cookieKeys.seal("login", JSON.stringify(startRes.value.binding));
        const setCookie = buildCookieHeader(perAttemptCookie, sealedBinding, {
          maxAgeSec: LOGIN_BINDING_MAX_AGE_SEC,
          secure: secureCookies,
          sameSite: "Lax",
          httpOnly: true,
        });
        return new Response(null, {
          status: 302,
          headers: {
            Location: startRes.value.url,
            "Cache-Control": "no-store",
            "Set-Cookie": setCookie,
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

        const providerError = c.query["error"];
        if (providerError) {
          return loginFailureResponse(req, "LOGIN_REFUSED", 400, "the sign-in was not completed", opts.failurePage);
        }

        const code = c.query["code"];
        const state = c.query["state"];
        if (!code || !state) {
          return loginFailureResponse(req, "LOGIN_FAILED", 400, "missing code or state", opts.failurePage);
        }

        const cookies = parseCookieHeader(req.headers.get("cookie"));
        const perAttemptCookie = stateCookieName(loginCookieName, state);
        let matchedCookieName = perAttemptCookie;
        let rawBinding = cookies.get(perAttemptCookie);
        if (!rawBinding) {
          // Rolling-upgrade fallback: read legacy single-slot cookie without
          // clearing it if state does not match.
          rawBinding = cookies.get(loginCookieName);
          matchedCookieName = loginCookieName;
        }
        if (!rawBinding) {
          return loginFailureResponse(
            req,
            "LOGIN_NOT_STARTED_HERE",
            400,
            "This sign-in was not started in this browser. Start the sign-in again.",
            opts.failurePage,
          );
        }

        const opened = opts.cookieKeys.open("login", rawBinding);
        if (!opened.ok) {
          return loginFailureResponse(req, "INVALID_STATE", 400, "invalid login binding cookie", opts.failurePage);
        }

        let binding: LoginBinding;
        try {
          binding = JSON.parse(decoder.decode(opened.value)) as LoginBinding;
        } catch {
          return loginFailureResponse(req, "INVALID_STATE", 400, "malformed login binding", opts.failurePage);
        }

        const nowSec = Math.floor(Number(clock.now()) / 1000);
        if (!constantTimeEqualsStr(binding.state, state)) {
          // Do not clear any binding cookie on mismatch.
          return loginFailureResponse(req, "INVALID_STATE", 400, "login state mismatch", opts.failurePage);
        }
        if (nowSec - binding.issuedAtSec > LOGIN_BINDING_MAX_AGE_SEC) {
          return loginFailureResponse(
            req,
            "INVALID_STATE",
            400,
            "this sign-in has expired; start again",
            opts.failurePage,
            {
              "Set-Cookie": buildCookieHeader(matchedCookieName, "", {
                maxAgeSec: 0,
                secure: secureCookies,
                sameSite: "Lax",
              }),
            },
          );
        }

        const tokensRes = await opts.oidc.exchangeCode(code, binding.verifier);
        if (!tokensRes.ok) {
          return loginFailureResponse(
            req,
            "PLATFORM_UNAVAILABLE",
            502,
            "failed to exchange authorization code",
            opts.failurePage,
          );
        }

        const tokens = tokensRes.value;
        if (!tokens.id_token || !opts.jwks) {
          return loginFailureResponse(req, "LOGIN_FAILED", 502, "missing id_token or JWKS", opts.failurePage);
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
          expectedNonce: binding.nonce,
        });
        if (!verified.ok) {
          return loginFailureResponse(req, "LOGIN_FAILED", 401, "ID token verification failed", opts.failurePage);
        }

        const clientRes = resolveClientForPrincipal(verified.value.mapped);
        if (!clientRes.ok) {
          return loginFailureResponse(req, "LOGIN_FAILED", 403, clientRes.error, opts.failurePage);
        }

        const newSession: SessionData = {
          sessionId: generateSessionId(),
          principal: verified.value.mapped.principal,
          clientId: clientRes.value,
          clients: verified.value.mapped.clients,
          createdAtSec: nowSec,
          lastActivitySec: nowSec,
          expiresAtSec: nowSec + sessionTtlSec,
          csrfToken: generateCsrfToken(),
          ...(tokens.refresh_token ? { refreshToken: tokens.refresh_token } : {}),
          ...(tokens.id_token ? { idToken: tokens.id_token } : {}),
        };

        // Always rotate any prior session on login (prevents session fixation)
        const existingSessionCookie = cookies.get(sessionCookieName) ?? null;
        const saved = await opts.sessions.rotate(existingSessionCookie, newSession);
        if (!saved.ok) {
          return loginFailureResponse(req, "PLATFORM_UNAVAILABLE", 502, "failed to save session", opts.failurePage);
        }

        const headers = new Headers();
        headers.set("Location", sanitizeReturnTo(binding.returnTo));
        headers.set("Cache-Control", "no-store");
        headers.append(
          "Set-Cookie",
          buildCookieHeader(matchedCookieName, "", { maxAgeSec: 0, secure: secureCookies, sameSite: "Lax" }),
        );
        headers.append(
          "Set-Cookie",
          buildCookieHeader(sessionCookieName, saved.value, {
            maxAgeSec: sessionTtlSec,
            secure: secureCookies,
            sameSite: "Lax",
          }),
        );
        return new Response(null, { status: 302, headers });
      },
    }),

    // POST /auth/logout
    route({
      method: "POST",
      path: `${prefix}/logout`,
      module: "auth",
      auth: "public",
      handler: async (req) => {
        const cookies = parseCookieHeader(req.headers.get("cookie"));
        const existing = cookies.get(sessionCookieName);
        if (existing) {
          await opts.sessions.delete(existing);
        }
        const headers = new Headers();
        headers.set("Cache-Control", "no-store");
        headers.append(
          "Set-Cookie",
          buildCookieHeader(sessionCookieName, "", { maxAgeSec: 0, secure: secureCookies, sameSite: "Lax" }),
        );
        return noContent(headers);
      },
    }),

    // GET /api/me
    route({
      method: "GET",
      path: mePath,
      module: "auth",
      auth: "public",
      handler: async (req) => {
        const cookies = parseCookieHeader(req.headers.get("cookie"));
        const cookieVal = cookies.get(sessionCookieName);
        if (!cookieVal) {
          return problem(serviceError(401, "UNAUTHENTICATED", "no active session"));
        }
        const sessionRes = await opts.sessions.get(cookieVal);
        if (!sessionRes.ok || !sessionRes.value) {
          return problem(serviceError(401, "UNAUTHENTICATED", "session is invalid or expired"));
        }
        const s = sessionRes.value;
        return json(
          200,
          {
            principal: s.principal,
            client: s.clientId,
            clients: s.clients,
            csrfToken: s.csrfToken,
          },
          { "Cache-Control": "no-store" },
        );
      },
    }),
  ];
}
