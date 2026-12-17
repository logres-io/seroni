import {
  err,
  ok,
  type CounterFamily,
  type GaugeFamily,
  type Logger,
  type Metrics,
  type Result,
  type TimerFamily,
} from "@seroni/core";
import { applicationsOf } from "./grant.ts";
import { holderIsEmpty, type Entry, type Holder, type Log } from "./log.ts";
import { Waker, type TimerHandle, type Timers } from "./timers.ts";
import { pushEventBytes } from "./wire.ts";

/** Why a stream ended (the `reason` label of `fw_push_streams_ended_total`). */
export const EndReason = {
  CLIENT: "client",
  SLOW: "slow",
  EXPIRED: "expired",
  REVOKED: "revoked",
  DRAIN: "drain",
} as const;
export type EndReason = (typeof EndReason)[keyof typeof EndReason];

/** How many entries one read of the log asks for. */
export const PAGE_SIZE = 1000;

/**
 * Streams are ended through the log: a control entry (`fw:end`, type `fw.end`, the holder as data) is
 * logged by the relay like a push, so every instance's hub hears it in order without a LISTEN
 * connection. The type is in the reserved `fw.` range: no application can publish it, and no stream
 * is ever sent one.
 */
export const END_TOPIC = "fw:end";
export const END_TYPE = "fw.end";

export function isControl(e: Pick<Entry, "topic" | "type">): boolean {
  return e.topic === END_TOPIC && e.type === END_TYPE;
}

/** What a stream listens to and who holds it: a stream token's claims. */
export interface Subscription {
  readonly topics: readonly string[];
  /** The stream's client; the platform client's value for platform-wide. */
  readonly client: string;
  readonly principal: string;
  readonly device: string;
  readonly session: string;
}

/** A push as the hub holds it: the entry and its SSE event, encoded once and shared, read-only. */
export interface Frame {
  readonly entry: Entry;
  readonly wire: Uint8Array;
}

export function frameOf(entry: Entry): Frame {
  return { entry, wire: pushEventBytes(entry) };
}

/** One open stream on this instance. */
export class Stream {
  readonly topics: ReadonlySet<string>;
  apps: readonly string[] = [];
  ended = false;
  reason: EndReason | undefined;
  /** Called once when the stream ends, whatever the reason. */
  onEnd: (() => void) | undefined;
  readonly wake = new Waker();
  #queue: Frame[] = [];
  #head = 0;

  readonly sub: Subscription;
  readonly platform: boolean;

  constructor(sub: Subscription, platform: boolean) {
    this.sub = sub;
    this.platform = platform;
    this.topics = new Set(sub.topics);
  }

  get queued(): number {
    return this.#queue.length - this.#head;
  }

  /** Queues `f` unless `limit` pushes are already waiting; false means the stream is too slow. */
  offer(f: Frame, limit: number): boolean {
    if (this.queued >= limit) return false;
    this.#queue.push(f);
    this.wake.notify();
    return true;
  }

  /** The oldest waiting push; an emptied queue is let go, so a stream keeps no memory of a backlog. */
  next(): Frame | undefined {
    if (this.#head >= this.#queue.length) return undefined;
    const f = this.#queue[this.#head];
    this.#head++;
    if (this.#head === this.#queue.length) {
      this.#queue = [];
      this.#head = 0;
    } else if (this.#head > 1024) {
      this.#queue = this.#queue.slice(this.#head);
      this.#head = 0;
    }
    return f;
  }

  /** The client rule of push contract section 5, made for every push on every stream. */
  accepts(e: Entry): boolean {
    return e.client === "" || this.platform || e.client === this.sub.client;
  }

  wants(e: Entry): boolean {
    return !isControl(e) && this.topics.has(e.topic) && this.accepts(e);
  }
}

export interface HubMetrics {
  readonly published: CounterFamily;
  readonly relayLag: TimerFamily;
  readonly logId: GaugeFamily;
  readonly open: GaugeFamily;
  readonly delivered: CounterFamily;
  readonly ended: CounterFamily;
  readonly resets: CounterFamily;
  readonly replaySource: CounterFamily;
}

/** The metrics of push contract section 11. */
export function createHubMetrics(m: Metrics): HubMetrics {
  return {
    published: m.counter("fw_push_published_total", "Pushes logged by the relay (each committed push once)."),
    relayLag: m.timer("fw_push_relay_lag_seconds", "Age of the oldest outbox row a relay run moved.", []),
    logId: m.gauge("fw_push_log_id", "Highest push log id this instance has followed."),
    open: m.gauge("fw_push_streams_open", "Push streams open on this instance."),
    delivered: m.counter("fw_push_delivered_total", "Pushes written to streams (live and replayed)."),
    ended: m.counter("fw_push_streams_ended_total", "Push streams ended, by reason.", "reason"),
    resets: m.counter("fw_push_resets_total", "Reset events sent, by reason.", "reason"),
    replaySource: m.counter("fw_push_replay_source_total", "Replays served, by source (memory or log).", "source"),
  };
}

export interface HubConfig {
  readonly buffer: number;
  readonly recent: number;
  readonly maxStreams: number;
  readonly maxPerPrincipal: number;
  readonly pollMs: number;
  /** Count streams per application (multi-application hosts). */
  readonly perApp: boolean;
}

/** An application's stream limit, resolved before the hub is asked. */
export interface AppCap {
  readonly app: string;
  readonly max: number;
}

/** What a stream starts from. */
export interface Opening {
  /** The highest id dispatched when it was registered; pushes after it come live. */
  readonly latest: bigint;
  /** The memory holds everything after the client's `Last-Event-ID`. */
  readonly memory: boolean;
  readonly replay: readonly Frame[];
}

export type OpenError =
  | { readonly kind: "draining" }
  | { readonly kind: "limit"; readonly app?: string };

/** Remembers the most recent outbox ids dispatched (bounded), for drivers that can log a row twice. */
export class OutboxSeen {
  readonly #set = new Set<bigint>();
  readonly #order: bigint[] = [];
  #next = 0;

  readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  /** False when `id` was seen before. */
  add(id: bigint): boolean {
    if (this.#set.has(id)) return false;
    if (this.#order.length < this.capacity) {
      this.#order.push(id);
    } else {
      this.#set.delete(this.#order[this.#next] as bigint);
      this.#order[this.#next] = id;
      this.#next = (this.#next + 1) % this.capacity;
    }
    this.#set.add(id);
    return true;
  }
}

interface PageRead {
  readonly page: readonly Entry[];
  readonly trimmed: bigint;
}

/** The outcome of replaying from the log. */
export type ReplayOutcome = "done" | "reset" | "ended" | "closed";

/**
 * This instance's view of the log (push contract section 8): it follows the log, keeps the most
 * recent pushes in memory and fans each push out to the streams of its topic. Everything that
 * changes its state runs without an await in between, so no lock is needed.
 */
export class Hub {
  readonly #log: Log;
  readonly #logger: Logger;
  readonly #timers: Timers;
  readonly #m: HubMetrics;
  readonly #cfg: HubConfig;

  #last = 0n;
  #from = 0n;
  #ring: Frame[] = [];
  #ringHead = 0;
  readonly #seen: OutboxSeen;
  readonly #byTopic = new Map<string, Set<Stream>>();
  readonly #byPrincipal = new Map<string, Set<Stream>>();
  readonly #byApp = new Map<string, number>();
  readonly #all = new Set<Stream>();
  #draining = false;
  readonly #endListeners = new Set<(s: Stream, reason: EndReason) => void>();
  readonly #wake = new Waker();
  #stop: AbortController | undefined;
  #loop: Promise<void> | undefined;
  readonly #pages = new Map<bigint, Promise<PageRead>>();
  #catchingUp: Promise<void> | undefined;
  #catchUpAgain = false;

  constructor(log: Log, logger: Logger, timers: Timers, m: HubMetrics, cfg: HubConfig) {
    this.#log = log;
    this.#logger = logger;
    this.#timers = timers;
    this.#m = m;
    this.#cfg = cfg;
    this.#seen = new OutboxSeen(Math.max(cfg.recent, 10_000));
  }

  /**
   * Reads where the log stands before the hub serves (push contract section 8): the last id, and the
   * newest `push.recent` pushes into memory, in one read, so the clients of an instance that was
   * just started resume from memory too. The memory then holds every push after `from`: the push
   * before the oldest one read, or, when the log holds no more than `push.recent`, the highest id
   * the log has removed (read after the pushes, so a push pruned meanwhile is not counted as held).
   */
  async warm(): Promise<void> {
    const latest = await this.#log.latest();
    let entries: readonly Entry[] = [];
    let trimmed = latest;
    if (this.#cfg.recent > 0) {
      entries = await this.#log.newest(this.#cfg.recent + 1);
      if (entries.length <= this.#cfg.recent) trimmed = await this.#log.trimmed();
    }
    this.#last = latest;
    this.#from = latest;
    if (entries.length > 0) {
      let rest = entries;
      if (entries.length > this.#cfg.recent) {
        this.#from = (entries[0] as Entry).id;
        rest = entries.slice(1);
      } else {
        this.#from = trimmed;
      }
      for (const e of rest) {
        if (e.id <= this.#from) continue;
        if (e.id > this.#last) this.#last = e.id;
        if (e.outboxId !== 0n && !this.#seen.add(e.outboxId)) continue;
        if (!isControl(e)) this.#ring.push(frameOf(e));
      }
    }
    this.#m.logId.set(Number(this.#last));
  }

  /** Starts following the log; `stop` ends it. */
  start(): void {
    if (this.#loop !== undefined) return;
    const stop = new AbortController();
    this.#stop = stop;
    this.#loop = this.#run(stop.signal);
  }

  async stop(): Promise<void> {
    this.#stop?.abort();
    this.#wake.notify();
    await this.#loop;
    this.#loop = undefined;
  }

  /** Wakes the hub to read the log. */
  poke(): void {
    this.#wake.notify();
  }

  get draining(): boolean {
    return this.#draining;
  }

  get openCount(): number {
    return this.#all.size;
  }

  get lastId(): bigint {
    return this.#last;
  }

  #admit(principal: string, caps: readonly AppCap[]): OpenError | undefined {
    if (this.#all.size >= this.#cfg.maxStreams) return { kind: "limit" };
    if (principal !== "" && (this.#byPrincipal.get(principal)?.size ?? 0) >= this.#cfg.maxPerPrincipal) {
      return { kind: "limit" };
    }
    for (const c of caps) {
      if ((this.#byApp.get(c.app) ?? 0) >= c.max) return { kind: "limit", app: c.app };
    }
    return undefined;
  }

  /** Whether a subscribe of `principal`, spanning the applications of `caps`, is within the limits now. */
  admit(principal: string, caps: readonly AppCap[]): OpenError | undefined {
    return this.#draining ? { kind: "draining" } : this.#admit(principal, caps);
  }

  /**
   * Registers a stream. With `last` the replay from memory is taken in the same step, so nothing is
   * evicted between deciding and reading.
   */
  open(
    sub: Subscription,
    platform: boolean,
    last: bigint | undefined,
    caps: readonly AppCap[] = [],
  ): Result<{ readonly stream: Stream; readonly opening: Opening }, OpenError> {
    if (this.#draining) return err({ kind: "draining" });
    const denied = this.#admit(sub.principal, caps);
    if (denied !== undefined) return err(denied);
    const s = new Stream(sub, platform);
    for (const t of s.topics) addTo(this.#byTopic, t, s);
    if (sub.principal !== "") addTo(this.#byPrincipal, sub.principal, s);
    if (this.#cfg.perApp) {
      s.apps = applicationsOf(sub.topics);
      for (const a of s.apps) this.#byApp.set(a, (this.#byApp.get(a) ?? 0) + 1);
    }
    this.#all.add(s);
    this.#m.open.set(this.#all.size);
    let memory = false;
    const replay: Frame[] = [];
    if (last !== undefined && last >= this.#from && last <= this.#last) {
      memory = true;
      const n = this.#ring.length;
      for (let i = 0; i < n; i++) {
        const f = this.#ring[(this.#ringHead + i) % n] as Frame;
        if (f.entry.id > last && s.wants(f.entry)) replay.push(f);
      }
    }
    return ok({ stream: s, opening: { latest: this.#last, memory, replay } });
  }

  /** Calls `fn` whenever a stream ends (any reason); returns the function that stops it. */
  onEnd(fn: (s: Stream, reason: EndReason) => void): () => void {
    this.#endListeners.add(fn);
    return () => this.#endListeners.delete(fn);
  }

  /** Ends a stream for `reason`; a stream already ended keeps its first reason. */
  close(s: Stream, reason: EndReason): void {
    this.#end(s, reason);
  }

  #end(s: Stream, reason: EndReason): void {
    if (s.ended) return;
    s.ended = true;
    s.reason = reason;
    for (const t of s.topics) removeFrom(this.#byTopic, t, s);
    if (s.sub.principal !== "") removeFrom(this.#byPrincipal, s.sub.principal, s);
    for (const a of s.apps) {
      const n = (this.#byApp.get(a) ?? 0) - 1;
      if (n <= 0) this.#byApp.delete(a);
      else this.#byApp.set(a, n);
    }
    this.#all.delete(s);
    this.#m.open.set(this.#all.size);
    this.#m.ended.labels(reason).inc();
    s.wake.notify();
    s.onEnd?.();
    for (const fn of this.#endListeners) fn(s, reason);
  }

  /** Ends the streams of a holder (revocation, section 7). */
  endHolder(h: Holder): void {
    if (holderIsEmpty(h)) return;
    for (const s of [...this.#all]) {
      const sub = s.sub;
      if (
        (h.principal && h.principal === sub.principal) ||
        (h.device && h.device === sub.device) ||
        (h.session && h.session === sub.session)
      ) {
        this.#end(s, EndReason.REVOKED);
      }
    }
  }

  /**
   * Ends every open stream at once with the reason `drain`, and opens no stream after it (push
   * contract section 8). Each stream's loop sees it ended and returns, so the server's drain does not
   * wait for a write or a heartbeat.
   */
  drain(): void {
    this.#draining = true;
    for (const s of [...this.#all]) this.#end(s, EndReason.DRAIN);
  }

  /** Hands a page of the log to the streams of each push's topic, in id order. */
  dispatch(page: readonly Frame[]): void {
    for (const f of page) {
      const e = f.entry;
      if (e.id <= this.#last) continue;
      this.#last = e.id;
      if (e.outboxId !== 0n && !this.#seen.add(e.outboxId)) continue; // logged twice: delivered once
      if (isControl(e)) {
        this.#control(e);
        continue;
      }
      this.#remember(f);
      const streams = this.#byTopic.get(e.topic);
      if (streams === undefined) continue;
      for (const s of [...streams]) {
        if (!s.accepts(e)) continue;
        if (!s.offer(f, this.#cfg.buffer)) this.#end(s, EndReason.SLOW);
      }
    }
    this.#m.logId.set(Number(this.#last));
  }

  #control(e: Entry): void {
    try {
      const h = JSON.parse(e.data) as Holder;
      this.endHolder({ principal: h.principal ?? "", device: h.device ?? "", session: h.session ?? "" });
    } catch {
      this.#logger.warn("push: a control entry in the log could not be read", { module: "push", id: String(e.id) });
    }
  }

  #remember(f: Frame): void {
    if (this.#cfg.recent === 0) {
      this.#from = f.entry.id;
    } else if (this.#ring.length < this.#cfg.recent) {
      this.#ring.push(f);
    } else {
      this.#from = (this.#ring[this.#ringHead] as Frame).entry.id;
      this.#ring[this.#ringHead] = f;
      this.#ringHead = (this.#ringHead + 1) % this.#ring.length;
    }
  }

  /**
   * Reads the log after the last id dispatched until it has everything. Two callers at once share
   * one pass: the second asks for another pass after the first, so nothing logged meanwhile waits.
   */
  catchUp(): Promise<void> {
    if (this.#catchingUp !== undefined) {
      this.#catchUpAgain = true;
      return this.#catchingUp;
    }
    const run = (async (): Promise<void> => {
      try {
        do {
          this.#catchUpAgain = false;
          while (!this.#draining) {
            const page = await this.#log.readAfter(this.#last, PAGE_SIZE);
            this.dispatch(page.map(frameOf));
            if (page.length < PAGE_SIZE) break;
          }
        } while (this.#catchUpAgain && !this.#draining);
      } finally {
        this.#catchingUp = undefined;
      }
    })();
    this.#catchingUp = run;
    return run;
  }

  /** Follows the log until stopped: woken by the driver, and every poll interval otherwise. */
  async #run(signal: AbortSignal): Promise<void> {
    const follow = this.#follow(signal);
    while (!signal.aborted) {
      try {
        await this.catchUp();
      } catch (e: unknown) {
        if (!signal.aborted) {
          this.#logger.warn("push: reading the log failed; will retry", { module: "push", error: errName(e) });
        }
      }
      if (signal.aborted) break;
      await this.#sleepOrWake(this.#cfg.pollMs, signal);
    }
    await follow;
  }

  #sleepOrWake(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      let timer: TimerHandle | undefined;
      const done = (): void => {
        timer?.cancel();
        signal.removeEventListener("abort", done);
        resolve();
      };
      timer = this.#timers.after(ms, done);
      signal.addEventListener("abort", done, { once: true });
      void this.#wake.wait().then(done);
    });
  }

  /** Keeps the driver's follower running, with a growing pause after a failure. */
  async #follow(signal: AbortSignal): Promise<void> {
    let pause = 1000;
    while (!signal.aborted) {
      try {
        await this.#log.follow({ grown: () => this.poke(), end: (h) => this.endHolder(h) }, signal);
        return; // a driver that cannot be woken returns at once: the hub polls
      } catch (e: unknown) {
        if (signal.aborted) return;
        this.#logger.warn("push: following the log failed; polling until it is back", {
          module: "push",
          error: errName(e),
          retry_in_ms: pause,
        });
      }
      await new Promise<void>((resolve) => {
        const done = (): void => {
          t.cancel();
          signal.removeEventListener("abort", done);
          resolve();
        };
        const t = this.#timers.after(pause, done);
        signal.addEventListener("abort", done, { once: true });
      });
      pause = Math.min(30_000, pause * 2);
    }
  }

  /**
   * One read of the log for replays, shared by every replay that reads after the same id while it is
   * under way: streams resuming together from the same `Last-Event-ID` read each page once.
   */
  #readPage(after: bigint): Promise<PageRead> {
    const running = this.#pages.get(after);
    if (running !== undefined) return running;
    const p = (async (): Promise<PageRead> => {
      try {
        const page = await this.#log.readAfter(after, PAGE_SIZE);
        const trimmed = await this.#log.trimmed();
        return { page, trimmed };
      } finally {
        this.#pages.delete(after);
      }
    })();
    this.#pages.set(after, p);
    return p;
  }

  /**
   * Writes the stream's pushes after `after`, up to `upto`, from the log, one page at a time: it holds
   * one page (at most {@link PAGE_SIZE} entries) and a bounded set of recent outbox ids, whatever the
   * length of the replay. `"reset"` means the log no longer keeps everything after the cursor: the
   * caller sends a reset. The check follows each read, so a row pruned before the read is never
   * silently skipped. `emit` returns false once the client has gone.
   */
  async replayLog(
    s: Stream,
    after: bigint,
    upto: bigint,
    emit: (e: Entry) => Promise<boolean>,
  ): Promise<ReplayOutcome> {
    let cursor = after;
    // an outbox row logged twice is logged again by the next relay run, within one relay batch
    // (at most 5000) of the first: remembering the last 10 000 outbox ids is enough
    const seen = new OutboxSeen(10_000);
    while (cursor < upto) {
      if (s.ended) return "ended";
      const { page, trimmed } = await this.#readPage(cursor);
      if (cursor < trimmed) return "reset";
      for (const e of page) {
        if (e.id > upto) return "done";
        cursor = e.id;
        if (e.outboxId !== 0n && !seen.add(e.outboxId)) continue;
        if (s.wants(e) && !(await emit(e))) return "closed";
      }
      if (page.length < PAGE_SIZE) break;
    }
    return "done";
  }
}

function addTo(m: Map<string, Set<Stream>>, key: string, s: Stream): void {
  let set = m.get(key);
  if (set === undefined) {
    set = new Set();
    m.set(key, set);
  }
  set.add(s);
}

function removeFrom(m: Map<string, Set<Stream>>, key: string, s: Stream): void {
  const set = m.get(key);
  if (set === undefined) return;
  set.delete(s);
  if (set.size === 0) m.delete(key);
}

function errName(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
