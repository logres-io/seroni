import { createHash } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { err, ok, startupError, type Boot, type Result, type StartupError } from "@seroni/core";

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

interface PendingRequest {
  readonly resolve: (res: Result<RedisValue, RedisError>) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Pure TypeScript RESP2 Redis TCP client over `node:net` (runs identically on Bun and Node).
 */
export class RespRedisClient implements RedisClient {
  readonly #parsed: ParsedUrl;
  readonly #timeoutMs: number;
  readonly #shaCache = new Map<string, string>();
  #socket: net.Socket | undefined;
  #connecting: Promise<Result<net.Socket, RedisError>> | undefined;
  #recvBuf: Buffer = Buffer.alloc(0);
  #queue: PendingRequest[] = [];
  #closed = false;

  constructor(opts: RedisClientOptions) {
    this.#parsed = parseRedisUrl(opts);
    this.#timeoutMs = Math.max(1, opts.timeoutMs ?? 2000);
  }

  #failAllPending(error: RedisError): void {
    const items = this.#queue;
    this.#queue = [];
    for (const req of items) {
      clearTimeout(req.timer);
      req.resolve(err(error));
    }
  }

  #onData(chunk: Buffer): void {
    this.#recvBuf = this.#recvBuf.byteLength === 0 ? chunk : Buffer.concat([this.#recvBuf, chunk]);
    while (this.#queue.length > 0) {
      const frame = parseRespValue(this.#recvBuf, 0);
      if (!frame.done) break;
      this.#recvBuf = this.#recvBuf.subarray(frame.consumed);
      const pending = this.#queue.shift()!;
      clearTimeout(pending.timer);
      if (frame.isError) {
        pending.resolve(
          err({ kind: "command", message: frame.errorMessage ?? "Redis command error" }),
        );
      } else {
        pending.resolve(ok(frame.value));
      }
    }
  }

  async #ensureConnected(): Promise<Result<net.Socket, RedisError>> {
    if (this.#closed) {
      return err({ kind: "connection", message: "Redis client is closed" });
    }
    if (this.#socket && !this.#socket.destroyed) {
      return ok(this.#socket);
    }
    if (this.#connecting) {
      return this.#connecting;
    }

    this.#connecting = (async (): Promise<Result<net.Socket, RedisError>> => {
      try {
        const sock = await new Promise<net.Socket>((resolve, reject) => {
          const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error(`Redis connect timeout after ${this.#timeoutMs}ms`));
          }, this.#timeoutMs);

          const onConnect = (): void => {
            clearTimeout(timer);
            socket.off("error", onError);
            resolve(socket);
          };
          const onError = (e: Error): void => {
            clearTimeout(timer);
            socket.off("connect", onConnect);
            reject(e);
          };

          const socket = this.#parsed.tls
            ? tls.connect({
                host: this.#parsed.host,
                port: this.#parsed.port,
              })
            : net.createConnection({
                host: this.#parsed.host,
                port: this.#parsed.port,
              });

          socket.setNoDelay(true);
          socket.once(this.#parsed.tls ? "secureConnect" : "connect", onConnect);
          socket.once("error", onError);
        });

        this.#recvBuf = Buffer.alloc(0);

        sock.on("data", (data: Buffer | string) => {
          const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
          this.#onData(buf);
        });
        sock.on("error", (e: Error) => {
          this.#socket = undefined;
          this.#failAllPending({ kind: "connection", message: e.message });
        });
        sock.on("close", () => {
          this.#socket = undefined;
          this.#failAllPending({ kind: "connection", message: "Redis connection closed" });
        });

        // Perform AUTH / SELECT if configured
        if (this.#parsed.password !== undefined && this.#parsed.password.length > 0) {
          const authArgs =
            this.#parsed.username !== undefined && this.#parsed.username.length > 0
              ? ["AUTH", this.#parsed.username, this.#parsed.password]
              : ["AUTH", this.#parsed.password];
          const authRes = await this.#sendOnSocket(sock, authArgs);
          if (!authRes.ok) {
            sock.destroy();
            this.#socket = undefined;
            return authRes;
          }
        }
        if (this.#parsed.db > 0) {
          const selRes = await this.#sendOnSocket(sock, ["SELECT", String(this.#parsed.db)]);
          if (!selRes.ok) {
            sock.destroy();
            this.#socket = undefined;
            return selRes;
          }
        }

        if (this.#closed) {
          sock.destroy();
          return err({ kind: "connection", message: "Redis client is closed" });
        }
        // Only now: a command sent between AUTH and SELECT would run in database 0.
        this.#socket = sock;
        return ok(sock);
      } catch (e: unknown) {
        return err({
          kind: "connection",
          message: e instanceof Error ? e.message : String(e),
        });
      } finally {
        this.#connecting = undefined;
      }
    })();

    return this.#connecting;
  }

  #sendOnSocket(sock: net.Socket, args: readonly string[]): Promise<Result<RedisValue, RedisError>> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.#queue.indexOf(entry);
        if (idx >= 0) this.#queue.splice(idx, 1);
        sock.destroy();
        resolve(err({ kind: "timeout", message: `Redis command timed out after ${this.#timeoutMs}ms` }));
      }, this.#timeoutMs);

      const entry: PendingRequest = { resolve, timer };
      this.#queue.push(entry);

      try {
        sock.write(encodeRespCommand(args));
      } catch (e: unknown) {
        clearTimeout(timer);
        const idx = this.#queue.indexOf(entry);
        if (idx >= 0) this.#queue.splice(idx, 1);
        resolve(
          err({ kind: "connection", message: e instanceof Error ? e.message : String(e) }),
        );
      }
    });
  }

  async command(...args: readonly string[]): Promise<Result<RedisValue, RedisError>> {
    const connRes = await this.#ensureConnected();
    if (!connRes.ok) return connRes;
    return this.#sendOnSocket(connRes.value, args);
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
    const sock = this.#socket;
    this.#socket = undefined;
    if (sock && !sock.destroyed) {
      sock.destroy();
    }
    this.#failAllPending({ kind: "connection", message: "Redis client closed" });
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
        const client = createRedisClient(cfg.options);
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
