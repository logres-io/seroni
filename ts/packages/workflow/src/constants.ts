/** Module id: claims component `"workflow"` and contributes the `fw_workflow_*` migration set. */
export const MODULE_ID = "workflow";

/** Named dispatch endpoint: `POST {receivers.path}/dispatch/workflows`. */
export const ENDPOINT_NAME = "workflows";

/** Run id prefix (`wfr_<TSID>`); the four partitioned tables are range-partitioned on it. */
export const ID_PREFIX = "wfr";

export const TABLE_RUNS = "fw_workflow_runs";
export const TABLE_TRANSITIONS = "fw_workflow_transitions";
export const TABLE_RESUMES = "fw_workflow_resumes";
export const TABLE_ATTRIBUTES = "fw_workflow_attributes";
export const TABLE_UNIQUE_KEYS = "fw_workflow_unique_keys";
export const TABLE_WAITS = "fw_workflow_waits";

export const PARTITIONED_TABLES = [
  TABLE_RUNS,
  TABLE_TRANSITIONS,
  TABLE_RESUMES,
  TABLE_ATTRIBUTES,
] as const;

/** Default partition retention: 105 days, as the other framework tables. */
export const DEFAULT_RETENTION_MS = 105 * 24 * 60 * 60 * 1000;

export const DEFAULT_WEBHOOK_PREFIX = "/workflow-webhooks";

/**
 * Audit entity type of the audit rows the module writes itself when an administrator acts on a run.
 * A use case's own audit row never names it: a workflow step is not the audit subject.
 */
export const AUDIT_ENTITY_TYPE = "WorkflowRun";

export const PUSH_TYPE = "workflow.changed";

export const REPAIR_LOOP_NAME = "workflows-repair";
export const REPAIR_LOCK_NAME = "fw-workflows-repair";
export const REPAIR_LEASE_MS = 5 * 60_000;
export const REPAIR_PRINCIPAL = "svc_workflow_repair";
export const LOCAL_LOOP_NAME = "workflows-local";
export const LOCAL_TARGET = `http://workflows.invalid/dispatch/${ENDPOINT_NAME}`;
export const LOCAL_PRINCIPAL = "svc_workflow_local";
export const LOCAL_POLL_INTERVAL_MS = 250;
export const WEBHOOK_PRINCIPAL = "svc_workflow_webhook";

export const SECOND = 1_000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** Limits of a workflow kind. */
export const DEFAULT_MAX_ACTIVE_PER_CLIENT = 100;
export const MIN_MAX_ACTIVE_PER_CLIENT = 1;
export const MAX_MAX_ACTIVE_PER_CLIENT = 10_000;
export const DEFAULT_MAX_TRANSITIONS = 256;
export const MIN_MAX_TRANSITIONS = 1;
export const MAX_MAX_TRANSITIONS = 10_000;
export const MAX_DEFAULT_TIMEOUT_MS = 365 * DAY;
export const DEFAULT_STEP_RETRIES = 3;
export const MAX_STEP_RETRIES = 20;
export const DEFAULT_STEP_TIMEOUT_MS = 30 * SECOND;
export const MAX_STEP_TIMEOUT_MS = 5 * MINUTE;
export const DEFAULT_BACKOFF_MS: readonly number[] = [10 * SECOND, MINUTE, 5 * MINUTE];

/** Engine delays. */
export const BUSY_DELAY_MS = 2 * SECOND;
export const UNKNOWN_KIND_DELAY_MS = 30 * SECOND;
export const MAX_DELAY_MS = 5 * MINUTE;

/** Run lifecycle states (`fw_workflow_runs.state`). */
export const RunState = {
  QUEUED: "QUEUED",
  RUNNING: "RUNNING",
  SLEEPING: "SLEEPING",
  WAITING: "WAITING",
  RETRYING: "RETRYING",
  COMPLETED: "COMPLETED",
  FAILED: "FAILED",
  CANCELLED: "CANCELLED",
} as const;
export type RunState = (typeof RunState)[keyof typeof RunState];

export function isTerminal(state: RunState): boolean {
  return state === "COMPLETED" || state === "FAILED" || state === "CANCELLED";
}

/** How a state executes. */
export const StateKind = {
  TX: "TX",
  EXTERNAL: "EXTERNAL",
  WAIT: "WAIT",
} as const;
export type StateKind = (typeof StateKind)[keyof typeof StateKind];

/** Error codes recorded on runs and returned by the plan steps. */
export const Codes = {
  LIMIT: "WORKFLOW_LIMIT",
  ALREADY_ACTIVE: "WORKFLOW_ALREADY_ACTIVE",
  TOKEN_IN_USE: "WORKFLOW_TOKEN_IN_USE",
  WAIT_NOT_FOUND: "WORKFLOW_WAIT_NOT_FOUND",
  PAYLOAD_TOO_LARGE: "WORKFLOW_PAYLOAD_TOO_LARGE",
  NOT_FOUND: "WORKFLOW_NOT_FOUND",
  BUSY: "WORKFLOW_BUSY",
  NOT_FAILED: "WORKFLOW_NOT_FAILED",
  PURGED: "WORKFLOW_PURGED",
  SIGNAL_NOT_ALLOWED: "WORKFLOW_SIGNAL_NOT_ALLOWED",
  STEP_FAILED: "STEP_FAILED",
  TIMED_OUT: "TIMED_OUT",
  MAX_TRANSITIONS: "MAX_TRANSITIONS_EXCEEDED",
  UNDECLARED_TRANSITION: "UNDECLARED_TRANSITION",
  DECODE_FAILED: "DATA_DECODE_FAILED",
  UNKNOWN_STATE: "UNKNOWN_STATE",
} as const;
export type Code = (typeof Codes)[keyof typeof Codes];

/** `{application}:workflow:*`: the dispatch-job code pattern of an application. */
export function jobCodePattern(application: string): string {
  return `${application}:workflow:*`;
}

/** `{application}:workflow:run:ended`: the domain event written when a run ends. */
export function endedType(application: string): string {
  return `${application}:workflow:run:ended`;
}

/** `{application}:workflow:{kind}`: dispatch-job code and platform Process code of a kind. */
export function processCode(application: string, kind: string): string {
  return `${application}:workflow:${kind}`;
}

/** `{application}:workflow:{run}`: the push topic pattern of a run. */
export function topicPattern(application: string): string {
  return `${application}:workflow:{run}`;
}

/** Admin permissions (`{app}:admin:workflows:*`). */
export const adminPermissions = {
  view: (application: string): string => `${application}:admin:workflows:view`,
  inspectPayload: (application: string): string => `${application}:admin:workflows:inspect-payload`,
  retry: (application: string): string => `${application}:admin:workflows:retry`,
  cancel: (application: string): string => `${application}:admin:workflows:cancel`,
  signal: (application: string): string => `${application}:admin:workflows:signal`,
} as const;

/** Admin section id; its UI path is `/admin/workflows`, its API `/api/admin/workflows`. */
export const ADMIN_SECTION_ID = "workflows";

export const REPAIR_PAGE = 100;
export const REPAIR_FIRST_DELAY_MS = 60_000;
export const LOCAL_MAX_DELIVERIES = 1000;
export const OUTBOX_HANDLED = 1;

/** The principal a `WorkflowTestPlatform` delivers as. */
export const TEST_PRINCIPAL = "svc_workflowtest";
