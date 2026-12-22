import type { SqlRow } from "@seroni/db";
import type { RunState } from "./constants.ts";
import { bool, ms, num, optNum, optStr, str } from "./db.ts";

/** A row of `fw_workflow_runs` as the worker reads it. Instants are epoch milliseconds; JSON is text. */
export interface RunRecord {
  id: string;
  client: string;
  workflow: string;
  version: number;
  state: RunState;
  currentState: string;
  stage: string;
  startedBy: string;
  correlation: string;
  startTraceparent: string;
  dispatchSeq: number;
  transitions: number;
  stateAttempts: number;
  wakeAt: number | undefined;
  createdAt: number;
  updatedAt: number;
  startedAt: number | undefined;
  finishedAt: number | undefined;
  deadlineAt: number | undefined;
  cancelAt: number | undefined;
  cancelBy: string;
  cancelReason: string;
  purgeWhenFinished: boolean;
  purgedAt: number | undefined;
  pushedAt: number | undefined;
  input: string | undefined;
  data: string | undefined;
  pinnedFlags: string | undefined;
  output: string | undefined;
  errorCode: string;
  errorStep: string;
  errorMessage: string;
}

const COLUMNS = (json: boolean): string => `id, client_id, workflow, version, state, current_state, COALESCE(stage, '') AS stage,
  COALESCE(started_by, '') AS started_by, correlation_id, COALESCE(start_traceparent, '') AS start_traceparent,
  dispatch_seq, transitions, state_attempts, ${ms("wake_at", "wake_at")},
  ${ms("created_at", "created_at")}, ${ms("updated_at", "updated_at")}, ${ms("started_at", "started_at")},
  ${ms("finished_at", "finished_at")}, ${ms("deadline_at", "deadline_at")},
  ${ms("cancel_requested_at", "cancel_at")}, COALESCE(cancel_requested_by, '') AS cancel_by,
  COALESCE(cancel_reason, '') AS cancel_reason, purge_when_finished, ${ms("purged_at", "purged_at")},
  ${ms("progress_pushed_at", "pushed_at")},
  ${json ? "input::text AS input, data::text AS data, pinned_flags::text AS pinned_flags, output::text AS output" : "NULL::text AS input, NULL::text AS data, NULL::text AS pinned_flags, NULL::text AS output"},
  COALESCE(error_code, '') AS error_code, COALESCE(error_step, '') AS error_step, COALESCE(error_message, '') AS error_message`;

export const RUN_COLUMNS = COLUMNS(true);
export const RUN_COLUMNS_NO_JSON = COLUMNS(false);

export const SELECT_RUN = `SELECT ${RUN_COLUMNS} FROM fw_workflow_runs WHERE id = $1 AND client_id = $2`;
export const SELECT_RUN_ANY_CLIENT = `SELECT ${RUN_COLUMNS} FROM fw_workflow_runs WHERE id = $1`;

export function toRecord(row: SqlRow): RunRecord {
  return {
    id: str(row["id"]),
    client: str(row["client_id"]),
    workflow: str(row["workflow"]),
    version: num(row["version"]),
    state: str(row["state"]) as RunState,
    currentState: str(row["current_state"]),
    stage: str(row["stage"]),
    startedBy: str(row["started_by"]),
    correlation: str(row["correlation_id"]),
    startTraceparent: str(row["start_traceparent"]),
    dispatchSeq: num(row["dispatch_seq"]),
    transitions: num(row["transitions"]),
    stateAttempts: num(row["state_attempts"]),
    wakeAt: optNum(row["wake_at"]),
    createdAt: num(row["created_at"]),
    updatedAt: num(row["updated_at"]),
    startedAt: optNum(row["started_at"]),
    finishedAt: optNum(row["finished_at"]),
    deadlineAt: optNum(row["deadline_at"]),
    cancelAt: optNum(row["cancel_at"]),
    cancelBy: str(row["cancel_by"]),
    cancelReason: str(row["cancel_reason"]),
    purgeWhenFinished: bool(row["purge_when_finished"]),
    purgedAt: optNum(row["purged_at"]),
    pushedAt: optNum(row["pushed_at"]),
    input: optStr(row["input"]),
    data: optStr(row["data"]),
    pinnedFlags: optStr(row["pinned_flags"]),
    output: optStr(row["output"]),
    errorCode: str(row["error_code"]),
    errorStep: str(row["error_step"]),
    errorMessage: str(row["error_message"]),
  };
}

export const LOCK_RUN = "SELECT pg_try_advisory_xact_lock(hashtext('fw_workflow_run'), hashtext($1)) AS locked";
export const LOCK_KIND = "SELECT pg_advisory_xact_lock(hashtext('fw_workflow_kind'), hashtext($1 || ':' || $2))";

export const COUNT_ACTIVE = `SELECT COUNT(*) AS n FROM fw_workflow_runs
  WHERE client_id = $1 AND workflow = $2 AND state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')`;

export const INSERT_RUN = `INSERT INTO fw_workflow_runs (
  id, client_id, workflow, version, state, current_state, stage, started_by,
  correlation_id, start_traceparent, dispatch_seq, transitions, state_attempts,
  created_at, updated_at, deadline_at, purge_when_finished, input, data, pinned_flags
) VALUES (
  $1, $2, $3, $4, 'QUEUED', $5, $6, $7,
  $8, $9, 1, 0, 0,
  $10::timestamptz, $10::timestamptz, $11::timestamptz, $12, $13::text::jsonb, $14::text::jsonb, $15::text::jsonb
)`;

export const MARK_RUNNING = `UPDATE fw_workflow_runs
  SET state = 'RUNNING', started_at = COALESCE(started_at, $3::timestamptz), updated_at = $3::timestamptz
  WHERE id = $1 AND client_id = $2 AND state = 'QUEUED'`;

export const INSERT_TRANSITION = `INSERT INTO fw_workflow_transitions (
  run_id, seq, client_id, state_name, state_kind, outcome, next_state, signal_token,
  attempts, error_code, error_message, detail, actor_id, started_at, finished_at, duration_ms
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::text::jsonb, $13, $14::timestamptz, $15::timestamptz, $16)`;

export const UPSERT_ATTR = `INSERT INTO fw_workflow_attributes (run_id, name, client_id, value, updated_at)
  VALUES ($1, $2, $3, $4, $5::timestamptz)
  ON CONFLICT (run_id, name) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`;

export const SELECT_ATTRS = "SELECT name, value FROM fw_workflow_attributes WHERE run_id = $1 AND client_id = $2 ORDER BY name";

export const INSERT_UNIQUE_KEY = `INSERT INTO fw_workflow_unique_keys (client_id, workflow, unique_key, run_id, created_at)
  VALUES ($1, $2, $3, $4, $5::timestamptz) ON CONFLICT DO NOTHING`;

export const SELECT_UNIQUE_KEY =
  "SELECT run_id FROM fw_workflow_unique_keys WHERE client_id = $1 AND workflow = $2 AND unique_key = $3";

export const DELETE_UNIQUE_KEYS_BY_RUN = "DELETE FROM fw_workflow_unique_keys WHERE run_id = $1";

export const INSERT_CLAIM_WAIT = `INSERT INTO fw_workflow_waits (client_id, token, run_id, waiting, created_at)
  VALUES ($1, $2, $3, FALSE, $4::timestamptz) ON CONFLICT DO NOTHING`;

export const UPSERT_ACTIVE_WAIT = `INSERT INTO fw_workflow_waits (
  client_id, token, run_id, state_name, waiting, timeout_at, assignee_role, assignee_principal, label, created_at
) VALUES ($1, $2, $3, $4, TRUE, $5::timestamptz, $6, $7, $8, $9::timestamptz)
ON CONFLICT (client_id, token) DO UPDATE SET
  state_name = EXCLUDED.state_name,
  waiting = TRUE,
  timeout_at = EXCLUDED.timeout_at,
  assignee_role = EXCLUDED.assignee_role,
  assignee_principal = EXCLUDED.assignee_principal,
  label = EXCLUDED.label
WHERE fw_workflow_waits.run_id = EXCLUDED.run_id`;

export const CLEAR_WAITING_STATE = `UPDATE fw_workflow_waits
  SET waiting = FALSE, timeout_at = NULL, assignee_role = NULL, assignee_principal = NULL, label = NULL
  WHERE run_id = $1 AND waiting = TRUE`;

export const DELETE_WAITS_BY_RUN = "DELETE FROM fw_workflow_waits WHERE run_id = $1";

function tokenList(tokens: number, from: number): string {
  return Array.from({ length: tokens }, (_, i) => `$${i + from}`).join(", ");
}

/** Releases the tokens of a wait that ended ($1 run, $2.. its tokens), and any row still marked waiting. */
export function releaseWaitTokens(tokens: number): string {
  return `DELETE FROM fw_workflow_waits WHERE run_id = $1 AND (waiting = TRUE OR token IN (${tokenList(tokens, 2)}))`;
}

/** Discards the unconsumed signals stored for released tokens ($1 run, $2 now, $3.. the tokens): consumed, no handler runs. */
export function discardResumes(tokens: number): string {
  return `UPDATE fw_workflow_resumes SET consumed_at = $2::timestamptz
  WHERE run_id = $1 AND token IN (${tokenList(tokens, 3)}) AND consumed_at IS NULL`;
}

export const SELECT_WAIT_OWNER = "SELECT run_id, waiting FROM fw_workflow_waits WHERE client_id = $1 AND token = $2 FOR UPDATE";

export const SELECT_NEXT_RESUME_SEQ =
  "SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM fw_workflow_resumes WHERE run_id = $1 AND token = $2";

export const INSERT_RESUME = `INSERT INTO fw_workflow_resumes (run_id, token, seq, client_id, payload, resumed_by, traceparent, created_at)
  VALUES ($1, $2, $3, $4, $5::text::jsonb, $6, $7, $8::timestamptz)`;

export function selectNextResume(tokens: number): string {
  const ph = tokenList(tokens, 2);
  return `SELECT token, seq, payload::text AS payload, COALESCE(resumed_by, '') AS resumed_by, COALESCE(traceparent, '') AS traceparent
  FROM fw_workflow_resumes
  WHERE run_id = $1 AND token IN (${ph}) AND consumed_at IS NULL
  ORDER BY created_at ASC, seq ASC
  LIMIT 1`;
}

export const MARK_RESUME_CONSUMED =
  "UPDATE fw_workflow_resumes SET consumed_at = $4::timestamptz WHERE run_id = $1 AND token = $2 AND seq = $3";

export const PURGE_RESUMES = "UPDATE fw_workflow_resumes SET payload = NULL WHERE run_id = $1";
export const PURGE_TRANSITIONS = "UPDATE fw_workflow_transitions SET detail = NULL WHERE run_id = $1";

/**
 * The runs whose wake-up is overdue. A RUNNING run has no wake time: its hand-over job was lost when nothing
 * has touched it for longer than any attempt can take ($4).
 */
export const SELECT_OVERDUE = `SELECT r.id, r.client_id, r.workflow, r.correlation_id, r.dispatch_seq
  FROM fw_workflow_runs r
  WHERE r.state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
    AND r.id > $2
    AND (
      (r.wake_at IS NOT NULL AND r.wake_at < $1::timestamptz)
      OR (r.deadline_at IS NOT NULL AND r.deadline_at < $1::timestamptz)
      OR (r.state = 'QUEUED' AND r.created_at < $1::timestamptz)
      OR (r.state = 'RUNNING' AND r.updated_at < $4::timestamptz)
      OR (r.state = 'WAITING' AND EXISTS (
        SELECT 1 FROM fw_workflow_resumes rs
        WHERE rs.run_id = r.id AND rs.consumed_at IS NULL AND rs.created_at < $1::timestamptz
      ))
    )
  ORDER BY r.id ASC
  LIMIT $3`;
