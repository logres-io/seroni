import type { SqlRow } from "@seroni/db";
import { TABLE_NAME } from "./constants.ts";

/** Where a run is (contract section 3.2). */
export const RunState = {
  QUEUED: "QUEUED",
  RUNNING: "RUNNING",
  SUCCEEDED: "SUCCEEDED",
  FAILED: "FAILED",
  CANCELLED: "CANCELLED",
} as const;

export type RunState = (typeof RunState)[keyof typeof RunState];

export const RUN_STATES: readonly RunState[] = Object.values(RunState);

/** SUCCEEDED, FAILED and CANCELLED never change. */
export function isTerminal(state: RunState): boolean {
  return state === "SUCCEEDED" || state === "FAILED" || state === "CANCELLED";
}

/**
 * A row of `fw_long_runs` as the worker reads it. Instants are epoch milliseconds, JSON values
 * their text; `undefined` is SQL NULL.
 */
export interface RunRecord {
  id: string;
  client: string;
  kind: string;
  state: RunState;
  principal: string | undefined;
  correlation: string;
  createdAt: number;
  updatedAt: number;
  startedAt: number | undefined;
  finishedAt: number | undefined;
  deadlineAt: number;
  cancelAt: number | undefined;
  cancelBy: string | undefined;
  dispatchSeq: number;
  steps: number;
  stepFailures: number;
  nextAttemptAt: number | undefined;
  done: number;
  total: number;
  detail: string | undefined;
  pushedAt: number | undefined;
  params: string;
  checkpoint: string | undefined;
  result: string | undefined;
  objStore: string | undefined;
  objKey: string | undefined;
  objType: string | undefined;
  objName: string | undefined;
  objBytes: number | undefined;
  errCode: string | undefined;
  errMessage: string | undefined;
}

const ms = (col: string, alias: string): string =>
  `(extract(epoch from ${col}) * 1000)::bigint AS ${alias}`;

export const COLUMNS = [
  "id",
  "client_id",
  "kind",
  "state",
  "principal_id",
  "correlation_id",
  ms("created_at", "created_ms"),
  ms("updated_at", "updated_ms"),
  ms("started_at", "started_ms"),
  ms("finished_at", "finished_ms"),
  ms("deadline_at", "deadline_ms"),
  ms("cancel_requested_at", "cancel_ms"),
  "cancel_requested_by",
  "dispatch_seq",
  "steps",
  "step_failures",
  ms("next_attempt_at", "next_ms"),
  "progress_done",
  "progress_total",
  "progress_detail::text AS progress_detail",
  ms("progress_pushed_at", "pushed_ms"),
  "params::text AS params",
  "checkpoint::text AS checkpoint",
  "result::text AS result",
  "result_store",
  "result_key",
  "result_content_type",
  "result_filename",
  "result_bytes",
  "error_code",
  "error_message",
].join(", ");

export const SELECT_ONE = `SELECT ${COLUMNS} FROM ${TABLE_NAME} WHERE id = $1 AND client_id = $2`;

export const INSERT_RUN =
  `INSERT INTO ${TABLE_NAME} (id, client_id, kind, state, principal_id, correlation_id, created_at, updated_at, deadline_at, params) ` +
  "VALUES ($1, $2, $3, 'QUEUED', $4, $5, $6::timestamptz, $6::timestamptz, $7::timestamptz, $8::text::jsonb)";

/** Serialises the starts of one client and kind, so that the count below is exact. */
export const LOCK_KIND =
  "SELECT pg_advisory_xact_lock(hashtextextended('fw-long-runs:' || $1::text || ':' || $2::text, 0))";

export const COUNT_ACTIVE =
  `SELECT count(*)::int AS n FROM ${TABLE_NAME} WHERE client_id = $1 AND kind = $2 AND state IN ('QUEUED', 'RUNNING')`;

/** The worker's lock on one run, for the length of a step; it never waits. */
export const LOCK_RUN = "SELECT pg_try_advisory_xact_lock(hashtextextended('fw-long-run:' || $1::text, 0)) AS locked";

export const MARK_RUNNING =
  `UPDATE ${TABLE_NAME} SET state = 'RUNNING', started_at = $3::timestamptz, updated_at = $3::timestamptz ` +
  "WHERE id = $1 AND client_id = $2 AND state = 'QUEUED'";

export const SAVE_CHECKPOINT =
  `UPDATE ${TABLE_NAME} SET checkpoint = $5::text::jsonb, progress_done = $6::bigint, progress_total = $7::bigint, ` +
  "progress_detail = $8::text::jsonb, steps = steps + 1, step_failures = 0, next_attempt_at = NULL, " +
  "dispatch_seq = $9::integer, updated_at = $10::timestamptz " +
  "WHERE id = $1 AND client_id = $2 AND state = 'RUNNING' AND steps = $3::integer AND dispatch_seq = $4::integer";

export const SAVE_SUCCESS =
  `UPDATE ${TABLE_NAME} SET state = 'SUCCEEDED', result = $5::text::jsonb, result_store = $6, result_key = $7, ` +
  "result_content_type = $8, result_filename = $9, result_bytes = $10::bigint, steps = steps + 1, step_failures = 0, " +
  "progress_done = CASE WHEN progress_total > 0 THEN progress_total ELSE progress_done END, " +
  "next_attempt_at = NULL, finished_at = $11::timestamptz, updated_at = $11::timestamptz " +
  "WHERE id = $1 AND client_id = $2 AND state = 'RUNNING' AND steps = $3::integer AND dispatch_seq = $4::integer";

/** Ends a run without a result: FAILED or CANCELLED, from QUEUED or RUNNING. */
export const SAVE_END =
  `UPDATE ${TABLE_NAME} SET state = $5, error_code = $6, error_message = $7, steps = steps + $8::integer, next_attempt_at = NULL, ` +
  "finished_at = $9::timestamptz, updated_at = $9::timestamptz " +
  "WHERE id = $1 AND client_id = $2 AND state IN ('QUEUED', 'RUNNING') AND steps = $3::integer AND dispatch_seq = $4::integer";

export const SAVE_RETRY =
  `UPDATE ${TABLE_NAME} SET step_failures = step_failures + 1, next_attempt_at = $5::timestamptz, dispatch_seq = dispatch_seq + 1, updated_at = $6::timestamptz ` +
  "WHERE id = $1 AND client_id = $2 AND state = 'RUNNING' AND steps = $3::integer AND dispatch_seq = $4::integer";

export const MARK_PUSHED = `UPDATE ${TABLE_NAME} SET progress_pushed_at = $3::timestamptz WHERE id = $1 AND client_id = $2`;

export const REQUEST_CANCEL =
  `UPDATE ${TABLE_NAME} SET cancel_requested_at = $3::timestamptz, cancel_requested_by = $4, updated_at = $3::timestamptz ` +
  "WHERE id = $1 AND client_id = $2 AND state IN ('QUEUED', 'RUNNING') AND cancel_requested_at IS NULL";

/**
 * The repair loop's look (contract section 9.1). The state condition is the one of the partial
 * index `fw_long_runs_active`, so each partition is read through that index.
 */
export const SELECT_OVERDUE =
  `SELECT id, client_id, kind, correlation_id FROM ${TABLE_NAME} ` +
  "WHERE state IN ('QUEUED', 'RUNNING') AND deadline_at < $1::timestamptz AND id > $2 ORDER BY id LIMIT $3::integer";

export function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}

export function optStr(v: unknown): string | undefined {
  return v === null || v === undefined ? undefined : String(v);
}

/** A number from a driver that may hand a bigint over as a string. */
export function num(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "string") return Number(v);
  return 0;
}

export function optNum(v: unknown): number | undefined {
  return v === null || v === undefined ? undefined : num(v);
}

export function toRecord(r: SqlRow): RunRecord {
  return {
    id: str(r["id"]),
    client: str(r["client_id"]),
    kind: str(r["kind"]),
    state: str(r["state"]) as RunState,
    principal: optStr(r["principal_id"]),
    correlation: str(r["correlation_id"]),
    createdAt: num(r["created_ms"]),
    updatedAt: num(r["updated_ms"]),
    startedAt: optNum(r["started_ms"]),
    finishedAt: optNum(r["finished_ms"]),
    deadlineAt: num(r["deadline_ms"]),
    cancelAt: optNum(r["cancel_ms"]),
    cancelBy: optStr(r["cancel_requested_by"]),
    dispatchSeq: num(r["dispatch_seq"]),
    steps: num(r["steps"]),
    stepFailures: num(r["step_failures"]),
    nextAttemptAt: optNum(r["next_ms"]),
    done: num(r["progress_done"]),
    total: num(r["progress_total"]),
    detail: optStr(r["progress_detail"]),
    pushedAt: optNum(r["pushed_ms"]),
    params: str(r["params"]),
    checkpoint: optStr(r["checkpoint"]),
    result: optStr(r["result"]),
    objStore: optStr(r["result_store"]),
    objKey: optStr(r["result_key"]),
    objType: optStr(r["result_content_type"]),
    objName: optStr(r["result_filename"]),
    objBytes: optNum(r["result_bytes"]),
    errCode: optStr(r["error_code"]),
    errMessage: optStr(r["error_message"]),
  };
}
