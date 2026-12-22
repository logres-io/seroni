import {
  CorrelationId,
  errorFields,
  instantFromMillis,
  withCorrelation,
  type Context,
  type Result,
} from "@seroni/core";
import { attrInt, attrStr, currentSpan, traced } from "@seroni/trace";
import {
  BUSY_DELAY_MS,
  Codes,
  MAX_DELAY_MS,
  UNKNOWN_KIND_DELAY_MS,
  isTerminal,
  type RunState,
} from "./constants.ts";
import type { EngineCore } from "./core.ts";
import { ATTR_NAME_PATTERN, FatalError, RetryAfterError, allowsTarget, backoffFor, type ErasedTransition, type ErasedWait, type LastError, type RunFacts, type RunMeta, type StateDef, type WorkflowDef } from "./definition.ts";
import { DbFailure, Txn, exec, inTxn, rows, str, ts } from "./db.ts";
import { emitEnded } from "./event.ts";
import { pushChanged } from "./push.ts";
import { deadlineJob, hopTime, preciseOf, wakeJob, writeJobs, type Delivery } from "./jobs.ts";
import { byteLength } from "./json.ts";
import {
  CLEAR_WAITING_STATE,
  DELETE_UNIQUE_KEYS_BY_RUN,
  DELETE_WAITS_BY_RUN,
  INSERT_CLAIM_WAIT,
  INSERT_TRANSITION,
  LOCK_RUN,
  MARK_RESUME_CONSUMED,
  MARK_RUNNING,
  PURGE_RESUMES,
  PURGE_TRANSITIONS,
  SELECT_ATTRS,
  SELECT_RUN,
  UPSERT_ACTIVE_WAIT,
  UPSERT_ATTR,
  discardResumes,
  releaseWaitTokens,
  selectNextResume,
  toRecord,
  type RunRecord,
} from "./record.ts";
import type { DbError, Tx } from "@seroni/db";

/**
 * What to answer the platform for a delivery: acknowledge it (no `retryInMs`), or deliver it
 * again after `retryInMs` without spending the job's retry budget.
 */
export interface Disposition {
  readonly retryInMs?: number;
}

/** A delivery that could not be recorded: answer 503 and the platform delivers the job again. */
export interface DeliverFailure {
  readonly kind: "database" | "bug";
  readonly message: string;
}

/** What a delivery's last turn came to. */
export interface Turn {
  readonly again: boolean;
  readonly answer: Disposition;
  readonly workflow: string;
  readonly state: RunState | undefined;
  readonly current: string;
  /** The turn changed the run (the repair loop counts these). */
  readonly changed: boolean;
}

const ACK: Disposition = {};

function retryIn(ms: number): Disposition {
  return { retryInMs: Math.min(Math.max(Math.ceil(ms), 1000), MAX_DELAY_MS) };
}

const idle = (answer: Disposition): Turn => ({
  again: false,
  answer,
  workflow: "",
  state: undefined,
  current: "",
  changed: false,
});

type Delivered = { readonly ok: true; readonly value: Turn } | { readonly ok: false; readonly error: DeliverFailure };

/**
 * Runs what one dispatch job asks for: the states of the run, each in its own transaction, until
 * the run waits, sleeps, ends, or the delivery has used `workflow.delivery-budget` and hands over
 * to a follow-up job. `ctx` is the delivery's Context: the run is read for its client and no other.
 */
export async function deliverRun(
  core: EngineCore,
  ctx: Context,
  d: Delivery,
  signal?: AbortSignal,
): Promise<Delivered> {
  if (d.run === "") {
    core.logger.warn("workflow: a delivery names no run; acknowledged", {}, ctx);
    return { ok: true, value: idle(ACK) };
  }
  const span = currentSpan();
  span?.setAttr(attrStr("fw.workflow.id", d.run));
  const began = core.clock.now();
  try {
    for (;;) {
      if (signal?.aborted === true) return { ok: true, value: idle(retryIn(1000)) };
      const t = await turn(core, ctx, d, began, signal);
      if (t.workflow !== "" && t.state !== undefined) {
        span?.setAttrs([
          attrStr("fw.workflow.kind", t.workflow),
          attrStr("fw.workflow.state", t.state),
          attrStr("fw.workflow.current_state", t.current),
        ]);
      }
      if (!t.again) return { ok: true, value: t };
    }
  } catch (e: unknown) {
    if (e instanceof DbFailure) return { ok: false, error: { kind: "database", message: e.dbError.message } };
    return { ok: false, error: { kind: "bug", message: e instanceof Error ? e.message : String(e) } };
  }
}

function runCtx(ctx: Context, rec: RunRecord): Context {
  const corr = CorrelationId.parse(rec.correlation);
  return corr.ok ? withCorrelation(ctx, corr.value) : ctx;
}

async function turn(core: EngineCore, ctx: Context, d: Delivery, began: number, signal: AbortSignal | undefined): Promise<Turn> {
  const t = await Txn.begin(core.db);
  try {
    return await turnBody(core, ctx, d, began, t, signal);
  } finally {
    await t.close();
  }
}

async function takeLock(tx: Tx, run: string): Promise<boolean> {
  const r = await rows(tx, LOCK_RUN, [run]);
  const v = r[0]?.["locked"];
  return v === true || v === "t" || v === "true";
}

async function readRecord(tx: Tx, id: string, client: string): Promise<RunRecord | undefined> {
  const r = await rows(tx, SELECT_RUN, [id, client]);
  const row = r[0];
  return row === undefined ? undefined : toRecord(row);
}

async function readAttrs(tx: Tx, id: string, client: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const row of await rows(tx, SELECT_ATTRS, [id, client])) out.set(str(row["name"]), str(row["value"]));
  return out;
}

function pinnedOf(raw: string | undefined): Record<string, unknown> {
  if (raw === undefined || raw === "null") return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function buildMeta(rec: RunRecord, nowMs: number, attrs: Map<string, string>): RunMeta {
  const pinned = pinnedOf(rec.pinnedFlags);
  const keyOf = (flag: string | { readonly key: string }): string => (typeof flag === "string" ? flag : flag.key);
  const lastError: LastError | undefined =
    rec.errorCode !== "" && rec.errorStep !== ""
      ? { state: rec.errorStep, code: rec.errorCode, message: rec.errorMessage }
      : undefined;
  return {
    id: rec.id,
    workflow: rec.workflow,
    version: rec.version,
    state: rec.currentState,
    startedBy: rec.startedBy === "" ? undefined : rec.startedBy,
    transitions: rec.transitions,
    now: instantFromMillis(nowMs),
    createdAt: instantFromMillis(rec.createdAt),
    lastError,
    attr: (name) => attrs.get(name),
    pinnedBool: (flag, fallback) => {
      const v = pinned[keyOf(flag)];
      return typeof v === "boolean" ? v : fallback;
    },
    pinnedEnum: <T extends string>(flag: string | { readonly key: string }, fallback: T): T => {
      const v = pinned[keyOf(flag)];
      return typeof v === "string" ? (v as T) : fallback;
    },
  };
}

async function turnBody(core: EngineCore, ctx: Context, d: Delivery, began: number, t: Txn, signal: AbortSignal | undefined): Promise<Turn> {
  const tx = t.tx;
  if (!(await takeLock(tx, d.run))) return { ...idle({ retryInMs: BUSY_DELAY_MS }) };
  const rec = await readRecord(tx, d.run, ctx.client);
  if (rec === undefined) {
    core.logger.warn("workflow: a delivery names a run this client does not have; acknowledged", { run: d.run }, ctx);
    return idle(ACK);
  }
  const here: Turn = { ...idle(ACK), workflow: rec.workflow, state: rec.state, current: rec.currentState };
  if (rec.startTraceparent !== "") {
    currentSpan()?.setAttr(attrStr("fw.workflow.start_traceparent", rec.startTraceparent));
  }
  if (isTerminal(rec.state)) return here;

  const now = core.clock.now();

  if (d.deadline === true) {
    if (rec.deadlineAt === undefined) return here;
    if (now < rec.deadlineAt) {
      // delivered early (a hop of a long deadline): schedule the next hop
      const job = deadlineJob(core, rec.workflow, rec.id, hopTime(core, now, rec.deadlineAt));
      await writeOrThrow(core, tx, runCtx(ctx, rec), [job], now);
      await t.commit();
      return here;
    }
    return endBySystem(core, ctx, t, rec, "FAILED", Codes.TIMED_OUT, "Workflow exceeded its overall deadline.", "", now);
  }

  if (d.seq !== undefined && d.seq > 0 && d.seq < rec.dispatchSeq) return here;
  if (d.seq !== undefined && d.seq > rec.dispatchSeq) {
    core.logger.error(
      "workflow: a delivery's seq exceeds the record's seq; acknowledged",
      { run: rec.id, seq: d.seq, record_seq: rec.dispatchSeq },
      ctx,
    );
    return here;
  }

  if (rec.cancelAt !== undefined) {
    // the reason is the caller's text: it stays in cancel_reason only
    return endBySystem(core, ctx, t, rec, "CANCELLED", "", "", rec.cancelBy, now);
  }
  if (rec.deadlineAt !== undefined && now >= rec.deadlineAt) {
    return endBySystem(core, ctx, t, rec, "FAILED", Codes.TIMED_OUT, "Workflow exceeded its overall deadline.", "", now);
  }

  const def = core.defs.get(rec.workflow);
  if (def === undefined) {
    core.logger.warn(
      "workflow: this process has no definition for the workflow; deferred",
      { run: rec.id, workflow: rec.workflow },
      ctx,
    );
    return { ...here, answer: retryIn(UNKNOWN_KIND_DELAY_MS) };
  }

  if (rec.state === "QUEUED") {
    const n = await exec(tx, MARK_RUNNING, [rec.id, rec.client, ts(now)]);
    if (n !== 1) throw new Error("workflow: marking a queued run running changed no row");
    rec.state = "RUNNING";
    rec.startedAt = now;
    await pushChanged(core, ctx, t, rec, now, true);
    await t.commit();
    core.metrics.started.labels(rec.workflow).inc();
    return { ...here, again: true, state: "RUNNING", changed: true };
  }

  if (rec.state === "SLEEPING" || rec.state === "RETRYING") {
    if (rec.wakeAt !== undefined && now < rec.wakeAt) {
      if (rec.wakeAt - now > MAX_DELAY_MS) {
        const nextSeq = rec.dispatchSeq + 1;
        await exec(tx, "UPDATE fw_workflow_runs SET dispatch_seq = $3, updated_at = $4::timestamptz WHERE id = $1 AND client_id = $2", [
          rec.id,
          rec.client,
          nextSeq,
          ts(now),
        ]);
        const job = wakeJob(core, rec.workflow, rec.id, nextSeq, hopTime(core, now, rec.wakeAt));
        await writeOrThrow(core, tx, runCtx(ctx, rec), [job], now);
        await t.commit();
        return here;
      }
      return { ...here, answer: retryIn(rec.wakeAt - now) };
    }
    await exec(tx, "UPDATE fw_workflow_runs SET state = 'RUNNING', wake_at = NULL, updated_at = $3::timestamptz WHERE id = $1 AND client_id = $2", [
      rec.id,
      rec.client,
      ts(now),
    ]);
    rec.state = "RUNNING";
    rec.wakeAt = undefined;
  }

  if (rec.transitions >= def.spec.maxTransitions) {
    return endBySystem(core, ctx, t, rec, "FAILED", Codes.MAX_TRANSITIONS, "Workflow exceeded its maximum number of transitions.", "", now);
  }
  const sd = def.states.get(rec.currentState);
  if (sd === undefined) {
    return endRun(core, ctx, t, rec, "FAILED", Codes.UNKNOWN_STATE, `State "${rec.currentState}" is not defined.`, "", now);
  }

  const attrs = await readAttrs(tx, rec.id, rec.client);
  const meta = buildMeta(rec, now, attrs);
  const facts: RunFacts = { meta, ctx: runCtx(ctx, rec), rawData: rec.data };

  switch (sd.kind) {
    case "TX":
      return execTxState(core, ctx, t, rec, def, sd, facts, began);
    case "WAIT":
      return execWaitState(core, ctx, t, rec, def, sd, facts, began);
    case "EXTERNAL": {
      // an external state runs outside any transaction: release this one first
      const attempt = rec.stateAttempts + 1;
      const snapshot: RunRecord = { ...rec };
      await t.close();
      return execExternalState(core, ctx, snapshot, def, sd, facts, attempt, began, signal);
    }
    default:
      return endRun(core, ctx, t, rec, "FAILED", Codes.UNKNOWN_STATE, "Unsupported state kind.", "", now);
  }
}

async function writeOrThrow(
  core: EngineCore,
  tx: Tx,
  ctx: Context,
  jobs: Parameters<typeof writeJobs>[3],
  nowMs: number,
): Promise<void> {
  const res = await writeJobs(core, tx, ctx, jobs, nowMs);
  if (!res.ok) throw new DbFailure(res.error);
}

function secs(ms: number): number {
  return Math.max(ms, 0) / 1000;
}

async function execTxState(
  core: EngineCore,
  ctx: Context,
  t: Txn,
  rec: RunRecord,
  def: WorkflowDef,
  sd: StateDef,
  facts: RunFacts,
  began: number,
): Promise<Turn> {
  const startedAt = core.clock.now();
  let tr: ErasedTransition | undefined;
  let failure: unknown;
  try {
    tr = await traced(
      `workflow.state ${sd.name}`,
      () => inHandlersTx(t.tx, (tx) => (sd.runTx as NonNullable<StateDef["runTx"]>)(facts, tx)),
      { attrs: [attrStr("fw.workflow.state_kind", sd.kind), attrInt("fw.workflow.attempt", rec.stateAttempts + 1)] },
    );
  } catch (e: unknown) {
    failure = e;
  }
  const finishedAt = core.clock.now();
  core.metrics.stateTime.labels(rec.workflow, sd.name).recordSeconds(secs(finishedAt - startedAt));
  if (tr === undefined) {
    await t.close();
    return handleStateFailure(core, ctx, rec, def, sd, failure, startedAt, finishedAt);
  }
  return applyTransition(core, ctx, t, rec, def, sd, tr, "", "", startedAt, finishedAt, began);
}

/**
 * Runs a handler with the transaction it writes in. A statement that PostgreSQL refused aborts the
 * transaction, and here it comes back as an `err` that a handler may overlook: the transition could not be
 * written any more, so the attempt has failed then, whatever the handler returned.
 */
async function inHandlersTx<T>(tx: Tx, run: (tx: Tx) => Promise<T>): Promise<T> {
  let refused: DbError | undefined;
  const watch = async <R extends Result<unknown, DbError>>(statement: Promise<R>): Promise<R> => {
    const res = await statement;
    if (!res.ok) refused = res.error;
    return res;
  };
  const out = await run({
    ...tx,
    query: (sql, params) => watch(tx.query(sql, params)),
    execute: (sql, params) => watch(tx.execute(sql, params)),
    execSimple: (sql) => watch(tx.execSimple(sql)),
  });
  // asked, for a handler that went back to a savepoint has a transaction that works
  if (refused !== undefined && !(await tx.query("SELECT 1")).ok) throw new DbFailure(refused);
  return out;
}

async function execExternalState(
  core: EngineCore,
  ctx: Context,
  rec: RunRecord,
  def: WorkflowDef,
  sd: StateDef,
  facts: RunFacts,
  attempt: number,
  began: number,
  delivery: AbortSignal | undefined,
): Promise<Turn> {
  const startedAt = core.clock.now();
  let tr: ErasedTransition | undefined;
  let failure: unknown;
  try {
    tr = await traced(`workflow.state ${sd.name}`, () => callExternal(sd, facts, attempt, delivery), {
      attrs: [attrStr("fw.workflow.state_kind", sd.kind), attrInt("fw.workflow.attempt", attempt)],
    });
  } catch (e: unknown) {
    failure = e;
  }
  const finishedAt = core.clock.now();
  core.metrics.stateTime.labels(rec.workflow, sd.name).recordSeconds(secs(finishedAt - startedAt));
  if (tr === undefined) {
    return handleStateFailure(core, ctx, rec, def, sd, failure, startedAt, finishedAt);
  }
  const done = tr;
  return recordOutcome(core, ctx, rec, (t, fresh) => applyTransition(core, ctx, t, fresh, def, sd, done, "", "", startedAt, finishedAt, began));
}

/**
 * One attempt of an external state, for no longer than its step timeout. The handler's signal fires at the
 * step timeout, or before it with the delivery's own; a handler that is finishing then still has the rest
 * of its time. An attempt that passes the step timeout has failed whatever its handler does: what one that
 * ignores its signal returns later is dropped.
 */
async function callExternal(
  sd: StateDef,
  facts: RunFacts,
  attempt: number,
  delivery: AbortSignal | undefined,
): Promise<ErasedTransition> {
  const step = new AbortController();
  const signal = delivery === undefined ? step.signal : AbortSignal.any([delivery, step.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const reason = new DOMException("the attempt passed the state's step timeout", "TimeoutError");
      // rejected before the handler hears of it: a fatal error made of a call that was cut off says nothing
      reject(reason);
      step.abort(reason);
    }, sd.stepTimeoutMs);
  });
  try {
    const run = sd.runExternal as NonNullable<StateDef["runExternal"]>;
    return await Promise.race([timedOut, run(facts, attempt, sd.maxAttempts, signal)]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Records what an attempt led to when it no longer holds the run: an external state's, which ran without the
 * lock, and any failed attempt's, whose transaction is rolled back. `record` gets a new transaction that
 * holds the run's lock, and the run as it is now.
 *
 * Delivery is at least once, so another delivery may have run the same state meanwhile. `rec` is the run as
 * the attempt began: when it has moved on since, or has ended, the state it was in is decided already, and
 * this outcome is dropped, success and failure alike (workflows contract section 7a, item 2).
 */
function recordOutcome(
  core: EngineCore,
  ctx: Context,
  rec: RunRecord,
  record: (t: Txn, fresh: RunRecord) => Promise<Turn>,
): Promise<Turn> {
  return inTxn(core.db, async (t) => {
    if (!(await takeLock(t.tx, rec.id))) return idle({ retryInMs: BUSY_DELAY_MS });
    const fresh = await readRecord(t.tx, rec.id, rec.client);
    if (fresh === undefined) return { ...idle(ACK), workflow: rec.workflow, state: rec.state, current: rec.currentState };
    if (isTerminal(fresh.state) || fresh.transitions !== rec.transitions || fresh.currentState !== rec.currentState) {
      core.logger.info(
        "workflow: the run moved on while this attempt ran; its outcome is dropped",
        { run: rec.id, workflow: rec.workflow, state: rec.currentState },
        ctx,
      );
      return { ...idle(ACK), workflow: fresh.workflow, state: fresh.state, current: fresh.currentState };
    }
    return record(t, fresh);
  });
}

async function execWaitState(
  core: EngineCore,
  ctx: Context,
  t: Txn,
  rec: RunRecord,
  def: WorkflowDef,
  sd: StateDef,
  facts: RunFacts,
  began: number,
): Promise<Turn> {
  const tx = t.tx;
  const startedAt = core.clock.now();
  let ws;
  try {
    ws = (sd.runWait as NonNullable<StateDef["runWait"]>)(facts);
  } catch (e: unknown) {
    core.logger.error(
      "workflow: the wait's function failed; the run ends",
      { run: rec.id, workflow: rec.workflow, state: sd.name, ...errorFields(e) },
      ctx,
    );
    return endRun(core, ctx, t, rec, "FAILED", Codes.DECODE_FAILED, "Failed to evaluate wait state.", "", startedAt);
  }
  if (ws.branches.length === 0) {
    return endRun(core, ctx, t, rec, "FAILED", Codes.UNKNOWN_STATE, "Wait state declared no signal branches.", "", startedAt);
  }
  // A timeout whose target the state did not declare would fail the run only when the timer fires,
  // which can be days later: fail it now, when the wait is entered (contract section 4, item 7).
  if (ws.timeout !== undefined && !allowsTarget(sd, ws.timeout.target, true, false)) {
    return endRun(core, ctx, t, rec, "FAILED", Codes.UNDECLARED_TRANSITION, `Wait state "${sd.name}" names the undeclared timeout target "${ws.timeout.target}".`, "", startedAt);
  }
  const tokens = ws.branches.map((b) => b.token);

  const signalled = await takeSignal(core, ctx, t, rec, def, sd, facts, ws, startedAt, began);
  if (signalled !== undefined) return signalled;

  // no signal yet: already waiting and the timeout has elapsed -> the timeout transition
  if (rec.state === "WAITING") {
    const now = core.clock.now();
    if (ws.timeout !== undefined && rec.wakeAt !== undefined) {
      if (now >= rec.wakeAt) {
        await endWait(tx, rec, ws, tokens, now);
        core.metrics.waitTime.labels(rec.workflow, sd.name).recordSeconds(secs(now - rec.updatedAt));
        let nextData = rec.data;
        if (ws.timeout.update !== undefined) {
          try {
            nextData = ws.timeout.update(rec.data);
          } catch (e: unknown) {
            core.logger.error(
              "workflow: the wait's timeout-data function failed; the run ends",
              { run: rec.id, workflow: rec.workflow, state: sd.name, ...errorFields(e) },
              ctx,
            );
            return endRun(core, ctx, t, rec, "FAILED", Codes.DECODE_FAILED, "Failed to update data on wait timeout.", "", now);
          }
        }
        const tr: ErasedTransition = {
          kind: "goto",
          next: ws.timeout.target,
          sleepMs: undefined,
          sleepUntilAt: undefined,
          dataJson: nextData ?? "null",
          outputJson: undefined,
          errorCode: "",
          errorMessage: "",
          attrs: {},
          events: [],
        };
        return applyTransitionWith(core, ctx, t, rec, def, sd, tr, "", "", "TIMED_OUT", true, false, startedAt, now, began);
      }
      if (rec.wakeAt - now > MAX_DELAY_MS) {
        const nextSeq = rec.dispatchSeq + 1;
        await exec(tx, "UPDATE fw_workflow_runs SET dispatch_seq = $3, updated_at = $4::timestamptz WHERE id = $1 AND client_id = $2", [
          rec.id,
          rec.client,
          nextSeq,
          ts(now),
        ]);
        const job = wakeJob(core, rec.workflow, rec.id, nextSeq, hopTime(core, now, rec.wakeAt));
        await writeOrThrow(core, tx, runCtx(ctx, rec), [job], now);
        await t.commit();
        return { ...idle(ACK), workflow: rec.workflow, state: "WAITING", current: rec.currentState };
      }
      return { ...idle(retryIn(rec.wakeAt - now)), workflow: rec.workflow, state: "WAITING", current: rec.currentState };
    }
    // waiting without a timeout and no signal: a repeated delivery; nothing to do
    return { ...idle(ACK), workflow: rec.workflow, state: "WAITING", current: rec.currentState };
  }

  // entering WAITING: register every branch's token
  const now = core.clock.now();
  let timeoutAt: number | undefined;
  if (ws.timeout !== undefined) {
    timeoutAt = ws.timeout.at !== undefined ? ws.timeout.at : now + (ws.timeout.afterMs ?? 0);
  }
  for (const b of ws.branches) {
    const n = await exec(tx, UPSERT_ACTIVE_WAIT, [
      rec.client,
      b.token,
      rec.id,
      sd.name,
      timeoutAt === undefined ? null : ts(timeoutAt),
      b.meta.assigneeRole ?? null,
      b.meta.assigneePrincipal ?? null,
      b.meta.label ?? null,
      ts(now),
    ]);
    if (n === 0) {
      return endRun(core, ctx, t, rec, "FAILED", Codes.TOKEN_IN_USE, `Wait token "${b.token}" is owned by another active workflow.`, "", now);
    }
  }

  // Look again. A resume of a token the run claimed beforehand that committed since the first look saw a run
  // that was not waiting yet, so it wrote no wake-up. From here on this transaction holds the wait rows: any
  // later resume waits for it and then sees a waiting run.
  const arrived = await takeSignal(core, ctx, t, rec, def, sd, facts, ws, startedAt, began);
  if (arrived !== undefined) return arrived;

  const nextSeq = timeoutAt !== undefined ? rec.dispatchSeq + 1 : rec.dispatchSeq;
  await exec(
    tx,
    `UPDATE fw_workflow_runs
     SET state = 'WAITING', stage = $3, wake_at = $4::timestamptz, dispatch_seq = $5, state_attempts = 0, updated_at = $6::timestamptz
     WHERE id = $1 AND client_id = $2`,
    [rec.id, rec.client, sd.stage === "" ? null : sd.stage, timeoutAt === undefined ? null : ts(timeoutAt), nextSeq, ts(now)],
  );
  rec.state = "WAITING";
  rec.stage = sd.stage;
  rec.wakeAt = timeoutAt;
  rec.dispatchSeq = nextSeq;

  const nextTransSeq = rec.transitions + 1;
  await exec(tx, INSERT_TRANSITION, [
    rec.id,
    nextTransSeq,
    rec.client,
    sd.name,
    sd.kind,
    "WAIT",
    null,
    tokens[0] ?? null,
    1,
    null,
    null,
    null,
    null,
    ts(startedAt),
    ts(now),
    now - startedAt,
  ]);
  await exec(tx, "UPDATE fw_workflow_runs SET transitions = $3 WHERE id = $1 AND client_id = $2", [rec.id, rec.client, nextTransSeq]);
  rec.transitions = nextTransSeq;

  if (timeoutAt !== undefined) {
    const job = wakeJob(core, rec.workflow, rec.id, nextSeq, hopTime(core, now, timeoutAt));
    await writeOrThrow(core, tx, runCtx(ctx, rec), [job], now);
  }
  await pushChanged(core, ctx, t, rec, now, true);
  await t.commit();
  core.metrics.transitions.labels(rec.workflow, sd.name, "wait").inc();
  return { ...idle(ACK), workflow: rec.workflow, state: "WAITING", current: rec.currentState, changed: true };
}

/**
 * Takes the oldest signal stored for one of the wait's tokens: consumes it, ends the wait and runs the
 * signal's handler, all in `t`. Undefined when no signal is stored.
 */
async function takeSignal(
  core: EngineCore,
  ctx: Context,
  t: Txn,
  rec: RunRecord,
  def: WorkflowDef,
  sd: StateDef,
  facts: RunFacts,
  ws: ErasedWait,
  startedAt: number,
  began: number,
): Promise<Turn | undefined> {
  const tx = t.tx;
  const tokens = ws.branches.map((b) => b.token);
  const sig = (await rows(tx, selectNextResume(tokens.length), [rec.id, ...tokens]))[0];
  if (sig === undefined) return undefined;
  const token = str(sig["token"]);
  const seq = Number(sig["seq"]);
  const now = core.clock.now();
  await exec(tx, MARK_RESUME_CONSUMED, [rec.id, token, seq, ts(now)]);
  await endWait(tx, rec, ws, tokens, now);
  if (rec.state === "WAITING") {
    core.metrics.waitTime.labels(rec.workflow, sd.name).recordSeconds(secs(now - rec.updatedAt));
  }
  const resumeTp = str(sig["traceparent"]);
  if (resumeTp !== "") currentSpan()?.setAttr(attrStr("fw.workflow.resume_traceparent", resumeTp));
  const resumedBy = str(sig["resumed_by"]);
  const rawPayload = sig["payload"] === null || sig["payload"] === undefined ? undefined : str(sig["payload"]);
  let tr: ErasedTransition | undefined;
  let failure: unknown;
  try {
    // the last of two branches with one token, as a map of them would have it
    const branch = ws.branches.findLast((b) => b.token === token);
    if (branch === undefined) throw new Error("workflow: a signal for a token the state does not wait for");
    tr = await inHandlersTx(tx, (own) => branch.handle(facts, own, token, resumedBy === "" ? undefined : resumedBy, rawPayload));
  } catch (e: unknown) {
    failure = e;
  }
  const finishedAt = core.clock.now();
  if (tr === undefined) {
    await t.close();
    return handleStateFailure(core, ctx, rec, def, sd, failure, startedAt, finishedAt);
  }
  return applyTransition(core, ctx, t, rec, def, sd, tr, token, resumedBy, startedAt, finishedAt, began);
}

/**
 * Ends the wait `ws` of `rec` (a signal taken or its timeout), in the transition's transaction. By
 * default its tokens are released and every other signal stored for them is discarded (marked
 * consumed, no handler runs), so a stale or repeated decision never answers a later wait. A wait
 * declared with `keepTokens()` keeps them on the run, not waiting, with their stored signals, until
 * the run ends; a token the wait took on entry without a row of its own is claimed for the run.
 */
async function endWait(tx: Tx, rec: RunRecord, ws: ErasedWait, tokens: readonly string[], now: number): Promise<void> {
  if (ws.keepTokens) {
    for (const tok of tokens) await exec(tx, INSERT_CLAIM_WAIT, [rec.client, tok, rec.id, ts(now)]);
    await exec(tx, CLEAR_WAITING_STATE, [rec.id]);
    return;
  }
  await exec(tx, releaseWaitTokens(tokens.length), [rec.id, ...tokens]);
  await exec(tx, discardResumes(tokens.length), [rec.id, ts(now), ...tokens]);
}

function applyTransition(
  core: EngineCore,
  ctx: Context,
  t: Txn,
  rec: RunRecord,
  def: WorkflowDef,
  sd: StateDef,
  tr: ErasedTransition,
  sigToken: string,
  actor: string,
  startedAt: number,
  finishedAt: number,
  began: number,
): Promise<Turn> {
  let outcome = "GOTO";
  switch (tr.kind) {
    case "goto":
      if (sigToken !== "") outcome = "RESUMED";
      break;
    case "sleep":
      outcome = "SLEEP";
      break;
    case "complete":
      outcome = "COMPLETED";
      break;
    case "fail":
      outcome = "FAILED";
      break;
  }
  return applyTransitionWith(core, ctx, t, rec, def, sd, tr, sigToken, actor, outcome, false, false, startedAt, finishedAt, began);
}

async function applyTransitionWith(
  core: EngineCore,
  ctx: Context,
  t: Txn,
  rec: RunRecord,
  def: WorkflowDef,
  sd: StateDef,
  tr: ErasedTransition,
  sigToken: string,
  actor: string,
  outcome: string,
  isTimeout: boolean,
  isError: boolean,
  startedAt: number,
  finishedAt: number,
  began: number,
): Promise<Turn> {
  const tx = t.tx;
  if (byteLength(tr.dataJson) > core.maxPayload || byteLength(tr.outputJson) > core.maxPayload) {
    return endRun(core, ctx, t, rec, "FAILED", Codes.PAYLOAD_TOO_LARGE, "Workflow state data or output exceeded workflow.max-payload-bytes.", "", finishedAt);
  }
  const rctx = runCtx(ctx, rec);
  for (const [k, v] of Object.entries(tr.attrs)) {
    if (ATTR_NAME_PATTERN.test(k) && Buffer.byteLength(v, "utf8") <= 255) {
      await exec(tx, UPSERT_ATTR, [rec.id, k, rec.client, v, ts(finishedAt)]);
    }
  }
  if (tr.events.length > 0) {
    const written = await core.outbox.writeEvents(tx, rctx, tr.events, preciseOf(finishedAt));
    if (!written.ok) throw new DbFailure(written.error);
  }

  const nextTransSeq = rec.transitions + 1;
  const duration = finishedAt - startedAt;

  if (tr.kind === "complete") {
    if (!sd.terminal) {
      return endRun(core, ctx, t, rec, "FAILED", Codes.UNDECLARED_TRANSITION, `State "${sd.name}" returned complete but is not marked terminal.`, "", finishedAt);
    }
    rec.data = tr.dataJson;
    rec.output = tr.outputJson;
    await exec(tx, INSERT_TRANSITION, [
      rec.id, nextTransSeq, rec.client, sd.name, sd.kind, "COMPLETED", null, sigToken === "" ? null : sigToken,
      rec.stateAttempts + 1, null, null, null, actor === "" ? null : actor, ts(startedAt), ts(finishedAt), duration,
    ]);
    rec.transitions = nextTransSeq;
    core.metrics.transitions.labels(rec.workflow, sd.name, "completed").inc();
    return endRun(core, ctx, t, rec, "COMPLETED", "", "", actor, finishedAt);
  }

  if (tr.kind === "fail") {
    rec.data = tr.dataJson;
    await exec(tx, INSERT_TRANSITION, [
      rec.id, nextTransSeq, rec.client, sd.name, sd.kind, "FAILED", null, sigToken === "" ? null : sigToken,
      rec.stateAttempts + 1, tr.errorCode === "" ? null : tr.errorCode, tr.errorMessage === "" ? null : tr.errorMessage,
      null, actor === "" ? null : actor, ts(startedAt), ts(finishedAt), duration,
    ]);
    rec.transitions = nextTransSeq;
    core.metrics.transitions.labels(rec.workflow, sd.name, "failed").inc();
    return endRun(core, ctx, t, rec, "FAILED", tr.errorCode, tr.errorMessage, actor, finishedAt);
  }

  // goto or sleep
  if (!allowsTarget(sd, tr.next, isTimeout, isError)) {
    return endRun(core, ctx, t, rec, "FAILED", Codes.UNDECLARED_TRANSITION, `State "${sd.name}" attempted undeclared transition to "${tr.next}".`, "", finishedAt);
  }
  const nextSD = def.states.get(tr.next);
  if (nextSD === undefined) {
    return endRun(core, ctx, t, rec, "FAILED", Codes.UNKNOWN_STATE, `Target state "${tr.next}" is not defined.`, "", finishedAt);
  }
  await exec(tx, INSERT_TRANSITION, [
    rec.id, nextTransSeq, rec.client, sd.name, sd.kind, outcome, tr.next, sigToken === "" ? null : sigToken,
    rec.stateAttempts + 1, null, null, null, actor === "" ? null : actor, ts(startedAt), ts(finishedAt), duration,
  ]);

  let nextRunState: RunState = "RUNNING";
  let wakeAt: number | undefined;
  if (tr.kind === "sleep") {
    nextRunState = "SLEEPING";
    wakeAt = tr.sleepUntilAt !== undefined ? tr.sleepUntilAt : finishedAt + (tr.sleepMs ?? 0);
  }
  let nextSeq = rec.dispatchSeq;
  const handOver = tr.kind === "sleep" || core.budgetMs === 0 || finishedAt - began >= core.budgetMs;
  if (handOver) nextSeq++;

  await exec(
    tx,
    `UPDATE fw_workflow_runs
     SET state = $3, current_state = $4, stage = $5, data = $6::text::jsonb,
         transitions = $7, state_attempts = 0, wake_at = $8::timestamptz, dispatch_seq = $9,
         error_code = NULL, error_step = NULL, error_message = NULL, updated_at = $10::timestamptz
     WHERE id = $1 AND client_id = $2`,
    [
      rec.id, rec.client, nextRunState, tr.next, nextSD.stage === "" ? null : nextSD.stage, tr.dataJson,
      nextTransSeq, wakeAt === undefined ? null : ts(wakeAt), nextSeq, ts(finishedAt),
    ],
  );
  rec.state = nextRunState;
  rec.currentState = tr.next;
  rec.stage = nextSD.stage;
  rec.data = tr.dataJson;
  rec.transitions = nextTransSeq;
  rec.stateAttempts = 0;
  rec.wakeAt = wakeAt;
  rec.dispatchSeq = nextSeq;

  if (handOver) {
    const scheduled = wakeAt !== undefined ? hopTime(core, finishedAt, wakeAt) : undefined;
    const job = wakeJob(core, rec.workflow, rec.id, nextSeq, scheduled);
    await writeOrThrow(core, tx, rctx, [job], finishedAt);
  }
  await pushChanged(core, ctx, t, rec, finishedAt, tr.kind === "sleep");
  await t.commit();
  core.metrics.transitions.labels(rec.workflow, sd.name, "succeeded").inc();
  return {
    again: !handOver,
    answer: ACK,
    workflow: rec.workflow,
    state: nextRunState,
    current: tr.next,
    changed: true,
  };
}

/** A state failed: retry with backoff, enter the compensation state, or fail the run. */
async function handleStateFailure(
  core: EngineCore,
  ctx: Context,
  rec: RunRecord,
  def: WorkflowDef,
  sd: StateDef,
  stateErr: unknown,
  startedAt: number,
  finishedAt: number,
): Promise<Turn> {
  return recordOutcome(core, ctx, rec, async (t, fresh) => {
    const tx = t.tx;
    const isFatal = stateErr instanceof FatalError;
    const raDelay = stateErr instanceof RetryAfterError ? stateErr.delayMs : 0;
    const attempts = fresh.stateAttempts + 1;
    const errCode = isFatal && stateErr.code !== "" ? stateErr.code : Codes.STEP_FAILED;
    core.logger.warn(
      "workflow: a state attempt failed",
      {
        run: fresh.id,
        workflow: fresh.workflow,
        state: sd.name,
        attempt: attempts,
        max_attempts: sd.maxAttempts,
        fatal: isFatal,
        error_type: stateErr instanceof Error ? stateErr.name : typeof stateErr,
      },
      ctx,
    );
    const rctx = runCtx(ctx, fresh);
    const duration = finishedAt - startedAt;

    if (!isFatal && attempts < sd.maxAttempts) {
      const delay = raDelay > 0 ? raDelay : backoffFor(sd, attempts);
      const wakeAt = finishedAt + delay;
      const nextSeq = fresh.dispatchSeq + 1;
      const nextTransSeq = fresh.transitions + 1;
      await exec(tx, INSERT_TRANSITION, [
        fresh.id, nextTransSeq, fresh.client, sd.name, sd.kind, "RETRY", null, null, attempts, errCode, null, null, null,
        ts(startedAt), ts(finishedAt), duration,
      ]);
      await exec(
        tx,
        `UPDATE fw_workflow_runs
         SET state = 'RETRYING', state_attempts = $3, transitions = $4, wake_at = $5::timestamptz, dispatch_seq = $6, updated_at = $7::timestamptz
         WHERE id = $1 AND client_id = $2`,
        [fresh.id, fresh.client, attempts, nextTransSeq, ts(wakeAt), nextSeq, ts(finishedAt)],
      );
      const job = wakeJob(core, fresh.workflow, fresh.id, nextSeq, hopTime(core, finishedAt, wakeAt));
      await writeOrThrow(core, tx, rctx, [job], finishedAt);
      fresh.state = "RETRYING";
      fresh.transitions = nextTransSeq;
      await pushChanged(core, ctx, t, fresh, finishedAt, true);
      await t.commit();
      core.metrics.transitions.labels(fresh.workflow, sd.name, "retry").inc();
      return { ...idle(ACK), workflow: fresh.workflow, state: "RETRYING", current: fresh.currentState, changed: true };
    }

    const comp = sd.errorTarget !== "" ? def.states.get(sd.errorTarget) : undefined;
    if (comp !== undefined) {
      const nextTransSeq = fresh.transitions + 1;
      const nextSeq = fresh.dispatchSeq + 1;
      await exec(tx, INSERT_TRANSITION, [
        fresh.id, nextTransSeq, fresh.client, sd.name, sd.kind, "FAILED", sd.errorTarget, null, attempts, errCode,
        "State failed permanently; entering compensation state.", null, null, ts(startedAt), ts(finishedAt), duration,
      ]);
      await exec(
        tx,
        `UPDATE fw_workflow_runs
         SET state = 'RUNNING', current_state = $3, stage = $4, transitions = $5,
             state_attempts = 0, wake_at = NULL, dispatch_seq = $6,
             error_code = $7, error_step = $8, error_message = $9, updated_at = $10::timestamptz
         WHERE id = $1 AND client_id = $2`,
        [
          fresh.id, fresh.client, sd.errorTarget, comp.stage === "" ? null : comp.stage, nextTransSeq, nextSeq,
          errCode, sd.name, "State failed permanently.", ts(finishedAt),
        ],
      );
      const job = wakeJob(core, fresh.workflow, fresh.id, nextSeq);
      await writeOrThrow(core, tx, rctx, [job], finishedAt);
      fresh.state = "RUNNING";
      fresh.currentState = sd.errorTarget;
      fresh.stage = comp.stage;
      fresh.transitions = nextTransSeq;
      await pushChanged(core, ctx, t, fresh, finishedAt, true);
      await t.commit();
      core.metrics.transitions.labels(fresh.workflow, sd.name, "failed").inc();
      return { ...idle(ACK), workflow: fresh.workflow, state: "RUNNING", current: sd.errorTarget, changed: true };
    }

    // a Fatal error ends the state at once; only a state whose retries ran out has exhausted them
    const failMsg = isFatal ? "State failed permanently." : "State failed after exhausting retries.";
    const nextTransSeq = fresh.transitions + 1;
    await exec(tx, INSERT_TRANSITION, [
      fresh.id, nextTransSeq, fresh.client, sd.name, sd.kind, "FAILED", null, null, attempts, errCode,
      failMsg, null, null, ts(startedAt), ts(finishedAt), duration,
    ]);
    fresh.transitions = nextTransSeq;
    fresh.stateAttempts = attempts;
    core.metrics.transitions.labels(fresh.workflow, sd.name, "failed").inc();
    return endRun(core, ctx, t, fresh, "FAILED", errCode, failMsg, "", finishedAt);
  });
}

/**
 * Ends the run for a reason of the engine's own, not a state's outcome (a cancel, the overall
 * deadline, the maximum number of transitions): one SYSTEM ledger row at the current state,
 * counted in `transitions`, and no `error_step`, since no state's own execution failed (workflows
 * contract section 9, "The record of an ending").
 */
async function endBySystem(
  core: EngineCore,
  ctx: Context,
  t: Txn,
  rec: RunRecord,
  terminal: "FAILED" | "CANCELLED",
  errCode: string,
  errMsg: string,
  actor: string,
  now: number,
): Promise<Turn> {
  const seq = rec.transitions + 1;
  await exec(t.tx, INSERT_TRANSITION, [
    rec.id, seq, rec.client, rec.currentState, "SYSTEM", terminal, null, null, 1, errCode === "" ? null : errCode,
    errMsg === "" ? null : errMsg, null, actor === "" ? null : actor, ts(now), ts(now), 0,
  ]);
  rec.transitions = seq;
  return endRun(core, ctx, t, rec, terminal, errCode, errMsg, actor, now, "");
}

/**
 * Moves the run into a terminal state, releases its keys and writes the end event, in `t`.
 * `errorStep` defaults to the current state of a FAILED run.
 */
export async function endRun(
  core: EngineCore,
  ctx: Context,
  t: Txn,
  rec: RunRecord,
  terminal: "COMPLETED" | "FAILED" | "CANCELLED",
  errCode: string,
  errMsg: string,
  actor: string,
  now: number,
  errorStep: string = terminal === "FAILED" ? rec.currentState : "",
): Promise<Turn> {
  const tx = t.tx;
  const purge = rec.purgeWhenFinished;
  await exec(
    tx,
    `UPDATE fw_workflow_runs
     SET state = $3, transitions = $4, state_attempts = $5, wake_at = NULL,
         finished_at = $6::timestamptz, updated_at = $6::timestamptz, purged_at = $7::timestamptz,
         input = $8::text::jsonb, data = $9::text::jsonb, output = $10::text::jsonb,
         error_code = $11, error_step = $12, error_message = $13
     WHERE id = $1 AND client_id = $2`,
    [
      rec.id, rec.client, terminal, rec.transitions, rec.stateAttempts, ts(now),
      purge ? ts(now) : null,
      purge ? null : (rec.input ?? null),
      purge ? null : (rec.data ?? null),
      purge ? null : (rec.output ?? null),
      errCode === "" ? null : errCode,
      errorStep === "" ? null : errorStep,
      errMsg === "" ? null : errMsg,
    ],
  );
  await exec(tx, DELETE_UNIQUE_KEYS_BY_RUN, [rec.id]);
  await exec(tx, DELETE_WAITS_BY_RUN, [rec.id]);
  if (purge) {
    await exec(tx, PURGE_RESUMES, [rec.id]);
    await exec(tx, PURGE_TRANSITIONS, [rec.id]);
  }
  rec.state = terminal;
  rec.finishedAt = now;
  await emitEnded(core, ctx, tx, rec, errCode, now);
  await pushChanged(core, ctx, t, rec, now, true);
  await t.commit();
  core.metrics.finished.labels(rec.workflow, terminal).inc();
  core.logger.info(
    "workflow finished",
    {
      run: rec.id,
      workflow: rec.workflow,
      state: terminal,
      current_state: rec.currentState,
      transitions: rec.transitions,
      error_code: errCode,
      took_ms: now - rec.createdAt,
    },
    ctx,
  );
  return { ...idle(ACK), workflow: rec.workflow, state: terminal, current: rec.currentState, changed: true };
}
