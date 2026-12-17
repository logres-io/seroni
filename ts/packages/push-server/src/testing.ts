import type { TimerHandle, Timers } from "./timers.ts";

interface Pending {
  readonly at: number;
  readonly fn: () => void;
  cancelled: boolean;
}

/**
 * Timers driven by hand, for tests: `advance(ms)` runs the timers that fall due, in order, and
 * nothing waits on the real clock. Pair it with a `FakeClock` advanced by the same amount.
 */
export class ManualTimers implements Timers {
  #now = 0;
  #pending: Pending[] = [];

  after(ms: number, fn: () => void): TimerHandle {
    const p: Pending = { at: this.#now + Math.max(0, ms), fn, cancelled: false };
    this.#pending.push(p);
    return {
      cancel: () => {
        p.cancelled = true;
      },
    };
  }

  /** Timers not yet run or cancelled. */
  get pending(): number {
    return this.#pending.filter((p) => !p.cancelled).length;
  }

  /** The delays (ms from now) of the pending timers, soonest first. */
  delays(): number[] {
    return this.#pending
      .filter((p) => !p.cancelled)
      .map((p) => p.at - this.#now)
      .sort((a, b) => a - b);
  }

  advance(ms: number): void {
    const until = this.#now + ms;
    for (;;) {
      const due = this.#pending
        .filter((p) => !p.cancelled && p.at <= until)
        .sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      this.#now = due.at;
      due.cancelled = true;
      due.fn();
    }
    this.#now = until;
    this.#pending = this.#pending.filter((p) => !p.cancelled);
  }
}
