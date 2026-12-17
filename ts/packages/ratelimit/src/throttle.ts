import type { Clock } from "@seroni/core";

const WARN_EVERY_NANOS = 60_000_000_000n;

/** True at most once a minute, so a store that is down does not fill the log. */
export function warnThrottle(clock: Clock): () => boolean {
  let last: bigint | undefined;
  return () => {
    const now = clock.monotonicNanos();
    if (last !== undefined && now - last < WARN_EVERY_NANOS) return false;
    last = now;
    return true;
  };
}
