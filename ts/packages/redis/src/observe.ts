import type { Clock, CounterFamily, Metrics, TimerFamily } from "@seroni/core";
import type { RedisError } from "./index.ts";

export const REDIS_COMMAND_DURATION_METRIC = "fw_redis_command_duration_seconds";
export const REDIS_COMMAND_ERRORS_METRIC = "fw_redis_command_errors_total";

/** Records what each command of one Redis instance took, and whether it failed. */
export interface RedisCommandObserver {
  /** Called when a command starts; the function it returns is called when the command ends. */
  start(command: string): (failure: RedisError | undefined) => void;
}

/** The two command metrics (idempotent per registry). A nil reply is an answer, not an error. */
export function redisCommandMetrics(metrics: Metrics, clock: Clock, instance: string): RedisCommandObserver {
  const durations: TimerFamily = metrics.timer(
    REDIS_COMMAND_DURATION_METRIC,
    "Time a Redis command or pipeline took, by instance and command.",
    ["instance", "command"],
  );
  const failures: CounterFamily = metrics.counter(
    REDIS_COMMAND_ERRORS_METRIC,
    "Redis commands or pipelines that failed (excluding cache misses and cancellation).",
    "instance",
    "command",
  );
  return {
    start(command) {
      const name = command.toUpperCase() || "UNKNOWN";
      const started = clock.monotonicMs();
      return (failure) => {
        durations.labels(instance, name).recordMs(clock.monotonicMs() - started);
        if (failure !== undefined) failures.labels(instance, name).inc();
      };
    },
  };
}
