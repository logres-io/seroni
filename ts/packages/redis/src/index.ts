import { createHash } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { err, ok, startupError, type Boot, type Result, type StartupError } from "@seroni/core";
import { redisCommandMetrics, type RedisCommandObserver } from "./observe.ts";

export type RedisValue = string | number | null | readonly RedisValue[];

export type RedisError =
  | { readonly kind: "connection"; readonly message: string }
  | { readonly kind: "timeout"; readonly message: string }
  | { readonly kind: "command"; readonly message: string };

export interface RedisSetOptions {
  readonly pxMs?: number;
  readonly nx?: boolean;
}

export interface RedisClient {
  ping(): Promise<Result<string, RedisError>>;
  get(key: string): Promise<Result<string | null, RedisError>>;
  set(key: string, value: string, opts?: RedisSetOptions): Promise<Result<boolean, RedisError>>;
  del(...keys: readonly string[]): Promise<Result<number, RedisError>>;
  scriptLoad(script: string): Promise<Result<string, RedisError>>;
  evalSha(
    script: string,
    keys: readonly string[],
    args: readonly string[],
  ): Promise<Result<RedisValue, RedisError>>;
  command(...args: readonly string[]): Promise<Result<RedisValue, RedisError>>;
  close(): Promise<void>;
}

export interface RedisClientOptions {
  readonly url: string;
  readonly password?: string;
  readonly timeoutMs?: number;
  /** Most connections open at the same time (`pool.max`, default 16). */
  readonly poolMax?: number;
  /** Told of each command; `RedisConnections.connect` gives one for the command metrics. */
  readonly observer?: RedisCommandObserver;
}

interface ParsedUrl {
  readonly host: string;
  readonly port: number;
  readonly tls: boolean;
  readonly username?: string;
  readonly password?: string;
  readonly db: number;
}

function parseRedisUrl(opts: RedisClientOptions): ParsedUrl {
  const u = new URL(opts.url);
  const useTls = u.protocol === "rediss:";
  const host = (u.hostname || "127.0.0.1").replace(/^\[(.*)\]$/, "$1");
  const port = u.port ? Number(u.port) : 6379;
  let username = u.username ? decodeURIComponent(u.username) : undefined;
  let urlPass = u.password ? decodeURIComponent(u.password) : undefined;
  // redis://secret@host: one word before the "@" is the password.
  if (username !== undefined && urlPass === undefined) {
    urlPass = username;
    username = undefined;
  }
  const password = opts.password !== undefined ? opts.password : urlPass;
  const pathDb = u.pathname.replace(/^\//, "");
  const db = pathDb.length > 0 ? Number(pathDb) : 0;
  return {
    host,
    port,
    tls: useTls,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
    db: Number.isInteger(db) && db >= 0 ? db : 0,
  };
}

function encodeRespCommand(args: readonly string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, "utf8")];
  for (const arg of args) {
    const buf = Buffer.from(arg, "utf8");
    parts.push(Buffer.from(`$${buf.byteLength}\r\n`, "utf8"), buf, Buffer.from("\r\n", "utf8"));
  }
  return Buffer.concat(parts);
}

type ParseFrame =
  | { readonly done: false }
  | {
      readonly done: true;
      readonly consumed: number;
      readonly isError: boolean;
      readonly value: RedisValue;
      readonly errorMessage?: string;
    };

function findCrlf(buf: Buffer, offset: number): number {
  for (let i = offset; i < buf.byteLength - 1; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10) {
      return i;
    }
  }
  return -1;
}

function parseRespValue(buf: Buffer, offset: number): ParseFrame {
  if (offset >= buf.byteLength) return { done: false };
  const prefix = buf[offset];
  const crlf = findCrlf(buf, offset + 1);
  if (crlf < 0) return { done: false };

  const header = buf.toString("utf8", offset + 1, crlf);
  const nextPos = crlf + 2;

  switch (prefix) {
    case 43: // '+' Simple String
      return { done: true, consumed: nextPos - offset, isError: false, value: header };
    case 45: // '-' Error
      return {
        done: true,
        consumed: nextPos - offset,
        isError: true,
        value: null,
        errorMessage: header,
      };
    case 58: // ':' Integer
      return { done: true, consumed: nextPos - offset, isError: false, value: Number(header) };
    case 36: {
      // '$' Bulk String
      const len = Number(header);
      if (len < 0) {
        return { done: true, consumed: nextPos - offset, isError: false, value: null };
      }
      const end = nextPos + len + 2;
      if (buf.byteLength < end) return { done: false };
      const str = buf.toString("utf8", nextPos, nextPos + len);
      return { done: true, consumed: end - offset, isError: false, value: str };
    }
    case 42: {
      // '*' Array
      const count = Number(header);
      if (count < 0) {
        return { done: true, consumed: nextPos - offset, isError: false, value: null };
      }
      const items: RedisValue[] = [];
      let cursor = nextPos;
      let errorMessage: string | undefined;
      for (let i = 0; i < count; i++) {
        const sub = parseRespValue(buf, cursor);
        if (!sub.done) return { done: false };
        // Read on after an error: the rest of the array would be taken for the next reply.
        if (sub.isError) errorMessage ??= sub.errorMessage ?? "Redis error";
        items.push(sub.value);
        cursor += sub.consumed;
      }
      if (errorMessage !== undefined) {
        return { done: true, consumed: cursor - offset, isError: true, value: null, errorMessage };
      }
      return { done: true, consumed: cursor - offset, isError: false, value: items };
    }
    default:
      return {
        done: true,
        consumed: nextPos - offset,
        isError: true,
        value: null,
        errorMessage: `Unexpected RESP prefix byte: ${prefix}`,
      };
  }
}

const CLOSED: RedisError = { kind: "connection", message: "Redis client is closed" };

function connectionError(e: unknown): RedisError {
  return { kind: "connection", message: e instanceof Error ? e.message : String(e) };
}

/** One connection with at most one command under way, as go-redis uses each connection of its pool. */
class RespConnection {
  readonly #sock: net.Socket;
  readonly #timeoutMs: number;
  #recvBuf: Buffer = Buffer.alloc(0);
  #pending: ((res: Result<RedisValue, RedisError>) => void) | undefined;
  /** Called once, when the connection is no longer usable. */
  onEnd: () => void = () => {};

  private constructor(sock: net.Socket, timeoutMs: number) {
    this.#sock = sock;
    this.#timeoutMs = timeoutMs;
    sock.on("data", (data: Buffer | string) => {
      this.#onData(typeof data === "string" ? Buffer.from(data, "utf8") : data);
    });
    sock.on("error", (e: Error) => {
      this.#settle(err(connectionError(e)));
    });
    sock.on("close", () => {
      this.#settle(err({ kind: "connection", message: "Redis connection closed" }));
      this.onEnd();
    });
  }

  /** Connects, then sends AUTH and SELECT, so a caller never sees a connection in the wrong database. */
  static async open(
    target: ParsedUrl,
    timeoutMs: number,
  ): Promise<Result<RespConnection, RedisError>> {
    let sock: net.Socket;
    try {
      sock = await connectSocket(target, timeoutMs);
    } catch (e: unknown) {
      return err(connectionError(e));
    }
    const conn = new RespConnection(sock, timeoutMs);
    const handshake: string[][] = [];
    if (target.password !== undefined && target.password.length > 0) {
      handshake.push(
        target.username !== undefined && target.username.length > 0
          ? ["AUTH", target.username, target.password]
          : ["AUTH", target.password],
      );
    }
    if (target.db > 0) handshake.push(["SELECT", String(target.db)]);
    for (const args of handshake) {
      const res = await conn.exec(args);
      if (!res.ok) {
        conn.destroy();
        return res;
      }
    }
    return ok(conn);
  }

  get usable(): boolean {
    return !this.#sock.destroyed;
  }

  destroy(): void {
    this.#sock.destroy();
  }

  #settle(res: Result<RedisValue, RedisError>): void {
    const pending = this.#pending;
    this.#pending = undefined;
    pending?.(res);
  }

  #onData(chunk: Buffer): void {
    if (this.#pending === undefined) {
      // A reply nobody asked for: the stream can no longer be trusted to be in step.
      this.destroy();
      return;
    }
    this.#recvBuf = this.#recvBuf.byteLength === 0 ? chunk : Buffer.concat([this.#recvBuf, chunk]);
    const frame = parseRespValue(this.#recvBuf, 0);
    if (!frame.done) return;
    const left = this.#recvBuf.byteLength - frame.consumed;
    this.#recvBuf = Buffer.alloc(0);
    if (left > 0) this.destroy();
    this.#settle(
      frame.isError
        ? err({ kind: "command", message: frame.errorMessage ?? "Redis command error" })
        : ok(frame.value),
    );
  }

  exec(args: readonly string[]): Promise<Result<RedisValue, RedisError>> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        // The reply may still come; a connection that waits for one cannot be used again.
        this.destroy();
        this.#settle(
          err({ kind: "timeout", message: `Redis command timed out after ${this.#timeoutMs}ms` }),
        );
      }, this.#timeoutMs);
      this.#pending = (res) => {
        clearTimeout(timer);
        resolve(res);
      };
      if (!this.usable) {
        this.#settle(err({ kind: "connection", message: "Redis connection closed" }));
        return;
      }
      try {
        this.#sock.write(encodeRespCommand(args));
      } catch (e: unknown) {
        this.#settle(err(connectionError(e)));
      }
    });
  }
}

function connectSocket(target: ParsedUrl, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const address = { host: target.host, port: target.port };
    const socket = target.tls ? tls.connect(address) : net.createConnection(address);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Redis connect timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    const onError = (e: Error): void => {
      clearTimeout(timer);
      reject(e);
    };
    socket.setNoDelay(true);
    socket.once("error", onError);
    socket.once(target.tls ? "secureConnect" : "connect", () => {
      clearTimeout(timer);
      socket.off("error", onError);
      resolve(socket);
    });
  });
}

const DEFAULT_POOL_MAX = 16;
/** go-redis waits this much longer than the read timeout for a connection of a full pool. */
const POOL_WAIT_EXTRA_MS = 1000;

type Slot = Result<RespConnection, RedisError>;

interface Waiter {
  readonly resolve: (slot: Slot | "open") => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * A Redis client over `node:net` (RESP2), the same on Bun and Node, with a pool of at most
 * `poolMax` connections. Each command has a connection to itself while it runs, so commands sent
 * at the same time have no order; a command that finds the pool full waits its turn.
 */
export class RespRedisClient implements RedisClient {
  readonly #parsed: ParsedUrl;
  readonly #timeoutMs: number;
  readonly #poolMax: number;
  readonly #observer: RedisCommandObserver | undefined;
  readonly #shaCache = new Map<string, string>();
  readonly #conns = new Set<RespConnection>();
  readonly #idle: RespConnection[] = [];
  readonly #waiters: Waiter[] = [];
  /** Connections being opened; they count towards the limit. */
  #opening = 0;
  #closed = false;

  constructor(opts: RedisClientOptions) {
    this.#parsed = parseRedisUrl(opts);
    this.#timeoutMs = Math.max(1, opts.timeoutMs ?? 2000);
    this.#poolMax = opts.poolMax ?? DEFAULT_POOL_MAX;
    this.#observer = opts.observer;
    if (!Number.isInteger(this.#poolMax) || this.#poolMax < 1) {
      throw new RangeError(`poolMax must be an integer of at least 1, was ${this.#poolMax}`);
    }
  }

  async #acquire(): Promise<Slot> {
    if (this.#closed) return err(CLOSED);
    const idle = this.#popIdle();
    if (idle !== undefined) return ok(idle);
    if (this.#conns.size + this.#opening < this.#poolMax) return this.#open();
    const slot = await new Promise<Slot | "open">((resolve) => {
      const waitMs = this.#timeoutMs + POOL_WAIT_EXTRA_MS;
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => {
          const i = this.#waiters.indexOf(waiter);
          if (i >= 0) this.#waiters.splice(i, 1);
          resolve(
            err({
              kind: "timeout",
              message: `no Redis connection was free within ${waitMs}ms (pool.max ${this.#poolMax})`,
            }),
          );
        }, waitMs),
      };
      this.#waiters.push(waiter);
    });
    if (slot !== "open") return slot;
    this.#opening--; // the place #serveWaiter kept for this caller
    return this.#closed ? err(CLOSED) : this.#open();
  }

  /** The connection used last, leaving out those that have ended and whose "close" is still to come. */
  #popIdle(): RespConnection | undefined {
    for (;;) {
      const conn = this.#idle.pop();
      if (conn === undefined || conn.usable) return conn;
    }
  }

  async #open(): Promise<Slot> {
    this.#opening++;
    const res = await RespConnection.open(this.#parsed, this.#timeoutMs);
    this.#opening--;
    if (!res.ok) {
      this.#serveWaiter();
      return res;
    }
    const conn = res.value;
    if (this.#closed) {
      conn.destroy();
      return err(CLOSED);
    }
    if (!conn.usable) {
      this.#serveWaiter();
      return err({ kind: "connection", message: "Redis connection closed" });
    }
    this.#conns.add(conn);
    conn.onEnd = () => {
      this.#conns.delete(conn);
      const i = this.#idle.indexOf(conn);
      if (i >= 0) this.#idle.splice(i, 1);
      this.#serveWaiter();
    };
    return ok(conn);
  }

  /** Gives the longest waiting caller an idle connection, or a place to open one. */
  #serveWaiter(): void {
    if (this.#closed || this.#waiters.length === 0) return;
    const idle = this.#popIdle();
    if (idle === undefined && this.#conns.size + this.#opening >= this.#poolMax) return;
    const waiter = this.#waiters.shift()!;
    clearTimeout(waiter.timer);
    if (idle !== undefined) {
      waiter.resolve(ok(idle));
      return;
    }
    this.#opening++;
    waiter.resolve("open");
  }

  async command(...args: readonly string[]): Promise<Result<RedisValue, RedisError>> {
    const done = this.#observer?.start(args[0] ?? "");
    const res = await this.#run(args);
    done?.(res.ok ? undefined : res.error);
    return res;
  }

  async #run(args: readonly string[]): Promise<Result<RedisValue, RedisError>> {
    const slot = await this.#acquire();
    if (!slot.ok) return slot;
    const conn = slot.value;
    const res = await conn.exec(args);
    if (conn.usable && !this.#closed) {
      this.#idle.push(conn);
      this.#serveWaiter();
    }
    return res;
  }

  async ping(): Promise<Result<string, RedisError>> {
    const res = await this.command("PING");
    if (!res.ok) return res;
    return ok(typeof res.value === "string" ? res.value : "PONG");
  }

  async get(key: string): Promise<Result<string | null, RedisError>> {
    const res = await this.command("GET", key);
    if (!res.ok) return res;
    if (res.value === null) return ok(null);
    return ok(String(res.value));
  }

  async set(
    key: string,
    value: string,
    opts?: RedisSetOptions,
  ): Promise<Result<boolean, RedisError>> {
    const args: string[] = ["SET", key, value];
    if (opts?.pxMs !== undefined) {
      args.push("PX", String(Math.max(1, Math.trunc(opts.pxMs))));
    }
    if (opts?.nx) {
      args.push("NX");
    }
    const res = await this.command(...args);
    if (!res.ok) return res;
    return ok(res.value === "OK");
  }

  async del(...keys: readonly string[]): Promise<Result<number, RedisError>> {
    if (keys.length === 0) return ok(0);
    const res = await this.command("DEL", ...keys);
    if (!res.ok) return res;
    return ok(typeof res.value === "number" ? res.value : 0);
  }

  async scriptLoad(script: string): Promise<Result<string, RedisError>> {
    const res = await this.command("SCRIPT", "LOAD", script);
    if (!res.ok) return res;
    const sha = String(res.value);
    this.#shaCache.set(script, sha);
    return ok(sha);
  }

  async evalSha(
    script: string,
    keys: readonly string[],
    args: readonly string[],
  ): Promise<Result<RedisValue, RedisError>> {
    let sha = this.#shaCache.get(script);
    if (!sha) {
      sha = createHash("sha1").update(script, "utf8").digest("hex");
      this.#shaCache.set(script, sha);
    }

    const runEvalSha = (digest: string): Promise<Result<RedisValue, RedisError>> =>
      this.command("EVALSHA", digest, String(keys.length), ...keys, ...args);

    const first = await runEvalSha(sha);
    if (first.ok) return first;
    if (first.error.kind === "command" && first.error.message.includes("NOSCRIPT")) {
      const loaded = await this.scriptLoad(script);
      if (!loaded.ok) return loaded;
      return runEvalSha(loaded.value);
    }
    return first;
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve(err(CLOSED));
    }
    this.#idle.length = 0;
    for (const conn of this.#conns) conn.destroy();
  }
}

export function createRedisClient(opts: RedisClientOptions): RedisClient {
  return new RespRedisClient(opts);
}

export interface RedisInstanceConfig {
  readonly name: string;
  readonly options: RedisClientOptions;
}

export class RedisConnections {
  readonly #instances = new Map<string, RedisClient>();
  readonly #defaultName: string;

  constructor(
    entries: readonly { readonly name: string; readonly client: RedisClient }[],
    defaultName?: string,
  ) {
    if (entries.length === 0) {
      throw new Error("RedisConnections requires at least one instance");
    }
    for (const e of entries) {
      this.#instances.set(e.name, e.client);
    }
    this.#defaultName = defaultName ?? entries[0]!.name;
    if (!this.#instances.has(this.#defaultName)) {
      throw new Error(`Default Redis instance '${this.#defaultName}' does not exist`);
    }
  }

  static async connect(
    configs: readonly RedisInstanceConfig[],
    opts?: { readonly defaultName?: string; readonly boot?: Boot },
  ): Promise<Result<RedisConnections, StartupError>> {
    if (configs.length === 0) {
      return err(startupError(["redis: at least one Redis instance must be configured"]));
    }
    const connected: { name: string; client: RedisClient }[] = [];
    const problems: string[] = [];

    for (const cfg of configs) {
      try {
        const client = createRedisClient({
          ...(opts?.boot ? { observer: redisCommandMetrics(opts.boot.metrics, opts.boot.clock, cfg.name) } : {}),
          ...cfg.options,
        });
        const ping = await client.ping();
        if (!ping.ok) {
          await client.close();
          problems.push(`cannot connect to redis instance '${cfg.name}': ${ping.error.message}`);
          continue;
        }
        connected.push({ name: cfg.name, client });
      } catch (e: unknown) {
        problems.push(
          `cannot connect to redis instance '${cfg.name}': ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }

    if (problems.length > 0) {
      for (const c of connected) await c.client.close();
      return err(startupError(problems));
    }

    const conns = new RedisConnections(connected, opts?.defaultName);
    if (opts?.boot) {
      for (const c of connected) {
        opts.boot.health.add(`redis:${c.name}`, "critical", async () => {
          const p = await c.client.ping();
          return p.ok ? { status: "up" } : { status: "down", reason: p.error.kind };
        });
      }
      opts.boot.onShutdown("redis", async () => {
        await conns.close();
      });
    }
    return ok(conns);
  }

  get(name: string): RedisClient | undefined {
    return this.#instances.get(name);
  }

  defaultInstance(): RedisClient {
    return this.#instances.get(this.#defaultName)!;
  }

  async close(): Promise<void> {
    for (const client of this.#instances.values()) {
      await client.close();
    }
  }
}

export * from "./module.ts";
export * from "./observe.ts";
