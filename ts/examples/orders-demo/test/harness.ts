import { generateCookieKey, type AuthBuilt } from "@seroni/auth";
import { TestLoginProvider, testClientUser, testSessionCookie, type TestLoginProviderOptions } from "@seroni/auth/testing";
import type { IsolatedDatabase } from "@seroni/testing";

const BASE_URL = "http://localhost:8081";
const CLIENT_ID = "orders-web";

/** A platform that knows the demo as a login client. */
export async function startProvider(options: TestLoginProviderOptions = {}): Promise<TestLoginProvider> {
  const provider = await TestLoginProvider.start(options);
  provider.client(CLIENT_ID, `${BASE_URL}/auth/callback`);
  return provider;
}

function cookieKey(): string {
  const key = generateCookieKey("k1");
  if (!key.ok) throw new Error(key.error);
  return key.value;
}

/** The environment `serve` needs: a migrated-at-start database and the sign-in's settings. */
export function demoEnvironment(database: IsolatedDatabase, issuer: string): Record<string, string> {
  const url = new URL(database.url);
  return {
    APP_ENV: "test",
    DATABASE_INSTANCES_MAIN_URL: `jdbc:postgresql://${url.host}${url.pathname}`,
    DATABASE_INSTANCES_MAIN_USERNAME: decodeURIComponent(url.username),
    DATABASE_INSTANCES_MAIN_PASSWORD: decodeURIComponent(url.password),
    AUTH_ISSUER: issuer,
    AUTH_CLIENT_ID: CLIENT_ID,
    AUTH_PUBLIC_BASE_URL: BASE_URL,
    AUTH_COOKIE_KEYS: cookieKey(),
  };
}

/**
 * Signs a person of `client` in with platform roles such as `orders-demo:clerk`, through the real
 * session store, and gives the headers the browser sends with a request of the demo's own pages.
 */
export async function signIn(
  auth: Pick<AuthBuilt, "manager" | "secureCookies">,
  client: string,
  roles: readonly string[],
): Promise<Readonly<Record<string, string>>> {
  const ada = { ...testClientUser("prn_ada", client, ...roles), name: "Ada Lovelace", email: "ada@example.com" };
  return { Cookie: await testSessionCookie({ appEnv: "test" }, auth, ada), "Sec-Fetch-Site": "same-origin" };
}
