import type { ClientId } from "@seroni/core";
import { defineKind } from "@seroni/longrun";
import { checkPrefix as checkObjectStorePrefix } from "@seroni/objectstore";
import type { ExportFile } from "./hooks.ts";
import type { HookCountJson } from "./store.ts";

/** Long-run kind name for lifecycle transitions (`client-lifecycle`). */
export const TRANSITION_KIND_NAME = "client-lifecycle";
/** Long-run kind name for client exports (`client-export`). */
export const EXPORT_KIND_NAME = "client-export";
/** How long after a key is destroyed the platform's backups may still hold it (30 days; data protection ruling 5). */
export const KEY_ERASURE_WAIT_MS = 30 * 24 * 3600 * 1000;

/** Batch size for row and object-store deletions per purge step. */
export const PURGE_BATCH_SIZE = 1_000;

/** Module dispatch job kind: purge durable timer. */
export const JOB_PURGE = "purge";
/** Module dispatch job kind: clean up export objects of a cancelled offboarding. */
export const JOB_CLEANUP = "cleanup";
/** Module dispatch job kind: report a completed purge to the platform. */
export const JOB_REPORT = "report";

/** Payload of a dispatch job sent to the module's own `client-lifecycle` endpoint. */
export interface LifecycleJob {
  readonly kind: string;
  readonly offboardingId?: string;
  readonly proofId?: string;
}

/** Serializes a {@link LifecycleJob} without empty/undefined fields (contract §22 decision 4). */
export function compactLifecycleJob(job: LifecycleJob): Record<string, string> {
  const out: Record<string, string> = { kind: job.kind };
  if (job.offboardingId !== undefined && job.offboardingId.length > 0) {
    out["offboardingId"] = job.offboardingId;
  }
  if (job.proofId !== undefined && job.proofId.length > 0) {
    out["proofId"] = job.proofId;
  }
  return out;
}

export interface FrameworkTableSpec {
  readonly name: string;
  readonly deleteSql: string;
}

/**
 * Framework tables whose per-client rows are deleted by a purge in exact contract order
 * (`docs/contracts/tenant-lifecycle.md` §9.4 step 6).
 */
export const FRAMEWORK_TABLE_SPECS: readonly FrameworkTableSpec[] = [
  {
    name: "fw_long_runs",
    deleteSql:
      "DELETE FROM fw_long_runs WHERE id IN (SELECT id FROM fw_long_runs WHERE client_id = $1 AND id <> $2 LIMIT 1000)",
  },
  {
    name: "fw_client_settings",
    deleteSql: "DELETE FROM fw_client_settings WHERE client_id = $1 AND $2 <> ''",
  },
  {
    name: "fw_feature_flag_overrides",
    deleteSql:
      "DELETE FROM fw_feature_flag_overrides WHERE ctid IN (SELECT ctid FROM fw_feature_flag_overrides WHERE client_id = $1 AND $2 <> '' LIMIT 1000)",
  },
  {
    name: "fw_document_links",
    deleteSql:
      "DELETE FROM fw_document_links WHERE id IN (SELECT id FROM fw_document_links WHERE client_id = $1 AND $2 <> '' LIMIT 1000)",
  },
  {
    name: "fw_idempotency_keys",
    deleteSql:
      "DELETE FROM fw_idempotency_keys WHERE ctid IN (SELECT ctid FROM fw_idempotency_keys WHERE client_id = $1 AND $2 <> '' LIMIT 1000)",
  },
];

/** Returns the names of the framework tables whose per-client rows are deleted by a purge (contract §9.4 step 6). */
export function frameworkTables(): readonly string[] {
  return FRAMEWORK_TABLE_SPECS.map((t) => t.name);
}

/** Export object prefix for `client` (`clients/{client}/exports/`). */
export function exportPrefix(client: ClientId): string {
  return `clients/${client}/exports/`;
}

/** Export manifest object key (`clients/{client}/exports/{runId}/manifest.json`). */
export function manifestKey(client: ClientId, runId: string): string {
  return `clients/${client}/exports/${runId}/manifest.json`;
}

/**
 * Validates a purge object-store prefix for `client` (contract §9.4 step 7):
 * must be a valid non-empty object-store prefix, must end with `'/'`, and must contain
 * `client` as a whole path segment (`(^|/)<client>/`).
 *
 * Returns `null` when valid, or a string describing the violation.
 */
export function checkPrefix(prefix: string, client: ClientId): string | null {
  if (prefix.length === 0 || !checkObjectStorePrefix(prefix).ok) {
    return `the prefix '${prefix}' is not a valid prefix of keys`;
  }
  if (!prefix.endsWith("/")) {
    return `the prefix '${prefix}' must end with '/' (clients/c1 is also a prefix of clients/c10/...)`;
  }
  const hasWholeSegment = prefix.split("/").some((seg) => seg === client);
  if (!hasWholeSegment) {
    return `the prefix '${prefix}' must contain the client's code as a whole segment (/${client}/)`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Transition / Export checkpoint and param wire types
// ---------------------------------------------------------------------------

export interface TransitionParams {
  readonly transition: string;
  readonly offboardingId?: string;
}

/** How far a transition is, as JSON: the same members as Go's. */
export interface TransitionCheckpoint {
  /**
   * The keys of the units done, so that a new version with other hooks, whose list has other
   * indexes, can take over in the middle.
   */
  readonly done?: readonly string[];
  /** How many they are, for a replica of a version that kept an index only. */
  readonly unit: number;
  /** The key of the unit under way, which the three fields after it belong to, and its hook's own checkpoint. */
  readonly at?: string;
  readonly inner?: unknown;
  /** What the unit under way has deleted so far, and a listing's cursor. */
  readonly counted?: number;
  readonly after?: string;
  /** The counts of the units done. */
  readonly hooks?: readonly HookCountJson[];
  readonly keyDestroyedAt?: string;
}

export interface TransitionResult {
  readonly hooks: readonly HookCountJson[];
}

export interface ExportParams {
  readonly offboardingId?: string;
}

export interface ExportCheckpoint {
  /** The names of the hooks done, how many they are, and the one that `inner` belongs to. */
  readonly done?: readonly string[];
  readonly hook: number;
  readonly at?: string;
  readonly inner?: unknown;
  readonly files?: readonly ExportFile[];
}

export interface ExportResult {
  readonly manifest: string;
  readonly files: number;
  readonly bytes: number;
}

const TIME_LIMIT_MS = 24 * 3600 * 1000;

/**
 * One run per transition (contract section 6). Two may be active per client, so that the last step
 * of one can start the next (a pending suspension); the row's `run_id` keeps one transition at a time.
 */
export const transitionKind = defineKind<TransitionParams, TransitionCheckpoint, TransitionResult>(
  TRANSITION_KIND_NAME,
  { initialCheckpoint: () => ({ unit: 0 }), maxActive: 2, timeLimitMs: TIME_LIMIT_MS },
);

export const exportKind = defineKind<ExportParams, ExportCheckpoint, ExportResult>(EXPORT_KIND_NAME, {
  initialCheckpoint: () => ({ hook: 0 }),
  maxActive: 3,
  timeLimitMs: TIME_LIMIT_MS,
});

/** What to answer the platform for a delivery to the module's endpoint: acknowledge, or deliver again. */
export interface DeliveryDisposition {
  readonly retryInMs?: number;
}

export const DeliveryDispositions = {
  ack(): DeliveryDisposition {
    return {};
  },
  defer(delayMs: number): DeliveryDisposition {
    return { retryInMs: delayMs };
  },
} as const;
