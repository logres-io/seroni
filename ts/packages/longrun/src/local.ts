import {
  ApplicationCode,
  CausationId,
  ClientId,
  CorrelationId,
  ExecutionId,
  PrincipalId,
  createContext,
  err,
  ok,
  type Context,
  type Result,
} from "@seroni/core";
import { LOCAL_MAX_DELIVERIES, LOCAL_PRINCIPAL, LOCAL_TARGET, OUTBOX_HANDLED } from "./constants.ts";
import type { RunsInner } from "./inner.ts";
import { parseDelivery, type Delivery } from "./jobs.ts";
import { dueJob, readJobRows, type JobRow } from "./jobrows.ts";
import { deliverGated } from "./worker.ts";
import { formatMs } from "./util.ts";

const MARK_HANDLED = "UPDATE outbox_messages SET status = $2, updated_at = $3::timestamptz WHERE id = $1 AND status = 0";

/** The Context a platform delivery of `job` would have: its client and correlation id, a service principal, the job as the cause. */
export function localContext(
  application: string,
  job: JobRow,
  principal: string = LOCAL_PRINCIPAL,
): Result<Context, string> {
  const client = job.clientCode === undefined ? ok(ClientId.PLATFORM) : ClientId.parse(job.clientCode);
  if (!client.ok) return err(client.error.message);
  const correlation = CorrelationId.parse(job.correlationId);
  if (!correlation.ok) return err(correlation.error.message);
  const acting = PrincipalId.parse(principal);
  if (!acting.ok) return err(acting.error.message);
  const causation = CausationId.parse(job.id);
  if (!causation.ok) return err(causation.error.message);
  const execution = ExecutionId.parse(job.id);
  if (!execution.ok) return err(execution.error.message);
  const app = ApplicationCode.parse(application);
  return ok(
    createContext({
      client: client.value,
      correlation: correlation.value,
      principal: { id: acting.value, kind: "service", permissions: [] },
      causation: causation.value,
      execution: execution.value,
      ...(app.ok ? { application: app.value } : {}),
    }),
  );
}

/**
 * Delivers the runs' dispatch jobs in this process (contract section 6a). It is made only by
 * `Runs` after it has checked that APP_ENV is local or test.
 */
export class LocalDriver {
  readonly #r: RunsInner;
  /** The jobs a delivery put off and when they are due again; forgotten on a restart. */
  readonly #notBefore = new Map<string, number>();

  constructor(r: RunsInner) {
    this.#r = r;
  }

  /**
   * Delivers every job that is due by the application's clock, in the order written, and the jobs
   * those deliveries write, until none is due. A delivery that fails ends the poll with an error;
   * its job is delivered again at the next. Returns how many deliveries it made.
   */
  async poll(signal?: AbortSignal): Promise<Result<number, string>> {
    const r = this.#r;
    let n = 0;
    while (n < LOCAL_MAX_DELIVERIES && signal?.aborted !== true) {
      const jobs = await readJobRows(r.db, true, (target) => target === LOCAL_TARGET);
      if (!jobs.ok) return jobs;
      const job = dueJob(jobs.value, r.clock.now(), this.#notBefore);
      if (job === undefined) {
        this.#forget(jobs.value);
        return ok(n);
      }
      const done = await this.#deliver(job, signal);
      if (!done.ok) return done;
      n++;
    }
    return ok(n);
  }

  #forget(pending: readonly JobRow[]): void {
    if (this.#notBefore.size === 0) return;
    const still = new Set(pending.map((j) => j.id));
    for (const id of [...this.#notBefore.keys()]) {
      if (!still.has(id)) this.#notBefore.delete(id);
    }
  }

  async #deliver(job: JobRow, signal: AbortSignal | undefined): Promise<Result<void, string>> {
    const r = this.#r;
    const cx = localContext(r.application, job);
    let d: Delivery | undefined;
    if (cx.ok) {
      try {
        const parsed = parseDelivery(JSON.parse(job.payload));
        if (parsed.ok) d = parsed.value;
      } catch {
        d = undefined;
      }
    }
    if (!cx.ok || d === undefined) {
      // not a row this module wrote: handled, so that it does not hold up the others
      r.logger.error("long run: the local driver cannot read a job row; skipped", { job: job.id });
      return this.#handled(job);
    }
    const out = await deliverGated(r, cx.value, d, signal);
    if (!out.ok) return err(out.error.message);
    const wait = out.value.answer.retryInMs ?? 0;
    if (wait > 0) {
      this.#notBefore.set(job.id, r.clock.now() + wait);
      return ok(undefined);
    }
    return this.#handled(job);
  }

  async #handled(job: JobRow): Promise<Result<void, string>> {
    this.#notBefore.delete(job.id);
    const res = await this.#r.db.execute(MARK_HANDLED, [job.id, OUTBOX_HANDLED, formatMs(this.#r.clock.now())]);
    return res.ok ? ok(undefined) : err(res.error.message);
  }
}
