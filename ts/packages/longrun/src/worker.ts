import type { Context } from "@seroni/core";
import { withTransaction, type DbError, type Tx } from "@seroni/db";
import { attrInt, attrStr, currentSpan } from "@seroni/trace";
import {
  BUSY_DELAY_MS,
  MAX_BACKOFF_MS,
  MAX_DELAY_MS,
  RunErrorCode,
  STEP_FAILED_MESSAGE,
  TIMED_OUT_MESSAGE,
  UNKNOWN_KIND_DELAY_MS,
} from "./constants.ts";
import { emitEnded } from "./event.ts";
import type { RunsInner } from "./inner.ts";
import { preciseOf, workJob, type Delivery } from "./jobs.ts";
import { FatalStepError, type Work } from "./kind.ts";
import { pushRun } from "./push.ts";
import {
  LOCK_RUN,
  MARK_RUNNING,
  SAVE_CHECKPOINT,
  SAVE_END,
  SAVE_RETRY,
  SAVE_SUCCESS,
  SELECT_ONE,
  isTerminal,
  toRecord,
  type RunRecord,
  type RunState,
} from "./record.ts";
import { formatMs } from "./util.ts";

/**
 * What to answer the platform for a delivery: acknowledge it (the empty value), deliver it again
 * after `retryInMs` without spending the job's retry budget, or refuse it for good (`rejected`, the
 * reason; only a delivery gate does).
 */
export interface Disposition {
  readonly retryInMs?: number;
  readonly rejected?: string;
}

/** A delivery that could not be recorded: answer 503 and the platform delivers the job again. */
export interface DeliverFailure {
  readonly kind: "database" | "push" | "jobs" | "bug";
  readonly message: string;
}

/** What a delivery's last turn came to. */
export interface Turn {
  /** The delivery goes on with another transaction. */
  readonly again: boolean;
  readonly answer: Disposition;
  readonly kind: string | undefined;
  readonly state: RunState | undefined;
  /** This turn made the terminal transition and wrote the end event. */
  readonly ended: boolean;
}

type TurnFail =
  | { readonly kind: "failure"; readonly failure: DeliverFailure }
  | { readonly kind: "step"; readonly cause: unknown; readonly rec: RunRecord };

const ACK: Disposition = {};
const idle = (answer: Disposition): Turn => ({ again: false, answer, kind: undefined, state: undefined, ended: false });

function retryIn(ms: number): Disposition {
  return { retryInMs: Math.min(Math.max(Math.ceil(ms), 1000), MAX_DELAY_MS) };
}

/** The wait before attempt `failures + 2` of a step: `base` doubled per failure in a row. */
export function backoffFor(baseMs: number, failures: number): number {
  let wait = baseMs;
  for (let i = 0; i < failures; i++) {
    wait *= 2;
    if (wait >= MAX_BACKOFF_MS) return MAX_BACKOFF_MS;
  }
  return Math.min(wait, MAX_BACKOFF_MS);
}

/** Carries a failure out of a transaction body. */
class Abort extends Error {
  readonly fail: TurnFail;

  constructor(fail: TurnFail) {
    super("abort");
    this.name = "Abort";
    this.fail = fail;
  }
}

function failure(kind: DeliverFailure["kind"], message: string): Abort {
  return new Abort({ kind: "failure", failure: { kind, message } });
}

function dbValue<T>(res: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: DbError }): T {
  if (!res.ok) throw failure("database", res.error.message);
  return res.value;
}

/** A guarded update must change exactly one row: none means the record is not as this transaction read it. */
async function one(pending: Promise<{ readonly ok: true; readonly value: number } | { readonly ok: false; readonly error: DbError }>): Promise<void> {
  const n = dbValue(await pending);
  if (n !== 1) {
    throw failure("bug", `a guarded update of a run changed ${n} rows, expected 1`);
  }
}

async function readRecord(tx: Tx, id: string, client: string): Promise<RunRecord | undefined> {
  const res = dbValue(await tx.query(SELECT_ONE, [id, client]));
  const row = res.rows[0];
  return row === undefined ? undefined : toRecord(row);
}

async function takeLock(tx: Tx, run: string): Promise<boolean> {
  const res = dbValue(await tx.query(LOCK_RUN, [run]));
  const v = res.rows[0]?.["locked"];
  return v === true || v === "t" || v === "true";
}

type After = (() => void)[];

/**
 * Runs what one dispatch job of a run asks for (contract section 6): the steps of the run, one
 * after the other, each in its own transaction, until the run ends or the delivery has used
 * `longrun.delivery-budget` and hands over to a follow-up job; or, for the deadline timer, the end
 * of a run still unfinished. `ctx` is the delivery's Context: the run is read for its client and
 * no other.
 */
export async function deliverRun(
  r: RunsInner,
  ctx: Context,
  d: Delivery,
  signal: AbortSignal | undefined,
): Promise<{ readonly ok: true; readonly value: Turn } | { readonly ok: false; readonly error: DeliverFailure }> {
  if (d.run === "") {
    r.logger.warn("long run: a delivery names no run; acknowledged", {}, ctx);
    return { ok: true, value: idle(ACK) };
  }
  const span = currentSpan();
  span?.setAttr(attrStr("fw.longrun.id", d.run));
  const began = r.clock.now();
  for (;;) {
    if (signal?.aborted === true) {
      return { ok: true, value: idle(retryIn(1000)) };
    }
    const t = await turn(r, ctx, d, began, signal);
    if (!t.ok) return t;
    const here = t.value;
    if (here.kind !== undefined && here.state !== undefined) {
      span?.setAttrs([attrStr("fw.longrun.kind", here.kind), attrStr("fw.longrun.state", here.state)]);
    }
    if (!here.again) return t;
  }
}

const SELECT_KIND = "SELECT kind FROM fw_long_runs WHERE id = $1 AND client_id = $2";

/** {@link deliverRun} behind the delivery gate, when the module was given one. */
export async function deliverGated(
  r: RunsInner,
  ctx: Context,
  d: Delivery,
  signal: AbortSignal | undefined,
): ReturnType<typeof deliverRun> {
  if (r.gate !== undefined && d.run !== "") {
    const rows = await r.db.query(SELECT_KIND, [d.run, ctx.client]);
    if (!rows.ok) return { ok: false, error: { kind: "database", message: rows.error.message } };
    const kind = rows.value.rows[0]?.["kind"];
    if (kind !== undefined) {
      const held = await r.gate(ctx, String(kind));
      if (!held.ok) return { ok: false, error: { kind: "database", message: held.error.message } };
      if (held.value !== undefined) return { ok: true, value: idle(held.value) };
    }
  }
  return deliverRun(r, ctx, d, signal);
}

/** One transaction of a delivery: the lock, the record, one decision or one step. */
async function turn(
  r: RunsInner,
  ctx: Context,
  d: Delivery,
  began: number,
  signal: AbortSignal | undefined,
): Promise<{ readonly ok: true; readonly value: Turn } | { readonly ok: false; readonly error: DeliverFailure }> {
  const after: After = [];
  const res = await inTransaction(r, async (tx) => turnBody(r, ctx, d, began, signal, tx, after));
  if (res.ok) {
    for (const f of after) f();
    return res;
  }
  if (res.error.kind === "step") {
    return failed(r, ctx, res.error.rec, res.error.cause);
  }
  return { ok: false, error: res.error.failure };
}

async function inTransaction<T>(
  r: RunsInner,
  body: (tx: Tx) => Promise<T>,
): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: TurnFail }> {
  try {
    return await withTransaction<T, TurnFail>(
      r.db,
      async (tx) => {
        try {
          return { ok: true, value: await body(tx) };
        } catch (e: unknown) {
          if (e instanceof Abort) return { ok: false, error: e.fail };
          throw e;
        }
      },
      (dbErr) => ({ kind: "failure", failure: { kind: "database", message: dbErr.message } }),
    );
  } catch (e: unknown) {
    return {
      ok: false,
      error: { kind: "failure", failure: { kind: "bug", message: e instanceof Error ? e.message : String(e) } },
    };
  }
}

async function turnBody(
  r: RunsInner,
  ctx: Context,
  d: Delivery,
  began: number,
  signal: AbortSignal | undefined,
  tx: Tx,
  after: After,
): Promise<Turn> {
  if (!(await takeLock(tx, d.run))) {
    return idle(retryIn(BUSY_DELAY_MS));
  }
  const rec = await readRecord(tx, d.run, ctx.client);
  if (rec === undefined) {
    r.logger.warn("long run: a delivery names a run this client does not have; acknowledged", { run: d.run }, ctx);
    return idle(ACK);
  }
  const here: Turn = { again: false, answer: ACK, kind: rec.kind, state: rec.state, ended: false };
  if (isTerminal(rec.state)) return here;

  const now = r.clock.now();
  if (d.deadline === true) {
    if (now < rec.deadlineAt) {
      return { ...here, answer: retryIn(rec.deadlineAt - now) };
    }
    return endRun(r, ctx, tx, rec, "FAILED", RunErrorCode.TIMED_OUT, TIMED_OUT_MESSAGE, 0, now, after);
  }

  const seq = d.seq ?? 0;
  if (seq < rec.dispatchSeq) {
    // superseded by a hand-over: a duplicate, or a redelivery after a lost response
    return here;
  }
  if (seq > rec.dispatchSeq) {
    r.logger.error(
      "long run: a job is numbered above its record; acknowledged",
      { run: rec.id, seq, record_seq: rec.dispatchSeq },
      ctx,
    );
    return here;
  }
  if (rec.cancelAt !== undefined) {
    return endRun(r, ctx, tx, rec, "CANCELLED", undefined, undefined, 0, now, after);
  }
  if (now >= rec.deadlineAt) {
    return endRun(r, ctx, tx, rec, "FAILED", RunErrorCode.TIMED_OUT, TIMED_OUT_MESSAGE, 0, now, after);
  }
  if (rec.nextAttemptAt !== undefined && now < rec.nextAttemptAt) {
    return { ...here, answer: retryIn(rec.nextAttemptAt - now) };
  }
  const w = r.kinds.get(rec.kind);
  if (w === undefined) {
    r.logger.warn(
      "long run: this process has no step function for the run's kind; deferred",
      { run: rec.id, kind: rec.kind },
      ctx,
    );
    return { ...here, answer: retryIn(UNKNOWN_KIND_DELAY_MS) };
  }
  if (rec.state === "QUEUED") {
    await one(tx.execute(MARK_RUNNING, [rec.id, rec.client, formatMs(now)]));
    rec.state = "RUNNING";
    await pushOrAbort(r, ctx, tx, rec, now, true, after);
    after.push(() => r.metrics.started.labels(rec.kind).inc());
    return { again: true, answer: ACK, kind: rec.kind, state: "RUNNING", ended: false };
  }
  return step(r, ctx, tx, rec, w, began, signal, after);
}

async function pushOrAbort(
  r: RunsInner,
  ctx: Context,
  tx: Tx,
  rec: RunRecord,
  now: number,
  always: boolean,
  after: After,
): Promise<void> {
  const failed = await pushRun(r, ctx, tx, rec, now, always, (fn) => void after.push(fn));
  if (failed !== undefined) throw failure("push", failed.message);
}

function spanStep(number: number, outcome: string): void {
  currentSpan()?.addEvent("step", [attrInt("number", number), attrStr("outcome", outcome)]);
}

/** Runs one step of a run in `tx` and writes what it decided. */
async function step(
  r: RunsInner,
  ctx: Context,
  tx: Tx,
  rec: RunRecord,
  w: Work,
  began: number,
  signal: AbortSignal | undefined,
  after: After,
): Promise<Turn> {
  const stepBegan = r.clock.monotonicMs();
  let out;
  try {
    out = await w.run(ctx, { rec, tx, signal });
  } catch (e: unknown) {
    r.metrics.stepTime.labels(rec.kind).recordMs(r.clock.monotonicMs() - stepBegan);
    // what the step wrote is undone with the transaction, before the failure is recorded
    throw new Abort({ kind: "step", cause: e, rec });
  }
  r.metrics.stepTime.labels(rec.kind).recordMs(r.clock.monotonicMs() - stepBegan);
  const now = r.clock.now();
  const here: Turn = { again: false, answer: ACK, kind: rec.kind, state: "RUNNING", ended: false };

  if (out.kind === "done") {
    const o = out.object;
    await one(
      tx.execute(SAVE_SUCCESS, [
        rec.id,
        rec.client,
        rec.steps,
        rec.dispatchSeq,
        out.result,
        o?.store ?? null,
        o?.key ?? null,
        o !== undefined && o.contentType !== undefined && o.contentType !== "" ? o.contentType : null,
        o !== undefined && o.fileName !== undefined && o.fileName !== "" ? o.fileName : null,
        o?.bytes ?? null,
        formatMs(now),
      ]),
    );
    rec.state = "SUCCEEDED";
    rec.steps += 1;
    if (rec.total > 0) rec.done = rec.total; // a run that succeeded is whole
    await finish(r, ctx, tx, rec, undefined, now, after);
    const number = rec.steps - 1;
    after.push(() => {
      spanStep(number, "succeeded");
      r.metrics.stepped.labels(rec.kind, "succeeded").inc();
      reportEnded(r, ctx, rec, undefined, now);
    });
    return { ...here, state: "SUCCEEDED", ended: true };
  }
  if (out.kind === "fail") {
    const t = await endRun(r, ctx, tx, rec, "FAILED", out.code, out.message, 1, now, after);
    const number = rec.steps - 1;
    after.push(() => {
      spanStep(number, "failed");
      r.metrics.stepped.labels(rec.kind, "failed").inc();
    });
    return t;
  }

  // more to do: save the checkpoint, and hand over when the delivery has gone on long enough
  const handOver = now - began >= r.budgetMs;
  let seq = rec.dispatchSeq;
  if (handOver) {
    seq += 1;
    await writeJobs(r, ctx, tx, [workJob(r, rec.kind, rec.id, seq)], now);
  }
  await one(
    tx.execute(SAVE_CHECKPOINT, [
      rec.id,
      rec.client,
      rec.steps,
      rec.dispatchSeq,
      out.checkpoint,
      out.done,
      out.total,
      out.detail ?? null,
      seq,
      formatMs(now),
    ]),
  );
  rec.steps += 1;
  rec.done = out.done;
  rec.total = out.total;
  await pushOrAbort(r, ctx, tx, rec, now, false, after);
  const number = rec.steps - 1;
  after.push(() => {
    spanStep(number, "continued");
    r.metrics.stepped.labels(rec.kind, "continued").inc();
    if (handOver) {
      r.logger.debug(
        "long run handed over to a follow-up job",
        { run: rec.id, kind: rec.kind, steps: rec.steps, seq },
        ctx,
      );
    }
  });
  return { ...here, again: !handOver };
}

async function writeJobs(
  r: RunsInner,
  ctx: Context,
  tx: Tx,
  made: readonly ReturnType<typeof workJob>[],
  now: number,
): Promise<void> {
  const jobs = [];
  for (const m of made) {
    if (!m.ok) throw failure("jobs", m.error);
    jobs.push(m.value);
  }
  const res = await r.outbox.writeDispatchJobs(tx, ctx, jobs, preciseOf(now));
  if (!res.ok) throw failure("database", res.error.message);
}

/** Makes a run FAILED or CANCELLED in `tx`; the one way a run ends without a result. */
async function endRun(
  r: RunsInner,
  ctx: Context,
  tx: Tx,
  rec: RunRecord,
  state: RunState,
  code: string | undefined,
  message: string | undefined,
  stepsTaken: number,
  now: number,
  after: After,
): Promise<Turn> {
  await one(
    tx.execute(SAVE_END, [
      rec.id,
      rec.client,
      rec.steps,
      rec.dispatchSeq,
      state,
      code ?? null,
      message ?? null,
      stepsTaken,
      formatMs(now),
    ]),
  );
  rec.state = state;
  rec.steps += stepsTaken;
  await finish(r, ctx, tx, rec, code, now, after);
  after.push(() => reportEnded(r, ctx, rec, code, now));
  return { again: false, answer: ACK, kind: rec.kind, state, ended: true };
}

/**
 * Writes, in the transaction whose guarded update just ended a run, what every ending writes:
 * the push of the change of state and the run's end event. A run has one ending and one event.
 */
async function finish(
  r: RunsInner,
  ctx: Context,
  tx: Tx,
  rec: RunRecord,
  code: string | undefined,
  now: number,
  after: After,
): Promise<void> {
  await pushOrAbort(r, ctx, tx, rec, now, true, after);
  const bad = await emitEnded(r, ctx, tx, rec, code, now);
  if (bad !== undefined) throw failure("database", bad.message);
}

/**
 * Records a failed attempt of a step, in a transaction of its own after the step's was rolled
 * back: a retry by a follow-up job after a backoff, or the end of the run when the kind's attempts
 * are used up. A stored value that cannot be used and an outcome a step may not return end the run
 * at once.
 */
async function failed(
  r: RunsInner,
  ctx: Context,
  rec: RunRecord,
  cause: unknown,
): Promise<{ readonly ok: true; readonly value: Turn } | { readonly ok: false; readonly error: DeliverFailure }> {
  const attempts = r.kinds.get(rec.kind)?.kind.stepAttempts ?? 5;
  let code: string | undefined;
  if (cause instanceof FatalStepError) {
    code = cause.code;
  } else if (rec.stepFailures + 1 >= attempts) {
    code = RunErrorCode.STEP_FAILED;
  }
  r.metrics.stepped.labels(rec.kind, "error").inc();
  spanStep(rec.steps, "error");

  const after: After = [];
  const res = await inTransaction(r, async (tx): Promise<Turn> => {
    const here: Turn = { again: false, answer: ACK, kind: rec.kind, state: rec.state, ended: false };
    if (!(await takeLock(tx, rec.id))) {
      // another delivery of the same job took the step up in the meantime: it decides
      return here;
    }
    const now = r.clock.now();
    const fields = {
      run: rec.id,
      kind: rec.kind,
      step: rec.steps,
      attempt: rec.stepFailures + 1,
      error_type: cause instanceof Error ? cause.name : typeof cause,
      error: cause instanceof Error ? cause.message : String(cause),
    };
    if (code !== undefined) {
      const changed = dbValue(
        await tx.execute(SAVE_END, [
          rec.id,
          rec.client,
          rec.steps,
          rec.dispatchSeq,
          "FAILED",
          code,
          STEP_FAILED_MESSAGE,
          0,
          formatMs(now),
        ]),
      );
      if (changed === 0) {
        // the run moved on under another delivery: nothing to record
        return here;
      }
      rec.state = "FAILED";
      await finish(r, ctx, tx, rec, code, now, after);
      after.push(() => {
        r.logger.error("long run: a step failed and the run is failed", fields, ctx);
        reportEnded(r, ctx, rec, code, now);
      });
      return { again: false, answer: ACK, kind: rec.kind, state: "FAILED", ended: true };
    }
    const wait = backoffFor(r.backoffMs, rec.stepFailures);
    const next = now + wait;
    const changed = dbValue(
      await tx.execute(SAVE_RETRY, [rec.id, rec.client, rec.steps, rec.dispatchSeq, formatMs(next), formatMs(now)]),
    );
    if (changed === 0) return here;
    await writeJobs(r, ctx, tx, [workJob(r, rec.kind, rec.id, rec.dispatchSeq + 1, next)], now);
    after.push(() => r.logger.warn("long run: a step failed and is tried again", { ...fields, retry_in_ms: wait }, ctx));
    return { again: false, answer: ACK, kind: rec.kind, state: "RUNNING", ended: false };
  });
  if (!res.ok) {
    return { ok: false, error: res.error.kind === "failure" ? res.error.failure : { kind: "bug", message: "a step failed twice" } };
  }
  for (const f of after) f();
  return res;
}

/** Logs the end of a run and counts it. */
function reportEnded(r: RunsInner, ctx: Context, rec: RunRecord, code: string | undefined, nowMs: number): void {
  r.logger.info(
    "long run finished",
    {
      run: rec.id,
      kind: rec.kind,
      state: rec.state,
      steps: rec.steps,
      took_ms: nowMs - rec.createdAt,
      ...(code !== undefined && code !== "" ? { error_code: code } : {}),
    },
    ctx,
  );
  r.metrics.finished.labels(rec.kind, rec.state).inc();
}

