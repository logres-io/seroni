import { createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { SessionManager } from "@seroni/auth";
import type { IsolatedDatabase } from "@seroni/testing";

// Every secret of the tests is made here, for one run.
export const randomKey = (): string => randomBytes(32).toString("base64url");

export interface Provider {
  readonly issuer: string;
  /** An access token of the platform, valid for a minute from `nowMs`. */
  accessToken(nowMs: number, claims: Readonly<Record<string, unknown>>): string;
  close(): Promise<void>;
}

/** The discovery document and the keys of a platform, and the tokens it signs. */
export async function startProvider(): Promise<Provider> {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keys = [{ ...publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256", use: "sig" }];
  const server = createServer((req, res) => {
    req.resume();
    const issuer = `http://${req.headers.host}`;
    const documents: Readonly<Record<string, unknown>> = {
      "/.well-known/openid-configuration": {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        jwks_uri: `${issuer}/.well-known/jwks.json`,
        end_session_endpoint: `${issuer}/oauth/logout`,
      },
      "/.well-known/jwks.json": { keys },
    };
    const found = documents[req.url ?? ""];
    res.writeHead(found !== undefined ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(found ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref(); // a test that fails before it closes this must still end
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const issuer = `http://127.0.0.1:${port}`;
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  return {
    issuer,
    accessToken(nowMs, claims) {
      const now = Math.floor(nowMs / 1000);
      const registered = { iss: issuer, aud: issuer, token_use: "api", iat: now, exp: now + 60 };
      const signed = `${encode({ alg: "RS256", kid: "test", typ: "JWT" })}.${encode({ ...registered, ...claims })}`;
      return `${signed}.${createSign("sha256").update(signed).sign(privateKey, "base64url")}`;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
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
    AUTH_CLIENT_ID: "orders-web",
    AUTH_PUBLIC_BASE_URL: "http://localhost:8081",
    AUTH_COOKIE_KEYS: `k1:${randomKey()}`,
  };
}

/**
 * Signs a person of `client` in with platform roles such as `orders-demo:clerk`, through the real
 * session store, and gives the headers the browser sends with a request of the demo's own pages.
 */
export async function signIn(
  manager: SessionManager,
  client: string,
  roles: readonly string[],
): Promise<Readonly<Record<string, string>>> {
  const handle = await manager.createSession(
    {
      id: "prn_ada",
      kind: "USER",
      name: "Ada Lovelace",
      email: "ada@example.com",
      tier: "CLIENT",
      homeClient: `clt_${client}`,
      clients: [`clt_${client}:${client}`],
      applications: ["*"],
      roles,
      scopes: [],
    },
    manager.now(),
  );
  if (!handle.ok) throw new Error(handle.error);
  return { Cookie: `fw_session=${handle.value}`, "Sec-Fetch-Site": "same-origin" };
}
