import type { Tx } from "@seroni/db";
import { holderIsEmpty, type Entry, type Follower, type Holder, type Log, type OutboxRow } from "./log.ts";

/**
 * The `memory` driver: the log in this process only (local development and tests). There is no
 * outbox and no relay: a push is logged when the transaction that wrote it has committed, which is
 * the same guarantee, within one process. Ids start at 1 and have no gaps.
 */
export class MemoryLog implements Log {
  #entries: Entry[] = [];
  #last = 0n;
  #trimmed = 0n;
  readonly #followers = new Set<Follower>();

  /** Logs one committed push; wakes the followers. */
  appendPush(topic: string, type: string, client: string, data: string, atMs: number): bigint {
    this.#last += 1n;
    this.#entries.push({ id: this.#last, topic, type, client, data, loggedAtMs: atMs, outboxId: 0n });
    this.#wake((f) => f.grown());
    return this.#last;
  }

  async append(rows: readonly OutboxRow[], atMs: number, _tx: Tx): Promise<void> {
    for (const r of rows) {
      this.#last += 1n;
      this.#entries.push({
        id: this.#last,
        topic: r.topic,
        type: r.type,
        client: r.client,
        data: r.data,
        loggedAtMs: atMs,
        outboxId: 0n,
      });
    }
    this.#wake((f) => f.grown());
  }

  async readAfter(after: bigint, limit: number): Promise<readonly Entry[]> {
    const start = after > this.#trimmed ? after : this.#trimmed;
    const out: Entry[] = [];
    for (const e of this.#entries) {
      if (e.id > start) {
        out.push(e);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  async newest(limit: number): Promise<readonly Entry[]> {
    const visible = this.#entries.filter((e) => e.id > this.#trimmed);
    return visible.slice(Math.max(0, visible.length - limit));
  }

  async latest(): Promise<bigint> {
    return this.#last;
  }

  async trimmed(): Promise<bigint> {
    return this.#trimmed;
  }

  async prune(beforeMs: number): Promise<bigint> {
    const newest = this.#entries[this.#entries.length - 1];
    if (newest === undefined) return 0n;
    let removed = 0n;
    const kept: Entry[] = [];
    for (const e of this.#entries) {
      if (e.loggedAtMs < beforeMs && e.id !== newest.id) {
        removed += 1n;
        if (e.id > this.#trimmed) this.#trimmed = e.id;
      } else {
        kept.push(e);
      }
    }
    this.#entries = kept;
    return removed;
  }

  follow(f: Follower, signal: AbortSignal): Promise<void> {
    this.#followers.add(f);
    f.grown();
    return new Promise<void>((resolve) => {
      const done = (): void => {
        this.#followers.delete(f);
        resolve();
      };
      if (signal.aborted) done();
      else signal.addEventListener("abort", done, { once: true });
    });
  }

  async end(h: Holder): Promise<void> {
    if (holderIsEmpty(h)) return;
    this.#wake((f) => f.end(h));
  }

  async ping(): Promise<void> {}

  #wake(fn: (f: Follower) => void): void {
    for (const f of this.#followers) fn(f);
  }
}
