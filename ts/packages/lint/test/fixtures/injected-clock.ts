import type { Clock } from "@seroni/core";

export const bad = (): readonly unknown[] => [
  Date.now(), // want: injected-clock
  new Date(), // want: injected-clock
  Date(), // want: injected-clock
  performance.now(), // want: injected-clock
];

export const good = (clock: Clock): readonly unknown[] => [clock.now(), new Date(clock.now()), Date.UTC(2026, 0, 1), Date.parse("2026-01-01")];

/** Another thing with the name is not the machine's clock. */
export function ownDate(): number {
  const Date = { now: () => 1 };
  return Date.now();
}
