import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import {
  ClientId,
  CorrelationId,
  PrincipalId,
  createContext,
  formatRfc3339,
  formatStartupError,
  memoryEnvironment,
  noopLogger,
  type Clock,
  type Context,
  type Permission,
} from "@seroni/core";
import { TestClient } from "@seroni/http";
import { computeSignatureHex } from "@seroni/logres";
import { createSqlClient } from "@seroni/runtime";
import { acquireTestPostgres, createIsolatedDatabase } from "@seroni/testing";
import { declareService, type Service } from "../src/app.ts";

// Every secret of the tests is made here, for one run.
const randomKey = (): string => randomBytes(32).toString("base64url");

/**
 * A stand-in for the platform: the discovery document a sign-in starts from, and the token endpoint.
 * A delivery's handler runs as the application's service principal, which is read from its own token.
 */
async function startPlatform(): Promise<{ readonly url: string; close(): Promise<void> }> {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const token = `${part({ alg: "none" })}.${part({ type: "SERVICE", sub: "svc_test" })}.c2ln`; // a JWT has three non-empty parts
  const server = createServer((req, res) => {
    req.resume();
    const issuer = `http://${req.headers.host}`;
    const answers: Readonly<Record<string, unknown>> = {
      "/oauth/token": { access_token: token, token_type: "Bearer", expires_in: 300 },
      "/.well-known/openid-configuration": {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        jwks_uri: `${issuer}/.well-known/jwks.json`,
      },
    };
    const answer = answers[req.url ?? ""];
    res.writeHead(answer === undefined ? 404 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(answer ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref(); // a test that fails before it closes this must still end
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export interface TestService extends Service {
  readonly client: TestClient;
  readonly clock: Clock;
  readonly signingSecret: string;
  stop(): Promise<void>;
}

/** The whole service, built from config/ and a fresh, migrated database; nothing listens. */
export async function startTestService(clock: Clock): Promise<TestService> {
  const signingSecret = randomKey();
  const postgres = await acquireTestPostgres();
  const database = await createIsolatedDatabase(postgres.baseUrl, createSqlClient);
  const platform = await startPlatform();
  const cleanUp = async (): Promise<void> => {
    await platform.close();
    await database.drop();
    postgres.release();
  };

  const url = new URL(database.url);
  const declared = declareService({
    clock,
    logger: noopLogger(),
    env: memoryEnvironment({
      APP_ENV: "test",
      DATABASE_INSTANCES_MAIN_URL: `jdbc:postgresql://${url.host}${url.pathname}`,
      DATABASE_INSTANCES_MAIN_USERNAME: decodeURIComponent(url.username),
      DATABASE_INSTANCES_MAIN_PASSWORD: decodeURIComponent(url.password),
      AUTH_ISSUER: platform.url,
      AUTH_COOKIE_KEYS: `k1:${randomKey()}`,
      FLOWCATALYST_ENABLED: "true",
      FLOWCATALYST_BASE_URL: platform.url,
      FLOWCATALYST_CLIENT_ID: "test-client",
      FLOWCATALYST_CLIENT_SECRET: randomKey(),
      FLOWCATALYST_RECEIVERS_SIGNING_SECRET: signingSecret,
      FLOWCATALYST_RECEIVERS_BEARER_TOKEN: "",
    }),
  });
  const configured = await declared.app.configure();
  if (!configured.ok) {
    await cleanUp();
    throw new Error(formatStartupError(configured.error));
  }
  const { boot, shutdownHooks } = configured.value;
  const stop = async (): Promise<void> => {
    for (const hook of [...shutdownHooks].reverse()) await hook.fn();
    await cleanUp();
  };
  const built = await declared.build(boot);
  if (!built.ok) {
    await stop();
    throw new Error(formatStartupError(built.error));
  }
  // `launch` does this once the service has started.
  built.value.platform.receivers.setReady(true);
  return { ...built.value, client: new TestClient(built.value.http.app), clock, signingSecret, stop };
}

/** A caller of one client, as the sign-in would resolve it. */
export function caller(client: string, kind: "user" | "service", permissions: readonly Permission[]): Context {
  return createContext({
    client: ClientId.of(client),
    correlation: CorrelationId.of("test"),
    principal: { id: PrincipalId.of("user-1"), kind, permissions },
  });
}

/** Signs a person of `client` in with platform roles such as `sample-app:editor`; gives the headers a browser sends. */
export async function signIn(
  service: TestService,
  client: string,
  platformRoles: readonly string[],
): Promise<Readonly<Record<string, string>>> {
  const { manager } = service.auth;
  const handle = await manager.createSession(
    {
      id: "user-1",
      kind: "USER",
      name: "Ada Lovelace",
      email: "ada@example.com",
      tier: "CLIENT",
      homeClient: `clt_${client}`,
      clients: [`clt_${client}:${client}`],
      applications: ["*"],
      roles: platformRoles,
      scopes: [],
    },
    manager.now(),
  );
  if (!handle.ok) throw new Error(handle.error);
  return { Cookie: `fw_session=${handle.value}`, "Sec-Fetch-Site": "same-origin" };
}

export interface DispatchJobPayload {
  readonly code: string;
  readonly targetUrl: string;
  readonly payload: string;
  readonly scheduledFor: string;
}

/** Delivers a stored dispatch job to the service as the platform does, signed with `secret`. */
export function deliver(
  service: TestService,
  job: DispatchJobPayload,
  options: { readonly jobId: string; readonly client: string; readonly secret?: string },
): Promise<Response> {
  const body = JSON.stringify({ id: options.jobId, type: job.code, attemptNumber: 1, data: JSON.parse(job.payload) });
  const timestamp = formatRfc3339(service.clock.now());
  return service.client.send({
    method: "POST",
    path: new URL(job.targetUrl).pathname,
    headers: {
      "Content-Type": "application/json",
      "X-Logres-Timestamp": timestamp,
      "X-Logres-Signature": computeSignatureHex(options.secret ?? service.signingSecret, timestamp, body),
      "X-Logres-Client": `clt_test:${options.client}`,
      "X-Dispatch-Job-Id": options.jobId,
      "X-Event-Type": job.code,
    },
    body,
  });
}
