import { err, ok, serviceError } from "@seroni/core";
import {
  Arr,
  DateTime,
  Enum,
  Lit,
  Opt,
  OneOf,
  Rec,
  Str,
  bearer,
  bind,
  cookie,
  dpop,
  operation,
  reply,
  type BoundOperation,
  type SecurityDecl,
} from "@seroni/openapi";
import type { Sessions } from "./session-request.ts";
import { readCookie } from "./session-request.ts";

// The browser session endpoints as typed operations (contract 4.5, OpenAPI contract section 8).
// `conformance/openapi/auth.json` is the vector for exactly these declarations.

export const AuthPrincipalRecord = Rec("AuthPrincipal", {
  id: Str(),
  kind: Enum(["USER", "SERVICE"]),
  name: Opt(Str()),
  email: Opt(Str()),
});
export const AuthCsrfRecord = Rec("AuthCsrf", { mode: Lit("fetch-metadata"), jsonBodies: Lit(true) });
export const AuthSessionAuthenticated = Rec("AuthSessionAuthenticated", {
  authenticated: Lit(true),
  principal: AuthPrincipalRecord,
  tier: Opt(Enum(["ANCHOR", "PARTNER", "CLIENT"])),
  client: Str(),
  clients: Arr(Str()),
  applications: Arr(Str()),
  roles: Arr(Str()),
  permissions: Arr(Str()),
  authTime: DateTime(),
  expiresAt: DateTime(),
  idleExpiresAt: DateTime(),
  csrf: AuthCsrfRecord,
});
export const AuthSessionAnonymous = Rec("AuthSessionAnonymous", {
  authenticated: Lit(false),
  loginUrl: Str(),
});
export const AuthSession = OneOf("AuthSession", [AuthSessionAuthenticated, AuthSessionAnonymous]);
export const AuthLogout = Rec("AuthLogout", { loggedOut: Lit(true), endSessionUrl: Opt(Str()) });

/** `GET /auth/session`: always 200, the session or `{authenticated: false}`. */
export const getAuthSession = operation({
  id: "getAuthSession",
  method: "GET",
  path: "/auth/session",
  summary: "Read the browser session",
  tags: ["auth"],
  response: AuthSession,
});

/** `POST /auth/logout`: signs out; 403 `CROSS_ORIGIN_REQUEST` and 415 are the CSRF rules. */
export const logout = operation({
  id: "logout",
  method: "POST",
  path: "/auth/logout",
  summary: "Sign out of the application",
  tags: ["auth"],
  response: AuthLogout,
  errors: [
    { status: 403, code: "CROSS_ORIGIN_REQUEST", message: "the request did not come from this application's pages" },
    { status: 415, code: "UNSUPPORTED_MEDIA_TYPE", message: "a request body must be JSON" },
  ],
});

/** The two operations, for the application's OpenAPI document. */
export const sessionOperations = [getAuthSession, logout] as const;

/** The security schemes a document needs beside the operations: the session cookie, a bearer JWT, and DPoP for field workers. */
export function sessionSecurity(opts: { readonly bearer?: boolean; readonly field?: boolean } = {}): readonly SecurityDecl[] {
  const out: SecurityDecl[] = [{ name: "session", scheme: cookie("__Host-fw_session") }];
  if (opts.bearer !== false) out.push({ name: "bearer", scheme: bearer("JWT") });
  if (opts.field === true) out.push({ name: "dpop", scheme: dpop() });
  return out;
}

/** Session and bearer schemes, as `conformance/openapi/auth.json` documents them. */
export const authSecurity: readonly SecurityDecl[] = sessionSecurity();

/** Go's `time.Time` JSON: RFC 3339 UTC with the fraction trimmed of trailing zeros. */
function rfc3339(ms: number): string {
  const iso = new Date(ms).toISOString();
  const frac = iso.slice(20, 23).replace(/0+$/, "");
  return `${iso.slice(0, 19)}${frac === "" ? "" : `.${frac}`}Z`;
}

const TIERS = new Set(["ANCHOR", "PARTNER", "CLIENT"]);

export interface SessionApiDeps {
  readonly sessions: Sessions;
  /** The platform's `end_session_endpoint` for this client; `null` when discovery has none. */
  readonly endSessionUrl: () => Promise<string | null>;
  readonly module?: string;
}

/** The operations bound to the real session store: add `.route` of each to `compileApp({ routes })`. */
export function bindSessionApi(deps: SessionApiDeps): readonly BoundOperation[] {
  const { sessions } = deps;
  const options = { module: deps.module ?? "auth" };
  const noStore = { "Cache-Control": "no-store" };

  const session = bind(
    getAuthSession,
    async ({ request }) => {
      const cur = await sessions.current(request);
      if (!cur.ok) return err(cur.error);
      const a = cur.value;
      if (a === null) {
        return ok(reply({ authenticated: false as const, loginUrl: "/auth/login" }, noStore));
      }
      const p = a.principal;
      return ok(
        reply(
          {
            authenticated: true as const,
            principal: {
              id: p.id,
              kind: p.kind,
              ...(p.name !== undefined ? { name: p.name } : {}),
              ...(p.email !== undefined ? { email: p.email } : {}),
            },
            ...(p.tier !== undefined && TIERS.has(p.tier) ? { tier: p.tier as "ANCHOR" | "PARTNER" | "CLIENT" } : {}),
            client: a.client,
            clients: [...p.clients],
            applications: [...p.applications],
            roles: [...p.roles],
            permissions: [...a.permissions].sort(),
            authTime: rfc3339(a.authTimeMs),
            expiresAt: rfc3339(a.expiresAtMs),
            idleExpiresAt: rfc3339(a.idleExpiresAtMs),
            csrf: { mode: "fetch-metadata" as const, jsonBodies: true as const },
          },
          noStore,
        ),
      );
    },
    options,
  );

  const signOut = bind(
    logout,
    async ({ request }) => {
      const headers = new Headers(noStore);
      const handle = readCookie(request, sessions.cookies.session());
      if (handle !== "") {
        const refusal = sessions.csrf(request);
        if (refusal !== null) return err(refusal);
        const del = await sessions.manager.deleteSession(handle);
        if (!del.ok) return err(serviceError(500, "INTERNAL", "internal error"));
        // cleared only when this request carried the cookie and passed the CSRF check: a forged
        // cross-site POST (which carries no cookie) must not log anyone out
        headers.append("Set-Cookie", sessions.cookies.clear(sessions.cookies.session()));
        headers.append("Set-Cookie", sessions.cookies.clear(sessions.cookies.loginHint()));
      }
      const end = await deps.endSessionUrl();
      return ok(reply({ loggedOut: true as const, ...(end !== null ? { endSessionUrl: end } : {}) }, headers));
    },
    options,
  );

  return [session, signOut];
}
