import type { AuthBuilt } from "../module.ts";
import type { AuthPrincipal } from "../session-manager.ts";
import { CookieNames } from "../session-request.ts";

/** An anchor user who may act for every client and holds `roles` (`{application}:{role}`). */
export function testUser(id: string, ...roles: readonly string[]): AuthPrincipal {
  return {
    id,
    kind: "USER",
    name: "Test User",
    email: `${id}@example.test`,
    tier: "ANCHOR",
    clients: ["*"],
    applications: ["*"],
    roles,
    scopes: [],
  };
}

/** A user of one client, which becomes the Context's client; its platform id is `clt_{client}`. */
export function testClientUser(id: string, client: string, ...roles: readonly string[]): AuthPrincipal {
  return { ...testUser(id, ...roles), tier: "CLIENT", homeClient: `clt_${client}`, clients: [`clt_${client}:${client}`] };
}

/**
 * Signs `principal` in without a login: a real session in the application's own store, so the test
 * goes through the real routes, resolver, CSRF rules and permission mapping. The result is the value
 * of the `Cookie` header; an unsafe request also needs `Sec-Fetch-Site: same-origin`. Refused unless
 * APP_ENV is `test`.
 */
export async function testSessionCookie(
  boot: { readonly appEnv: string },
  auth: Pick<AuthBuilt, "manager" | "secureCookies">,
  principal: AuthPrincipal,
): Promise<string> {
  if (boot.appEnv !== "test") {
    throw new Error(`testSessionCookie is allowed only when APP_ENV is 'test' (it is '${boot.appEnv}')`);
  }
  const handle = await auth.manager.createSession(principal, auth.manager.now());
  if (!handle.ok) throw new Error(handle.error);
  return `${new CookieNames(auth.secureCookies).session()}=${handle.value}`;
}
