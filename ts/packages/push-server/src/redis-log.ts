import type { RedisClient, RedisValue } from "@seroni/redis";
import type { Tx } from "@seroni/db";
import { END_TOPIC, END_TYPE } from "./hub.ts";
import { holderIsEmpty, type Entry, type Follower, type Holder, type Log, type OutboxRow } from "./log.ts";

const SEQ_BITS = 20n;
const SEQ_MASK = (1n << SEQ_BITS) - 1n;
const PRUNE_BATCH = 1000;

export class RedisLogError extends Error {
  constructor(what: string, cause: string) {
    super(`push: ${what}: ${cause}`);
    this.name = "RedisLogError";
  }
}

/** Redis entry id `ms-seq` as the log id `ms * 2^20 + seq`; it exceeds 2^53, so it is a bigint. */
export function idToLog(id: string): bigint {
  const m = /^(\d+)-(\d+)$/.exec(id);
  if (m === null) throw new RedisLogError("read the log", `the Redis entry id '${id}' is not ms-seq`);
  const seq = BigInt(m[2] as string);
  if (seq > SEQ_MASK) {
    throw new RedisLogError("read the log", `the Redis entry id '${id}' has a sequence a log id cannot hold`);
  }
  return (BigInt(m[1] as string) << SEQ_BITS) | seq;
}

export function logToId(n: bigint): string {
  return `${n >> SEQ_BITS}-${n & SEQ_MASK}`;
}

function asArray(v: RedisValue): readonly RedisValue[] {
  return Array.isArray(v) ? (v as readonly RedisValue[]) : [];
}

/** `[id, [k, v, k, v]]` pairs of XRANGE as entries. */
function entriesOf(v: RedisValue): Entry[] {
  const out: Entry[] = [];
  for (const item of asArray(v)) {
    const pair = asArray(item);
    const id = String(pair[0]);
    const kv = asArray(pair[1] ?? []);
    const f = new Map<string, string>();
    for (let i = 0; i + 1 < kv.length; i += 2) f.set(String(kv[i]), String(kv[i + 1]));
    const micros = Number(f.get("logged_at") ?? "0");
    out.push({
      id: idToLog(id),
      topic: f.get("topic") ?? "",
      type: f.get("type") ?? "",
      client: f.get("client") ?? "",
      data: f.get("data") ?? "",
      loggedAtMs: Math.floor(micros / 1000),
      outboxId: BigInt(f.get("outbox") ?? "0"),
    });
  }
  return out;
}

/**
 * The A2 log driver (push contract amendment 18): one Redis stream, `<prefix>fw:push`, whose entry ids
 * are the log ids. The relay appends with XADD and then deletes the rows from the outbox, so a crash
 * between the two logs a row again: the hub drops the second by its outbox id.
 *
 * `follow` returns at once: the hub polls every `push.relay.interval`. There is no blocking read,
 * because a blocked XREAD would hold one of the instance's `pool.max` connections all the time.
 *
 * The client's connections run side by side, so commands sent together have no order. Here each one
 * waits for the answer of the one before: entries are in the order of the rows, and `prune` deletes
 * only ids it has read.
 * `end` is a control entry in the stream (the hubs of every instance read it) and a PUBLISH on
 * `<prefix>fw:push:end` for hosts that subscribe.
 */
export class RedisLog implements Log {
  readonly #redis: RedisClient;
  readonly #stream: string;
  readonly #channel: string;

  readonly #now: () => number;

  constructor(redis: RedisClient, prefix: string, now: () => number) {
    this.#now = now;
    this.#redis = redis;
    this.#stream = `${prefix}fw:push`;
    this.#channel = `${prefix}fw:push:end`;
  }

  async #cmd(what: string, ...args: string[]): Promise<RedisValue> {
    const res = await this.#redis.command(...args);
    if (!res.ok) throw new RedisLogError(what, res.error.message);
    return res.value;
  }

  async #xadd(what: string, atMs: number, e: Pick<OutboxRow, "topic" | "type" | "client" | "data"> & { id: bigint }): Promise<void> {
    const id = await this.#cmd(
      what, "XADD", this.#stream, "*",
      "topic", e.topic, "type", e.type, "client", e.client, "data", e.data,
      "outbox", String(e.id), "logged_at", String(atMs * 1000),
    );
    idToLog(String(id));
  }

  async append(rows: readonly OutboxRow[], atMs: number, _tx: Tx): Promise<void> {
    for (const r of rows) await this.#xadd("append to the log", atMs, r);
  }

  async readAfter(after: bigint, limit: number): Promise<readonly Entry[]> {
    const start = after > 0n ? `(${logToId(after)}` : "-";
    return entriesOf(await this.#cmd("read the log", "XRANGE", this.#stream, start, "+", "COUNT", String(limit)));
  }

  async newest(limit: number): Promise<readonly Entry[]> {
    const got = entriesOf(await this.#cmd("read the log", "XREVRANGE", this.#stream, "+", "-", "COUNT", String(limit)));
    return got.reverse();
  }

  async #info(field: string): Promise<bigint> {
    const res = await this.#redis.command("XINFO", "STREAM", this.#stream);
    if (!res.ok) {
      if (res.error.message.includes("no such key")) return 0n;
      throw new RedisLogError("read the log's state", res.error.message);
    }
    const kv = asArray(res.value);
    for (let i = 0; i + 1 < kv.length; i += 2) {
      if (kv[i] === field) return idToLog(String(kv[i + 1]));
    }
    return 0n;
  }

  latest(): Promise<bigint> {
    return this.#info("last-generated-id");
  }

  trimmed(): Promise<bigint> {
    return this.#info("max-deleted-entry-id");
  }

  /** XDEL (XTRIM does not move max-deleted-entry-id) of the entries below the server millisecond of `beforeMs`, never the newest. */
  async prune(beforeMs: number): Promise<bigint> {
    const newest = entriesOf(await this.#cmd("prune the log", "XREVRANGE", this.#stream, "+", "-", "COUNT", "1"))[0];
    if (newest === undefined) return 0n;
    const edge = BigInt(Math.max(beforeMs, 0)) << SEQ_BITS;
    const upto = edge < newest.id ? edge : newest.id;
    if (upto === 0n) return 0n;
    let deleted = 0n;
    for (;;) {
      const raw = asArray(
        await this.#cmd("prune the log", "XRANGE", this.#stream, "-", `(${logToId(upto)}`, "COUNT", String(PRUNE_BATCH)),
      );
      if (raw.length === 0) return deleted;
      const ids = raw.map((r) => String(asArray(r)[0]));
      deleted += BigInt(Number(await this.#cmd("prune the log", "XDEL", this.#stream, ...ids)));
      if (raw.length < PRUNE_BATCH) return deleted;
    }
  }

  follow(f: Follower, signal: AbortSignal): Promise<void> {
    if (!signal.aborted) f.grown();
    return Promise.resolve();
  }

  async end(h: Holder): Promise<void> {
    if (holderIsEmpty(h)) return;
    const text = JSON.stringify(h);
    await this.#xadd("notify the end of streams", this.#now(), { topic: END_TOPIC, type: END_TYPE, client: "", data: text, id: 0n });
    await this.#cmd("notify the end of streams", "PUBLISH", this.#channel, text);
  }

  async ping(): Promise<void> {
    const res = await this.#redis.ping();
    if (!res.ok) throw new RedisLogError("ping", res.error.message);
  }
}
