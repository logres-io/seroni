import { formatRfc3339, type Instant } from "@seroni/core";
import { intervalCode, type Interval, type IntervalCode, type PartitionKey } from "./bounds.ts";
import type { RetentionKind } from "./table.ts";

/** Pass step name used in `PassResult.failed` and `fw_partition_failures_total{step=...}`. */
export const Step = {
  ENSURE: "ensure",
  RETENTION: "retention",
  ARCHIVE: "archive",
} as const;

export type Step = (typeof Step)[keyof typeof Step];

/** Status of a step in `fw_partition_passes`. */
export const StepStatus = {
  OK: "OK",
  FAILED: "FAILED",
  SKIPPED: "SKIPPED",
} as const;

export type StepStatus = (typeof StepStatus)[keyof typeof StepStatus];

/** What initiated a pass (`LOOP` or `MANUAL`). */
export const PassTrigger = {
  LOOP: "LOOP",
  MANUAL: "MANUAL",
} as const;

export type PassTrigger = (typeof PassTrigger)[keyof typeof PassTrigger];

/** Position of an attached partition relative to the module clock. */
export const Position = {
  PAST: "PAST",
  CURRENT: "CURRENT",
  FUTURE: "FUTURE",
} as const;

export type Position = (typeof Position)[keyof typeof Position];

/** Outcome of one table's pass. */
export interface PassResult {
  /** Schema-qualified table name (`schema.table`). */
  readonly table: string;
  readonly created: number;
  readonly dropped: number;
  readonly archived: number;
  /** Failed steps in execution order (`ensure`, `retention`, `archive`); empty when all succeeded. */
  readonly failed: readonly Step[];
  readonly passed: boolean;
}

/** Result of `ensure` / `ensureAs`. */
export interface EnsureResult {
  readonly created: number;
  /** Number of partitions in the requested range already past retention (removed by the next pass). */
  readonly alreadyDue: number;
}

/** Declared retention as reported in status reads. */
export interface RetentionStatus {
  readonly kind: RetentionKind;
  /** Declared retention duration in milliseconds; `0` for `KEEP`. */
  readonly afterMs: number;
  /** Object store name; empty string unless `kind === "ARCHIVE_THEN_DROP"`. */
  readonly store: string;
}

/** Shared last-pass record from `fw_partition_passes`. */
export interface LastPass {
  readonly endedAt: Instant;
  readonly ensure: StepStatus;
  readonly retention: StepStatus;
  readonly archive: StepStatus;
  readonly created: number;
  readonly dropped: number;
  readonly archived: number;
  /** Absent when recorded before V0003 or on an instance whose table lacks the column. */
  readonly trigger?: PassTrigger;
  /** Principal id of a manual pass; absent for loop passes or when not recorded. */
  readonly actor?: string;
}

/** Manifest summary for an archived partition. */
export interface ArchivedPartition {
  readonly objects: number;
  readonly rows: number;
  readonly bytes: number;
  readonly archivedAt: Instant;
}

/** Status of one attached managed partition. */
export interface PartitionStatus {
  readonly name: string;
  /** Inclusive UTC interval start. */
  readonly from: Instant;
  /** Exclusive UTC interval end. */
  readonly to: Instant;
  readonly position: Position;
  /** `pg_total_relation_size` (table + indexes + TOAST). */
  readonly bytes: number;
  /** Planner estimate (`pg_class.reltuples`), or `null` when never analysed/vacuumed (`reltuples < 0`). */
  readonly rows: number | null;
  /** First instant retention removes this partition (skew guard included), or `null` for `KEEP`. */
  readonly removalDue: Instant | null;
  /** Present when the manifest holds an archive for this partition (e.g. backfilled after archive). */
  readonly archived: ArchivedPartition | null;
}

/** Status of one declared partitioned table. */
export interface TableStatus {
  /** Schema-qualified name (`schema.table`). */
  readonly name: string;
  /** Declared database instance name; `""` means default instance. */
  readonly database: string;
  readonly key: PartitionKey;
  readonly interval: Interval;
  readonly ahead: number;
  readonly retention: RetentionStatus;
  /** Same decision as the health check `partitions:<table>`: next interval's partition is attached. */
  readonly healthy: boolean;
  readonly lastPass: LastPass | null;
  /** Attached framework-managed partitions, oldest first. */
  readonly partitions: readonly PartitionStatus[];
  /** Schema-qualified detached plain tables carrying this module's detach mark, sorted. */
  readonly detached: readonly string[];
  /** Schema-qualified attached partitions not matching this framework's naming pattern, sorted. */
  readonly strays: readonly string[];
  /** Sum of `bytes` across managed partitions. */
  readonly bytes: number;
  /**
   * Sum of known row estimates across managed partitions.
   * `null` when the table has partitions and none has an estimate; `0` when the table has no partitions.
   */
  readonly rows: number | null;
  /** Count of managed partitions with no estimate (`rows === null`). */
  readonly partitionsWithoutEstimate: number;
}

/** One archived partition record returned by `archives(...)` (newest first). */
export interface ArchiveRecord {
  readonly table: string;
  readonly partition: string;
  readonly from: Instant | null;
  readonly to: Instant | null;
  readonly objects: number;
  readonly rows: number;
  readonly bytes: number;
  readonly archivedAt: Instant;
  /** Object key of part 1 (`partitions/<schema>.<table>/<partition>.ndjson.gz`). */
  readonly key: string;
}

// --- Admin wire projection types (contract section 13 / conformance/admin/partitions.json) ---

export type AdminPartitionKey =
  | { readonly kind: "ID"; readonly column: string; readonly prefix: string }
  | { readonly kind: "COLUMN"; readonly column: string; readonly type: "TIMESTAMPTZ" | "DATE" };

export interface AdminPartitionRetention {
  readonly kind: RetentionKind;
  readonly after?: string;
  readonly store?: string;
}

export interface AdminPartitionLastPass {
  readonly endedAt: string;
  readonly ensure: StepStatus;
  readonly retention: StepStatus;
  readonly archive: StepStatus;
  readonly created: number;
  readonly dropped: number;
  readonly archived: number;
  readonly trigger?: PassTrigger;
  readonly actor?: string;
}

export interface AdminPartitionArchived {
  readonly objects: number;
  readonly rows: number;
  readonly bytes: number;
  readonly archivedAt: string;
}

export interface AdminPartitionItem {
  readonly name: string;
  readonly from: string;
  readonly to: string;
  readonly position: Position;
  readonly bytes: number;
  readonly rows?: number;
  readonly removalDue?: string;
  readonly archived?: AdminPartitionArchived;
}

/** Wire summary item for `GET /api/admin/partitions` (`tables[]`). */
export interface AdminPartitionSummary {
  readonly name: string;
  readonly database?: string;
  readonly key: AdminPartitionKey;
  readonly interval: IntervalCode;
  readonly ahead: number;
  readonly retention: AdminPartitionRetention;
  readonly healthy: boolean;
  readonly lastPass?: AdminPartitionLastPass;
  readonly partitionCount: number;
  readonly bytes: number;
  readonly rows?: number;
  readonly oldestFrom?: string;
  readonly nextRemovalDue?: string;
  readonly partitionsWithoutEstimate: number;
}

/** Wire detail document for `GET /api/admin/partitions/{table}`. */
export interface AdminPartitionDetail {
  readonly name: string;
  readonly database?: string;
  readonly key: AdminPartitionKey;
  readonly interval: IntervalCode;
  readonly ahead: number;
  readonly retention: AdminPartitionRetention;
  readonly healthy: boolean;
  readonly lastPass?: AdminPartitionLastPass;
  readonly partitions: readonly AdminPartitionItem[];
  readonly detached: readonly string[];
  readonly strays: readonly string[];
  readonly bytes: number;
  readonly rows?: number;
  readonly partitionsWithoutEstimate: number;
}

/**
 * Formats a non-negative duration in milliseconds as an ISO-8601 duration string matching
 * `java.time.Duration.toString()` and `conformance/admin/partitions.json` (e.g. `PT0S`, `PT1H30M`, `PT2160H`, `PT1.5S`).
 */
export function formatIsoDuration(durationMs: number): string {
  const roundedMs = Math.round(durationMs);
  if (roundedMs === 0) {
    return "PT0S";
  }
  const negative = roundedMs < 0;
  const absMs = Math.abs(roundedMs);
  const totalSeconds = Math.floor(absMs / 1000);
  const remMs = absMs % 1000;

  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  let out = negative ? "-PT" : "PT";
  if (hours > 0) out += `${hours}H`;
  if (minutes > 0) out += `${minutes}M`;
  if (seconds > 0 || remMs > 0) {
    if (remMs > 0) {
      const frac = String(remMs).padStart(3, "0").replace(/0+$/, "");
      out += `${seconds}.${frac}S`;
    } else {
      out += `${seconds}S`;
    }
  }
  return out;
}

function projectKey(key: PartitionKey): AdminPartitionKey {
  if (key.kind === "ID") {
    return { kind: "ID", column: key.column, prefix: key.prefix };
  }
  return { kind: "COLUMN", column: key.column, type: key.columnType };
}

function projectRetention(retention: RetentionStatus): AdminPartitionRetention {
  if (retention.kind === "KEEP") {
    return { kind: "KEEP" };
  }
  if (retention.kind === "ARCHIVE_THEN_DROP") {
    return {
      kind: "ARCHIVE_THEN_DROP",
      after: formatIsoDuration(retention.afterMs),
      store: retention.store,
    };
  }
  return {
    kind: "DROP",
    after: formatIsoDuration(retention.afterMs),
  };
}

function projectLastPass(lastPass: LastPass): AdminPartitionLastPass {
  return {
    endedAt: formatRfc3339(lastPass.endedAt),
    ensure: lastPass.ensure,
    retention: lastPass.retention,
    archive: lastPass.archive,
    created: lastPass.created,
    dropped: lastPass.dropped,
    archived: lastPass.archived,
    ...(lastPass.trigger !== undefined ? { trigger: lastPass.trigger } : {}),
    ...(lastPass.actor !== undefined && lastPass.actor.length > 0 ? { actor: lastPass.actor } : {}),
  };
}

function projectPartition(p: PartitionStatus): AdminPartitionItem {
  return {
    name: p.name,
    from: formatRfc3339(p.from),
    to: formatRfc3339(p.to),
    position: p.position,
    bytes: p.bytes,
    ...(p.rows !== null ? { rows: p.rows } : {}),
    ...(p.removalDue !== null ? { removalDue: formatRfc3339(p.removalDue) } : {}),
    ...(p.archived !== null
      ? {
          archived: {
            objects: p.archived.objects,
            rows: p.archived.rows,
            bytes: p.archived.bytes,
            archivedAt: formatRfc3339(p.archived.archivedAt),
          },
        }
      : {}),
  };
}

/** Projects a `TableStatus` to the admin summary wire document (`GET /api/admin/partitions`). */
export function projectTableSummary(status: TableStatus): AdminPartitionSummary {
  const oldest = status.partitions[0];
  let earliestRemoval: Instant | undefined;
  for (const p of status.partitions) {
    if (p.removalDue !== null) {
      if (earliestRemoval === undefined || p.removalDue < earliestRemoval) {
        earliestRemoval = p.removalDue;
      }
    }
  }

  return {
    name: status.name,
    ...(status.database.length > 0 ? { database: status.database } : {}),
    key: projectKey(status.key),
    interval: intervalCode(status.interval),
    ahead: status.ahead,
    retention: projectRetention(status.retention),
    healthy: status.healthy,
    ...(status.lastPass !== null ? { lastPass: projectLastPass(status.lastPass) } : {}),
    partitionCount: status.partitions.length,
    bytes: status.bytes,
    ...(status.rows !== null ? { rows: status.rows } : {}),
    ...(oldest !== undefined ? { oldestFrom: formatRfc3339(oldest.from) } : {}),
    ...(earliestRemoval !== undefined ? { nextRemovalDue: formatRfc3339(earliestRemoval) } : {}),
    partitionsWithoutEstimate: status.partitionsWithoutEstimate,
  };
}

/** Projects a `TableStatus` to the admin detail wire document (`GET /api/admin/partitions/{table}`). */
export function projectTableDetail(status: TableStatus): AdminPartitionDetail {
  return {
    name: status.name,
    ...(status.database.length > 0 ? { database: status.database } : {}),
    key: projectKey(status.key),
    interval: intervalCode(status.interval),
    ahead: status.ahead,
    retention: projectRetention(status.retention),
    healthy: status.healthy,
    ...(status.lastPass !== null ? { lastPass: projectLastPass(status.lastPass) } : {}),
    partitions: status.partitions.map(projectPartition),
    detached: [...status.detached],
    strays: [...status.strays],
    bytes: status.bytes,
    ...(status.rows !== null ? { rows: status.rows } : {}),
    partitionsWithoutEstimate: status.partitionsWithoutEstimate,
  };
}
