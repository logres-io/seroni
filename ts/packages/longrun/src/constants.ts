/** Module id: claims the settings component `longrun` and contributes the `fw_long_runs` migration set. */
export const MODULE_ID = "longrun";

/** The table of the runs. */
export const TABLE_NAME = "fw_long_runs";

/** Prefix of a run's id (`run_<TSID>`); the table is partitioned on it. */
export const ID_PREFIX = "run";

/** Named dispatch endpoint the runs' jobs are delivered to: `POST {receivers.path}/dispatch/long-runs`. */
export const ENDPOINT_NAME = "long-runs";

/** The dispatch-code pattern of every job of the runs of one application: `{application}:long-run:*`. */
export function jobCodePattern(application: string): string {
  return `${application}:long-run:*`;
}

/** Path the routes are served under unless the module is given another. */
export const DEFAULT_BASE_PATH = "/api";

/** Audit entity type the contract names for a run. */
export const AUDIT_ENTITY_TYPE = "LongRun";

/** Type of the push written when a run changes. */
export const PUSH_TYPE = "long-run.changed";

/** Stands in the push topic for the principal of a run that none started. */
export const NO_PRINCIPAL = "_";

export const DEFAULT_MAX_ACTIVE = 2;
export const DEFAULT_TIME_LIMIT_MS = 60 * 60 * 1000;
export const MIN_TIME_LIMIT_MS = 60 * 1000;
export const MAX_TIME_LIMIT_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_STEP_ATTEMPTS = 5;
export const MAX_PROGRESS_DETAIL_BYTES = 4096;

/** How long a signed result URL works. */
export const RESULT_LINK_EXPIRY_MS = 60_000;

/** Codes a start is refused with. */
export const CODE_LIMIT = "LONG_RUN_LIMIT";
export const CODE_PARAMS_TOO_LARGE = "LONG_RUN_PARAMS_TOO_LARGE";

/** Codes the framework writes in a failed run's `error_code` (contract section 7). */
export const RunErrorCode = {
  STEP_FAILED: "STEP_FAILED",
  TIMED_OUT: "TIMED_OUT",
  PARAMS_INVALID: "PARAMS_INVALID",
  CHECKPOINT_INVALID: "CHECKPOINT_INVALID",
  CHECKPOINT_TOO_LARGE: "CHECKPOINT_TOO_LARGE",
  RESULT_TOO_LARGE: "RESULT_TOO_LARGE",
  PROGRESS_INVALID: "PROGRESS_INVALID",
  RESULT_INVALID: "RESULT_INVALID",
} as const;

export type RunErrorCode = (typeof RunErrorCode)[keyof typeof RunErrorCode];

/** Fixed messages a reader sees; the text of a step's error is logged, never stored. */
export const TIMED_OUT_MESSAGE = "This took longer than it is allowed to and was stopped.";
export const STEP_FAILED_MESSAGE =
  "This could not be completed. Try again, and contact support if it keeps failing.";

// How long a delivery is put off (contract section 6.2).
export const BUSY_DELAY_MS = 2_000;
export const UNKNOWN_KIND_DELAY_MS = 30_000;
export const MAX_DELAY_MS = 5 * 60_000;
export const MAX_BACKOFF_MS = 5 * 60_000;

// The repair loop (contract section 9.1).
export const REPAIR_LOOP_NAME = "long-runs-repair";
export const REPAIR_LOCK_NAME = "fw-long-runs-repair";
export const REPAIR_PRINCIPAL = "svc_longrun_repair";
export const REPAIR_FIRST_DELAY_MS = 60_000;
export const REPAIR_PAGE = 100;

// The local driver (contract section 6a).
export const LOCAL_LOOP_NAME = "long-runs-local";
export const LOCAL_TARGET = `http://long-runs.invalid/dispatch/${ENDPOINT_NAME}`;
export const LOCAL_PRINCIPAL = "svc_longrun_local";
export const LOCAL_POLL_INTERVAL_MS = 250;
export const LOCAL_MAX_DELIVERIES = 1000;
/** Status the platform's outbox processor gives a row it has sent. */
export const OUTBOX_HANDLED = 1;
