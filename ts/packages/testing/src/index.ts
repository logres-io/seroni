import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Ids,
  instantFromMillis,
  parseRfc3339,
  systemClock,
  type Clock,
  type Instant,
  type RandomBitsSource,
} from "@seroni/core";
import { createDbHandle, type Db, type SqlClient } from "@seroni/db";
import { createRedisClient, type RedisClient } from "@seroni/redis";
import { createSqlClient } from "@seroni/runtime";

/**
 * Controllable wall + monotonic clock for deterministic tests.
 */
export class FakeClock implements Clock {
  #nowMs: number;
  #monoNanos: bigint;

  constructor(initialWallMs = 1_760_000_000_000, initialMonoNanos = 1_000_000_000_000n) {
    this.#nowMs = Math.trunc(initialWallMs);
    this.#monoNanos = initialMonoNanos;
  }

  static atIso(iso: string): FakeClock {
    const parsed = parseRfc3339(iso);
    if (!parsed.ok) throw new Error(parsed.error);
    return new FakeClock(parsed.value);
  }

  now(): Instant {
    return instantFromMillis(this.#nowMs);
  }

  monotonicMs(): number {
    return Number(this.#monoNanos / 1_000_000n);
  }

  monotonicNanos(): bigint {
    return this.#monoNanos;
  }

  setWallMs(ms: number): void {
    this.#nowMs = Math.trunc(ms);
  }

  setWallIso(iso: string): void {
    const parsed = parseRfc3339(iso);
    if (!parsed.ok) throw new Error(parsed.error);
    this.#nowMs = parsed.value;
  }

  setMonotonicNanos(ns: bigint): void {
    this.#monoNanos = ns;
  }

  advanceMs(ms: number): void {
    this.#nowMs += Math.trunc(ms);
    this.#monoNanos += BigInt(Math.trunc(ms)) * 1_000_000n;
  }

  advanceNanos(ns: bigint): void {
    this.#monoNanos += ns;
    this.#nowMs += Number(ns / 1_000_000n);
  }
}

export function deterministicIds(clock: Clock, seed = 0): Ids {
  let counter = seed;
  const rng: RandomBitsSource = {
    nextRandom12() {
      return counter++ & 0xfff;
    },
    nextRandom10() {
      return seed & 0x3ff;
    },
  };
  return new Ids(clock, rng);
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
// packages/testing/dist or packages/testing/src -> repo root is 4 levels up
const REPO_ROOT = path.resolve(THIS_DIR, "../../../..");

export function conformancePath(relPath: string): string {
  return path.join(REPO_ROOT, "conformance", relPath);
}

export function readConformanceText(relPath: string): string {
  return readFileSync(conformancePath(relPath), "utf8");
}

export function readConformanceJson<T>(relPath: string): T {
  return JSON.parse(readConformanceText(relPath)) as T;
}

function assertNotForbiddenPort(urlStr: string): void {
  const u = new URL(urlStr);
  const p = Number(u.port);
  if (p === 15432 || p === 8080) {
    throw new Error(`Refusing to connect test harness to forbidden port ${p}`);
  }
}

export interface EphemeralContainer {
  readonly containerId: string;
  readonly url: string;
  stop(): void;
}

function dockerRun(args: readonly string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function startEphemeralPostgres(): Promise<EphemeralContainer> {
  const containerId = dockerRun([
    "run",
    "-d",
    "--rm",
    "-e",
    "POSTGRES_USER=seroni",
    "-e",
    "POSTGRES_PASSWORD=seroni_test_pw",
    "-e",
    "POSTGRES_DB=seroni_admin",
    "-p",
    "127.0.0.1:0:5432",
    "postgres:18-alpine",
  ]);
  const portLine = dockerRun(["port", containerId, "5432/tcp"]);
  const port = Number(portLine.split(":").pop());
  if (!Number.isInteger(port) || port === 15432 || port === 8080) {
    execFileSync("docker", ["rm", "-f", containerId], { stdio: "ignore" });
    throw new Error(`Invalid ephemeral Postgres port: ${portLine}`);
  }
  const url = `postgresql://seroni:seroni_test_pw@127.0.0.1:${port}/seroni_admin`;

  // Wait for Postgres to accept connections
  const clock = systemClock();
  const deadline = clock.monotonicMs() + 30_000;
  let ready = false;
  while (clock.monotonicMs() < deadline) {
    try {
      const client = await createSqlClient({ url, maxConnections: 1, connectTimeoutMs: 1000 });
      const ping = await client.ping();
      await client.close();
      if (ping.ok) {
        ready = true;
        break;
      }
    } catch {
      // retry
    }
    await sleepMs(200);
  }
  if (!ready) {
    execFileSync("docker", ["rm", "-f", containerId], { stdio: "ignore" });
    throw new Error("Timed out waiting for ephemeral PostgreSQL 18 container");
  }

  return {
    containerId,
    url,
    stop() {
      try {
        execFileSync("docker", ["rm", "-f", containerId], { stdio: "ignore" });
      } catch {
        // already removed
      }
    },
  };
}

export async function startEphemeralRedis(): Promise<EphemeralContainer> {
  const containerId = dockerRun([
    "run",
    "-d",
    "--rm",
    "-p",
    "127.0.0.1:0:6379",
    "redis:7-alpine",
  ]);
  const portLine = dockerRun(["port", containerId, "6379/tcp"]);
  const port = Number(portLine.split(":").pop());
  if (!Number.isInteger(port) || port === 15432 || port === 8080) {
    execFileSync("docker", ["rm", "-f", containerId], { stdio: "ignore" });
    throw new Error(`Invalid ephemeral Redis port: ${portLine}`);
  }
  const url = `redis://127.0.0.1:${port}/0`;

  const clock = systemClock();
  const deadline = clock.monotonicMs() + 20_000;
  let ready = false;
  while (clock.monotonicMs() < deadline) {
    const client = createRedisClient({ url, timeoutMs: 1000 });
    const ping = await client.ping();
    await client.close();
    if (ping.ok) {
      ready = true;
      break;
    }
    await sleepMs(150);
  }
  if (!ready) {
    execFileSync("docker", ["rm", "-f", containerId], { stdio: "ignore" });
    throw new Error("Timed out waiting for ephemeral Redis container");
  }

  return {
    containerId,
    url,
    stop() {
      try {
        execFileSync("docker", ["rm", "-f", containerId], { stdio: "ignore" });
      } catch {
        // already removed
      }
    },
  };
}

export interface IsolatedDatabase {
  readonly dbName: string;
  readonly url: string;
  readonly client: SqlClient;
  readonly db: Db;
  drop(): Promise<void>;
}

/**
 * Resolves the test PostgreSQL base URL from `FW_TEST_DATABASE_URL`, or starts a throwaway container.
 */
export async function acquireTestPostgres(): Promise<{
  readonly baseUrl: string;
  readonly owned: boolean;
  release(): void;
}> {
  const envUrl = process.env["FW_TEST_DATABASE_URL"];
  if (envUrl && envUrl.trim().length > 0) {
    assertNotForbiddenPort(envUrl);
    return { baseUrl: envUrl.trim(), owned: false, release: () => {} };
  }
  const c = await startEphemeralPostgres();
  return { baseUrl: c.url, owned: true, release: () => c.stop() };
}

/**
 * Resolves the test Redis URL from `FW_TEST_REDIS_URL`, or starts a throwaway container.
 */
export async function acquireTestRedis(): Promise<{
  readonly url: string;
  readonly owned: boolean;
  connect(): RedisClient;
  release(): void;
}> {
  const envUrl = process.env["FW_TEST_REDIS_URL"];
  if (envUrl && envUrl.trim().length > 0) {
    assertNotForbiddenPort(envUrl);
    const trimmed = envUrl.trim();
    return {
      url: trimmed,
      owned: false,
      connect: () => createRedisClient({ url: trimmed }),
      release: () => {},
    };
  }
  const c = await startEphemeralRedis();
  return {
    url: c.url,
    owned: true,
    connect: () => createRedisClient({ url: c.url }),
    release: () => c.stop(),
  };
}

/**
 * Creates a fresh isolated database on the given test PostgreSQL server.
 */
export async function createIsolatedDatabase(
  adminUrl: string,
  sqlFactory: (opts: { url: string; maxConnections?: number }) => Promise<SqlClient> = createSqlClient,
): Promise<IsolatedDatabase> {
  assertNotForbiddenPort(adminUrl);
  const dbName = `seroni_t_${randomBytes(6).toString("hex")}`;
  const adminClient = await sqlFactory({ url: adminUrl, maxConnections: 1 });
  const created = await adminClient.execSimple(`CREATE DATABASE "${dbName}"`);
  await adminClient.close();
  if (!created.ok) {
    throw new Error(`Failed to create isolated test database ${dbName}: ${created.error.message}`);
  }

  const parsed = new URL(adminUrl);
  parsed.pathname = `/${dbName}`;
  const dbUrl = parsed.toString();
  const client = await sqlFactory({ url: dbUrl, maxConnections: 8 });
  const db = createDbHandle("test", client);

  return {
    dbName,
    url: dbUrl,
    client,
    db,
    async drop(): Promise<void> {
      await client.close();
      const cleaner = await sqlFactory({ url: adminUrl, maxConnections: 1 });
      // a database that is left behind must not fail the test that used it
      void (await cleaner.execSimple(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid(); DROP DATABASE IF EXISTS "${dbName}";`,
      ));
      await cleaner.close();
    },
  };
}

export * from "./test-certificates.ts";
export * from "./http-client.ts";
export * from "./pushes.ts";
