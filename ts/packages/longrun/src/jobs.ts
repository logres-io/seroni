import { err, ok, type Instant, type PreciseInstant, type Result } from "@seroni/core";
import { createDispatchJob, type DispatchJob, type DispatchJobInput } from "@seroni/usecase";
import type { RunsInner } from "./inner.ts";

/**
 * The payload of a run's dispatch job: which run, and either the number of the job in charge
 * (`seq`) or the mark of the deadline timer.
 */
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

/** The job that runs steps of a run: `seq` says which job is in charge; `atMs` delays a retry. */
export function workJob(
  r: RunsInner,
  kind: string,
  run: string,
  seq: number,
  atMs?: number,
): Result<DispatchJob, string> {
  const input: DispatchJobInput = {
    code: `${r.application}:long-run:${kind}`,
    targetUrl: r.target,
    jsonPayload: { run, seq },
    messageGroup: run,
    idempotencyKey: `${run}:${seq}`,
    externalId: run,
    ...(atMs !== undefined ? { scheduledFor: atMs as Instant } : {}),
    ...(r.poolId !== undefined ? { dispatchPoolId: r.poolId } : {}),
  };
  return createDispatchJob(input);
}

/**
 * The durable timer of a run's time limit. It is in no message group: a job held until its time
 * must not hold up the run's other jobs.
 */
export function deadlineJob(
  r: RunsInner,
  kind: string,
  run: string,
  atMs: number,
): Result<DispatchJob, string> {
  const input: DispatchJobInput = {
    code: `${r.application}:long-run:${kind}`,
    targetUrl: r.target,
    jsonPayload: { run, deadline: true },
    idempotencyKey: `${run}:deadline`,
    externalId: run,
    scheduledFor: atMs as Instant,
    ...(r.poolId !== undefined ? { dispatchPoolId: r.poolId } : {}),
  };
  return createDispatchJob(input);
}

/** Reads the payload of a delivery; an error names what is wrong, never the payload. */
export function parseDelivery(raw: unknown): Result<Delivery, string> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return err("the payload of a long-run job must be a JSON object");
  }
  const o = raw as Record<string, unknown>;
  const run = o["run"];
  if (typeof run !== "string") return err("the payload of a long-run job names no run");
  const seq = o["seq"];
  if (seq !== undefined && (typeof seq !== "number" || !Number.isInteger(seq))) {
    return err("the payload of a long-run job has a seq that is not an integer");
  }
  const deadline = o["deadline"];
  if (deadline !== undefined && typeof deadline !== "boolean") {
    return err("the payload of a long-run job has a deadline that is not a boolean");
  }
  return ok({
    run,
    ...(seq !== undefined ? { seq } : {}),
    ...(deadline === true ? { deadline: true } : {}),
  });
}
