/**
 * The timers a stream and the hub wait on (heartbeats, stream expiry, the hub's poll). They are a
 * port so a test drives them with `ManualTimers` and a `FakeClock` instead of waiting.
 */
export interface Timers {
  /** Calls `fn` once after `ms`. */
  after(ms: number, fn: () => void): TimerHandle;
}

export interface TimerHandle {
  cancel(): void;
}

/** Real timers; they do not keep the process alive. */
export const realTimers: Timers = {
  after(ms, fn) {
    const t = setTimeout(fn, Math.max(0, ms));
    if (typeof t === "object" && "unref" in t) t.unref();
    return { cancel: () => clearTimeout(t) };
  },
};

/** One waiter at a time: `notify` before `wait` is not lost. */
export class Waker {
  #pending = false;
  #resolve: (() => void) | undefined;

  notify(): void {
    const r = this.#resolve;
    if (r !== undefined) {
      this.#resolve = undefined;
      r();
    } else {
      this.#pending = true;
    }
  }

  wait(): Promise<void> {
    if (this.#pending) {
      this.#pending = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.#resolve = resolve;
    });
  }
}
