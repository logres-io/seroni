import { instantFromMillis, isValidIdPrefix, type Instant } from "@seroni/core";
import {
  MAX_IDENTIFIER_BYTES,
  NAME_SUFFIX_LEN,
  intervalNext,
  intervalSpanMs,
  isValidInterval,
  type Interval,
  type PartitionKey,
} from "./bounds.ts";

export const AHEAD_MIN = 1;
export const AHEAD_MAX = 24;
export const MAX_ENSURE_RANGE = 400;

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;
const UTF8_ENCODER = new TextEncoder();

export type RetentionKind = "DROP" | "ARCHIVE_THEN_DROP" | "KEEP";

export type Retention =
  | { readonly kind: "DROP"; readonly afterMs: number }
  | { readonly kind: "ARCHIVE_THEN_DROP"; readonly afterMs: number; readonly store: string }
  | { readonly kind: "KEEP" };

/** Drops a partition once its whole range ended at least `afterMs` ago. */
export function dropAfter(afterMs: number): Retention {
  return Object.freeze({ kind: "DROP" as const, afterMs });
}

/** Archives a partition to `store` as verified gzipped NDJSON and drops it once ended `afterMs` ago. */
export function archiveThenDropAfter(afterMs: number, store: string): Retention {
  return Object.freeze({ kind: "ARCHIVE_THEN_DROP" as const, afterMs, store });
}

/** Never removes partitions of this table. */
export function keepForever(): Retention {
  return Object.freeze({ kind: "KEEP" as const });
}

export function formatRetention(retention: Retention): string {
  switch (retention.kind) {
    case "DROP":
      return `DropAfter(${retention.afterMs}ms)`;
    case "ARCHIVE_THEN_DROP":
      return `ArchiveThenDropAfter(${retention.afterMs}ms, ${JSON.stringify(retention.store)})`;
    case "KEEP":
      return "KeepForever()";
  }
}

/** Declaration of one managed PostgreSQL range-partitioned table. */
export interface TableDeclaration {
  /** Table name, optionally schema-qualified (`readings` or `telemetry.readings`). */
  readonly name: string;
  /** Database instance name; empty or omitted uses the default instance. */
  readonly database?: string;
  /** Partition key (`byId`, `byIdColumn`, `byColumn`, or `byDateColumn`). */
  readonly by: PartitionKey;
  /** Partition cadence (`day`, `week`, `month`, or `year`). */
  readonly interval: Interval;
  /** Future partitions kept pre-created beyond the current interval (1..24). */
  readonly ahead: number;
  /** Required retention policy (`dropAfter`, `archiveThenDropAfter`, or `keepForever`). */
  readonly retention: Retention;
}

/** Splits `[schema.]table`, returning null if invalid. */
export function splitTableName(
  name: string,
): { readonly schema: string; readonly table: string } | null {
  const parts = name.split(".");
  if (parts.length === 1) {
    const table = parts[0]!;
    return IDENTIFIER_RE.test(table) ? { schema: "", table } : null;
  }
  if (parts.length === 2) {
    const schema = parts[0]!;
    const table = parts[1]!;
    return IDENTIFIER_RE.test(schema) && IDENTIFIER_RE.test(table) ? { schema, table } : null;
  }
  return null;
}

/** Quotes one or more PostgreSQL identifiers safely (`"schema"."table"`). */
export function quoteIdent(...parts: readonly string[]): string {
  return parts.map((p) => `"${p.replaceAll('"', '""')}"`).join(".");
}

/** Escapes a SQL single-quoted string literal body. */
export function escapeSqlLiteral(value: string): string {
  return value.replaceAll("'", "''");
}

/** Generates the `CREATE TABLE IF NOT EXISTS ... PARTITION OF ...` DDL statement. */
export function createPartitionSql(
  schema: string,
  table: string,
  partition: string,
  lower: string,
  upper: string,
): string {
  return (
    `CREATE TABLE IF NOT EXISTS ${quoteIdent(schema, partition)} ` +
    `PARTITION OF ${quoteIdent(schema, table)} ` +
    `FOR VALUES FROM ('${escapeSqlLiteral(lower)}') TO ('${escapeSqlLiteral(upper)}')`
  );
}

/** Returns the expected table DDL shown in startup validation diagnostics. */
export function expectedTableDdl(table: Pick<TableDeclaration, "name" | "by">): string {
  const col = table.by.column;
  if (table.by.kind === "ID") {
    return `CREATE TABLE ${table.name} (${col} text COLLATE "C" PRIMARY KEY, ...) PARTITION BY RANGE (${col})`;
  }
  if (table.by.columnType === "DATE") {
    return `CREATE TABLE ${table.name} (id ..., ${col} date NOT NULL, ..., PRIMARY KEY (id, ${col})) PARTITION BY RANGE (${col})`;
  }
  return `CREATE TABLE ${table.name} (id ..., ${col} timestamptz NOT NULL, ..., PRIMARY KEY (id, ${col})) PARTITION BY RANGE (${col})`;
}

/** Validates a table declaration statically (without database access). */
export function validateTableDeclaration(table: Partial<TableDeclaration>): readonly string[] {
  const problems: string[] = [];

  const split = typeof table.name === "string" ? splitTableName(table.name) : null;
  if (!split) {
    problems.push(
      `name ${JSON.stringify(table.name ?? "")} must be [schema.]table, each part matching [a-z_][a-z0-9_]*`,
    );
  } else {
    const tableBytes = UTF8_ENCODER.encode(split.table).length;
    if (tableBytes + NAME_SUFFIX_LEN > MAX_IDENTIFIER_BYTES) {
      problems.push(
        `table name ${JSON.stringify(split.table)} is too long: its partition names (${split.table}_pYYYYMMDD) would be ${tableBytes + NAME_SUFFIX_LEN} bytes, over PostgreSQL's ${MAX_IDENTIFIER_BYTES}`,
      );
    }
    if (split.schema.length > 0 && UTF8_ENCODER.encode(split.schema).length > MAX_IDENTIFIER_BYTES) {
      problems.push(
        `schema name ${JSON.stringify(split.schema)} exceeds PostgreSQL's ${MAX_IDENTIFIER_BYTES} byte identifier limit`,
      );
    }
  }

  const by = table.by;
  if (!by) {
    problems.push("no partition key: use byId, byIdColumn, byColumn or byDateColumn");
  } else if (by.kind === "ID") {
    if (!isValidIdPrefix(by.prefix)) {
      problems.push(`ByID prefix ${JSON.stringify(by.prefix)} must match [a-z][a-z0-9]*`);
    }
    if (!IDENTIFIER_RE.test(by.column)) {
      problems.push(`key column ${JSON.stringify(by.column)} must match [a-z_][a-z0-9_]*`);
    }
  } else if (by.kind === "COLUMN" && (by.columnType === "TIMESTAMPTZ" || by.columnType === "DATE")) {
    if (!IDENTIFIER_RE.test(by.column)) {
      problems.push(`key column ${JSON.stringify(by.column)} must match [a-z_][a-z0-9_]*`);
    }
  } else {
    problems.push("no partition key: use byId, byIdColumn, byColumn or byDateColumn");
  }

  const validInterval = isValidInterval(table.interval);
  if (!validInterval) {
    problems.push("no interval: use Interval.DAY, Interval.WEEK, Interval.MONTH or Interval.YEAR");
  }

  if (
    typeof table.ahead !== "number" ||
    !Number.isInteger(table.ahead) ||
    table.ahead < AHEAD_MIN ||
    table.ahead > AHEAD_MAX
  ) {
    problems.push(`Ahead must be ${AHEAD_MIN} to ${AHEAD_MAX}, was ${String(table.ahead)}`);
  }

  const retention = table.retention;
  if (!retention) {
    problems.push(
      "no retention: say what becomes of old partitions with dropAfter, archiveThenDropAfter or keepForever",
    );
  } else if (retention.kind === "DROP" || retention.kind === "ARCHIVE_THEN_DROP") {
    if (!Number.isFinite(retention.afterMs) || retention.afterMs < 0) {
      problems.push(`retention duration must be a non-negative finite number of milliseconds`);
    } else if (validInterval) {
      const span = intervalSpanMs(table.interval as Interval);
      if (retention.afterMs < span) {
        problems.push(
          `retention ${retention.afterMs}ms is shorter than one ${table.interval} interval (${span}ms)`,
        );
      }
    }
    if (retention.kind === "ARCHIVE_THEN_DROP" && (!retention.store || retention.store.trim().length === 0)) {
      problems.push("ArchiveThenDropAfter needs the name of an object store");
    }
  } else if (retention.kind !== "KEEP") {
    problems.push(
      "no retention: say what becomes of old partitions with dropAfter, archiveThenDropAfter or keepForever",
    );
  }

  return problems;
}

/**
 * First instant at which retention removes the partition starting at `start` (skew guard included).
 * Returns `null` for `KeepForever`.
 */
export function removalDue(
  table: Pick<TableDeclaration, "interval" | "retention">,
  start: Instant | number,
): Instant | null {
  if (table.retention.kind === "KEEP") {
    return null;
  }
  const upper = intervalNext(table.interval, start);
  const waitMs = Math.max(table.retention.afterMs, intervalSpanMs(table.interval));
  return instantFromMillis(upper + waitMs);
}

/**
 * Reports whether the partition starting at `start` is due for removal at `now`.
 * Includes the skew guard: a partition whose upper bound is after `now - one interval span`
 * is never due, whatever the retention says.
 */
export function isPartitionDue(
  table: Pick<TableDeclaration, "interval" | "retention">,
  start: Instant | number,
  now: Instant | number,
): boolean {
  if (table.retention.kind === "KEEP") {
    return false;
  }
  const upper = intervalNext(table.interval, start);
  const nowMs = Math.trunc(now);
  if (upper > nowMs - table.retention.afterMs) {
    return false;
  }
  return upper <= nowMs - intervalSpanMs(table.interval);
}
