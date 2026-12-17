import { err, ok, type Context, type Instant, type PreciseInstant, type Result } from "@seroni/core";
import type { DbError, Tx } from "@seroni/db";
import { createDispatchJob, type DispatchJob, type DispatchJobInput } from "@seroni/usecase";
import type { EngineCore } from "./core.ts";

/** The payload of a dispatch job: which run, and the job in charge (`seq`) or the deadline mark. */
export interface Delivery {
  readonly run: string;
  readonly seq?: number;
  readonly deadline?: boolean;
}

export function preciseOf(ms: number): PreciseInstant {
  const m = Math.trunc(ms);
  const secs = Math.floor(m / 1000);
  return { epochSeconds: BigInt(secs), nanos: (m - secs * 1000) * 1_000_000 };
}

/** The time a delayed job is scheduled for: at most `workflow.max-sleep-hop` ahead. */
export function hopTime(core: EngineCore, nowMs: number, targetMs: number): number {
  return Math.min(targetMs, nowMs + core.maxSleepHopMs);
}

function jobCode(core: EngineCore, kind: string): string {
  return `${core.application}:workflow:${kind}`;
}

/**
 * The job that advances a run. It is in no message group: a job held until its time must not hold
 * up an immediate resume or cancel job of the same run.
 */
export function wakeJob(core: EngineCore, kind: string, run: string, seq: number, atMs?: number): DispatchJob {
  const input: DispatchJobInput = {
    code: jobCode(core, kind),
    targetUrl: core.target,
    jsonPayload: { run, seq },
    idempotencyKey: `${run}:w:${seq}`,
    externalId: run,
    ...(atMs !== undefined ? { scheduledFor: atMs as Instant } : {}),
    ...(core.poolId !== undefined ? { dispatchPoolId: core.poolId } : {}),
    ...(core.poolCode !== undefined ? { dispatchPoolCode: core.poolCode } : {}),
  };
  return build(input);
}

/** The durable timer of a run's overall deadline. */
export function deadlineJob(core: EngineCore, kind: string, run: string, atMs: number): DispatchJob {
  const input: DispatchJobInput = {
    code: jobCode(core, kind),
    targetUrl: core.target,
    jsonPayload: { run, deadline: true },
    idempotencyKey: `${run}:dl:${Math.floor(atMs / 1000)}`,
    externalId: run,
    scheduledFor: atMs as Instant,
    ...(core.poolId !== undefined ? { dispatchPoolId: core.poolId } : {}),
    ...(core.poolCode !== undefined ? { dispatchPoolCode: core.poolCode } : {}),
  };
  return build(input);
}

function build(input: DispatchJobInput): DispatchJob {
  const job = createDispatchJob(input);
  if (!job.ok) throw new Error(`workflow: cannot build a dispatch job: ${job.error}`);
  return job.value;
}

/** Writes the engine's dispatch jobs with the outbox writer of `@seroni/usecase`. */
export function writeJobs(
  core: EngineCore,
  tx: Tx,
  ctx: Context,
  jobs: readonly DispatchJob[],
  nowMs: number,
): Promise<Result<void, DbError>> {
  return core.outbox.writeDispatchJobs(tx, ctx, jobs, preciseOf(nowMs));
}

/** Reads the payload of a delivery; an error names what is wrong, never the payload. */
export function parseDelivery(raw: unknown): Result<Delivery, string> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return err("the payload of a workflow job must be a JSON object");
  }
  const o = raw as Record<string, unknown>;
  const run = o["run"];
  if (typeof run !== "string") return err("the payload of a workflow job names no run");
  const seq = o["seq"];
  if (seq !== undefined && (typeof seq !== "number" || !Number.isInteger(seq))) {
    return err("the payload of a workflow job has a seq that is not an integer");
  }
  const deadline = o["deadline"];
  if (deadline !== undefined && typeof deadline !== "boolean") {
    return err("the payload of a workflow job has a deadline that is not a boolean");
  }
  return ok({
    run,
    ...(seq !== undefined ? { seq } : {}),
    ...(deadline === true ? { deadline: true } : {}),
  });
}
