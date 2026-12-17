import { err, ok, type Clock, type Context, type Result } from "@seroni/core";
import type { Db } from "@seroni/db";
import { TEST_PRINCIPAL } from "./constants.ts";
import { readJobRows, type JobRow } from "./jobrows.ts";
import { parseDelivery } from "./jobs.ts";
import { localContext } from "./local.ts";
import type { Workflows } from "./module.ts";
import type { Disposition } from "./worker.ts";
import type { RunState } from "./constants.ts";

export type { JobRow };

const MAX_DELIVERIES = 10_000;

/** A job the platform stand-in has not acknowledged, with the run and the job number it names. */
export interface TestJob extends JobRow {
  readonly run: string;
  readonly seq: number | undefined;
  readonly deadline: boolean;
}

/**
 * A stand-in for the platform that delivers the workflows' dispatch jobs, for tests (the
 * counterpart of Go's `workflowtest`). It reads the jobs from the outbox of `db`, delivers every
 * job that is due by the application's clock through the same `Workflows.deliver` the platform's
 * receiver calls, and keeps the platform's contract: a job is delivered with the client,
 * correlation id and a service principal, never with a user's.
 */
export class WorkflowTestPlatform {
  readonly #workflows: Workflows;
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #handled = new Set<string>();
  readonly #notBefore = new Map<string, number>();

  constructor(workflows: Workflows, db: Db, clock: Clock) {
    this.#workflows = workflows;
    this.#db = db;
    this.#clock = clock;
  }

  async #rows(): Promise<readonly JobRow[]> {
    const target = this.#workflows._core.target;
    const res = await readJobRows(this.#db, false, (t) => t.endsWith("/dispatch/workflows") || t === target);
    if (!res.ok) throw new Error(res.error);
    return res.value;
  }

  /** The workflows' dispatch jobs in the outbox that were neither delivered nor dropped, in the order written. */
  async jobs(): Promise<readonly TestJob[]> {
    const out: TestJob[] = [];
    for (const row of await this.#rows()) {
      if (this.#handled.has(row.id)) continue;
      const parsed = parseDelivery(JSON.parse(row.payload));
      if (!parsed.ok) throw new Error(parsed.error);
      out.push({ ...row, run: parsed.value.run, seq: parsed.value.seq, deadline: parsed.value.deadline === true });
    }
    return out;
  }

  /** Marks a job lost, to test that the repair loop finds the run. */
  dropJob(jobId: string): void {
    this.#handled.add(jobId);
  }

  /** Marks every job now waiting as lost. */
  async dropAllPending(): Promise<void> {
    for (const j of await this.jobs()) this.#handled.add(j.id);
  }

  /** The Context the platform delivers `job` with. */
  context(job: JobRow): Context {
    const cx = localContext(this.#workflows._core.application, job, TEST_PRINCIPAL);
    if (!cx.ok) throw new Error(cx.error);
    return cx.value;
  }

  /** Delivers one job once, as the platform would; its answer says whether to deliver it again later. */
  async deliver(job: JobRow, signal?: AbortSignal): Promise<Result<Disposition, string>> {
    let d;
    try {
      const parsed = parseDelivery(JSON.parse(job.payload));
      if (!parsed.ok) return err(parsed.error);
      d = parsed.value;
    } catch {
      return err("the payload is not JSON");
    }
    const res = await this.#workflows.deliver(this.context(job), d, signal);
    return res.ok ? ok(res.value) : err(res.error.message);
  }

  /**
   * Delivers every job due by the clock, and the jobs those deliveries write, until none is due.
   * A job answered with a delay is delivered again only when the clock has passed it, so advance
   * the clock between calls. Returns how many deliveries it made.
   */
  async run(): Promise<Result<number, string>> {
    let n = 0;
    while (n < MAX_DELIVERIES) {
      const now = this.#clock.now();
      const job = (await this.jobs()).find(
        (j) => (j.scheduledFor ?? 0) <= now && (this.#notBefore.get(j.id) ?? 0) <= now,
      );
      if (job === undefined) return ok(n);
      const out = await this.deliver(job);
      if (!out.ok) return out;
      n++;
      const wait = out.value.retryInMs ?? 0;
      if (wait > 0) this.#notBefore.set(job.id, now + wait);
      else {
        this.#handled.add(job.id);
        this.#notBefore.delete(job.id);
      }
    }
    return err(`more than ${MAX_DELIVERIES} deliveries: the workflows do not settle`);
  }

  /**
   * Drives a run until it is in one of `states` (or `until` says so): delivers every due job and,
   * while the run is not there, advances the clock with `advance` by `stepMs` and tries again, at
   * most `rounds` times. Fires sleeps, timeouts and retries with a fake clock.
   */
  async driveTo(
    ctx: Context,
    runId: string,
    states: readonly RunState[],
    advance: (ms: number) => void,
    opts: { readonly stepMs?: number; readonly rounds?: number } = {},
  ): Promise<Result<RunState, string>> {
    const step = opts.stepMs ?? 60_000;
    const rounds = opts.rounds ?? 100;
    for (let i = 0; i <= rounds; i++) {
      const ran = await this.run();
      if (!ran.ok) return ran;
      const v = await this.#workflows.view(ctx, runId);
      if (!v.ok) return err(v.error.message);
      if (v.value === undefined) return err(`run ${runId} not found`);
      if (states.includes(v.value.state)) return ok(v.value.state);
      advance(step);
    }
    return err(`run ${runId} did not reach ${states.join(" or ")}`);
  }
}

/** Test helpers for the workflow module. */
export const workflowtest = { WorkflowTestPlatform };
