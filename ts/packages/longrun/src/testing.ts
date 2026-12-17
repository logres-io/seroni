import { err, ok, type Context, type Result } from "@seroni/core";
import type { Db } from "@seroni/db";
import { readJobRows, type JobRow } from "./jobrows.ts";
import { localContext } from "./local.ts";
import { parseDelivery } from "./jobs.ts";
import type { Runs } from "./module.ts";
import type { Disposition } from "./worker.ts";

export type { JobRow };

const MAX_DELIVERIES = 10_000;

/** The principal the stand-in delivers jobs as. */
const TEST_PRINCIPAL = "svc_longruntest";

/**
 * A stand-in for the platform that delivers the dispatch jobs of runs, for tests (the counterpart
 * of Go's `longruntest`). It reads the jobs from the outbox of `db`, delivers them through the
 * same `Runs.deliver` the platform's receiver calls, and keeps the platform's contract: a job is
 * delivered with the client, correlation id and a service principal, never with a user's.
 */
export class LongRunTestPlatform {
  readonly #runs: Runs;
  readonly #db: Db;
  readonly #handled = new Set<string>();

  constructor(runs: Runs, db: Db) {
    this.#runs = runs;
    this.#db = db;
  }

  /** The runs' dispatch jobs now in the outbox, in the order written. */
  async jobs(): Promise<readonly JobRow[]> {
    const target = this.#runs._inner.target;
    const res = await readJobRows(this.#db, false, (t) => t.endsWith("/dispatch/long-runs") || t === target);
    if (!res.ok) throw new Error(res.error);
    return res.value;
  }

  /** The Context the platform delivers `job` with. */
  context(job: JobRow): Context {
    const cx = localContext(this.#runs._inner.application, job, TEST_PRINCIPAL);
    if (!cx.ok) throw new Error(cx.error);
    return cx.value;
  }

  /** Delivers one job once, as the platform would; its answer says whether to deliver it again. */
  async deliver(job: JobRow, signal?: AbortSignal): Promise<Result<Disposition, string>> {
    let d;
    try {
      const parsed = parseDelivery(JSON.parse(job.payload));
      if (!parsed.ok) return err(parsed.error);
      d = parsed.value;
    } catch {
      return err("the payload is not JSON");
    }
    const res = await this.#runs.deliver(this.context(job), d, signal);
    return res.ok ? ok(res.value) : err(res.error.message);
  }

  /**
   * Delivers every job that is due by the clock, and the jobs those write, until none is left
   * that is due. A job that was put off is delivered again only when the clock has passed its
   * time, so advance the clock between calls. Returns how many deliveries it made.
   */
  async run(): Promise<Result<number, string>> {
    const clock = this.#runs._inner.clock;
    const notBefore = new Map<string, number>();
    let n = 0;
    while (n < MAX_DELIVERIES) {
      const all = await this.jobs();
      const now = clock.now();
      const job = all.find(
        (j) => !this.#handled.has(j.id) && (j.scheduledFor ?? 0) <= now && (notBefore.get(j.id) ?? 0) <= now,
      );
      if (job === undefined) return ok(n);
      const out = await this.deliver(job);
      if (!out.ok) return out;
      n++;
      const wait = out.value.retryInMs ?? 0;
      if (wait > 0) notBefore.set(job.id, now + wait);
      else this.#handled.add(job.id);
    }
    return err(`more than ${MAX_DELIVERIES} deliveries: the runs do not end`);
  }
}

/** Test helpers for the long-run module. */
export const longruntest = { LongRunTestPlatform };
