import { err, ok, type Context, type Result } from "@seroni/core";
import type { DbError, Tx } from "@seroni/db";
import {
  andStep,
  businessRuleError,
  internalUseCaseError,
  notFoundError,
  validationUseCaseError,
  type DomainEvent,
  type Plan,
  type UseCaseError,
} from "@seroni/usecase";
import { current, formatTraceparent } from "@seroni/trace";
import { Codes, MAX_DEFAULT_TIMEOUT_MS } from "./constants.ts";
import type { EngineCore } from "./core.ts";
import { ATTR_NAME_PATTERN, type TokenRef, type WorkflowKind } from "./definition.ts";
import { DbFailure, exec, rows, str, ts } from "./db.ts";
import { deadlineJob, hopTime, wakeJob, writeJobs } from "./jobs.ts";
import { byteLength, toJson } from "./json.ts";
import {
  COUNT_ACTIVE,
  INSERT_CLAIM_WAIT,
  INSERT_RESUME,
  INSERT_RUN,
  INSERT_UNIQUE_KEY,
  LOCK_KIND,
  SELECT_NEXT_RESUME_SEQ,
  SELECT_UNIQUE_KEY,
  SELECT_WAIT_OWNER,
  UPSERT_ATTR,
} from "./record.ts";
import { num } from "./db.ts";

/** What a start may be told beyond the input. */
export interface StartOptions {
  /** At most one active run of the kind may hold this key per client (1 to 255 characters). */
  readonly uniqueKey?: string;
  /** With `uniqueKey`: a start that finds the key held is a no-op instead of `WORKFLOW_ALREADY_ACTIVE`. */
  readonly skipIfActive?: boolean;
  /**
   * Wait tokens the run holds from its start, so a signal sent before the run waits on one is
   * stored and taken when it does. A claimed token is held until the wait on it ends, then released
   * as any wait's token is (unless that wait keeps its tokens). Name a token by its typed
   * reference (`approval.for(id)`) or by its raw string.
   */
  readonly claim?: readonly (TokenRef<unknown> | string)[];
  /** Initial searchable attributes (names `[a-z][a-z0-9_.-]{0,62}`, values up to 255 bytes; non-sensitive). */
  readonly attrs?: Readonly<Record<string, string>>;
  /** Flag values frozen on the run (`pinnedBool` / `pinnedEnum`); resolve them from your flags before the start. */
  readonly pinned?: Readonly<Record<string, boolean | string>>;
  /** Overrides the kind's default timeout in ms; 0 means no overall deadline. */
  readonly timeoutMs?: number;
}

/** A run a use case is about to start; nothing exists until the plan it is added to commits. */
export interface Started {
  /** The id the run will have: `wfr_<TSID>`. */
  readonly id: string;
  /**
   * Adds the start step to `plan`. In the attempt's transaction it takes the kind's lock, refuses
   * with `BUSINESS_RULE` / `WORKFLOW_ALREADY_ACTIVE` or `WORKFLOW_LIMIT` when the start is not
   * allowed, inserts the run as QUEUED, and writes the wake job (and the deadline timer).
   */
  addTo<E extends DomainEvent>(plan: Plan<E>): Plan<E>;
}

/** A signal prepared for delivery; it commits with the plan it is added to. */
export interface Resumed {
  readonly token: string;
  addTo<E extends DomainEvent>(plan: Plan<E>): Plan<E>;
}

/** A cancel mark prepared for a run; it commits with the plan it is added to. */
export interface Cancelled {
  addTo<E extends DomainEvent>(plan: Plan<E>): Plan<E>;
}

function validation(code: string, message: string): UseCaseError {
  return validationUseCaseError(code, message);
}

function tokenOk(token: string): boolean {
  return token.trim() !== "" && token.length <= 255;
}

/** Maps a thrown `DbFailure` of a step's body to the `DbError` the runner expects. */
async function guarded(body: () => Promise<Result<void, UseCaseError>>): Promise<Result<void, UseCaseError | DbError>> {
  try {
    return await body();
  } catch (e: unknown) {
    if (e instanceof DbFailure) return err(e.dbError);
    throw e;
  }
}

function traceparentNow(): string | undefined {
  const sc = current();
  return sc === undefined ? undefined : formatTraceparent(sc);
}

export function startRun<I, D, O>(
  core: EngineCore,
  ctx: Context,
  kind: WorkflowKind<I, D, O>,
  input: I,
  opts: StartOptions = {},
): Result<Started, UseCaseError> {
  const def = core.defs.get(kind.name);
  if (def === undefined) {
    return err(
      internalUseCaseError(
        "WORKFLOW_NOT_REGISTERED",
        `the workflow '${kind.name}' is not registered (Workflows.register in the build function)`,
      ),
    );
  }
  if (core.target === "") {
    return err(
      internalUseCaseError(
        "WORKFLOW_NO_DELIVERY",
        "nothing delivers the workflows' dispatch jobs: in production the platform delivers them to the integration module's receivers (call serveWorkflows in the build function); build with localDelivery when APP_ENV is local or test",
      ),
    );
  }
  const uniqueKey = opts.uniqueKey === undefined ? "" : opts.uniqueKey.trim();
  if (opts.uniqueKey !== undefined && (uniqueKey === "" || uniqueKey.length > 255)) {
    return err(validation("WORKFLOW_OPTION_INVALID", "workflow: the unique key must be 1 to 255 characters"));
  }
  const claims: string[] = [];
  for (const raw of opts.claim ?? []) {
    const c = (typeof raw === "string" ? raw : raw.raw).trim();
    if (!tokenOk(c)) {
      return err(validation("WORKFLOW_OPTION_INVALID", "workflow: a claimed token must be 1 to 255 characters"));
    }
    claims.push(c);
  }
  for (const [k, v] of Object.entries(opts.attrs ?? {})) {
    if (!ATTR_NAME_PATTERN.test(k)) {
      return err(validation("WORKFLOW_OPTION_INVALID", `workflow: attribute name '${k}' must match [a-z][a-z0-9_.-]{0,62}`));
    }
    if (Buffer.byteLength(v, "utf8") > 255) {
      return err(validation("WORKFLOW_OPTION_INVALID", `workflow: attribute '${k}' value exceeds 255 bytes`));
    }
  }
  if (opts.timeoutMs !== undefined && (!(opts.timeoutMs >= 0) || opts.timeoutMs > MAX_DEFAULT_TIMEOUT_MS)) {
    return err(validation("WORKFLOW_OPTION_INVALID", "workflow: timeoutMs must be 0 to 365 days"));
  }

  let inputJson: string;
  try {
    inputJson = toJson(input);
  } catch {
    return err(internalUseCaseError("WORKFLOW_INPUT_INVALID", `the input of a '${kind.name}' workflow cannot be written as JSON`));
  }
  if (byteLength(inputJson) > core.maxPayload) {
    return err(validation(Codes.PAYLOAD_TOO_LARGE, "The workflow input exceeds the maximum allowed size."));
  }
  let dataJson: string;
  try {
    dataJson = def.initData(inputJson);
  } catch {
    return err(internalUseCaseError("WORKFLOW_INIT_FAILED", `the initial state data of '${kind.name}' could not be made from the input`));
  }
  if (byteLength(dataJson) > core.maxPayload) {
    return err(validation(Codes.PAYLOAD_TOO_LARGE, "The initial workflow state exceeds the maximum allowed size."));
  }
  const pinnedJson =
    opts.pinned !== undefined && Object.keys(opts.pinned).length > 0 ? toJson(opts.pinned) : undefined;

  const id: string = core.ids.next("wfr");
  const client = ctx.client;

  const write = (tx: Tx): Promise<Result<void, UseCaseError | DbError>> =>
    guarded(async () => {
      return startBody(core, tx, ctx, def.spec.name, id, inputJson, dataJson, pinnedJson, uniqueKey, opts, claims);
    });

  return ok({
    id,
    addTo: (plan) => andStep(plan, { client, write }),
  });
}

async function startBody(
  core: EngineCore,
  tx: Tx,
  ctx: Context,
  workflow: string,
  id: string,
  inputJson: string,
  dataJson: string,
  pinnedJson: string | undefined,
  uniqueKey: string,
  opts: StartOptions,
  claims: readonly string[],
): Promise<Result<void, UseCaseError>> {
  const def = core.defs.get(workflow);
  if (def === undefined) return err(internalUseCaseError("WORKFLOW_NOT_REGISTERED", `the workflow '${workflow}' is not registered`));
  const spec = def.spec;
  const client = ctx.client;
  await rows(tx, LOCK_KIND, [client, workflow]);
  const now = core.clock.now();

  if (uniqueKey !== "") {
    const n = await exec(tx, INSERT_UNIQUE_KEY, [client, workflow, uniqueKey, id, ts(now)]);
    if (n === 0) {
      if (opts.skipIfActive === true) return ok(undefined);
      const existing = (await rows(tx, SELECT_UNIQUE_KEY, [client, workflow, uniqueKey]))[0];
      return err(
        businessRuleError(Codes.ALREADY_ACTIVE, "An active workflow already exists for this key.", {
          workflow,
          uniqueKey,
          existingRunId: str(existing?.["run_id"]),
        }),
      );
    }
  }

  const active = num((await rows(tx, COUNT_ACTIVE, [client, workflow]))[0]?.["n"]);
  if (active >= spec.maxActive) {
    return err(
      businessRuleError(Codes.LIMIT, "Too many workflows of this kind are already active.", {
        workflow,
        limit: String(spec.maxActive),
      }),
    );
  }

  const timeout = opts.timeoutMs ?? spec.defaultTimeoutMs;
  const deadline = timeout > 0 ? now + timeout : undefined;
  const initial = def.states.get(spec.initial);
  const stage = initial !== undefined && initial.stage !== "" ? initial.stage : null;
  await exec(tx, INSERT_RUN, [
    id,
    client,
    workflow,
    spec.version,
    spec.initial,
    stage,
    ctx.principal?.id ?? null,
    ctx.correlation,
    traceparentNow() ?? null,
    ts(now),
    deadline === undefined ? null : ts(deadline),
    spec.purgeWhenFinished,
    inputJson,
    dataJson,
    pinnedJson ?? null,
  ]);

  for (const tok of claims) {
    const n = await exec(tx, INSERT_CLAIM_WAIT, [client, tok, id, ts(now)]);
    if (n === 0) {
      return err(businessRuleError(Codes.TOKEN_IN_USE, "Another active workflow already owns this wait token.", { token: tok }));
    }
  }
  for (const [k, v] of Object.entries(opts.attrs ?? {})) {
    await exec(tx, UPSERT_ATTR, [id, k, client, v, ts(now)]);
  }

  const jobs = [wakeJob(core, workflow, id, 1)];
  if (deadline !== undefined) jobs.push(deadlineJob(core, workflow, id, hopTime(core, now, deadline)));
  const written = await writeJobs(core, tx, ctx, jobs, now);
  if (!written.ok) throw new DbFailure(written.error);
  return ok(undefined);
}

/**
 * Prepares a signal for `token` in `ctx`'s client. Without `requireActive` a signal nobody waits
 * for is a no-op; with it the plan is refused with `NOT_FOUND` / `WORKFLOW_WAIT_NOT_FOUND`.
 */
export function resumeToken<T>(
  core: EngineCore,
  ctx: Context,
  token: TokenRef<T> | string,
  payload: T,
  opts: { readonly requireActive?: boolean } = {},
): Result<Resumed, UseCaseError> {
  const raw = (typeof token === "string" ? token : token.raw).trim();
  if (!tokenOk(raw)) {
    return err(validation("WORKFLOW_OPTION_INVALID", "workflow: the resume token must be 1 to 255 characters"));
  }
  let payloadJson: string;
  try {
    payloadJson = toJson(payload);
  } catch {
    return err(internalUseCaseError("WORKFLOW_INPUT_INVALID", "the signal payload cannot be written as JSON"));
  }
  if (byteLength(payloadJson) > core.maxPayload) {
    return err(validation(Codes.PAYLOAD_TOO_LARGE, "The signal payload exceeds the maximum allowed size."));
  }
  const write = (tx: Tx): Promise<Result<void, UseCaseError | DbError>> =>
    guarded(async () => {
      const delivered = await deliverSignalInTx(core, tx, ctx, ctx.client, raw, payloadJson);
      if (!delivered && opts.requireActive === true) {
        return err(notFoundError(Codes.WAIT_NOT_FOUND, "No active workflow is waiting for this signal."));
      }
      return ok(undefined);
    });
  return ok({
    token: raw,
    addTo: (plan) =>
      andStep(plan, { client: ctx.client, write }),
  });
}

/**
 * Appends a resume row for (client, token) and, when the owning run is WAITING, bumps its
 * `dispatch_seq` and writes an immediate wake job, all in `tx`. False when no active run owns the token.
 */
export async function deliverSignalInTx(
  core: EngineCore,
  tx: Tx,
  ctx: Context,
  client: string,
  token: string,
  payloadJson: string | undefined,
  ofRun?: string,
): Promise<boolean> {
  const owner = (await rows(tx, SELECT_WAIT_OWNER, [client, token]))[0];
  if (owner === undefined) return false;
  const runId = str(owner["run_id"]);
  if (ofRun !== undefined && runId !== ofRun) return false; // the token is another run's
  const waiting = owner["waiting"] === true || owner["waiting"] === "t" || owner["waiting"] === "true";
  const seq = num((await rows(tx, SELECT_NEXT_RESUME_SEQ, [runId, token]))[0]?.["seq"]);
  const now = core.clock.now();
  await exec(tx, INSERT_RESUME, [
    runId,
    token,
    seq,
    client,
    payloadJson ?? null,
    ctx.principal?.id ?? null,
    traceparentNow() ?? null,
    ts(now),
  ]);
  if (waiting) {
    const upd = (
      await rows(
        tx,
        `UPDATE fw_workflow_runs SET dispatch_seq = dispatch_seq + 1, updated_at = $3::timestamptz
         WHERE id = $1 AND client_id = $2 AND state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
         RETURNING workflow, dispatch_seq`,
        [runId, client, ts(now)],
      )
    )[0];
    if (upd !== undefined && core.target !== "") {
      const job = wakeJob(core, str(upd["workflow"]), runId, num(upd["dispatch_seq"]));
      const written = await writeJobs(core, tx, ctx, [job], now);
      if (!written.ok) throw new DbFailure(written.error);
    }
  }
  return true;
}

/** Prepares an atomic cancel mark on `runId` in `ctx`'s client and a wake job so a sleeping or waiting run ends at once. */
export function cancelRun(core: EngineCore, ctx: Context, runId: string, reason: string): Result<Cancelled, UseCaseError> {
  if (runId.trim() === "") {
    return err(validation("WORKFLOW_OPTION_INVALID", "workflow: cancel needs a run id"));
  }
  const write = (tx: Tx): Promise<Result<void, UseCaseError | DbError>> =>
    guarded(async () => {
      await markCancelInTx(core, tx, ctx, ctx.client, runId, reason.trim());
      return ok(undefined);
    });
  return ok({
    addTo: (plan) =>
      andStep(plan, { client: ctx.client, write }),
  });
}

/** Marks an active run cancel-requested and writes its wake job; false when there is no such active run. */
export async function markCancelInTx(
  core: EngineCore,
  tx: Tx,
  ctx: Context,
  client: string,
  runId: string,
  reason: string,
): Promise<boolean> {
  const now = core.clock.now();
  const upd = (
    await rows(
      tx,
      `UPDATE fw_workflow_runs
       SET cancel_requested_at = COALESCE(cancel_requested_at, $3::timestamptz),
           cancel_requested_by = COALESCE(cancel_requested_by, $4),
           cancel_reason = COALESCE(NULLIF($5, ''), cancel_reason),
           dispatch_seq = dispatch_seq + 1,
           updated_at = $3::timestamptz
       WHERE id = $1 AND client_id = $2 AND state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
       RETURNING workflow, dispatch_seq`,
      [runId, client, ts(now), ctx.principal?.id ?? null, reason],
    )
  )[0];
  if (upd === undefined) return false;
  if (core.target !== "") {
    const job = wakeJob(core, str(upd["workflow"]), runId, num(upd["dispatch_seq"]));
    const written = await writeJobs(core, tx, ctx, [job], now);
    if (!written.ok) throw new DbFailure(written.error);
  }
  return true;
}
