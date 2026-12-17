import {
  Setting,
  err,
  ok,
  startupError,
  type Boot,
  type Declarations,
  type Module,
  type Result,
  type SettingHandle,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import type { Db } from "@seroni/db";
import type { ContextResolver, HttpMiddleware, Route } from "@seroni/http";
import { ServiceClient, type HttpTransport } from "@seroni/httpclient";
import { MemoryRateLimiter, policyFromMs, type KeyResolver, type RateLimiter } from "@seroni/ratelimit";
import type { RedisClient } from "@seroni/redis";
import { CookieKeys, FieldNonces } from "./cookie-keys.ts";
import {
  FieldTokens,
  FieldWorkerContextResolver,
  dpopFieldMiddleware,
  type FieldClientSelector,
  type FieldPermissionMapper,
  type FieldPermissionResolver,
  type FieldReplayStore,
} from "./field.ts";
import { JwksCache, JwtVerifier, type ClaimsMapper, type JwtAlgorithm } from "./jwt.ts";
import { OidcClient } from "./oidc.ts";
import {
  BearerContextResolver,
  CombinedContextResolver,
  SessionContextResolver,
  authRoutes,
} from "./resolvers.ts";
import { isSameOriginPath, SessionManager } from "./session-manager.ts";
import { bindSessionApi } from "./session-api.ts";
import { CookieNames, Sessions, sessionCookieMiddleware, type PermissionMapper } from "./session-request.ts";
import {
  AUTH_MIGRATION_SET,
  cookieSessionStore,
  databaseSessionStore,
  memorySessionStore,
  PURGE_BATCH,
  redisSessionStore,
  type SessionStore,
} from "./sessions.ts";
import type { BoundOperation } from "@seroni/openapi";

export const AUTH_MODULE_ID = "auth";

/** Background loop that deletes expired rows of the database session store. */
export const SESSION_PURGE_LOOP = "auth-session-purge";
const PURGE_INTERVAL_MS = 10 * 60_000;

/** The `auth.*` settings (sessions-and-login contract section 3); everything else is code. */
export const authSettings = {
  issuer: Setting.string(
    "auth.issuer",
    "The platform's base URL: the issuer of its tokens, equal to the discovery document's issuer.",
  ).required(),
  clientId: Setting.string("auth.client-id", "The OAuth client id of this application's login client.").required(),
  clientSecret: Setting.secret(
    "auth.client-secret",
    "The login client's secret for a CONFIDENTIAL client; unset or blank for a PUBLIC client.",
  ).optional(),
  publicBaseUrl: Setting.string(
    "auth.public-base-url",
    "This application's public origin as the browser sees it, for example https://app.example.com.",
  ).required(),
  cookieKeys: Setting.secret(
    "auth.cookie-keys",
    "Keys that seal cookies (and derive the field-worker nonces): <kid>:<base64url of 32 bytes>, comma-separated, the sealing key first.",
  ).optional(),
} as const;

/** Where sessions are kept. `cookie` keeps nothing on the server: logout cannot revoke a copied cookie. */
export type AuthSessions =
  | "cookie"
  | "memory"
  | { readonly database: Db }
  | { readonly redis: RedisClient };

export interface AuthFieldWorkers {
  /** The application code field tokens are addressed to (their `aud`). */
  readonly application: string;
  readonly permissionMapper?: FieldPermissionMapper;
  readonly permissionResolver?: FieldPermissionResolver;
  readonly clientSelector?: FieldClientSelector;
  /** Default: in memory (one replica). */
  readonly replay?: FieldReplayStore;
}

export interface AuthBuildOptions {
  readonly sessions: AuthSessions;
  /** Default 30 minutes. */
  readonly idleTimeoutMs?: number;
  /** Default 8 hours. */
  readonly absoluteTimeoutMs?: number;
  /** Time to wait for the platform (discovery, keys, token endpoint). Default 10 seconds. */
  readonly httpTimeoutMs?: number;
  /** Default `openid profile email`; must contain `openid` and not `offline_access`. */
  readonly scopes?: readonly string[];
  /** Where the keys are: the platform's `jwks_uri` path. Default `/.well-known/jwks.json`. */
  readonly jwksPath?: string;
  readonly claimsMapper?: ClaimsMapper;
  /**
   * What permissions a principal's Context carries (default: the `scope` of a bearer access token;
   * a browser session gets none). Roles stay roles: use `byRole` to grant permissions by role.
   */
  readonly permissionMapper?: PermissionMapper;
  /** The platform's login theme: a client identifier, sent as `client=` on the authorize URL. Default none. */
  readonly loginTheme?: string;
  /** Where a browser lands after signing in when it gave no usable `returnTo`: a path of this origin. Default `/`. */
  readonly defaultLanding?: string;
  /** Where the browser goes after the platform's end-session page; default none. */
  readonly postLogoutRedirectUri?: string;
  readonly allowedAlgs?: readonly JwtAlgorithm[];
  /** Expected `aud` of bearer access tokens (default: the issuer). */
  readonly accessTokenAudience?: string;
  /** Required `token_use` of bearer access tokens (default `api`; `""` accepts tokens without one). */
  readonly requireTokenUse?: string;
  /** False: a session only; an Authorization header is ignored. Default true. */
  readonly bearer?: boolean;
  /** Where a failed sign-in redirects a browser (`?error=<CODE>`); default is the JSON envelope. */
  readonly failurePage?: string;
  /** Default: memory, 20 a minute per client address, burst 20. `false` removes the limit. */
  readonly rateLimiter?: RateLimiter | false;
  /** Client address the login limit counts: default the TCP peer; behind a proxy `KeyResolvers.forwardedFor(n)`. */
  readonly rateLimitKey?: KeyResolver;
  readonly fieldWorkers?: AuthFieldWorkers;
  /** Test seam: the transport to the platform. */
  readonly transport?: HttpTransport;
}

export interface AuthBuilt {
  /** Bearer token, else field worker, else session cookie, else 401. */
  readonly resolver: ContextResolver;
  /** `/auth/login`, `/auth/callback`, and the two typed operations `/auth/session` and `/auth/logout`. */
  readonly routes: readonly Route[];
  /**
   * `getAuthSession` and `logout` bound to this module's sessions. Their `.route`s are already in
   * `routes`; list `.operation` of each (or `sessionOperations`) with `authSecurity` in `buildDocument`.
   */
  readonly sessionOperations: readonly BoundOperation[];
  /** Global middleware the resolver needs (the field workers' DPoP nonce headers). */
  readonly globalMiddleware: readonly HttpMiddleware[];
  readonly verifier: JwtVerifier;
  readonly sessions: SessionStore;
  readonly manager: SessionManager;
  readonly oidc: OidcClient;
  readonly jwks: JwksCache;
  readonly fieldTokens: FieldTokens | undefined;
  /** False when `auth.public-base-url` is plain http (development only): no Secure flag, no `__Host-` prefix. */
  readonly secureCookies: boolean;
}

export interface AuthDeclared {
  build(boot: Boot, opts: AuthBuildOptions): Result<AuthBuilt, StartupError>;
}

function urlProblem(key: string, raw: string, development: boolean): string | undefined {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `${key} must be an absolute http(s) URL`;
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.hostname === "") {
    return `${key} must be an absolute http(s) URL`;
  }
  if (u.protocol === "http:" && !development) {
    return `${key} is plain http, which is allowed only when APP_ENV is local or test; session cookies would travel in clear text`;
  }
  return undefined;
}

interface AuthHandles {
  readonly issuer: SettingHandle<string, "present">;
  readonly clientId: SettingHandle<string, "present">;
  readonly clientSecret: SettingHandle<import("@seroni/core").Secret, "optional">;
  readonly publicBaseUrl: SettingHandle<string, "present">;
  readonly cookieKeys: SettingHandle<import("@seroni/core").Secret, "optional">;
}

const LOGIN_THEME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

function buildAuth(h: AuthHandles, boot: Boot, opts: AuthBuildOptions): Result<AuthBuilt, StartupError> {
  const problems: StartupProblem[] = [];
  const bad = (key: string, message: string): void => {
    problems.push({
      module: AUTH_MODULE_ID,
      ...(key !== "" ? { key } : {}),
      message: `module '${AUTH_MODULE_ID}'${key !== "" ? `: key '${key}'` : ""}: ${message}`,
    });
  };
  const env = boot.appEnv;
  const development = env === "local" || env === "test";

  const issuer = boot.read(h.issuer).trim();
  const baseText = boot.read(h.publicBaseUrl).trim();
  const issuerBad = urlProblem("auth.issuer", issuer, development);
  if (issuerBad !== undefined) bad("auth.issuer", issuerBad);
  let base: URL | undefined;
  const baseBad = urlProblem("auth.public-base-url", baseText, development);
  if (baseBad !== undefined) {
    bad("auth.public-base-url", baseBad);
  } else {
    base = new URL(baseText);
    if ((base.pathname !== "" && base.pathname !== "/") || base.search !== "" || base.hash !== "") {
      bad("auth.public-base-url", `must be an origin with no path, query or fragment`);
      base = undefined;
    }
  }

  const idleMs = opts.idleTimeoutMs ?? 30 * 60_000;
  const absoluteMs = opts.absoluteTimeoutMs ?? 8 * 3_600_000;
  const httpTimeoutMs = opts.httpTimeoutMs ?? 10_000;
  if (!(idleMs > 0) || !(absoluteMs > 0) || !(httpTimeoutMs > 0)) {
    bad("", "the idle timeout, the absolute timeout and the HTTP timeout must be positive");
  } else if (idleMs > absoluteMs) {
    bad("", "the idle timeout is longer than the absolute timeout");
  }
  const scopes = opts.scopes ?? ["openid", "profile", "email"];
  if (!scopes.includes("openid")) bad("", "the scopes must contain openid");
  if (scopes.includes("offline_access")) {
    bad("", "offline_access is not supported: sessions keep no refresh token");
  }

  const { loginTheme, defaultLanding } = opts;
  if (loginTheme !== undefined && (loginTheme.length > 64 || !LOGIN_THEME.test(loginTheme))) {
    bad("", `a login theme is a client identifier: ${loginTheme}`);
  }
  if (defaultLanding !== undefined && !isSameOriginPath(defaultLanding)) {
    bad("", `the default landing must be a same-origin path: ${defaultLanding}`);
  }

  // TypeScript seals the login record of a sign-in in a cookie, so the keys are needed whatever the store.
  const keysSecret = boot.read(h.cookieKeys);
  let cookieKeys: CookieKeys | undefined;
  if (keysSecret === undefined || keysSecret.reveal().trim() === "") {
    bad("auth.cookie-keys", "missing: the sign-in's login record is sealed in a cookie, so the keys are required");
  } else {
    const parsed = CookieKeys.parse(keysSecret.reveal());
    if (parsed.ok) cookieKeys = parsed.value;
    else bad("auth.cookie-keys", parsed.error);
  }
  if (opts.fieldWorkers !== undefined && opts.fieldWorkers.application.trim() === "") {
    bad("", "field workers need the application code their tokens are addressed to");
  }
  if (problems.length > 0 || base === undefined || cookieKeys === undefined) {
    return err(startupError(problems));
  }

  const secureCookies = base.protocol === "https:";
  if (!secureCookies) {
    boot.logger.warn("auth: sessions over plain http: development only; cookies are sent without Secure and without the __Host- prefix");
  }
  if (issuer.toLowerCase().startsWith("http://")) {
    boot.logger.warn("auth: the platform is reached over plain http: development only");
  }
  const cookies = new CookieNames(secureCookies);

  const sopts = { clock: boot.clock, idleTtlMs: idleMs, absoluteTtlMs: absoluteMs };
  const sessions: SessionStore =
    opts.sessions === "cookie"
      ? cookieSessionStore(cookieKeys, sopts)
      : opts.sessions === "memory"
        ? memorySessionStore(sopts)
        : "database" in opts.sessions
          ? databaseSessionStore(opts.sessions.database, sopts)
          : redisSessionStore(opts.sessions.redis, sopts);

  if (opts.sessions !== "cookie" && opts.sessions !== "memory" && "database" in opts.sessions) {
    // As Go's authdb: every 10 minutes, deleting expired rows 1000 at a time until a batch comes back short.
    // Expired rows are refused on read whatever this does; it only keeps the table small.
    boot.background.loop(SESSION_PURGE_LOOP, { intervalMs: PURGE_INTERVAL_MS }, async (tick) => {
      let total = 0;
      let deleted = PURGE_BATCH;
      while (deleted === PURGE_BATCH && !tick.signal.aborted) {
        const res = await sessions.purgeExpired?.(PURGE_BATCH);
        if (res === undefined) return;
        if (!res.ok) return err(res.error);
        deleted = res.value;
        total += deleted;
      }
      if (total > 0) boot.logger.debug("auth: purged expired sessions and login records", { count: total });
    });
  }
  const manager = new SessionManager(sessions, { clock: boot.clock, idleMs, absoluteMs });

  const secret = boot.read(h.clientSecret)?.reveal() ?? "";
  const clientId = boot.read(h.clientId);
  const platform = new ServiceClient({
    name: "auth-platform",
    baseUrl: issuer,
    requestTimeoutMs: httpTimeoutMs,
    clock: boot.clock,
    metrics: boot.metrics,
    logger: boot.logger,
    ...(opts.transport !== undefined ? { transport: opts.transport } : {}),
  });
  boot.onShutdown("auth-platform", async () => {
    platform.close();
  });
  const oidc = new OidcClient({
    issuer,
    clientId,
    redirectUri: `${base.origin}/auth/callback`,
    scopes,
    ...(loginTheme !== undefined ? { loginTheme } : {}),
    ...(defaultLanding !== undefined ? { defaultLanding } : {}),
    httpClient: platform,
    clock: boot.clock,
    ...(secret.trim() !== "" ? { clientSecret: () => secret } : {}),
  });
  const jwks = new JwksCache({
    client: platform,
    jwksPath: opts.jwksPath ?? "/.well-known/jwks.json",
    clock: boot.clock,
  });
  const verifier = new JwtVerifier({
    issuer: oidc.issuer,
    jwks,
    clock: boot.clock,
    ...(opts.accessTokenAudience !== undefined ? { audience: opts.accessTokenAudience } : {}),
    ...(opts.allowedAlgs !== undefined ? { allowedAlgs: opts.allowedAlgs } : {}),
    ...(opts.requireTokenUse !== undefined ? { requireTokenUse: opts.requireTokenUse } : {}),
    ...(opts.claimsMapper !== undefined ? { claimsMapper: opts.claimsMapper } : {}),
  });

  let fieldTokens: FieldTokens | undefined;
  let fieldResolver: FieldWorkerContextResolver | undefined;
  if (opts.fieldWorkers !== undefined) {
    const created = FieldTokens.create({
      issuer: oidc.issuer,
      appCode: opts.fieldWorkers.application,
      publicBaseUrl: base.origin,
      jwks,
      nonces: new FieldNonces(cookieKeys),
      clock: boot.clock,
      ...(opts.fieldWorkers.replay !== undefined ? { replay: opts.fieldWorkers.replay } : {}),
    });
    if (!created.ok) return created;
    fieldTokens = created.value;
    fieldResolver = new FieldWorkerContextResolver({
      verifier: fieldTokens,
      ...(opts.fieldWorkers.permissionMapper !== undefined
        ? { permissionMapper: opts.fieldWorkers.permissionMapper }
        : {}),
      ...(opts.fieldWorkers.permissionResolver !== undefined
        ? { permissionResolver: opts.fieldWorkers.permissionResolver }
        : {}),
      ...(opts.fieldWorkers.clientSelector !== undefined
        ? { clientSelector: opts.fieldWorkers.clientSelector }
        : {}),
    });
    if (opts.fieldWorkers.replay === undefined) {
      boot.logger.warn(
        "auth: field workers: the proof replay cache is in memory; with more than one replica a captured proof can be replayed against another replica",
      );
    }
  }

  const sessionApi = new Sessions({
    manager,
    cookies,
    publicBaseUrl: base.origin,
    ...(opts.permissionMapper !== undefined ? { permissions: opts.permissionMapper } : {}),
    logger: boot.logger,
  });
  const sessionResolver = new SessionContextResolver({ sessions: sessionApi, logger: boot.logger });
  const resolver: ContextResolver =
    opts.bearer === false
      ? sessionResolver
      : new CombinedContextResolver(
          new BearerContextResolver({
            verifier,
            logger: boot.logger,
            ...(opts.permissionMapper !== undefined ? { permissions: opts.permissionMapper } : {}),
          }),
          sessionResolver,
          fieldResolver,
        );

  const rateLimiter: RateLimiter | undefined =
    opts.rateLimiter === false
      ? undefined
      : (opts.rateLimiter ??
        MemoryRateLimiter.create("auth", policyFromMs(20, 60_000, 20), { clock: boot.clock }));

  const loginRoutes = authRoutes({
    oidc,
    manager,
    cookies,
    jwks,
    ...(opts.allowedAlgs !== undefined ? { allowedAlgs: opts.allowedAlgs } : {}),
    ...(opts.claimsMapper !== undefined ? { claimsMapper: opts.claimsMapper } : {}),
    ...(opts.failurePage !== undefined ? { failurePage: opts.failurePage } : {}),
    ...(rateLimiter !== undefined ? { rateLimiter } : {}),
    ...(opts.rateLimitKey !== undefined ? { rateLimitKey: opts.rateLimitKey } : {}),
    logger: boot.logger,
    clock: boot.clock,
  });
  const sessionOperations = bindSessionApi({
    sessions: sessionApi,
    endSessionUrl: () =>
      oidc.buildLogoutUrl({
        ...(opts.postLogoutRedirectUri !== undefined ? { postLogoutRedirectUri: opts.postLogoutRedirectUri } : {}),
      }),
  });
  const routes = [...loginRoutes, ...sessionOperations.map((o) => o.route)];

  return ok({
    resolver,
    routes,
    sessionOperations,
    globalMiddleware: [sessionCookieMiddleware(), ...(fieldTokens !== undefined ? [dpopFieldMiddleware(fieldTokens)] : [])],
    verifier,
    sessions,
    manager,
    oidc,
    jwks,
    fieldTokens,
    secureCookies,
  });
}

export const AuthModule: Module<AuthDeclared> = {
  id: AUTH_MODULE_ID,
  declare(d: Declarations): AuthDeclared {
    d.claimComponent("auth");
    d.migrations(AUTH_MIGRATION_SET.migrations);
    const h: AuthHandles = {
      issuer: d.setting(authSettings.issuer),
      clientId: d.setting(authSettings.clientId),
      clientSecret: d.setting(authSettings.clientSecret),
      publicBaseUrl: d.setting(authSettings.publicBaseUrl),
      cookieKeys: d.setting(authSettings.cookieKeys),
    };
    return { build: (boot, opts) => buildAuth(h, boot, opts) };
  },
};
