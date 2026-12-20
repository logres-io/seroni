import { err, ok, type Context, type Result } from "@seroni/core";
import type { DbError, Tx } from "@seroni/db";
import {
  andStep,
  businessRuleError,
  internalUseCaseError,
  validationUseCaseError,
  type DomainEvent,
  type Plan,
  type UseCaseError,
} from "@seroni/usecase";
import { AUDIT_ENTITY_TYPE, CODE_LIMIT, CODE_PARAMS_TOO_LARGE, ID_PREFIX } from "./constants.ts";
import type { RunsInner } from "./inner.ts";
import { deadlineJob, preciseOf, workJob } from "./jobs.ts";
import type { Kind } from "./kind.ts";
import { COUNT_ACTIVE, INSERT_RUN, LOCK_KIND, num } from "./record.ts";
import { formatMs } from "./util.ts";

/**
 * A run a use case is about to start: its id, and the one plan step that writes it. Nothing
 * exists until the plan the step is in commits.
 */
export interface Started {
  /** The id the run will have: `run_<TSID>`. Put it in the use case's event so the caller can answer where the run is. */
  readonly id: string;
  /**
   * Adds the start step to `plan`. In the attempt's transaction it refuses with `BUSINESS_RULE` /
   * `LONG_RUN_LIMIT` when the client already has the kind's `maxActive` runs queued or running,
   * inserts the record as QUEUED, and writes the work job and the deadline timer to the outbox.
   * The record and its jobs exist exactly when the use case's change committed.
   */
  addTo<E extends DomainEvent>(plan: Plan<E>): Plan<E>;
}

/**
 * Prepares a run of `kind` with `params`, for the client of `ctx`, started by `ctx`'s principal.
 * It writes nothing: a start whose step is in no plan starts nothing.
 *
 * It fails (INTERNAL) when the kind has no step function or nothing delivers the runs' jobs, and
 * with `VALIDATION` / `LONG_RUN_PARAMS_TOO_LARGE` when the parameters are larger than
 * `longrun.max-checkpoint-bytes`.
 */
export function startRun<P, C, R>(
  r: RunsInner,
  ctx: Context,
  kind: Kind<P, C, R>,
  params: P,
): Result<Started, UseCaseError> {
  const w = r.kinds.get(kind.name);
  if (w === undefined) {
    return err(
      internalUseCaseError(
        "LONG_RUN_KIND_UNHANDLED",
        `the kind '${kind.name}' has no step function in this application (Runs.handle in the build function)`,
      ),
    );
  }
  if (r.target === "") {
    return err(
      internalUseCaseError(
        "LONG_RUN_NO_DELIVERY",
        "nothing delivers the runs' dispatch jobs: in production the platform delivers them to the integration module's receivers (call serveLongRuns in the build function); build with localDelivery when APP_ENV is local or test",
      ),
    );
  }
  let text: string | undefined;
  try {
    text = JSON.stringify(params === undefined ? null : params);
  } catch {
    text = undefined;
  }
  if (text === undefined) {
    return err(
      internalUseCaseError(
        "LONG_RUN_PARAMS_INVALID",
        `the parameters of a '${kind.name}' run cannot be written as JSON`,
      ),
    );
  }
  if (Buffer.byteLength(text, "utf8") > r.maxCheckpoint) {
    return err(
      validationUseCaseError(CODE_PARAMS_TOO_LARGE, "The request is too large to be run in the background."),
    );
  }
  const spec = w.kind;
  const id = r.ids.next(ID_PREFIX);
  const principal = ctx.principal?.id;

  const write = async (tx: Tx): Promise<Result<void, UseCaseError | DbError>> => {
    const client = ctx.client;
    const locked = await tx.execute(LOCK_KIND, [client, spec.name]);
    if (!locked.ok) return locked;
    const counted = await tx.query(COUNT_ACTIVE, [client, spec.name]);
    if (!counted.ok) return counted;
    const active = num(counted.value.rows[0]?.["n"]);
    if (active >= spec.maxActive) {
      return err(
        businessRuleError(
          CODE_LIMIT,
          "Too many of these are already in progress. Wait for one to finish, or cancel one.",
          { kind: spec.name, limit: String(spec.maxActive) },
        ),
      );
    }
    const now = r.clock.now();
    const deadline = now + spec.timeLimitMs;
    const inserted = await tx.execute(INSERT_RUN, [
      id,
      client,
      spec.name,
      principal ?? null,
      ctx.correlation,
      formatMs(now),
      formatMs(deadline),
      text,
    ]);
    if (!inserted.ok) return inserted;
    const work = workJob(r, spec.name, id, 1);
    if (!work.ok) return err(internalUseCaseError("LONG_RUN_JOB", work.error));
    const timer = deadlineJob(r, spec.name, id, deadline);
    if (!timer.ok) return err(internalUseCaseError("LONG_RUN_JOB", timer.error));
    const written = await r.outbox.writeDispatchJobs(tx, ctx, [work.value, timer.value], preciseOf(now));
    if (!written.ok) return written;
    return ok(undefined);
  };

  return ok({
    id,
    addTo: (plan) => andStep(plan, { client: ctx.client, auditEntity: { type: AUDIT_ENTITY_TYPE, id }, write }),
  });
}
