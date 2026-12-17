import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { after, before, describe, it } from "node:test";
import { SessionManager, databaseSessionStore } from "@seroni/auth";
import type { TestLoginProvider } from "@seroni/auth/testing";
import { createSqlClient } from "@seroni/runtime";
import { acquireTestPostgres, createIsolatedDatabase, type IsolatedDatabase } from "@seroni/testing";
import { assertEmitted } from "@seroni/usecase/testing";
import { demoEnvironment, signIn, startProvider } from "./harness.ts";

let pg: Awaited<ReturnType<typeof acquireTestPostgres>>;
let iso: IsolatedDatabase | undefined;
let provider: TestLoginProvider | undefined;
let child: ChildProcess | undefined;

// The hook also runs when the test fails or times out, the exit handler when the run is stopped.
const killChild = (): void => {
  if (child !== undefined && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
};
const stopped = (): never => process.exit(1);
process.once("exit", killChild);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGALRM"] as const) process.once(signal, stopped);

before(async () => {
  pg = await acquireTestPostgres();
});
after(async () => {
  killChild();
  await provider?.close();
  await iso?.drop();
  pg?.release();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGALRM"] as const) process.removeListener(signal, stopped);
  // Node runs this file in a process of its own: whatever a hung test still holds may not keep it.
  if (process.versions["bun"] === undefined) setTimeout(() => process.exit(), 5_000).unref();
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const port = typeof a === "object" && a !== null ? a.port : 0;
      s.close(() => resolve(port));
    });
  });
}

describe("orders-demo main.ts as a real process", () => {
  it("starts from config/application.yaml and the environment, serves over HTTP against PostgreSQL, and stops on SIGTERM", { timeout: 60_000 }, async () => {
    iso = await createIsolatedDatabase(pg.baseUrl, createSqlClient);
    const port = await freePort();
    provider = await startProvider();
    const environment = demoEnvironment(iso, provider.issuer);
    const demo = spawn(process.execPath, ["src/main.ts"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: {
        ...process.env,
        ...environment,
        HTTP_PORT: String(port),
        HTTP_METRICS_ENABLED: "true",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = demo;
    let output = "";
    demo.stdout.on("data", (d: Buffer) => (output += d.toString()));
    demo.stderr.on("data", (d: Buffer) => (output += d.toString()));
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
      demo.once("exit", (code, signal) => resolve({ code, signal })),
    );
    const base = `http://127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 150 && !up; i++) {
      if (demo.exitCode !== null) break;
      try {
        up = (await fetch(`${base}/health/ready`)).status === 200;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assert.equal(up, true, `the process did not come up:\n${output}`);

    assert.equal((await fetch(`${base}/api/orders`)).status, 401);
    const session = await signIn({ manager: new SessionManager(databaseSessionStore(iso.db)), secureCookies: false }, "acme", ["orders-demo:clerk"]);
    const headers = { ...session, "Content-Type": "application/json" };
    const placed = await fetch(`${base}/api/orders`, { method: "POST", headers, body: JSON.stringify({ customer: "Acme Corp" }) });
    assert.equal(placed.status, 201);
    const { id } = (await placed.json()) as { id: string };
    assert.equal((await fetch(`${base}/api/orders/${id}`, { headers })).status, 200);
    const metrics = await fetch(`${base}/metrics`);
    assert.equal(metrics.status, 200);
    // the migrations of the registered sets ran against the database named by the environment
    const placedEvent = await assertEmitted<{ readonly orderId: string }>(iso.db, "orders:sales:order:placed");
    assert.equal(placedEvent.data.orderId, id);

    // stop it by its own process id, with the signal a deploy sends
    demo.kill("SIGTERM");
    const { code, signal } = await exited;
    assert.equal(code, 0, `exit ${code} ${signal}\n${output}`);
    const { username, password } = new URL(iso.url);
    assert.equal(output.includes(`${username}:${password}@`), false);
    assert.equal(output.includes(environment["AUTH_COOKIE_KEYS"] ?? ""), false);
  });
});
