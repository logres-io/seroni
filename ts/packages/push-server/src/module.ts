import {
  LockKey,
  Setting,
  err,
  ok,
  startupError,
  type Boot,
  type Declarations,
  type LoopGate,
  type Module,
  type Result,
  type SettingHandle,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import type { Db } from "@seroni/db";
import { Interval, byColumn, dropAfter, type Partitions, type TableDeclaration } from "@seroni/partitions";
import type { RedisClient } from "@seroni/redis";
import { type MultiApplication } from "./grant.ts";
import { Hub, createHubMetrics } from "./hub.ts";
import type { Log } from "./log.ts";
import { MemoryLog } from "./memory-log.ts";
import { PUSH_MIGRATIONS } from "./migrations.ts";
import { PostgresLog, LOG_TABLE, type PgListener } from "./postgres-log.ts";
import { Pushes, type AppLimitProvider, type Authenticator, type PushDriver } from "./pushes.ts";
import { RedisLog } from "./redis-log.ts";
import { Relay } from "./relay.ts";
import type { Rule } from "./rules.ts";
import { TicketKeys } from "./tickets.ts";
import { realTimers, type Timers } from "./timers.ts";
import { MAX_DATA_BYTES } from "./topics.ts";

export const MODULE_ID = "push" as const;

const NS_PER_MS = 1_000_000n;
const nsToMs = (ns: bigint): number => Number(ns / NS_PER_MS);
const ms = (n: number): bigint => BigInt(n) * NS_PER_MS;

/** The relay's loop and lock name (push contract section 3). */
export const RELAY_LOOP = "push-relay";
export const RETENTION_LOOP = "push-retention";
export const RELAY_LOCK = "push-relay";

/** Configuration settings declared under component `push`. */
export const PushSettings = {
  DRIVER: Setting.enum(
    "push.driver",
    ["memory", "postgres", "redis", "platform"] as const,
    "Where pushes are logged: postgres (log table), redis (stream), platform (PUSH rows for the platform's gateway) or memory (this process only: local development and tests).",
  ).default("postgres"),
  REDIS_INSTANCE: Setting.string(
    "push.redis-instance",
    "The Redis instance of the redis driver (the default instance when blank).",
  ).optional(),
  RETENTION: Setting.duration("push.retention", "How long the log keeps pushes (10m to 24h).").default(24n * 3600n * 1000n * NS_PER_MS),
  MAX_DATA_BYTES: Setting.integer("push.max-data-bytes", "The largest data of a push in bytes (1 to 65536).").default(16384),
  MAX_TOPICS: Setting.integer("push.max-topics", "The most topics of one subscribe (1 to 1000).").default(100),
  RELAY_BATCH: Setting.integer("push.relay.batch", "Rows the relay moves in one transaction (1 to 5000).").default(500),
  RELAY_INTERVAL: Setting.duration("push.relay.interval", "How often the relay and the hub look for new pushes (50ms to 10s).").default(ms(1000)),
  RELAY_LEASE: Setting.duration("push.relay.lease", "The relay's lock lease (1s to 60s).").default(ms(5000)),
  STREAM_BUFFER: Setting.integer("push.stream.buffer", "Pushes a stream may have waiting before it is ended as slow (16 to 10000).").default(256),
  STREAM_MAX_LIFETIME: Setting.duration("push.stream.max-lifetime", "The longest a stream lives (1m to 24h).").default(3600n * 1000n * NS_PER_MS),
  RECENT: Setting.integer("push.recent", "Recent pushes kept in memory for replay (0 to 1000000).").default(10000),
  MAX_STREAMS: Setting.integer("push.max-streams", "Open streams per instance (at least 1).").default(50000),
  MAX_STREAMS_PER_PRINCIPAL: Setting.integer("push.max-streams-per-principal", "Open streams per principal (at least 1).").default(20),
  STREAM_SECRET: Setting.secret("push.stream.secret", "The key that signs stream tokens (at least 32 characters; not needed with the platform driver).").optional(),
  TICKET_KEY: Setting.secret("push.ticket.key", "<kid>:<base64url 32-byte Ed25519 seed>, comma separated, the signing key first (at most 2).").optional(),
} as const;

/** The partition table declaration of the A1 log; register it with `buildPartitions`. */
export function pushPartitionTable(): TableDeclaration {
  return {
    name: LOG_TABLE,
    by: byColumn("logged_at"),
    interval: Interval.DAY,
    ahead: 3,
    retention: dropAfter(24 * 3600 * 1000),
  };
}

export interface PushDeclared {
  readonly rules: readonly Rule[];
  readonly driver: SettingHandle<PushDriver, "present">;
  readonly redisInstance: SettingHandle<string, "optional">;
  readonly retention: SettingHandle<bigint, "present">;
  readonly maxData: SettingHandle<number, "present">;
  readonly maxTopics: SettingHandle<number, "present">;
  readonly relayBatch: SettingHandle<number, "present">;
  readonly relayInterval: SettingHandle<bigint, "present">;
  readonly relayLease: SettingHandle<bigint, "present">;
  readonly streamBuffer: SettingHandle<number, "present">;
  readonly maxLifetime: SettingHandle<bigint, "present">;
  readonly recent: SettingHandle<number, "present">;
  readonly maxStreams: SettingHandle<number, "present">;
  readonly maxPerPrincipal: SettingHandle<number, "present">;
  readonly streamSecret: SettingHandle<import("@seroni/core").Secret, "optional">;
  readonly ticketKey: SettingHandle<import("@seroni/core").Secret, "optional">;
}

/** Declares the `push.*` settings and the migrations (module `push`); `rules` are the topic rules of the application. */
export function pushModule(rules: readonly Rule[] = []): Module<PushDeclared> {
  return {
    id: MODULE_ID,
    declare(d: Declarations): PushDeclared {
      d.migrations(PUSH_MIGRATIONS);
      return {
        rules: [...rules],
        driver: d.setting(PushSettings.DRIVER),
        redisInstance: d.setting(PushSettings.REDIS_INSTANCE),
        retention: d.setting(PushSettings.RETENTION),
        maxData: d.setting(PushSettings.MAX_DATA_BYTES),
        maxTopics: d.setting(PushSettings.MAX_TOPICS),
        relayBatch: d.setting(PushSettings.RELAY_BATCH),
        relayInterval: d.setting(PushSettings.RELAY_INTERVAL),
        relayLease: d.setting(PushSettings.RELAY_LEASE),
        streamBuffer: d.setting(PushSettings.STREAM_BUFFER),
        maxLifetime: d.setting(PushSettings.STREAM_MAX_LIFETIME),
        recent: d.setting(PushSettings.RECENT),
        maxStreams: d.setting(PushSettings.MAX_STREAMS),
        maxPerPrincipal: d.setting(PushSettings.MAX_STREAMS_PER_PRINCIPAL),
        streamSecret: d.setting(PushSettings.STREAM_SECRET),
        ticketKey: d.setting(PushSettings.TICKET_KEY),
      };
    },
  };
}

export interface BuildPushesOptions {
  readonly boot: Boot;
  readonly declared: PushDeclared;
  /** The application code: the first segment of every topic and the `iss` of the tickets (default `boot.appName`). */
  readonly application?: string;
  /** The default database (postgres, redis and platform drivers). */
  readonly db?: Db;
  /** The Redis client of the redis driver. */
  readonly redis?: RedisClient;
  /** Prefix of the redis stream key. */
  readonly redisPrefix?: string;
  /** The partition manager; the postgres driver refuses to start unless it holds `fw_push_log`. */
  readonly partitions?: Pick<Partitions, "tables">;
  /** Gates the relay across replicas: `(leaseMs) => lockGate(store, LockKey.service(RELAY_LOCK), leaseMs)`. */
  readonly relayGate?: (leaseMs: number) => LoopGate;
  /** Listens for PostgreSQL notifications (optional: the hub polls without one). */
  readonly listener?: PgListener;
  readonly authenticator?: Authenticator;
  /** Multi-application hosting (push contract 17.16). */
  readonly multi?: MultiApplication;
  readonly appLimits?: AppLimitProvider;
  readonly timers?: Timers;
  /** Path prefix of the three routes. */
  readonly basePath?: string;
  /** Idle time before a heartbeat comment (default 25s). */
  readonly heartbeatMs?: number;
  /** Replaces the driver's log (tests). */
  readonly log?: Log;
}

/**
 * Builds the module: reads and checks the settings (every problem at once), starts nothing but the
 * loops registered with `boot.background`. The hub follows the log after `pushes.start()`, which
 * `boot.onStarted` calls.
 */
export async function buildPushes(opts: BuildPushesOptions): Promise<Result<Pushes, StartupError>> {
  const { boot, declared: d } = opts;
  const problems: StartupProblem[] = [];
  const add = (key: string, message: string): void => {
    problems.push({ module: MODULE_ID, key, message });
  };
  const driver = boot.read(d.driver);
  const maxData = boot.read(d.maxData);
  const maxTopics = boot.read(d.maxTopics);
  const relayBatch = boot.read(d.relayBatch);
  const relayIntervalMs = nsToMs(boot.read(d.relayInterval));
  const relayLeaseMs = nsToMs(boot.read(d.relayLease));
  const retentionMs = nsToMs(boot.read(d.retention));
  const buffer = boot.read(d.streamBuffer);
  const maxLifetimeMs = nsToMs(boot.read(d.maxLifetime));
  const recent = boot.read(d.recent);
  const maxStreams = boot.read(d.maxStreams);
  const maxPerPrincipal = boot.read(d.maxPerPrincipal);

  const range = (key: string, v: number, lo: number, hi: number, what: string): void => {
    if (v < lo || v > hi) add(key, `must be ${what}`);
  };
  range(d.maxData.key, maxData, 1, MAX_DATA_BYTES, "from 1 to 65536");
  range(d.maxTopics.key, maxTopics, 1, 1000, "from 1 to 1000");
  range(d.relayBatch.key, relayBatch, 1, 5000, "from 1 to 5000");
  range(d.relayInterval.key, relayIntervalMs, 50, 10_000, "from 50ms to 10s");
  range(d.relayLease.key, relayLeaseMs, 1000, 60_000, "from 1s to 60s");
  range(d.retention.key, retentionMs, 10 * 60_000, 24 * 3600_000, "from 10m to 24h");
  range(d.streamBuffer.key, buffer, 16, 10_000, "from 16 to 10000");
  range(d.maxLifetime.key, maxLifetimeMs, 60_000, 24 * 3600_000, "from 1m to 24h");
  range(d.recent.key, recent, 0, 1_000_000, "from 0 to 1000000");
  range(d.maxStreams.key, maxStreams, 1, Number.MAX_SAFE_INTEGER, "at least 1");
  range(d.maxPerPrincipal.key, maxPerPrincipal, 1, Number.MAX_SAFE_INTEGER, "at least 1");

  const application = opts.application ?? boot.appName;
  if (!/^[a-z][a-z0-9-]*$/.test(application)) {
    add("application", `'${application}' is not an application code: [a-z][a-z0-9-]*`);
  }
  if (opts.multi !== undefined && d.rules.length > 0) {
    add("rules", "rules declared on the module are ignored on a multi-application host: they come from the application's own declarations");
  }

  const secretRaw = boot.read(d.streamSecret)?.reveal();
  if (driver !== "platform") {
    if (secretRaw === undefined || secretRaw.length < 32) {
      add(d.streamSecret.key, "is required and must be at least 32 characters");
    }
  }
  let keys: TicketKeys | undefined;
  const keyRaw = boot.read(d.ticketKey)?.reveal();
  if (keyRaw === undefined || keyRaw === "") {
    if (opts.multi === undefined) add(d.ticketKey.key, "is required: <kid>:<base64url 32-byte seed>");
  } else {
    const parsed = TicketKeys.parse(keyRaw);
    if (typeof parsed === "string") add(d.ticketKey.key, parsed);
    else keys = parsed;
  }

  if ((driver === "postgres" || driver === "redis" || driver === "platform") && opts.db === undefined) {
    add(d.driver.key, `the ${driver} driver needs the default database`);
  }
  if (driver === "redis" && opts.redis === undefined) {
    add(d.driver.key, "the redis driver needs a Redis client");
  }
  if (driver === "postgres" && !(opts.partitions?.tables() ?? []).includes(LOG_TABLE)) {
    problems.push({
      module: MODULE_ID,
      key: LOG_TABLE,
      message: `the table ${LOG_TABLE} is not registered with the partition manager: declare it with pushPartitionTable() in buildPartitions, or the log grows without bound`,
    });
  }

  let metrics: ReturnType<typeof createHubMetrics> | undefined;
  try {
    metrics = createHubMetrics(boot.metrics);
  } catch (e: unknown) {
    add(MODULE_ID, e instanceof Error ? e.message : String(e));
  }
  if (problems.length > 0 || metrics === undefined) return err(startupError(problems));

  const timers = opts.timers ?? realTimers;
  const logger = boot.logger;
  let log: Log | undefined = opts.log;
  let memory: MemoryLog | undefined;
  if (log === undefined) {
    if (driver === "memory") {
      memory = new MemoryLog();
      log = memory;
    } else if (driver === "postgres") {
      log = new PostgresLog(opts.db as Db, opts.listener);
    } else if (driver === "redis") {
      log = new RedisLog(opts.redis as RedisClient, opts.redisPrefix ?? "", () => boot.clock.now());
    }
  } else if (log instanceof MemoryLog) {
    memory = log;
  }

  let hub: Hub | undefined;
  let relay: Relay | undefined;
  if (driver !== "platform" && log !== undefined) {
    hub = new Hub(log, logger, timers, metrics, {
      buffer,
      recent,
      maxStreams,
      maxPerPrincipal,
      pollMs: relayIntervalMs,
      perApp: opts.multi !== undefined,
    });
    try {
      await hub.warm();
    } catch (e: unknown) {
      return err(startupError([{ module: MODULE_ID, message: `cannot read the push log: ${e instanceof Error ? e.message : String(e)}` }]));
    }
    if (driver !== "memory" && opts.db !== undefined) {
      relay = new Relay(opts.db, log, boot.clock, metrics, relayBatch);
    }
  }

  const pushes = new Pushes({
    driver,
    application,
    clock: boot.clock,
    ids: boot.ids,
    logger,
    timers,
    db: opts.db,
    log,
    memory,
    hub,
    relay,
    metrics,
    keys,
    streamSecret: secretRaw,
    rules: opts.multi !== undefined ? [] : d.rules,
    multi: opts.multi,
    appLimits: opts.appLimits,
    authenticator: opts.authenticator,
    basePath: opts.basePath ?? "",
    cfg: { maxData, maxTopics, maxLifetimeMs, heartbeatMs: opts.heartbeatMs, retentionMs },
  });

  if (hub !== undefined && log !== undefined) {
    boot.onStarted("push-hub", async () => {
      hub.start();
      return ok(undefined);
    });
    boot.health.add("push:log", "informational", async () => {
      try {
        await log.ping();
        return { status: "up" };
      } catch (e: unknown) {
        return { status: "down", reason: e instanceof Error ? e.message : "the push log cannot be reached" };
      }
    });
    if (relay !== undefined) {
      const r = relay;
      boot.background.loop(
        RELAY_LOOP,
        {
          intervalMs: relayIntervalMs,
          ...(opts.relayGate !== undefined ? { gate: opts.relayGate(relayLeaseMs) } : {}),
        },
        async (tick) => {
          await r.drain(() => tick.stopping());
        },
      );
    }
    if (driver !== "memory") {
      boot.background.loop(RETENTION_LOOP, { intervalMs: 60_000, initialDelayMs: 60_000 }, async () => {
        await pushes.pruneOnce();
      });
    }
  }
  boot.onShutdown("push", async () => {
    pushes.drain();
    await hub?.stop();
  });
  return ok(pushes);
}

export { LockKey };
