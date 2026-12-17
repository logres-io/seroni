import { ClientId, CorrelationId, createContext, memoryLogger, startupError, type Context, type Boot } from "@seroni/core";
import { FakeClock } from "@seroni/testing";
import { TicketKeys, type Credentials, type Rule, pushRule, publicPushRule } from "../src/index.ts";

export const TEST_SECRET = "test-stream-secret-not-for-use-anywhere-0001";

export interface Seeds {
  readonly current: { readonly kid: string; readonly seed: string };
  readonly previous: { readonly kid: string; readonly seed: string };
  readonly stranger: { readonly kid: string; readonly seed: string };
}

export function keyText(...ks: readonly { kid: string; seed: string }[]): string {
  return ks.map((k) => `${k.kid}:${k.seed}`).join(",");
}

export function mustKeys(text: string): TicketKeys {
  const k = TicketKeys.parse(text);
  if (typeof k === "string") throw new Error(k);
  return k;
}

export function ctxOf(
  client: string,
  principal?: string | null,
  permissions: readonly string[] = [],
): Context {
  return createContext({
    client: ClientId.of(client),
    correlation: CorrelationId.of("corr-1"),
    ...(principal !== undefined && principal !== null
      ? { principal: { id: principal as never, kind: "user", permissions: permissions as never } }
      : {}),
  });
}

export function must<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(`unexpected error: ${JSON.stringify(r.error)}`);
  return r.value;
}

export function mustRule(r: Rule | string): Rule {
  if (typeof r === "string") throw new Error(r);
  return r;
}

export function creds(c: Context, extra: Partial<Credentials> = {}): Credentials {
  return { context: c, ...extra };
}

export { FakeClock, memoryLogger, pushRule, publicPushRule, startupError };
export type { Boot };

import {
  App,
  memoryEnvironment,
  memoryFileSystem,
  type MetricsSnapshot,
} from "@seroni/core";
import { compileApp, type CompiledHttpApp } from "@seroni/http";
import type { Db } from "@seroni/db";
import type { RedisClient } from "@seroni/redis";
import {
  ManualTimers,
  buildPushes,
  pushModule,
  type Authenticator,
  type BuildPushesOptions,
  type Log,
  type Entry,
  type Follower,
  type Pushes,
} from "../src/index.ts";


export const TICKET_SEED = "5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc";
export const TICKET_KEY = `test-2026-a:${TICKET_SEED}`;

export interface Rig {
  readonly pushes: Pushes;
  readonly clock: FakeClock;
  readonly timers: ManualTimers;
  readonly app: CompiledHttpApp;
  readonly boot: Boot;
  readonly metrics: () => MetricsSnapshot;
  req(path: string, init?: RequestInit): Promise<Response>;
  stop(): Promise<void>;
}

export interface RigOptions {
  readonly driver?: "memory" | "postgres" | "redis" | "platform";
  readonly env?: Record<string, string>;
  readonly rules?: readonly Rule[];
  readonly db?: Db;
  readonly redis?: RedisClient;
  readonly redisPrefix?: string;
  readonly partitions?: BuildPushesOptions["partitions"];
  readonly authenticator?: Authenticator;
  readonly log?: Log;
  readonly clock?: FakeClock;
  readonly multi?: BuildPushesOptions["multi"];
  readonly appLimits?: BuildPushesOptions["appLimits"];
  readonly heartbeatMs?: number;
  readonly application?: string;
  readonly migrations?: readonly { readonly id: string; declare(d: { migrations(m: never): void }): void }[];
}

/** Builds the push module on a memory App with a fake clock and manual timers, and compiles its routes. */
export async function makeRig(o: RigOptions = {}): Promise<Rig> {
  const clock = o.clock ?? FakeClock.atIso("2026-11-08T12:00:00Z");
  const timers = new ManualTimers();
  const app = App.declare({
    name: o.application ?? "fulfil",
    fs: memoryFileSystem({}),
    env: memoryEnvironment({
      APP_ENV: "test",
      PUSH_DRIVER: o.driver ?? "memory",
      PUSH_STREAM_SECRET: TEST_SECRET,
      PUSH_TICKET_KEY: TICKET_KEY,
      ...(o.env ?? {}),
    }),
    clock,
    logger: memoryLogger(clock),
  });
  for (const m of o.migrations ?? []) app.module(m as never);
  const declared = app.module(pushModule(o.rules ?? []));
  const cfg = await app.configure();
  if (!cfg.ok) throw new Error(`configure: ${JSON.stringify(cfg.error)}`);
  const built = await buildPushes({
    boot: cfg.value.boot,
    declared,
    timers,
    ...(o.db !== undefined ? { db: o.db } : {}),
    ...(o.redis !== undefined ? { redis: o.redis } : {}),
    ...(o.redisPrefix !== undefined ? { redisPrefix: o.redisPrefix } : {}),
    ...(o.partitions !== undefined ? { partitions: o.partitions } : {}),
    ...(o.authenticator !== undefined ? { authenticator: o.authenticator } : {}),
    ...(o.log !== undefined ? { log: o.log } : {}),
    ...(o.multi !== undefined ? { multi: o.multi } : {}),
    ...(o.appLimits !== undefined ? { appLimits: o.appLimits } : {}),
    ...(o.heartbeatMs !== undefined ? { heartbeatMs: o.heartbeatMs } : {}),
  });
  if (!built.ok) throw new Error(`build: ${JSON.stringify(built.error)}`);
  const pushes = built.value;
  const compiled = compileApp({ routes: pushes.routes(), clock });
  if (!compiled.ok) throw new Error(`compile: ${JSON.stringify(compiled.error)}`);
  return {
    pushes,
    clock,
    timers,
    app: compiled.value,
    boot: cfg.value.boot,
    metrics: () => cfg.value.boot.metrics.snapshot(),
    req: (path, init) => compiled.value.handler(new Request(`http://push.test${path}`, init), {}),
    async stop() {
      pushes.drain();
      await pushes.stop();
    },
  };
}

/** The value of a counter or gauge series in a metrics snapshot. */
export function metric(snap: MetricsSnapshot, name: string, labels: Record<string, string> = {}): number {
  const fam = snap.families.find((f) => f.name === name);
  if (fam === undefined) return 0;
  const s = fam.series.find((x) => Object.entries(labels).every(([k, v]) => x.labels[k] === v));
  return s === undefined ? 0 : s.kind === "histogram" ? s.count : s.value;
}

/** Reads the frames of an SSE response: `next()` resolves with the next blank-line-terminated frame. */
export class FrameReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #buf = "";
  #done = false;

  constructor(res: Response) {
    if (res.body === null) throw new Error("no body");
    this.#reader = res.body.getReader();
  }

  /** The next frame's text without the trailing blank line; undefined when the stream ended. */
  async next(): Promise<string | undefined> {
    for (;;) {
      const i = this.#buf.indexOf("\n\n");
      if (i >= 0) {
        const frame = this.#buf.slice(0, i + 2);
        this.#buf = this.#buf.slice(i + 2);
        return frame;
      }
      if (this.#done) return undefined;
      const { done, value } = await this.#reader.read();
      if (done) this.#done = true;
      else this.#buf += new TextDecoder().decode(value, { stream: true });
    }
  }

  async take(n: number): Promise<string[]> {
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
      const f = await this.next();
      if (f === undefined) break;
      out.push(f);
    }
    return out;
  }

  async cancel(): Promise<void> {
    await this.#reader.cancel();
  }
}

export function idOf(frame: string): string | undefined {
  return /^id: (\d+)$/m.exec(frame)?.[1];
}

export function eventOf(frame: string): string | undefined {
  return /^event: (.*)$/m.exec(frame)?.[1];
}

export async function subscribe(
  rig: Rig,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return rig.req("/push/subscriptions", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/** Subscribes with credentials of `client` and opens the stream; returns the stream response. */
export async function openStream(
  rig: Rig,
  topics: string[],
  headers: Record<string, string> = {},
  auth: Record<string, string> = { authorization: "Bearer acme" },
  lastEventId?: string,
): Promise<Response> {
  const sub = await subscribe(rig, { topics }, auth);
  const body = (await sub.json()) as { streamToken?: string };
  if (body.streamToken === undefined) throw new Error(`subscribe: ${sub.status} ${JSON.stringify(body)}`);
  return rig.req(
    `/push/stream?st=${encodeURIComponent(body.streamToken)}${lastEventId !== undefined ? `&lastEventId=${lastEventId}` : ""}`,
    { headers },
  );
}

/** An authenticator that reads `Authorization: Bearer <client>[:<principal>]`. */
export const bearerAuth: Authenticator = async (req) => {
  const h = req.headers.get("authorization");
  if (h === null || !h.startsWith("Bearer ")) return { ok: true, value: undefined };
  const [client, principal] = h.slice(7).split(":");
  return {
    ok: true,
    value: { context: ctxOf(client as string, principal ?? "prn_default", ["fulfil:order:view", "fulfil:news:view"]) },
  };
};

export const RULES: readonly Rule[] = [
  mustRule(pushRule("fulfil:order:{id}", { requires: ["fulfil:order:view"] })),
  mustRule(pushRule("fulfil:news", { requires: ["fulfil:news:view"] })),
  mustRule(pushRule("fulfil:user:{principal}")),
];

/** A log holding fixed entries (the replay vector): ids, trimmed and latest as given. */
export class FixtureLog implements Log {
  readonly #entries: Entry[];
  readonly #trimmed: bigint;
  readonly followers = new Set<Follower>();

  constructor(entries: readonly Entry[], trimmed: bigint) {
    this.#entries = [...entries];
    this.#trimmed = trimmed;
  }

  add(e: Entry): void {
    this.#entries.push(e);
    for (const f of this.followers) f.grown();
  }

  async append(): Promise<void> {}
  async readAfter(after: bigint, limit: number): Promise<readonly Entry[]> {
    const from = after > this.#trimmed ? after : this.#trimmed;
    return this.#entries.filter((e) => e.id > from).slice(0, limit);
  }
  async newest(limit: number): Promise<readonly Entry[]> {
    const v = this.#entries.filter((e) => e.id > this.#trimmed);
    return v.slice(Math.max(0, v.length - limit));
  }
  async latest(): Promise<bigint> {
    return this.#entries.reduce((m, e) => (e.id > m ? e.id : m), 0n);
  }
  async trimmed(): Promise<bigint> {
    return this.#trimmed;
  }
  async prune(): Promise<bigint> {
    return 0n;
  }
  follow(f: Follower, signal: AbortSignal): Promise<void> {
    this.followers.add(f);
    return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  }
  async end(): Promise<void> {}
  async ping(): Promise<void> {}
}
