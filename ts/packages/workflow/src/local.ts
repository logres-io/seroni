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
import type { EngineCore } from "./core.ts";
import { ts } from "./db.ts";
import { dueJob, readJobRows, type JobRow } from "./jobrows.ts";
import { parseDelivery } from "./jobs.ts";
import { deliverRun } from "./worker.ts";

const MARK_HANDLED = "UPDATE outbox_messages SET status = $2, updated_at = $3::timestamptz WHERE id = $1 AND status = 0";

/** The Context a platform delivery of `job` would have: its client and correlation id, a service principal, the job as the cause. */
export function localContext(application: string, job: JobRow, principal: string = LOCAL_PRINCIPAL): Result<Context, string> {
  const client = job.clientCode === undefined ? ok(ClientId.PLATFORM) : ClientId.parse(job.clientCode);
  if (!client.ok) return err(client.error.message);
  const correlation = CorrelationId.parse(job.correlationId);
  if (!correlation.ok) return err(correlation.error.message);
  const app = ApplicationCode.parse(application);
  const id = PrincipalId.parse(principal);
  if (!id.ok) return err(id.error.message);
  const causation = CausationId.parse(job.id);
  if (!causation.ok) return err(causation.error.message);
  const execution = ExecutionId.parse(job.id);
  if (!execution.ok) return err(execution.error.message);
  return ok(
    createContext({
      client: client.value,
      correlation: correlation.value,
      principal: { id: id.value, kind: "service", permissions: [] },
      causation: causation.value,
      execution: execution.value,
      ...(app.ok ? { application: app.value } : {}),
    }),
  );
}

/** Delivers the workflows' dispatch jobs in this process (APP_ENV local or test only). */
export class LocalDriver {
  readonly #core: EngineCore;
  readonly #notBefore = new Map<string, number>();

  constructor(core: EngineCore) {
    this.#core = core;
  }

  /** Delivers every job due by the clock, and the jobs those write, until none is due; how many deliveries. */
  async poll(signal?: AbortSignal): Promise<Result<number, string>> {
    const core = this.#core;
    let n = 0;
    while (n < LOCAL_MAX_DELIVERIES && signal?.aborted !== true) {
      const jobs = await readJobRows(core.db, true, (target) => target === LOCAL_TARGET);
      if (!jobs.ok) return jobs;
      const job = dueJob(jobs.value, core.clock.now(), this.#notBefore);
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
    const core = this.#core;
    const cx = localContext(core.application, job);
    let d;
    if (cx.ok) {
      try {
        const parsed = parseDelivery(JSON.parse(job.payload));
        if (parsed.ok) d = parsed.value;
      } catch {
        d = undefined;
      }
    }
    if (!cx.ok || d === undefined) {
      core.logger.error("workflow: the local driver cannot read a job row; skipped", { job: job.id });
      return this.#handled(job);
    }
    const out = await deliverRun(core, cx.value, d, signal);
    if (!out.ok) return err(out.error.message);
    const wait = out.value.answer.retryInMs ?? 0;
    if (wait > 0) {
      this.#notBefore.set(job.id, core.clock.now() + wait);
      return ok(undefined);
    }
    return this.#handled(job);
  }

  async #handled(job: JobRow): Promise<Result<void, string>> {
    this.#notBefore.delete(job.id);
    const res = await this.#core.db.execute(MARK_HANDLED, [job.id, OUTBOX_HANDLED, ts(this.#core.clock.now())]);
    return res.ok ? ok(undefined) : err(res.error.message);
  }
}
