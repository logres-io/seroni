/** The log driver contract (push contract section 4). */

import type { Tx } from "@seroni/db";

/** One push in the log. */
export interface Entry {
  /** The log id, the SSE event id: positive and increasing (`postgres` contiguous, `redis` not). */
  readonly id: bigint;
  readonly topic: string;
  readonly type: string;
  /** The client the push was written for; "" is the platform client (NULL in the tables). */
  readonly client: string;
  /** Compact JSON text of the push's object. */
  readonly data: string;
  /** Epoch milliseconds the relay logged it. */
  readonly loggedAtMs: number;
  /** The outbox row it came from, for a driver that can log one row twice (`redis`); 0n otherwise. */
  readonly outboxId: bigint;
}

/** One row of `fw_push_outbox` as the relay takes it. */
export interface OutboxRow {
  readonly id: bigint;
  readonly topic: string;
  readonly type: string;
  /** "" for the platform client (NULL). */
  readonly client: string;
  readonly data: string;
  readonly createdAtMs: number;
}

/** Names the streams to end: those whose principal, device or login family equals a non-empty field. */
export interface Holder {
  readonly principal?: string;
  readonly device?: string;
  readonly session?: string;
}

export function holderIsEmpty(h: Holder): boolean {
  return !h.principal && !h.device && !h.session;
}

/** What `Log.follow` calls. */
export interface Follower {
  /** The log may have grown: the hub reads after its last id. */
  grown(): void;
  /** Some instance asked to end the streams of a holder. */
  end(holder: Holder): void;
}

/**
 * The log driver: where the relay appends pushes and every instance's hub reads them. The hub, the
 * relay and the HTTP layer only use this interface. Failures are thrown (a log is infrastructure,
 * the hub retries); expected outcomes are not errors.
 */
export interface Log {
  /**
   * Logs `rows` (the relay's batch, in outbox id order) with ids above every id logged before,
   * stamped `atMs`. `tx` is the relay's transaction, which deletes the rows from `fw_push_outbox`
   * after `append` and then commits: a driver inside the database appends in it (one transaction, so
   * a failure appends nothing); a driver outside it appends at once, so a crash before the commit
   * appends the rows again (it must keep `Entry.outboxId` for the hub).
   */
  append(rows: readonly OutboxRow[], atMs: number, tx: Tx): Promise<void>;
  /** At most `limit` entries with an id above `after`, in id order. */
  readAfter(after: bigint, limit: number): Promise<readonly Entry[]>;
  /** The newest `limit` entries (fewer when it holds fewer), in id order. */
  newest(limit: number): Promise<readonly Entry[]>;
  /** The highest id logged (0n when nothing was); never falls. */
  latest(): Promise<bigint>;
  /**
   * The highest id the log no longer keeps, or may no longer keep (0n when nothing was removed): a
   * reader after an id below it may have missed pushes and gets a reset.
   */
  trimmed(): Promise<bigint>;
  /** Removes the entries logged before `beforeMs`, always keeping the newest; returns how many. */
  prune(beforeMs: number): Promise<bigint>;
  /**
   * Resolves when `signal` aborts, calling `f.grown()` whenever the log may have grown (once right
   * after it starts) and `f.end` for every `end` of any instance. A driver that cannot be woken
   * returns at once: the hub polls.
   */
  follow(f: Follower, signal: AbortSignal): Promise<void>;
  /** Asks every instance (this one included) to end the streams of a holder. */
  end(h: Holder): Promise<void>;
  /** Throws when the log cannot be reached (health `push:log`). */
  ping(): Promise<void>;
}
