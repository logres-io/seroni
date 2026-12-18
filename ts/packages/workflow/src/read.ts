import {
  ClientId,
  createContext,
  err,
  instantFromMillis,
  ok,
  type Context,
  type Instant,
  type Result,
} from "@seroni/core";
import {
  businessRuleError,
  conflictError,
  internalUseCaseError,
  notFoundError,
  validationUseCaseError,
  type UseCaseError,
} from "@seroni/usecase";
import { Codes, isTerminal, type RunState } from "./constants.ts";
import type { EngineCore } from "./core.ts";
import { mermaidForRunOf, mermaidOf, type Stage, type WorkflowDef } from "./definition.ts";
import { DbFailure, Txn, bool, exec, inTxn, ms, num, optNum, rows, str, ts } from "./db.ts";
import { preciseOf, wakeJob, writeJobs } from "./jobs.ts";
import { byteLength } from "./json.ts";
import { deliverSignalInTx, markCancelInTx } from "./plan.ts";
import {
  INSERT_TRANSITION,
  LOCK_RUN,
  RUN_COLUMNS_NO_JSON,
  SELECT_ATTRS,
  SELECT_RUN,
  SELECT_RUN_ANY_CLIENT,
  toRecord,
  type RunRecord,
} from "./record.ts";
import type { Tx } from "@seroni/db";

const at = (v: number | undefined): Instant | undefined => (v === undefined ? undefined : instantFromMillis(v));

/** One active wait token owned by a run. */
export interface WaitView {
  readonly token: string;
  readonly stateName?: string;
  readonly waiting: boolean;
  readonly timeoutAt?: Instant;
  readonly assigneeRole?: string;
  readonly assigneePrincipal?: string;
  readonly label?: string;
  readonly createdAt: Instant;
}

/** The safe view of a run: never its input, data, output or payloads (see `payload`). */
export interface RunView {
  readonly id: string;
  readonly clientId: string;
  readonly workflow: string;
  readonly version: number;
  readonly state: RunState;
  readonly currentState: string;
  readonly stage?: string;
  readonly stages?: readonly Stage[];
  readonly startedBy?: string;
  readonly correlationId: string;
  readonly transitions: number;
  readonly stateAttempts: number;
  readonly wakeAt?: Instant;
  readonly createdAt: Instant;
  readonly startedAt?: Instant;
  readonly updatedAt: Instant;
  readonly finishedAt?: Instant;
  readonly deadlineAt?: Instant;
  readonly cancelRequested: boolean;
  readonly cancelReason?: string;
  readonly purgeWhenFinished: boolean;
  readonly purged: boolean;
  readonly errorCode?: string;
  readonly errorStep?: string;
  readonly errorMessage?: string;
  readonly attributes?: Readonly<Record<string, string>>;
  readonly activeWaits?: readonly WaitView[];
  /** The push topic of the run's changes (`{application}:workflow:{run}`); absent when the module has no push module or the topic would not pass the push topic check. */
  readonly topic?: string;
}

/** One immutable entry of a run's execution waterfall. */
export interface TransitionView {
  readonly seq: number;
  readonly stateName: string;
  readonly stateKind: string;
  readonly outcome: string;
  readonly nextState?: string;
  readonly signalToken?: string;
  readonly attempts: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly actorId?: string;
  readonly startedAt: Instant;
  readonly finishedAt: Instant;
  readonly durationMs: number;
}

export interface RunDetail {
  readonly run: RunView;
  readonly transitions: readonly TransitionView[];
  /** The definition's Mermaid diagram with the run's visited, current and failed states marked. */
  readonly mermaid?: string;
}

/** Sensitive payloads of a run, answered only to a caller that holds the inspect-payload permission. */
export interface PayloadView {
  readonly runId: string;
  readonly purged: boolean;
  readonly input?: unknown;
  readonly data?: unknown;
  readonly pinnedFlags?: unknown;
  readonly output?: unknown;
}

export interface PendingWait {
  readonly runId: string;
  readonly workflow: string;
  readonly token: string;
  readonly stateName: string;
  readonly label?: string;
  readonly assigneeRole?: string;
  readonly assigneePrincipal?: string;
  readonly timeoutAt?: Instant;
  readonly createdAt: Instant;
  readonly attributes?: Readonly<Record<string, string>>;
}

export interface DefinitionSummary {
  readonly name: string;
  readonly description?: string;
  readonly version: number;
  readonly initialState: string;
  readonly states: readonly string[];
  readonly stages?: readonly Stage[];
  readonly purgeWhenFinished: boolean;
  readonly allowManualSignal: boolean;
  readonly mermaid: string;
}

export interface ListFilter {
  /** Another client's runs; only with `allClients`. */
  readonly clientId?: string;
  /** Lists across clients: set it only for a caller with a cross-client permission. */
  readonly allClients?: boolean;
  readonly workflow?: string;
  readonly state?: RunState;
  readonly attrName?: string;
  readonly attrValue?: string;
  /** Active runs whose wake time or deadline has passed. */
  readonly overdue?: boolean;
  readonly since?: Instant;
  /** The `nextCursor` of the previous page. */
  readonly after?: string;
  readonly limit?: number;
}

export interface ListPage {
  readonly items: readonly RunView[];
  readonly nextCursor?: string;
}

export interface PendingWaitsFilter {
  readonly workflow?: string;
  readonly assigneeRole?: string;
  readonly assigneePrincipal?: string;
  readonly limit?: number;
}

type Out<T> = Promise<Result<T, UseCaseError>>;

async function guard<T>(core: EngineCore, body: () => Promise<Result<T, UseCaseError>>): Out<T> {
  try {
    return await body();
  } catch (e: unknown) {
    if (e instanceof DbFailure) {
      core.logger.error("workflow: a database statement failed", { kind: e.dbError.kind });
      return err(internalUseCaseError("DATABASE_ERROR", "the database failed"));
    }
    throw e;
  }
}

async function loadAttrs(core: EngineCore, id: string, client: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const r of await rows(core.db, SELECT_ATTRS, [id, client])) out[str(r["name"])] = str(r["value"]);
  return out;
}

async function loadWaits(core: EngineCore, id: string, client: string): Promise<WaitView[]> {
  const res = await rows(
    core.db,
    `SELECT token, COALESCE(state_name, '') AS state_name, waiting, ${ms("timeout_at", "timeout_at")},
            COALESCE(assignee_role, '') AS assignee_role, COALESCE(assignee_principal, '') AS assignee_principal,
            COALESCE(label, '') AS label, ${ms("created_at", "created_at")}
     FROM fw_workflow_waits WHERE run_id = $1 AND client_id = $2 ORDER BY created_at ASC`,
    [id, client],
  );
  return res.map((r) => ({
    token: str(r["token"]),
    ...(str(r["state_name"]) !== "" ? { stateName: str(r["state_name"]) } : {}),
    waiting: bool(r["waiting"]),
    ...(optNum(r["timeout_at"]) !== undefined ? { timeoutAt: at(optNum(r["timeout_at"])) as Instant } : {}),
    ...(str(r["assignee_role"]) !== "" ? { assigneeRole: str(r["assignee_role"]) } : {}),
    ...(str(r["assignee_principal"]) !== "" ? { assigneePrincipal: str(r["assignee_principal"]) } : {}),
    ...(str(r["label"]) !== "" ? { label: str(r["label"]) } : {}),
    createdAt: instantFromMillis(num(r["created_at"])),
  }));
}

async function loadTransitions(core: EngineCore, id: string, client: string): Promise<TransitionView[]> {
  const res = await rows(
    core.db,
    `SELECT seq, state_name, state_kind, outcome, COALESCE(next_state, '') AS next_state,
            COALESCE(signal_token, '') AS signal_token, attempts, COALESCE(error_code, '') AS error_code,
            COALESCE(error_message, '') AS error_message, COALESCE(actor_id, '') AS actor_id,
            ${ms("started_at", "started_at")}, ${ms("finished_at", "finished_at")}, duration_ms
     FROM fw_workflow_transitions WHERE run_id = $1 AND client_id = $2 ORDER BY seq ASC`,
    [id, client],
  );
  return res.map((r) => ({
    seq: num(r["seq"]),
    stateName: str(r["state_name"]),
    stateKind: str(r["state_kind"]),
    outcome: str(r["outcome"]),
    ...(str(r["next_state"]) !== "" ? { nextState: str(r["next_state"]) } : {}),
    ...(str(r["signal_token"]) !== "" ? { signalToken: str(r["signal_token"]) } : {}),
    attempts: num(r["attempts"]),
    ...(str(r["error_code"]) !== "" ? { errorCode: str(r["error_code"]) } : {}),
    ...(str(r["error_message"]) !== "" ? { errorMessage: str(r["error_message"]) } : {}),
    ...(str(r["actor_id"]) !== "" ? { actorId: str(r["actor_id"]) } : {}),
    startedAt: instantFromMillis(num(r["started_at"])),
    finishedAt: instantFromMillis(num(r["finished_at"])),
    durationMs: num(r["duration_ms"]),
  }));
}

const TOPIC_APPLICATION = /^[a-z][a-z0-9-]*$/;
const TOPIC_SEGMENT = /^[0-9A-Za-z_.-]+$/;

/** `{application}:workflow:{run}` when the module was built with pushes and the topic passes the push topic check (Go's `topic()`); undefined otherwise. */
function topicOf(core: EngineCore, runId: string): string | undefined {
  if (core.pushes === undefined) return undefined;
  const app = core.pushes.application;
  const topic = `${app}:workflow:${runId}`;
  if (topic.length > 255 || !TOPIC_APPLICATION.test(app) || !TOPIC_SEGMENT.test(runId)) return undefined;
  return topic;
}

async function buildRunView(core: EngineCore, rec: RunRecord): Promise<RunView> {
  const [attrs, waits] = await Promise.all([loadAttrs(core, rec.id, rec.client), loadWaits(core, rec.id, rec.client)]);
  const def = core.defs.get(rec.workflow);
  const stages = def !== undefined && def.spec.stages.length > 0 ? [...def.spec.stages] : undefined;
  const topic = topicOf(core, rec.id);
  return {
    id: rec.id,
    clientId: rec.client,
    workflow: rec.workflow,
    version: rec.version,
    state: rec.state,
    currentState: rec.currentState,
    ...(rec.stage !== "" ? { stage: rec.stage } : {}),
    ...(stages !== undefined ? { stages } : {}),
    ...(rec.startedBy !== "" ? { startedBy: rec.startedBy } : {}),
    correlationId: rec.correlation,
    transitions: rec.transitions,
    stateAttempts: rec.stateAttempts,
    ...(rec.wakeAt !== undefined ? { wakeAt: instantFromMillis(rec.wakeAt) } : {}),
    createdAt: instantFromMillis(rec.createdAt),
    ...(rec.startedAt !== undefined ? { startedAt: instantFromMillis(rec.startedAt) } : {}),
    updatedAt: instantFromMillis(rec.updatedAt),
    ...(rec.finishedAt !== undefined ? { finishedAt: instantFromMillis(rec.finishedAt) } : {}),
    ...(rec.deadlineAt !== undefined ? { deadlineAt: instantFromMillis(rec.deadlineAt) } : {}),
    cancelRequested: rec.cancelAt !== undefined,
    ...(rec.cancelReason !== "" ? { cancelReason: rec.cancelReason } : {}),
    purgeWhenFinished: rec.purgeWhenFinished,
    purged: rec.purgedAt !== undefined,
    ...(rec.errorCode !== "" ? { errorCode: rec.errorCode } : {}),
    ...(rec.errorStep !== "" ? { errorStep: rec.errorStep } : {}),
    ...(rec.errorMessage !== "" ? { errorMessage: rec.errorMessage } : {}),
    ...(Object.keys(attrs).length > 0 ? { attributes: attrs } : {}),
    ...(waits.length > 0 ? { activeWaits: waits } : {}),
    ...(topic !== undefined ? { topic } : {}),
  };
}

async function findRun(
  core: EngineCore,
  q: Pick<Tx, "query" | "execute">,
  ctx: Context,
  runId: string,
  allClients: boolean,
): Promise<RunRecord | undefined> {
  void core;
  const r = allClients ? await rows(q, SELECT_RUN_ANY_CLIENT, [runId]) : await rows(q, SELECT_RUN, [runId, ctx.client]);
  const row = r[0];
  return row === undefined ? undefined : toRecord(row);
}

/** The safe view of a run of `ctx`'s client; `undefined` when the client has no such run. */
export function viewRun(core: EngineCore, ctx: Context, runId: string, allClients = false): Out<RunView | undefined> {
  return guard(core, async () => {
    const rec = await findRun(core, core.db, ctx, runId, allClients);
    return ok(rec === undefined ? undefined : await buildRunView(core, rec));
  });
}

/** A run's view, its transition waterfall and its run-highlighted Mermaid diagram. */
export function detailRun(core: EngineCore, ctx: Context, runId: string, allClients = false): Out<RunDetail | undefined> {
  return guard(core, async () => {
    const rec = await findRun(core, core.db, ctx, runId, allClients);
    if (rec === undefined) return ok(undefined);
    const run = await buildRunView(core, rec);
    const transitions = await loadTransitions(core, rec.id, rec.client);
    const def = core.defs.get(rec.workflow);
    const mermaid =
      def === undefined
        ? undefined
        : mermaidForRunOf(
            def.spec,
            def.stateOrder,
            def.states,
            { state: rec.state, currentState: rec.currentState },
            transitions.map((t) => t.stateName),
          );
    return ok({ run, transitions, ...(mermaid !== undefined ? { mermaid } : {}) });
  });
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * A run's input, durable data, pinned flags and output. The caller MUST have checked the
 * inspect-payload permission and answer `Cache-Control: no-store`. Every reveal writes an audit row
 * (`InspectWorkflowPayload`).
 */
export function payloadOf(core: EngineCore, ctx: Context, runId: string, allClients = false): Out<PayloadView | undefined> {
  return guard(core, async () => {
    const rec = await findRun(core, core.db, ctx, runId, allClients);
    if (rec === undefined) return ok(undefined);
    await inTxn(core.db, async (t) => {
      const now = core.clock.now();
      const written = await core.outbox.writeAudit(
        t.tx,
        clientCtx(ctx, rec.client),
        {
          entityType: "WorkflowRun",
          entityId: rec.id,
          operation: "InspectWorkflowPayload",
          source: core.application,
        },
        preciseOf(now),
      );
      if (!written.ok) throw new DbFailure(written.error);
      await t.commit();
    });
    const input = parseJson(rec.input);
    const data = parseJson(rec.data);
    const flags = parseJson(rec.pinnedFlags);
    const output = parseJson(rec.output);
    return ok({
      runId: rec.id,
      purged: rec.purgedAt !== undefined,
      ...(input !== undefined ? { input } : {}),
      ...(data !== undefined ? { data } : {}),
      ...(flags !== undefined ? { pinnedFlags: flags } : {}),
      ...(output !== undefined ? { output } : {}),
    });
  });
}

function clientCtx(ctx: Context, client: string): Context {
  const c = ClientId.parse(client);
  return createContext({
    client: c.ok ? c.value : ctx.client,
    correlation: ctx.correlation,
    ...(ctx.principal !== undefined ? { principal: ctx.principal } : {}),
    ...(ctx.application !== undefined ? { application: ctx.application } : {}),
  });
}

/** A cursor page of runs, newest first. */
export function listRuns(core: EngineCore, ctx: Context, f: ListFilter = {}): Out<ListPage> {
  return guard(core, async () => {
    let limit = f.limit ?? 25;
    if (limit <= 0) limit = 25;
    if (limit > 200) limit = 200;
    const where: string[] = [];
    const args: (string | number)[] = [];
    const add = (v: string | number): string => {
      args.push(v);
      return `$${args.length}`;
    };
    if (f.allClients !== true) where.push(`client_id = ${add(ctx.client)}`);
    else if (f.clientId !== undefined && f.clientId !== "") where.push(`client_id = ${add(f.clientId)}`);
    if (f.workflow !== undefined && f.workflow !== "") where.push(`workflow = ${add(f.workflow)}`);
    if (f.state !== undefined) where.push(`state = ${add(f.state)}`);
    if (f.overdue === true) {
      const now = add(ts(core.clock.now()));
      where.push(
        `state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED') AND ((wake_at IS NOT NULL AND wake_at < ${now}::timestamptz) OR (deadline_at IS NOT NULL AND deadline_at < ${now}::timestamptz))`,
      );
    }
    if (f.since !== undefined) where.push(`created_at >= ${add(ts(f.since))}::timestamptz`);
    if (f.after !== undefined && f.after !== "") where.push(`id < ${add(f.after)}`);
    if (f.attrName !== undefined && f.attrName !== "") {
      const name = add(f.attrName);
      if (f.attrValue !== undefined && f.attrValue !== "") {
        const val = add(f.attrValue);
        where.push(
          `EXISTS (SELECT 1 FROM fw_workflow_attributes a WHERE a.run_id = fw_workflow_runs.id AND a.client_id = fw_workflow_runs.client_id AND a.name = ${name} AND a.value = ${val})`,
        );
      } else {
        where.push(
          `EXISTS (SELECT 1 FROM fw_workflow_attributes a WHERE a.run_id = fw_workflow_runs.id AND a.client_id = fw_workflow_runs.client_id AND a.name = ${name})`,
        );
      }
    }
    const sql = `SELECT ${RUN_COLUMNS_NO_JSON} FROM fw_workflow_runs${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ${add(limit + 1)}`;
    let recs = (await rows(core.db, sql, args)).map(toRecord);
    let nextCursor: string | undefined;
    if (recs.length > limit) {
      recs = recs.slice(0, limit);
      nextCursor = recs[recs.length - 1]?.id;
    }
    const items: RunView[] = [];
    for (const rec of recs) items.push(await buildRunView(core, rec));
    return ok({ items, ...(nextCursor !== undefined ? { nextCursor } : {}) });
  });
}

/** Active waiting tasks of `ctx`'s client, soonest timeout first: the data of an approval inbox. */
export function pendingWaits(core: EngineCore, ctx: Context, f: PendingWaitsFilter = {}): Out<readonly PendingWait[]> {
  return guard(core, async () => {
    let limit = f.limit ?? 50;
    if (limit <= 0) limit = 50;
    if (limit > 200) limit = 200;
    const where = ["w.client_id = $1", "w.waiting = TRUE", "r.state = 'WAITING'"];
    const args: (string | number)[] = [ctx.client];
    const add = (v: string | number): string => {
      args.push(v);
      return `$${args.length}`;
    };
    if (f.workflow !== undefined && f.workflow !== "") where.push(`r.workflow = ${add(f.workflow)}`);
    if (f.assigneeRole !== undefined && f.assigneeRole !== "") where.push(`w.assignee_role = ${add(f.assigneeRole)}`);
    if (f.assigneePrincipal !== undefined && f.assigneePrincipal !== "") {
      where.push(`w.assignee_principal = ${add(f.assigneePrincipal)}`);
    }
    const sql = `SELECT w.run_id, r.workflow, w.token, COALESCE(w.state_name, '') AS state_name, COALESCE(w.label, '') AS label,
        COALESCE(w.assignee_role, '') AS assignee_role, COALESCE(w.assignee_principal, '') AS assignee_principal,
        ${ms("w.timeout_at", "timeout_at")}, ${ms("w.created_at", "created_at")}
      FROM fw_workflow_waits w
      JOIN fw_workflow_runs r ON r.id = w.run_id AND r.client_id = w.client_id
      WHERE ${where.join(" AND ")}
      ORDER BY w.timeout_at ASC NULLS LAST, w.created_at ASC
      LIMIT ${add(limit)}`;
    const out: PendingWait[] = [];
    for (const r of await rows(core.db, sql, args)) {
      const attrs = await loadAttrs(core, str(r["run_id"]), ctx.client);
      out.push({
        runId: str(r["run_id"]),
        workflow: str(r["workflow"]),
        token: str(r["token"]),
        stateName: str(r["state_name"]),
        ...(str(r["label"]) !== "" ? { label: str(r["label"]) } : {}),
        ...(str(r["assignee_role"]) !== "" ? { assigneeRole: str(r["assignee_role"]) } : {}),
        ...(str(r["assignee_principal"]) !== "" ? { assigneePrincipal: str(r["assignee_principal"]) } : {}),
        ...(optNum(r["timeout_at"]) !== undefined ? { timeoutAt: at(optNum(r["timeout_at"])) as Instant } : {}),
        createdAt: instantFromMillis(num(r["created_at"])),
        ...(Object.keys(attrs).length > 0 ? { attributes: attrs } : {}),
      });
    }
    return ok(out);
  });
}

// ---- Operator interventions (audited) ----------------------------------------------------------

const notFound = (): UseCaseError => notFoundError(Codes.NOT_FOUND, "Workflow run not found.");

async function audit(
  core: EngineCore,
  tx: Tx,
  ctx: Context,
  rec: RunRecord,
  operation: string,
  data: Record<string, string> | undefined,
): Promise<void> {
  const written = await core.outbox.writeAudit(
    tx,
    clientCtx(ctx, rec.client),
    {
      entityType: "WorkflowRun",
      entityId: rec.id,
      operation,
      ...(data !== undefined ? { data } : {}),
      source: core.application,
    },
    preciseOf(core.clock.now()),
  );
  if (!written.ok) throw new DbFailure(written.error);
}

/**
 * Resets a FAILED, non-purged run to RUNNING at its failing state with attempts reset and writes
 * an immediate wake job; records a transition entry and an audit row (`OperatorRetryWorkflow`).
 */
export function operatorRetry(
  core: EngineCore,
  ctx: Context,
  runId: string,
  reason: string,
  allClients = false,
): Out<RunView> {
  return guard(core, async () => {
    const t = await Txn.begin(core.db);
    let rec: RunRecord | undefined;
    try {
      const lock = await rows(t.tx, LOCK_RUN, [runId]);
      const locked = lock[0]?.["locked"];
      if (!(locked === true || locked === "t" || locked === "true")) {
        return err(conflictError(Codes.BUSY, "This workflow run is currently advancing; try again."));
      }
      rec = await findRun(core, t.tx, ctx, runId, allClients);
      if (rec === undefined) return err(notFound());
      if (rec.state !== "FAILED") return err(businessRuleError(Codes.NOT_FAILED, "Only a failed workflow run can be retried."));
      if (rec.purgedAt !== undefined) return err(businessRuleError(Codes.PURGED, "A purged workflow run cannot be retried."));
      const now = core.clock.now();
      const nextSeq = rec.dispatchSeq + 1;
      const nextTransSeq = rec.transitions + 1;
      const actor = ctx.principal?.id ?? null;
      await exec(t.tx, INSERT_TRANSITION, [
        rec.id, nextTransSeq, rec.client, rec.currentState, "SYSTEM", "OPERATOR_RETRY", rec.currentState, null, 1, null,
        reason === "" ? null : reason, null, actor, ts(now), ts(now), 0,
      ]);
      await exec(
        t.tx,
        `UPDATE fw_workflow_runs
         SET state = 'RUNNING', transitions = $3, state_attempts = 0, wake_at = NULL,
             finished_at = NULL, error_code = NULL, error_step = NULL, error_message = NULL,
             dispatch_seq = $4, updated_at = $5::timestamptz
         WHERE id = $1 AND client_id = $2`,
        [rec.id, rec.client, nextTransSeq, nextSeq, ts(now)],
      );
      if (core.target !== "") {
        const job = wakeJob(core, rec.workflow, rec.id, nextSeq);
        const w = await writeJobs(core, t.tx, clientCtx(ctx, rec.client), [job], now);
        if (!w.ok) throw new DbFailure(w.error);
      }
      await audit(core, t.tx, ctx, rec, "OperatorRetryWorkflow", reason !== "" ? { reason } : undefined);
      await t.commit();
    } finally {
      await t.close();
    }
    const v = await findRun(core, core.db, ctx, runId, true);
    return v === undefined ? err(notFound()) : ok(await buildRunView(core, v));
  });
}

/** Marks an active run cancelled with `reason` and wakes it at once; audited (`OperatorCancelWorkflow`). */
export function operatorCancel(
  core: EngineCore,
  ctx: Context,
  runId: string,
  reason: string,
  allClients = false,
): Out<RunView> {
  return guard(core, async () => {
    await inTxn(core.db, async (t) => {
      const rec = await findRun(core, t.tx, ctx, runId, allClients);
      if (rec === undefined) throw new NotFound();
      const changed = await markCancelInTx(core, t.tx, clientCtx(ctx, rec.client), rec.client, rec.id, reason);
      if (changed) await audit(core, t.tx, ctx, rec, "OperatorCancelWorkflow", reason !== "" ? { reason } : undefined);
      await t.commit();
    }).catch((e: unknown) => {
      if (e instanceof NotFound) return undefined;
      throw e;
    });
    const v = await findRun(core, core.db, ctx, runId, allClients);
    return v === undefined ? err(notFound()) : ok(await buildRunView(core, v));
  });
}

class NotFound extends Error {}

/** Writes an immediate wake job for an active run, to recover one whose job was lost. */
export function operatorWake(core: EngineCore, ctx: Context, runId: string, allClients = false): Out<RunView> {
  return guard(core, async () => {
    const rec0 = await findRun(core, core.db, ctx, runId, allClients);
    if (rec0 === undefined) return err(notFound());
    if (isTerminal(rec0.state)) return ok(await buildRunView(core, rec0));
    await inTxn(core.db, async (t) => {
      const rec = await findRun(core, t.tx, ctx, runId, allClients);
      if (rec === undefined || isTerminal(rec.state)) return;
      const now = core.clock.now();
      const nextSeq = rec.dispatchSeq + 1;
      await exec(t.tx, "UPDATE fw_workflow_runs SET dispatch_seq = $3, updated_at = $4::timestamptz WHERE id = $1 AND client_id = $2", [
        rec.id, rec.client, nextSeq, ts(now),
      ]);
      if (core.target !== "") {
        const w = await writeJobs(core, t.tx, clientCtx(ctx, rec.client), [wakeJob(core, rec.workflow, rec.id, nextSeq)], now);
        if (!w.ok) throw new DbFailure(w.error);
      }
      await t.commit();
    });
    const v = await findRun(core, core.db, ctx, runId, allClients);
    return v === undefined ? err(notFound()) : ok(await buildRunView(core, v));
  });
}

/**
 * Delivers a manual signal to a waiting run of a kind that allows operator signals; audited
 * (`OperatorSignalWorkflow`, with the token and the reason).
 */
export function operatorSignal(
  core: EngineCore,
  ctx: Context,
  runId: string,
  token: string,
  payloadJson: string,
  reason: string,
  allClients = false,
): Out<RunView> {
  return guard(core, async () => {
    if (byteLength(payloadJson) > core.maxPayload) {
      return err(validationUseCaseError(Codes.PAYLOAD_TOO_LARGE, "Signal payload exceeds maximum allowed size."));
    }
    const t = await Txn.begin(core.db);
    try {
      const rec = await findRun(core, t.tx, ctx, runId, allClients);
      if (rec === undefined) return err(notFound());
      const def = core.defs.get(rec.workflow);
      if (def === undefined || !def.spec.allowManualSignal) {
        return err(businessRuleError(Codes.SIGNAL_NOT_ALLOWED, "Manual operator signalling is not enabled for this workflow kind."));
      }
      const delivered = await deliverSignalInTx(core, t.tx, clientCtx(ctx, rec.client), rec.client, token, payloadJson);
      if (!delivered) return err(notFoundError(Codes.WAIT_NOT_FOUND, "No active wait matches this token."));
      await audit(core, t.tx, ctx, rec, "OperatorSignalWorkflow", { token, reason });
      await t.commit();
    } finally {
      await t.close();
    }
    const v = await findRun(core, core.db, ctx, runId, true);
    return v === undefined ? err(notFound()) : ok(await buildRunView(core, v));
  });
}

export function definitionSummaries(core: EngineCore): DefinitionSummary[] {
  const out: DefinitionSummary[] = [];
  for (const def of core.defs.values()) out.push(summaryOf(def));
  return out;
}


export function summaryOf(def: WorkflowDef): DefinitionSummary {
  const sp = def.spec;
  return {
    name: sp.name,
    ...(sp.description !== "" ? { description: sp.description } : {}),
    version: sp.version,
    initialState: sp.initial,
    states: [...def.stateOrder],
    ...(sp.stages.length > 0 ? { stages: [...sp.stages] } : {}),
    purgeWhenFinished: sp.purgeWhenFinished,
    allowManualSignal: sp.allowManualSignal,
    mermaid: mermaidOf(sp, def.stateOrder, def.states),
  };
}
