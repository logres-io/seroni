import { encodeTsid, instantFromMillis, utcMillis, type Instant } from "@seroni/core";

const TSID_INSTANT_SHIFT = 22n;
const ADVISORY_KEY_SALT = "fw-partitions:";
const FNV_OFFSET_BASIS = 14_695_981_039_346_656_037n;
const FNV_PRIME = 1_099_511_628_211n;
const UINT64_MASK = 0xffffffffffffffffn;
const UTF8_ENCODER = new TextEncoder();

export const MAX_IDENTIFIER_BYTES = 63;
export const NAME_SUFFIX_LEN = 10; // "_pYYYYMMDD".length

const NAME_SUFFIX_RE = /^_p(\d{4})(\d{2})(\d{2})$/;

/** Width of one range partition. All intervals are in UTC. */
export const Interval = {
  DAY: "day",
  WEEK: "week",
  MONTH: "month",
  YEAR: "year",
} as const;

export type Interval = (typeof Interval)[keyof typeof Interval];

export type IntervalCode = "DAY" | "WEEK" | "MONTH" | "YEAR";

export function isValidInterval(value: unknown): value is Interval {
  return value === "day" || value === "week" || value === "month" || value === "year";
}

/** Upper-case wire code for an interval (`DAY`, `WEEK`, `MONTH`, `YEAR`). */
export function intervalCode(interval: Interval): IntervalCode {
  switch (interval) {
    case "day":
      return "DAY";
    case "week":
      return "WEEK";
    case "month":
      return "MONTH";
    case "year":
      return "YEAR";
  }
}

/**
 * Nominal interval width in milliseconds used for retention validation and skew guard:
 * day = 24h, week = 7d, month = 31d, year = 366d.
 */
export function intervalSpanMs(interval: Interval): number {
  switch (interval) {
    case "day":
      return 24 * 60 * 60 * 1000;
    case "week":
      return 7 * 24 * 60 * 60 * 1000;
    case "month":
      return 31 * 24 * 60 * 60 * 1000;
    case "year":
      return 366 * 24 * 60 * 60 * 1000;
  }
}

/** Returns the start of the UTC interval containing `t`. */
export function intervalStart(interval: Interval, t: Instant | number): Instant {
  const d = new Date(Math.trunc(t));
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = d.getUTCDate();
  switch (interval) {
    case "day":
      return instantFromMillis(utcMillis(y, m, day));
    case "week": {
      const mondayOffset = (d.getUTCDay() + 6) % 7; // Monday = 0, Sunday = 6
      return instantFromMillis(utcMillis(y, m, day - mondayOffset));
    }
    case "month":
      return instantFromMillis(utcMillis(y, m, 1));
    case "year":
      return instantFromMillis(utcMillis(y, 0, 1));
  }
}

/** Returns the start of the UTC interval immediately following `start`. */
export function intervalNext(interval: Interval, start: Instant | number): Instant {
  const d = new Date(Math.trunc(start));
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = d.getUTCDate();
  switch (interval) {
    case "day":
      return instantFromMillis(utcMillis(y, m, day + 1));
    case "week":
      return instantFromMillis(utcMillis(y, m, day + 7));
    case "month":
      return instantFromMillis(utcMillis(y, m + 1, 1));
    case "year":
      return instantFromMillis(utcMillis(y + 1, 0, 1));
  }
}

/** Key kind reported in partition status and admin wire documents. */
export type KeyKind = "ID" | "COLUMN";

/** Column type for COLUMN partition keys. */
export type KeyColumnType = "TIMESTAMPTZ" | "DATE";

/** Declaration of what a table is range-partitioned on. */
export type PartitionKey =
  | {
      readonly kind: "ID";
      readonly column: string;
      readonly prefix: string;
    }
  | {
      readonly kind: "COLUMN";
      readonly column: string;
      readonly columnType: "TIMESTAMPTZ";
    }
  | {
      readonly kind: "COLUMN";
      readonly column: string;
      readonly columnType: "DATE";
    };

/** Partitioned on the `"id"` column holding `<prefix>_<TSID>` values (`COLLATE "C"`). */
export function byId(prefix: string): PartitionKey {
  return byIdColumn("id", prefix);
}

/** Partitioned on a named TSID column holding `<prefix>_<TSID>` values (`COLLATE "C"`). */
export function byIdColumn(column: string, prefix: string): PartitionKey {
  return Object.freeze({ kind: "ID" as const, column, prefix });
}

/** Partitioned on a `timestamptz` column. */
export function byColumn(column: string): PartitionKey {
  return Object.freeze({ kind: "COLUMN" as const, column, columnType: "TIMESTAMPTZ" as const });
}

/** Partitioned on a `date` column. */
export function byDateColumn(column: string): PartitionKey {
  return Object.freeze({ kind: "COLUMN" as const, column, columnType: "DATE" as const });
}

/** Human-readable description of a partition key for logs and diagnostics. */
export function formatPartitionKey(key: PartitionKey): string {
  if (key.kind === "ID") {
    return `ByID(${JSON.stringify(key.prefix)}) on ${key.column}`;
  }
  if (key.columnType === "DATE") {
    return `ByDateColumn(${JSON.stringify(key.column)})`;
  }
  return `ByColumn(${JSON.stringify(key.column)})`;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function pad4(n: number): string {
  if (n >= 1000) return String(n);
  if (n >= 100) return `0${n}`;
  if (n >= 10) return `00${n}`;
  return `000${n}`;
}

/**
 * Computes the TSID partition bound literal for instant `t`: `<prefix>_<TSID(ms << 22)>`.
 * Instants before 1970-01-01T00:00:00Z are clamped to 0.
 */
export function idBound(prefix: string, t: Instant | number): string {
  const ms = Math.max(0, Math.trunc(t));
  return `${prefix}_${encodeTsid(BigInt(ms) << TSID_INSTANT_SHIFT)}`;
}

/**
 * Returns `{ lo, hi }` TSID bounds for time-window queries on a `ByID` table:
 * `WHERE id >= $lo AND id < $hi`.
 */
export function idRange(
  prefix: string,
  from: Instant | number,
  to: Instant | number,
): { readonly lo: string; readonly hi: string } {
  return {
    lo: idBound(prefix, from),
    hi: idBound(prefix, to),
  };
}

/**
 * Formats the SQL range bound literal inside `FOR VALUES FROM ('...') TO ('...')` for `key` at `t`.
 */
export function keyBound(key: PartitionKey, t: Instant | number): string {
  if (key.kind === "ID") {
    return idBound(key.prefix, t);
  }
  const d = new Date(Math.trunc(t));
  const y = pad4(d.getUTCFullYear());
  const mo = pad2(d.getUTCMonth() + 1);
  const day = pad2(d.getUTCDate());
  if (key.columnType === "DATE") {
    return `${y}-${mo}-${day}`;
  }
  const h = pad2(d.getUTCHours());
  const mi = pad2(d.getUTCMinutes());
  const s = pad2(d.getUTCSeconds());
  return `${y}-${mo}-${day} ${h}:${mi}:${s}+00`;
}

/**
 * Returns the partition name `<table>_p<YYYYMMDD>` for an interval starting at `start` (UTC).
 */
export function partitionName(table: string, start: Instant | number): string {
  const d = new Date(Math.trunc(start));
  const y = pad4(d.getUTCFullYear());
  const mo = pad2(d.getUTCMonth() + 1);
  const day = pad2(d.getUTCDate());
  return `${table}_p${y}${mo}${day}`;
}

/**
 * Parses a framework-managed partition name for `table` and `interval`, returning its UTC
 * interval start or `null` when the name does not match or its date is not a real start of `interval`.
 */
export function parsePartitionName(
  table: string,
  interval: Interval,
  name: string,
): Instant | null {
  if (name.length !== table.length + NAME_SUFFIX_LEN || !name.startsWith(table)) {
    return null;
  }
  const m = NAME_SUFFIX_RE.exec(name.slice(table.length));
  if (!m) {
    return null;
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const ms = utcMillis(year, month - 1, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  const start = instantFromMillis(ms);
  return intervalStart(interval, start) === start ? start : null;
}

/**
 * Computes the signed 64-bit PostgreSQL advisory lock key for `schema.table`:
 * FNV-1a 64-bit hash of UTF-8 bytes of `"fw-partitions:<schema>.<table>"`.
 */
export function lockKey(schema: string, table: string): bigint {
  const bytes = UTF8_ENCODER.encode(`${ADVISORY_KEY_SALT}${schema}.${table}`);
  let hash = FNV_OFFSET_BASIS;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= BigInt(bytes[i]!);
    hash = (hash * FNV_PRIME) & UINT64_MASK;
  }
  return BigInt.asIntN(64, hash);
}

/** Returns the object key of the first object of an archived partition. */
export function archiveKey(schema: string, table: string, partition: string): string {
  return `partitions/${schema}.${table}/${partition}.ndjson.gz`;
}

/** Returns the object key of part `part` (1-based) of an archived partition. */
export function archivePartKey(
  schema: string,
  table: string,
  partition: string,
  part: number,
): string {
  if (part === 1) {
    return archiveKey(schema, table, partition);
  }
  return `partitions/${schema}.${table}/${partition}.part${part}.ndjson.gz`;
}
