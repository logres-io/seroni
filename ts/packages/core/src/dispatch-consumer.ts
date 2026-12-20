import type { Context } from "./context.ts";
import type { Result } from "./result.ts";

/** What becomes of one delivered dispatch job. An error instead of an answer means: deliver it again. */
export type DispatchAnswer =
  | { readonly kind: "ack" }
  /** Deliver it again after the delay. Not a failed attempt. */
  | { readonly kind: "defer"; readonly delayMs: number; readonly reason?: string }
  /** Never deliver it again. */
  | { readonly kind: "reject"; readonly reason: string };

/**
 * A module whose own dispatch jobs something must deliver: `Runs` (long runs) and `Workflows`. In
 * production the platform integration connects one (the platform delivers the jobs to its
 * receivers); the module does not know it.
 */
export interface DispatchConsumer {
  /** The module's id, for start-up problems and logs. */
  readonly module: string;
  /** The named dispatch endpoint its jobs are sent to, such as `long-runs`. */
  readonly endpoint: string;
  /** The pattern of its jobs' codes under an application: `{application}:long-run:*`. */
  jobPattern(application: string): string;
  /** Whether the module delivers its jobs itself (a local driver); then nothing else may. */
  deliversLocally(): boolean;
  /** The application's code and the absolute URL its jobs are written with from now on. */
  deliverTo(application: string, targetUrl: string): Result<void, string>;
  /** Handles one job. `payload` is the job's body, parsed as JSON. */
  consume(
    ctx: Context,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<Result<DispatchAnswer, { readonly message: string }>>;
}
