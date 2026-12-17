import { createHash } from "node:crypto";
import { constants as zlibConstants, createGzip, gzipSync } from "node:zlib";
import {
  LockKey,
  NoopMetrics,
  err,
  formatRfc3339,
  instantFromMillis,
  noopLogger,
  ok,
  startupError,
  systemClock,
  type Background,
  type Boot,
  type CheckResult,
  type Clock,
  type Context,
  type CounterFamily,
  type CounterSeries,
  type GaugeSeries,
  type Health,
  type Instant,
  type Logger,
  type Metrics,
  type Result,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import { Databases, withTransaction, type Db, type DbError, type Tx } from "@seroni/db";
import { Locks, lockGate, type LockStore } from "@seroni/locks";
import {
  ARCHIVE_CONTENT_TYPE,
  type ArchiveObjectStore,
  type ArchiveObjectStoreLookup,
} from "./archive-store.ts";
import {
  archivePartKey,
  intervalNext,
  intervalStart,
  keyBound,
  lockKey,
  parsePartitionName,
  partitionName,
} from "./bounds.ts";
import {
  PartitionErrorReason,
  isPartitionRefusal,
  partitionError,
  type PartitionError,
} from "./errors.ts";
import { PARTITIONS_MODULE_ID } from "./migrations.ts";
import {
  AsyncMutex,
  asBoolean,
  asNullableNumber,
  asNumber,
  asOptionalString,
  asString,
  parsePgTimestamptz,
} from "./pg-helpers.ts";
import {
  MAX_ENSURE_RANGE,
  createPartitionSql,
  escapeSqlLiteral,
  expectedTableDdl,
  isPartitionDue,
  quoteIdent,
  removalDue,
  splitTableName,
  validateTableDeclaration,
  type TableDeclaration,
} from "./table.ts";
import {
  PassTrigger,
  Position,
  Step,
  StepStatus,
  type ArchiveRecord,
  type ArchivedPartition,
  type EnsureResult,
  type LastPass,
  type PartitionStatus,
  type PassResult,
  type RetentionStatus,
  type TableStatus,
} from "./types.ts";

/** Default wait between background loop passes: 1 hour. */
export const DEFAULT_EVERY_MS = 60 * 60 * 1000;
/** Delay before the background loop's first pass (startup already ran ensure): 1 minute. */
export const FIRST_PASS_DELAY_MS = 60 * 1000;
/** Name of the background loop (health check `background:partitions`). */
export const LOOP_NAME = "partitions";
/** Service lock name gating passes across replicas when locks are configured. */
export const LOCK_NAME = "fw-partitions";
/** Lease duration for the `fw-partitions` service lock: 5 minutes. */
export const LOCK_LEASE_MS = 5 * 60 * 1000;
/** Default compressed segment target size for partition archives: 16 MiB. */
export const DEFAULT_ARCHIVE_SEGMENT_BYTES = 16 * 1024 * 1024;
/** `SET LOCAL lock_timeout` applied to DDL transactions. */
export const DDL_LOCK_TIMEOUT = "10s";
/** Maximum page size returned by `archives(...)`. */
export const MAX_ARCHIVE_PAGE = 200;

export interface PartitionsOptions {
  /** Database registry or a single `Db` handle. */
  readonly databases: Databases | Db;
  /** Declared partitioned tables (code, not configuration). */
  readonly tables: readonly TableDeclaration[];
  /** Object stores for tables using `archiveThenDropAfter`. */
  readonly objectStores?: ArchiveObjectStoreLookup;
  /** Optional lock registry or `LockStore` to gate passes across replicas via `fw-partitions`. */
  readonly locks?: Locks | LockStore;
  /** Wait between background loop passes in ms (default `DEFAULT_EVERY_MS` = 1h). */
  readonly everyMs?: number;
  /** Delay before the first background loop pass in ms (default `min(everyMs, 1m)`). */
  readonly initialDelayMs?: number;
  /** Target compressed segment size in bytes for archives (default 16 MiB). */
  readonly archiveSegmentBytes?: number;
  /** Optional `Boot` handle supplying default `health`, `background`, `metrics`, `logger`, and `clock`. */
  readonly boot?: Boot;
  readonly health?: Health;
  readonly background?: Background;
  readonly metrics?: Metrics;
  readonly logger?: Logger;
  readonly clock?: Clock;
}

interface ChildRef {
  readonly schema: string;
  readonly name: string;
}

interface AuxState {
  readonly manifest: boolean;
  readonly passes: boolean;
  readonly trigger: boolean;
}

interface PassOrigin {
  readonly trigger: PassTrigger;
  readonly actor: string;
}

interface Target {
  readonly decl: TableDeclaration;
  readonly db: Db;
  schema: string;
  rel: string;
  qualified: string;
  readonly store: ArchiveObjectStore | undefined;
  aheadMetric?: GaugeSeries;
  droppedMetric?: CounterSeries;
  archivedMetric?: CounterSeries;
  rowsMetric?: CounterSeries;
}

interface ArchivePart {
  readonly key: string;
  readonly rows: number;
  readonly bytes: number;
  readonly sha256: string;
}

const LOOP_ORIGIN: PassOrigin = { trigger: PassTrigger.LOOP, actor: "" };

function manualOrigin(by: Context | undefined): PassOrigin {
  return {
    trigger: PassTrigger.MANUAL,
    actor: by?.principal?.id ?? "",
  };
}

function isDatabases(value: Databases | Db): value is Databases {
  return value instanceof Databases;
}

function isLocksRegistry(value: Locks | LockStore): value is Locks {
  return value instanceof Locks;
}

function targetIdent(tg: Target): string {
  return quoteIdent(tg.schema, tg.rel);
}

function targetChildIdent(tg: Target, name: string): string {
  return quoteIdent(tg.schema, name);
}

function targetDetachMark(tg: Target): string {
  return `fw-partitions: detached from ${tg.qualified} for archiving`;
}

function formatUtcDate(t: Instant | number): string {
  const d = new Date(Math.trunc(t));
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatDbError(e: DbError): string {
  return e.message;
}

function stepStatuses(
  tg: Target,
  failed: readonly Step[],
): { readonly ensure: StepStatus; readonly retention: StepStatus; readonly archive: StepStatus } {
  const pick = (step: Step, applies: boolean): StepStatus => {
    if (!applies) return StepStatus.SKIPPED;
    return failed.includes(step) ? StepStatus.FAILED : StepStatus.OK;
  };
  return {
    ensure: pick(Step.ENSURE, true),
    retention: pick(Step.RETENTION, tg.decl.retention.kind !== "KEEP"),
    archive: pick(Step.ARCHIVE, tg.decl.retention.kind === "ARCHIVE_THEN_DROP"),
  };
}

function retentionStatusOf(tg: Target): RetentionStatus {
  const r = tg.decl.retention;
  switch (r.kind) {
    case "DROP":
      return { kind: "DROP", afterMs: r.afterMs, store: "" };
    case "ARCHIVE_THEN_DROP":
      return { kind: "ARCHIVE_THEN_DROP", afterMs: r.afterMs, store: r.store };
    case "KEEP":
      return { kind: "KEEP", afterMs: 0, store: "" };
  }
}

async function listChildren(
  executor: Pick<Db, "query"> | Pick<Tx, "query">,
  tg: Target,
): Promise<Result<ChildRef[], DbError>> {
  const res = await executor.query(
    `SELECT n.nspname::text AS schema_name, c.relname::text AS rel_name
FROM pg_inherits i
JOIN pg_class c ON c.oid = i.inhrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE i.inhparent = $1::regclass`,
    [targetIdent(tg)],
  );
  if (!res.ok) return res;
  const out: ChildRef[] = [];
  for (const row of res.value.rows) {
    out.push({
      schema: asString(row["schema_name"]),
      name: asString(row["rel_name"]),
    });
  }
  return ok(out);
}

function partitionOurs(
  tg: Target,
  kids: readonly ChildRef[],
): { readonly starts: Map<string, Instant>; readonly strays: ChildRef[] } {
  const starts = new Map<string, Instant>();
  const strays: ChildRef[] = [];
  for (const c of kids) {
    if (c.schema !== tg.schema) {
      strays.push(c);
      continue;
    }
    const start = parsePartitionName(tg.rel, tg.decl.interval, c.name);
    if (start === null) {
      strays.push(c);
      continue;
    }
    starts.set(c.name, start);
  }
  return { starts, strays };
}

function nextPartitionProblem(
  tg: Target,
  kids: readonly ChildRef[],
  now: Instant,
): string | null {
  const next = intervalNext(tg.decl.interval, intervalStart(tg.decl.interval, now));
  const want = partitionName(tg.rel, next);
  const found = kids.some((c) => c.schema === tg.schema && c.name === want);
  if (!found) {
    return `the partition for the next interval (from ${formatUtcDate(next)}) does not exist; inserts will fail at the boundary`;
  }
  return null;
}

async function queryAuxTables(tg: Target): Promise<Result<AuxState, DbError>> {
  const res = await tg.db.query(
    `SELECT
  to_regclass('fw_partition_archives') IS NOT NULL AS has_manifest,
  to_regclass('fw_partition_passes') IS NOT NULL AS has_passes,
  EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('fw_partition_passes')
      AND attname = 'pass_trigger'
      AND NOT attisdropped
  ) AS has_trigger`,
  );
  if (!res.ok) return res;
  const row = res.value.rows[0];
  return ok({
    manifest: asBoolean(row?.["has_manifest"]),
    passes: asBoolean(row?.["has_passes"]),
    trigger: asBoolean(row?.["has_trigger"]),
  });
}

async function listDetachedTables(tg: Target): Promise<Result<string[], DbError>> {
  const res = await tg.db.query(
    `SELECT c.relname::text AS rel_name
FROM pg_class c
WHERE c.relnamespace = $1::regnamespace
  AND c.relkind = 'r'
  AND NOT c.relispartition
  AND c.relname LIKE $2
  AND obj_description(c.oid, 'pg_class') = $3`,
    [quoteIdent(tg.schema), `${tg.rel}\\_p%`, targetDetachMark(tg)],
  );
  if (!res.ok) return res;
  return ok(res.value.rows.map((r) => asString(r["rel_name"])));
}

async function validateTargetCatalog(tg: Target): Promise<readonly string[]> {
  const split = splitTableName(tg.decl.name);
  if (!split) {
    return [`invalid table name ${JSON.stringify(tg.decl.name)}`];
  }
  const regTarget =
    split.schema.length > 0 ? quoteIdent(split.schema, split.table) : quoteIdent(split.table);

  const classRes = await tg.db.query(
    `SELECT n.nspname::text AS schema_name, c.relname::text AS rel_name, c.relkind::text AS rel_kind
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.oid = to_regclass($1)`,
    [regTarget],
  );
  if (!classRes.ok) {
    return [`cannot read the catalog: ${formatDbError(classRes.error)}`];
  }
  const classRow = classRes.value.rows[0];
  if (!classRow) {
    return [
      `does not exist in database instance '${tg.db.name}'; create it in a migration, expected: ${expectedTableDdl(tg.decl)}`,
    ];
  }
  const schema = asString(classRow["schema_name"]);
  const relname = asString(classRow["rel_name"]);
  const relkind = asString(classRow["rel_kind"]);
  tg.schema = schema;
  tg.rel = relname;
  tg.qualified = `${schema}.${relname}`;

  if (relkind !== "p") {
    return [
      `is not a partitioned table (relkind ${JSON.stringify(relkind)}); partition it from the start, expected: ${expectedTableDdl(tg.decl)}. Converting an existing table is not supported yet`,
    ];
  }

  const keyRes = await tg.db.query(
    `SELECT
  pt.partstrat::text AS partstrat,
  pt.partnatts::int AS partnatts,
  pt.partattrs[0]::int AS attnum,
  coalesce(a.attname::text, '') AS attname,
  coalesce(a.atttypid = 'timestamptz'::regtype, false) AS is_timestamptz,
  coalesce(a.atttypid IN ('text'::regtype, 'varchar'::regtype), false) AS is_text,
  coalesce(a.atttypid = 'date'::regtype, false) AS is_date,
  coalesce(co.collname::text, '') AS collation,
  coalesce(cc.collname::text, '') AS col_collation,
  pg_get_partkeydef(pt.partrelid) AS keydef
FROM pg_partitioned_table pt
LEFT JOIN pg_attribute a ON a.attrelid = pt.partrelid AND a.attnum = pt.partattrs[0]
LEFT JOIN pg_collation co ON co.oid = pt.partcollation[0]
LEFT JOIN pg_collation cc ON cc.oid = a.attcollation
WHERE pt.partrelid = $1::regclass`,
    [targetIdent(tg)],
  );
  if (!keyRes.ok) {
    return [`cannot read its partition key: ${formatDbError(keyRes.error)}`];
  }
  const keyRow = keyRes.value.rows[0];
  if (!keyRow) {
    return [`cannot read its partition key: no pg_partitioned_table row found`];
  }

  const partstrat = asString(keyRow["partstrat"]);
  const partnatts = asNumber(keyRow["partnatts"]);
  const attnum = asNumber(keyRow["attnum"]);
  const attname = asString(keyRow["attname"]);
  const isTimestamptz = asBoolean(keyRow["is_timestamptz"]);
  const isText = asBoolean(keyRow["is_text"]);
  const isDate = asBoolean(keyRow["is_date"]);
  const collation = asString(keyRow["collation"]);
  const colCollation = asString(keyRow["col_collation"]);
  const keydef = asString(keyRow["keydef"]);

  const out: string[] = [];
  if (partstrat !== "r" || partnatts !== 1 || attnum === 0 || attname !== tg.decl.by.column) {
    return [
      `is partitioned by ${keydef}, expected PARTITION BY RANGE (${tg.decl.by.column}); expected: ${expectedTableDdl(tg.decl)}`,
    ];
  }

  const by = tg.decl.by;
  if (by.kind === "ID") {
    if (!isText) {
      out.push(
        `key column ${JSON.stringify(by.column)} must be text or varchar to hold ids, expected: ${expectedTableDdl(tg.decl)}`,
      );
    }
    const keyIsByteOrder = collation === "C" || collation === "POSIX";
    if (!keyIsByteOrder) {
      out.push(
        `key column ${JSON.stringify(by.column)} has collation ${JSON.stringify(collation)}, but range bounds on ids compare in byte order: declare it COLLATE "C" (the column definition \`${by.column} text COLLATE "C" PRIMARY KEY\`); expected: ${expectedTableDdl(tg.decl)}`,
      );
    } else if (colCollation !== "C" && colCollation !== "POSIX") {
      out.push(
        `the partition key is in collation "C" but the column ${JSON.stringify(by.column)} has collation ${JSON.stringify(colCollation)}, and PostgreSQL does not prune \`WHERE ${by.column} = $1\` unless the column itself is in the key's collation: declare the column \`${by.column} text COLLATE "C"\`; expected: ${expectedTableDdl(tg.decl)}`,
      );
    }
  } else if (by.columnType === "TIMESTAMPTZ") {
    if (isDate) {
      out.push(
        `key column ${JSON.stringify(by.column)} is a date column: declare the table with byDateColumn (byColumn is for timestamptz); expected: ${expectedTableDdl(tg.decl)}`,
      );
    } else if (!isTimestamptz) {
      out.push(
        `key column ${JSON.stringify(by.column)} must be timestamptz, expected: ${expectedTableDdl(tg.decl)}`,
      );
    }
  } else {
    if (isTimestamptz) {
      out.push(
        `key column ${JSON.stringify(by.column)} is a timestamptz column: declare the table with byColumn (byDateColumn is for date); expected: ${expectedTableDdl(tg.decl)}`,
      );
    } else if (!isDate) {
      out.push(
        `key column ${JSON.stringify(by.column)} must be date (a timestamp without time zone is refused too), expected: ${expectedTableDdl(tg.decl)}`,
      );
    }
  }

  const defRes = await tg.db.query(
    `SELECT count(*)::int AS default_count
FROM pg_inherits i
JOIN pg_class c ON c.oid = i.inhrelid
WHERE i.inhparent = $1::regclass
  AND pg_get_expr(c.relpartbound, c.oid) = 'DEFAULT'`,
    [targetIdent(tg)],
  );
  if (!defRes.ok) {
    out.push(`cannot read its partitions: ${formatDbError(defRes.error)}`);
    return out;
  }
  const defaultCount = asNumber(defRes.value.rows[0]?.["default_count"]);
  if (defaultCount > 0) {
    out.push(
      "has a DEFAULT partition, which blocks creating later partitions whose rows it already holds; detach and drop it (this framework fails loudly instead of collecting stray rows)",
    );
  }

  if (tg.decl.retention.kind === "ARCHIVE_THEN_DROP") {
    const auxRes = await queryAuxTables(tg);
    if (!auxRes.ok || !auxRes.value.manifest) {
      out.push(
        `archives to an object store, so table fw_partition_archives must exist in database instance '${tg.db.name}': run migrations before buildPartitions (migrations run on the default instance only; create the table by hand elsewhere)`,
      );
    }
  }

  return out;
}

function sha256Hex(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

async function putVerified(
  store: ArchiveObjectStore,
  part: ArchivePart,
  content: Uint8Array,
): Promise<Result<void, string>> {
  const putRes = await store.putObject(part.key, {
    content,
    contentType: ARCHIVE_CONTENT_TYPE,
  });
  if (!putRes.ok) {
    return err(`put ${part.key}: ${putRes.error}`);
  }
  const getRes = await store.getObject(part.key);
  if (!getRes.ok) {
    return err(`verify ${part.key}: ${getRes.error}`);
  }
  const got = getRes.value;
  if (!got) {
    return err(`verify ${part.key}: the object is not there after the put`);
  }
  if (got.content.byteLength !== part.bytes) {
    return err(
      `verify ${part.key}: stored ${got.content.byteLength} bytes, wrote ${part.bytes}`,
    );
  }
  if (sha256Hex(got.content) !== part.sha256) {
    return err(`verify ${part.key}: the stored object differs from what was written`);
  }
  return ok(undefined);
}

/** Rows one FETCH of an archive reads. */
const ARCHIVE_FETCH_ROWS = 200;

/** Characters gathered before they go to the compressor. */
const ARCHIVE_WRITE_CHARS = 64 * 1024;

/**
 * Compresses NDJSON lines into a complete gzip segment, flushing incrementally so segment
 * splitting works cleanly both for large 16 MiB segments and small test segment sizes.
 */
class GzipSegmentBuffer {
  readonly #chunks: Buffer[] = [];
  #compressedBytes = 0;
  readonly #gz: ReturnType<typeof createGzip>;
  #rowCount = 0;
  #error: Error | undefined;
  readonly #endPromise: Promise<void>;

  constructor(segmentBytes: number) {
    this.#gz = createGzip({
      chunkSize: Math.max(256, Math.min(16_384, segmentBytes)),
    });
    this.#endPromise = this.#wire(this.#gz);
  }

  #wire(gz: ReturnType<typeof createGzip>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      gz.on("data", (chunk: Buffer) => {
        this.#chunks.push(chunk);
        this.#compressedBytes += chunk.byteLength;
      });
      gz.on("error", (e: Error) => {
        this.#error = e;
        reject(e);
      });
      gz.on("end", () => {
        resolve();
      });
    });
  }

  get rowCount(): number {
    return this.#rowCount;
  }

  get compressedBytes(): number {
    return this.#compressedBytes;
  }

  async writeLines(lines: readonly string[], forceFlush: boolean): Promise<void> {
    if (this.#error) throw this.#error;
    await new Promise<void>((resolve, reject) => {
      this.#gz.write(`${lines.join("\n")}\n`, "utf8", (e?: Error | null) => {
        if (e) reject(e);
        else resolve();
      });
    });
    this.#rowCount += lines.length;
    if (forceFlush) {
      await new Promise<void>((resolve, reject) => {
        this.#gz.flush(zlibConstants.Z_SYNC_FLUSH, (e?: Error | null) => {
          if (e) reject(e);
          else resolve();
        });
      });
    }
  }

  async finish(): Promise<{ readonly content: Uint8Array; readonly rows: number }> {
    if (this.#rowCount === 0) {
      this.#gz.destroy();
      return { content: new Uint8Array(gzipSync(Buffer.alloc(0))), rows: 0 };
    }
    this.#gz.end();
    await this.#endPromise;
    const content = new Uint8Array(Buffer.concat(this.#chunks));
    return { content, rows: this.#rowCount };
  }
}

/**
 * Manages PostgreSQL range-partitioned tables: pre-creating ahead partitions, dropping or
 * archiving expired partitions, reporting health & status, and coordinating loop/manual passes.
 */
export class Partitions {
  readonly #targets: readonly Target[];
  readonly #byName: ReadonlyMap<string, Target>;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #segmentBytes: number;
  readonly #failures: CounterFamily;
  readonly #passMu = new AsyncMutex();
  readonly #lockStore: LockStore | undefined;
  readonly #lockKey: LockKey;
  readonly #loggedStrays = new Set<string>();

  /** @internal Use `buildPartitions` to construct a validated `Partitions` instance. */
  constructor(params: {
    readonly targets: readonly Target[];
    readonly byName: ReadonlyMap<string, Target>;
    readonly clock: Clock;
    readonly logger: Logger;
    readonly segmentBytes: number;
    readonly failures: CounterFamily;
    readonly lockStore: LockStore | undefined;
  }) {
    this.#targets = params.targets;
    this.#byName = params.byName;
    this.#clock = params.clock;
    this.#logger = params.logger;
    this.#segmentBytes = params.segmentBytes;
    this.#failures = params.failures;
    this.#lockStore = params.lockStore;
    this.#lockKey = LockKey.service(LOCK_NAME);
  }

  /** Declared table names in declaration order. */
  tables(): readonly string[] {
    return this.#targets.map((tg) => tg.decl.name);
  }

  #lookup(table: string): Target | undefined {
    const direct = this.#byName.get(table);
    if (direct) return direct;
    for (const tg of this.#targets) {
      if (tg.qualified === table) {
        return tg;
      }
    }
    return undefined;
  }

  #notDeclared(table: string): PartitionError {
    return partitionError(
      PartitionErrorReason.TABLE_NOT_DECLARED,
      `partitions: table is not declared: ${JSON.stringify(table)}; declared: ${this.tables().join(", ")}`,
      { table },
    );
  }

  /** Runs the catalog health check for one declared table (`partitions:<table>`). */
  async checkHealth(table: string): Promise<CheckResult> {
    const tg = this.#lookup(table);
    if (!tg) {
      return { status: "down", reason: `table ${JSON.stringify(table)} is not declared` };
    }
    return this.#checkTargetHealth(tg);
  }

  async #checkTargetHealth(tg: Target): Promise<CheckResult> {
    const kidsRes = await listChildren(tg.db, tg);
    if (!kidsRes.ok) {
      return { status: "down", reason: "cannot read the catalog" };
    }
    const problem = nextPartitionProblem(tg, kidsRes.value, this.#clock.now());
    if (problem !== null) {
      return { status: "down", reason: problem };
    }
    return { status: "up" };
  }

  /**
   * Runs one ensure-then-retention pass over every declared table (the background loop's work).
   * Waits for any in-process manual pass to finish. Returns `err` if any table's step failed so
   * the background loop records a failed run.
   */
  async pass(signal?: AbortSignal): Promise<Result<readonly PassResult[], PartitionError>> {
    await this.#passMu.lock();
    try {
      const { results, errors } = await this.#passAll(this.#targets, LOOP_ORIGIN, signal);
      if (errors.length > 0) {
        return err(
          partitionError(
            PartitionErrorReason.STEP_FAILED,
            `partitions pass failed: ${errors.join("; ")}`,
          ),
        );
      }
      return ok(results);
    } finally {
      this.#passMu.unlock();
    }
  }

  /**
   * Runs an operator manual pass for one table (as declared or schema-qualified) or all tables
   * when `table` is omitted or `""`. Refuses immediately with `PASS_RUNNING` (HTTP 409) when
   * another pass is already running in this process or on another replica.
   */
  async runPass(
    by: Context | undefined,
    table = "",
    signal?: AbortSignal,
  ): Promise<Result<readonly PassResult[], PartitionError>> {
    let targets: readonly Target[] = this.#targets;
    if (table !== "") {
      const tg = this.#lookup(table);
      if (!tg) {
        const error = this.#notDeclared(table);
        this.#recordManual("partitions: manual pass", by, table, `refused: ${error.message}`);
        return err(error);
      }
      targets = [tg];
    }

    const scope = table === "" ? "all" : table;
    if (!this.#passMu.tryLock()) {
      const error = partitionError(
        PartitionErrorReason.PASS_RUNNING,
        "partitions: a pass is already running",
      );
      this.#recordManual(
        "partitions: manual pass",
        by,
        scope,
        "refused: a pass is already running in this process",
      );
      return err(error);
    }

    try {
      let results: PassResult[] = [];
      let lostLock = false;

      if (this.#lockStore) {
        const lockRes = await this.#lockStore.withLock(
          this.#lockKey,
          LOCK_LEASE_MS,
          0,
          async (_lease, lostSignal) => {
            const combined = signal ? AbortSignal.any([signal, lostSignal]) : lostSignal;
            const out = await this.#passAll(targets, manualOrigin(by), combined);
            results = out.results;
          },
          signal,
        );
        if (!lockRes.ok) {
          const error = partitionError(
            PartitionErrorReason.LOCK_ERROR,
            `partitions: the pass lock could not be taken: ${lockRes.error.message}`,
          );
          this.#recordManual("partitions: manual pass", by, scope, `failed: ${lockRes.error.message}`);
          return err(error);
        }
        if (lockRes.value.kind === "not-acquired") {
          const error = partitionError(
            PartitionErrorReason.PASS_RUNNING,
            "partitions: a pass is already running",
          );
          this.#recordManual(
            "partitions: manual pass",
            by,
            scope,
            "refused: the pass lock is held (another replica's pass is running)",
          );
          return err(error);
        }
        lostLock = lockRes.value.kind === "lost";
      } else {
        const out = await this.#passAll(targets, manualOrigin(by), signal);
        results = out.results;
      }

      const failedTables = results.filter((r) => !r.passed).map((r) => r.table);
      let outcome = failedTables.length > 0 ? `steps failed: ${failedTables.join(", ")}` : "ok";
      if (lostLock) {
        outcome = `the pass lock was lost while the pass ran; ${outcome}`;
      }
      let created = 0;
      let dropped = 0;
      let archived = 0;
      for (const r of results) {
        created += r.created;
        dropped += r.dropped;
        archived += r.archived;
      }
      this.#recordManual("partitions: manual pass", by, scope, outcome, {
        created,
        dropped,
        archived,
      });
      return ok(results);
    } finally {
      this.#passMu.unlock();
    }
  }

  /**
   * Creates partitions covering `[from, to]` (inclusive instants) for a declared table.
   * Refuses unknown tables, `to < from`, `from < 1970-01-01T00:00:00Z`, ranges needing more
   * than 400 partitions, or a detached leftover table matching a partition name.
   */
  async ensure(
    table: string,
    from: Instant | number,
    to: Instant | number,
  ): Promise<Result<EnsureResult, PartitionError>> {
    const tg = this.#lookup(table);
    if (!tg) {
      return err(this.#notDeclared(table));
    }
    const fromMs = Math.trunc(from);
    const toMs = Math.trunc(to);
    if (toMs < fromMs) {
      return err(
        partitionError(PartitionErrorReason.RANGE_INVALID, "partitions: range is invalid: to is before from"),
      );
    }
    if (fromMs < 0) {
      return err(
        partitionError(
          PartitionErrorReason.RANGE_INVALID,
          "partitions: range is invalid: from is before 1970-01-01",
        ),
      );
    }

    const now = this.#clock.now();
    const starts: Instant[] = [];
    let alreadyDue = 0;
    for (
      let s = intervalStart(tg.decl.interval, fromMs);
      s <= toMs;
      s = intervalNext(tg.decl.interval, s)
    ) {
      if (starts.length >= MAX_ENSURE_RANGE) {
        return err(
          partitionError(
            PartitionErrorReason.RANGE_TOO_LARGE,
            `partitions: range needs too many partitions: that range needs more than ${MAX_ENSURE_RANGE} partitions; ensure it in several calls`,
          ),
        );
      }
      starts.push(s);
      if (isPartitionDue(tg.decl, s, now)) {
        alreadyDue++;
      }
    }

    const createdRes = await this.#ensureStarts(tg, starts);
    if (!createdRes.ok) {
      return createdRes;
    }
    await this.#updateAheadGauge(tg, now);
    return ok({ created: createdRes.value, alreadyDue });
  }

  /** Operator-logged variant of `ensure`. */
  async ensureAs(
    by: Context | undefined,
    table: string,
    from: Instant | number,
    to: Instant | number,
  ): Promise<Result<EnsureResult, PartitionError>> {
    const res = await this.ensure(table, from, to);
    const rangeFields = {
      from: formatRfc3339(instantFromMillis(from)),
      to: formatRfc3339(instantFromMillis(to)),
    };
    if (res.ok) {
      this.#recordManual("partitions: manual ensure", by, table, "ok", {
        ...rangeFields,
        created: res.value.created,
        already_due: res.value.alreadyDue,
      });
    } else if (isPartitionRefusal(res.error)) {
      this.#recordManual(
        "partitions: manual ensure",
        by,
        table,
        `refused: ${res.error.message}`,
        rangeFields,
      );
    } else {
      this.#recordManual(
        "partitions: manual ensure",
        by,
        table,
        `failed: ${res.error.message}`,
        rangeFields,
      );
    }
    return res;
  }

  /** Returns the catalog status of every declared table in declaration order. */
  async status(): Promise<Result<readonly TableStatus[], PartitionError>> {
    const out: TableStatus[] = [];
    for (const tg of this.#targets) {
      const st = await this.#readTableStatus(tg);
      if (!st.ok) return st;
      out.push(st.value);
    }
    return ok(out);
  }

  /** Returns the status of one table (as declared or schema-qualified), or `null` if not declared. */
  async tableStatus(table: string): Promise<Result<TableStatus | null, PartitionError>> {
    const tg = this.#lookup(table);
    if (!tg) {
      return ok(null);
    }
    return this.#readTableStatus(tg);
  }

  /**
   * Lists archived partitions of a declared table from `fw_partition_archives`, newest first.
   * `limit` is clamped to `1..200` (default 50).
   */
  async archives(
    table: string,
    opts?: { readonly after?: string; readonly limit?: number },
  ): Promise<Result<readonly ArchiveRecord[], PartitionError>> {
    const tg = this.#lookup(table);
    if (!tg) {
      return err(this.#notDeclared(table));
    }
    const after = opts?.after ?? "";
    const rawLimit = opts?.limit ?? 50;
    const limit = Math.max(1, Math.min(MAX_ARCHIVE_PAGE, Math.trunc(rawLimit)));

    const auxRes = await queryAuxTables(tg);
    if (!auxRes.ok) {
      return err(
        partitionError(
          PartitionErrorReason.DATABASE_ERROR,
          `table ${tg.decl.name}: ${formatDbError(auxRes.error)}`,
        ),
      );
    }
    if (!auxRes.value.manifest) {
      return ok([]);
    }

    const res = await tg.db.query(
      `SELECT
  partition_name,
  count(*)::int AS objects,
  sum(row_count)::bigint AS total_rows,
  sum(byte_count)::bigint AS total_bytes,
  max(archived_at) AS archived_at,
  coalesce(max(object_key) FILTER (WHERE part = 1), '') AS first_key
FROM fw_partition_archives
WHERE table_name = $1 AND ($2 = '' OR partition_name < $2)
GROUP BY partition_name
ORDER BY partition_name DESC
LIMIT $3`,
      [tg.qualified, after, limit],
    );
    if (!res.ok) {
      return err(
        partitionError(
          PartitionErrorReason.DATABASE_ERROR,
          `table ${tg.decl.name}: ${formatDbError(res.error)}`,
        ),
      );
    }

    const out: ArchiveRecord[] = [];
    for (const row of res.value.rows) {
      const partName = asString(row["partition_name"]);
      const start = parsePartitionName(tg.rel, tg.decl.interval, partName);
      out.push({
        table: tg.qualified,
        partition: partName,
        from: start,
        to: start !== null ? intervalNext(tg.decl.interval, start) : null,
        objects: asNumber(row["objects"]),
        rows: asNumber(row["total_rows"]),
        bytes: asNumber(row["total_bytes"]),
        archivedAt: parsePgTimestamptz(row["archived_at"]),
        key: asString(row["first_key"]),
      });
    }
    return ok(out);
  }

  async #readTableStatus(tg: Target): Promise<Result<TableStatus, PartitionError>> {
    const now = this.#clock.now();
    const auxRes = await queryAuxTables(tg);
    if (!auxRes.ok) {
      return err(
        partitionError(
          PartitionErrorReason.DATABASE_ERROR,
          `table ${tg.decl.name}: ${formatDbError(auxRes.error)}`,
        ),
      );
    }
    const aux = auxRes.value;

    const statsRes = await tg.db.query(
      `SELECT
  n.nspname::text AS schema_name,
  c.relname::text AS rel_name,
  pg_total_relation_size(c.oid)::bigint AS total_bytes,
  c.reltuples AS rel_tuples
FROM pg_inherits i
JOIN pg_class c ON c.oid = i.inhrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE i.inhparent = $1::regclass`,
      [targetIdent(tg)],
    );
    if (!statsRes.ok) {
      return err(
        partitionError(
          PartitionErrorReason.DATABASE_ERROR,
          `table ${tg.decl.name}: ${formatDbError(statsRes.error)}`,
        ),
      );
    }

    const stats: {
      readonly schema: string;
      readonly name: string;
      readonly bytes: number;
      readonly tuples: number;
    }[] = [];
    for (const row of statsRes.value.rows) {
      const size = asNullableNumber(row["total_bytes"]);
      if (size === null) {
        // Partition dropped/detached concurrently after catalog row was read; skip without failing.
        continue;
      }
      stats.push({
        schema: asString(row["schema_name"]),
        name: asString(row["rel_name"]),
        bytes: size,
        tuples: asNumber(row["rel_tuples"], -1),
      });
    }

    const kids: ChildRef[] = stats.map((s) => ({ schema: s.schema, name: s.name }));
    const { starts, strays } = partitionOurs(tg, kids);

    let archivedMap = new Map<string, ArchivedPartition>();
    if (aux.manifest) {
      const manifestRes = await this.#readManifestSummary(tg);
      if (!manifestRes.ok) {
        return err(
          partitionError(
            PartitionErrorReason.DATABASE_ERROR,
            `table ${tg.decl.name}: ${formatDbError(manifestRes.error)}`,
          ),
        );
      }
      archivedMap = manifestRes.value;
    }

    const detachedRes = await listDetachedTables(tg);
    if (!detachedRes.ok) {
      return err(
        partitionError(
          PartitionErrorReason.DATABASE_ERROR,
          `table ${tg.decl.name}: ${formatDbError(detachedRes.error)}`,
        ),
      );
    }

    let lastPass: LastPass | null = null;
    if (aux.passes) {
      const lpRes = await this.#readLastPass(tg, aux.trigger);
      if (!lpRes.ok) {
        return err(
          partitionError(
            PartitionErrorReason.DATABASE_ERROR,
            `table ${tg.decl.name}: ${formatDbError(lpRes.error)}`,
          ),
        );
      }
      lastPass = lpRes.value;
    }

    const partitions: PartitionStatus[] = [];
    let totalBytes = 0;
    let rowsKnown = 0;
    let partitionsWithoutEstimate = 0;

    for (const c of stats) {
      const start = starts.get(c.name);
      if (start === undefined || c.schema !== tg.schema) {
        continue;
      }
      const to = intervalNext(tg.decl.interval, start);
      let position: Position;
      if (to > now && start <= now) {
        position = Position.CURRENT;
      } else if (start > now) {
        position = Position.FUTURE;
      } else {
        position = Position.PAST;
      }

      let rows: number | null;
      if (c.tuples >= 0) {
        rows = Math.trunc(c.tuples);
        rowsKnown += rows;
      } else {
        rows = null;
        partitionsWithoutEstimate++;
      }

      totalBytes += c.bytes;
      partitions.push({
        name: c.name,
        from: start,
        to,
        position,
        bytes: c.bytes,
        rows,
        removalDue: removalDue(tg.decl, start),
        archived: archivedMap.get(c.name) ?? null,
      });
    }

    partitions.sort((a, b) => a.from - b.from);
    const detached = detachedRes.value.map((n) => `${tg.schema}.${n}`).sort();
    const strayNames = strays.map((s) => `${s.schema}.${s.name}`).sort();

    const rowsTotal =
      partitions.length === 0 || partitionsWithoutEstimate < partitions.length ? rowsKnown : null;

    return ok({
      name: tg.qualified,
      database: tg.decl.database ?? "",
      key: tg.decl.by,
      interval: tg.decl.interval,
      ahead: tg.decl.ahead,
      retention: retentionStatusOf(tg),
      healthy: nextPartitionProblem(tg, kids, now) === null,
      lastPass,
      partitions,
      detached,
      strays: strayNames,
      bytes: totalBytes,
      rows: rowsTotal,
      partitionsWithoutEstimate,
    });
  }

  async #readManifestSummary(tg: Target): Promise<Result<Map<string, ArchivedPartition>, DbError>> {
    const res = await tg.db.query(
      `SELECT
  partition_name,
  count(*)::int AS objects,
  sum(row_count)::bigint AS total_rows,
  sum(byte_count)::bigint AS total_bytes,
  max(archived_at) AS archived_at
FROM fw_partition_archives
WHERE table_name = $1
GROUP BY partition_name`,
      [tg.qualified],
    );
    if (!res.ok) return res;
    const out = new Map<string, ArchivedPartition>();
    for (const row of res.value.rows) {
      out.set(asString(row["partition_name"]), {
        objects: asNumber(row["objects"]),
        rows: asNumber(row["total_rows"]),
        bytes: asNumber(row["total_bytes"]),
        archivedAt: parsePgTimestamptz(row["archived_at"]),
      });
    }
    return ok(out);
  }

  async #readLastPass(tg: Target, withOrigin: boolean): Promise<Result<LastPass | null, DbError>> {
    const originCols = withOrigin ? "pass_trigger, actor" : "NULL::text AS pass_trigger, NULL::text AS actor";
    const res = await tg.db.query(
      `SELECT ended_at, ensure_status, retention_status, archive_status, created, dropped, archived, ${originCols}
FROM fw_partition_passes
WHERE table_name = $1`,
      [tg.qualified],
    );
    if (!res.ok) return res;
    const row = res.value.rows[0];
    if (!row) return ok(null);

    const triggerRaw = asOptionalString(row["pass_trigger"]);
    const actorRaw = asOptionalString(row["actor"]);
    const trigger: PassTrigger | undefined =
      triggerRaw === PassTrigger.LOOP || triggerRaw === PassTrigger.MANUAL ? triggerRaw : undefined;

    return ok({
      endedAt: parsePgTimestamptz(row["ended_at"]),
      ensure: asString(row["ensure_status"]) as StepStatus,
      retention: asString(row["retention_status"]) as StepStatus,
      archive: asString(row["archive_status"]) as StepStatus,
      created: asNumber(row["created"]),
      dropped: asNumber(row["dropped"]),
      archived: asNumber(row["archived"]),
      ...(trigger !== undefined ? { trigger } : {}),
      ...(actorRaw !== undefined && actorRaw.length > 0 ? { actor: actorRaw } : {}),
    });
  }

  async #passAll(
    targets: readonly Target[],
    origin: PassOrigin,
    signal?: AbortSignal,
  ): Promise<{ readonly results: PassResult[]; readonly errors: string[] }> {
    const results: PassResult[] = [];
    const errors: string[] = [];
    for (const tg of targets) {
      const { result, error } = await this.#passTable(tg, this.#clock.now(), origin, signal);
      results.push(result);
      if (error !== undefined) {
        errors.push(`table ${tg.decl.name}: ${error}`);
      }
    }
    return { results, errors };
  }

  async #passTable(
    tg: Target,
    now: Instant,
    origin: PassOrigin,
    signal?: AbortSignal,
  ): Promise<{ readonly result: PassResult; readonly error?: string }> {
    const failed: Step[] = [];
    const errs: string[] = [];

    const ensureRes = await this.#ensureCurrent(tg, now);
    const created = ensureRes.ok ? ensureRes.value : 0;
    if (!ensureRes.ok) {
      this.#failures.labels(tg.qualified, Step.ENSURE).inc();
      this.#logger.error("partition ensure failed", {
        table: tg.qualified,
        error: ensureRes.error.message,
      });
      failed.push(Step.ENSURE);
      errs.push(`ensure: ${ensureRes.error.message}`);
    }

    const ret = await this.#retain(tg, now, signal);
    for (const step of ret.failed) {
      if (!failed.includes(step)) {
        failed.push(step);
      }
    }
    if (ret.errors.length > 0) {
      errs.push(...ret.errors);
    }

    const result: PassResult = {
      table: tg.qualified,
      created,
      dropped: ret.dropped,
      archived: ret.archived,
      failed,
      passed: failed.length === 0,
    };

    await this.#recordPass(tg, result, origin);
    return errs.length > 0 ? { result, error: errs.join("; ") } : { result };
  }

  async #recordPass(tg: Target, res: PassResult, origin: PassOrigin): Promise<void> {
    const auxRes = await queryAuxTables(tg);
    if (!auxRes.ok) {
      this.#failures.labels(tg.qualified, "record").inc();
      this.#logger.error("could not record the last partition pass", {
        table: tg.qualified,
        error: formatDbError(auxRes.error),
      });
      return;
    }
    if (!auxRes.value.passes) {
      return;
    }

    const statuses = stepStatuses(tg, res.failed);
    const endedAt = formatRfc3339(this.#clock.now());
    const actor = origin.actor.length > 0 ? origin.actor : null;

    const writeRes = auxRes.value.trigger
      ? await tg.db.execute(
          `INSERT INTO fw_partition_passes
  (table_name, ended_at, ensure_status, retention_status, archive_status, created, dropped, archived, pass_trigger, actor)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
ON CONFLICT (table_name) DO UPDATE SET
  ended_at = EXCLUDED.ended_at,
  ensure_status = EXCLUDED.ensure_status,
  retention_status = EXCLUDED.retention_status,
  archive_status = EXCLUDED.archive_status,
  created = EXCLUDED.created,
  dropped = EXCLUDED.dropped,
  archived = EXCLUDED.archived,
  pass_trigger = EXCLUDED.pass_trigger,
  actor = EXCLUDED.actor`,
          [
            tg.qualified,
            endedAt,
            statuses.ensure,
            statuses.retention,
            statuses.archive,
            res.created,
            res.dropped,
            res.archived,
            origin.trigger,
            actor,
          ],
        )
      : await tg.db.execute(
          `INSERT INTO fw_partition_passes
  (table_name, ended_at, ensure_status, retention_status, archive_status, created, dropped, archived)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (table_name) DO UPDATE SET
  ended_at = EXCLUDED.ended_at,
  ensure_status = EXCLUDED.ensure_status,
  retention_status = EXCLUDED.retention_status,
  archive_status = EXCLUDED.archive_status,
  created = EXCLUDED.created,
  dropped = EXCLUDED.dropped,
  archived = EXCLUDED.archived`,
          [
            tg.qualified,
            endedAt,
            statuses.ensure,
            statuses.retention,
            statuses.archive,
            res.created,
            res.dropped,
            res.archived,
          ],
        );

    if (!writeRes.ok) {
      this.#failures.labels(tg.qualified, "record").inc();
      this.#logger.error("could not record the last partition pass", {
        table: tg.qualified,
        error: formatDbError(writeRes.error),
      });
    }
  }

  /** @internal Runs the startup ensure pass for a target. */
  async ensureCurrentForTarget(tg: Target, now: Instant): Promise<Result<number, PartitionError>> {
    return this.#ensureCurrent(tg, now);
  }

  async #ensureCurrent(tg: Target, now: Instant): Promise<Result<number, PartitionError>> {
    const starts: Instant[] = [];
    let s = intervalStart(tg.decl.interval, now);
    for (let i = 0; i <= tg.decl.ahead; i++) {
      starts.push(s);
      s = intervalNext(tg.decl.interval, s);
    }
    const createdRes = await this.#ensureStarts(tg, starts);
    if (!createdRes.ok) {
      return createdRes;
    }
    await this.#updateAheadGauge(tg, now);
    return createdRes;
  }

  async #ensureStarts(
    tg: Target,
    starts: readonly Instant[],
  ): Promise<Result<number, PartitionError>> {
    const createdNames: string[] = [];
    const txRes = await withTransaction<number, PartitionError>(
      tg.db,
      async (tx) => {
        const timeoutRes = await tx.execute(`SET LOCAL lock_timeout = '${DDL_LOCK_TIMEOUT}'`);
        if (!timeoutRes.ok) {
          return err(
            partitionError(
              PartitionErrorReason.DATABASE_ERROR,
              `set lock_timeout: ${formatDbError(timeoutRes.error)}`,
            ),
          );
        }

        const keyVal = lockKey(tg.schema, tg.rel);
        const lockRes = await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [
          keyVal.toString(),
        ]);
        if (!lockRes.ok) {
          return err(
            partitionError(
              PartitionErrorReason.DATABASE_ERROR,
              `advisory lock: ${formatDbError(lockRes.error)}`,
            ),
          );
        }

        const kidsRes = await listChildren(tx, tg);
        if (!kidsRes.ok) {
          return err(
            partitionError(
              PartitionErrorReason.DATABASE_ERROR,
              `list partitions: ${formatDbError(kidsRes.error)}`,
            ),
          );
        }

        const have = new Set<string>();
        for (const c of kidsRes.value) {
          if (c.schema === tg.schema) {
            have.add(c.name);
          }
        }

        let created = 0;
        for (const start of starts) {
          const name = partitionName(tg.rel, start);
          if (have.has(name)) {
            continue;
          }

          const existsRes = await tx.query(
            "SELECT to_regclass($1) IS NOT NULL AS exists",
            [targetChildIdent(tg, name)],
          );
          if (!existsRes.ok) {
            return err(
              partitionError(
                PartitionErrorReason.DATABASE_ERROR,
                `check table ${name}: ${formatDbError(existsRes.error)}`,
              ),
            );
          }
          if (asBoolean(existsRes.value.rows[0]?.["exists"])) {
            return err(
              partitionError(
                PartitionErrorReason.DETACHED_LEFTOVER,
                `partitions: a detached table has the name of a partition: table ${targetChildIdent(tg, name)} exists but is not attached as a partition of ${targetIdent(tg)} (a detached leftover?); attach it, or archive and drop it, so inserts for its range have a partition`,
                { table: tg.qualified, partition: name },
              ),
            );
          }

          const next = intervalNext(tg.decl.interval, start);
          const ddl = createPartitionSql(
            tg.schema,
            tg.rel,
            name,
            keyBound(tg.decl.by, start),
            keyBound(tg.decl.by, next),
          );
          const ddlRes = await tx.execute(ddl);
          if (!ddlRes.ok) {
            return err(
              partitionError(
                PartitionErrorReason.DATABASE_ERROR,
                `create partition ${name}: ${formatDbError(ddlRes.error)}`,
              ),
            );
          }
          created++;
          createdNames.push(name);
        }

        return ok(created);
      },
      (dbErr) =>
        partitionError(PartitionErrorReason.DATABASE_ERROR, `ensure transaction: ${formatDbError(dbErr)}`),
    );

    if (txRes.ok) {
      for (const name of createdNames) {
        this.#logger.info("partition created", { table: tg.qualified, partition: name });
      }
    }
    return txRes;
  }

  async #updateAheadGauge(tg: Target, now: Instant): Promise<void> {
    const kidsRes = await listChildren(tg.db, tg);
    if (!kidsRes.ok) return;
    const { starts } = partitionOurs(tg, kidsRes.value);
    const cur = intervalStart(tg.decl.interval, now);
    let count = 0;
    for (const s of starts.values()) {
      if (s > cur) {
        count++;
      }
    }
    tg.aheadMetric?.set(count);
  }

  async #retain(
    tg: Target,
    now: Instant,
    signal?: AbortSignal,
  ): Promise<{
    readonly dropped: number;
    readonly archived: number;
    readonly failed: readonly Step[];
    readonly errors: readonly string[];
  }> {
    if (tg.decl.retention.kind === "KEEP") {
      return { dropped: 0, archived: 0, failed: [], errors: [] };
    }

    const kidsRes = await listChildren(tg.db, tg);
    if (!kidsRes.ok) {
      this.#failures.labels(tg.qualified, Step.RETENTION).inc();
      return {
        dropped: 0,
        archived: 0,
        failed: [Step.RETENTION],
        errors: [`retention: list partitions: ${formatDbError(kidsRes.error)}`],
      };
    }

    const { starts, strays } = partitionOurs(tg, kidsRes.value);
    this.#logStrays(tg, strays);

    const due: { readonly name: string; readonly start: Instant; readonly detached: boolean }[] = [];
    for (const [name, start] of starts.entries()) {
      if (isPartitionDue(tg.decl, start, now)) {
        due.push({ name, start, detached: false });
      }
    }

    if (tg.decl.retention.kind === "ARCHIVE_THEN_DROP") {
      const detachedRes = await listDetachedTables(tg);
      if (!detachedRes.ok) {
        this.#failures.labels(tg.qualified, Step.RETENTION).inc();
        return {
          dropped: 0,
          archived: 0,
          failed: [Step.RETENTION],
          errors: [`retention: list detached tables: ${formatDbError(detachedRes.error)}`],
        };
      }
      for (const name of detachedRes.value) {
        const start = parsePartitionName(tg.rel, tg.decl.interval, name);
        if (start !== null && isPartitionDue(tg.decl, start, now)) {
          due.push({ name, start, detached: true });
        }
      }
    }

    due.sort((a, b) => a.start - b.start);

    let dropped = 0;
    let archived = 0;
    const failed: Step[] = [];
    const errors: string[] = [];

    const addFailedStep = (step: Step): void => {
      if (!failed.includes(step)) {
        failed.push(step);
      }
    };

    for (const item of due) {
      if (signal?.aborted) {
        addFailedStep(Step.RETENTION);
        errors.push("retention aborted");
        break;
      }

      const res = await this.#removePartition(tg, item.name, item.detached);
      if (res.archived) {
        archived++;
      }
      if (res.error !== undefined) {
        addFailedStep(res.failedStep ?? Step.RETENTION);
        errors.push(`partition ${item.name}: ${res.error}`);
        continue;
      }
      dropped++;
    }

    return { dropped, archived, failed, errors };
  }

  #logStrays(tg: Target, strays: readonly ChildRef[]): void {
    for (const c of strays) {
      const key = `${tg.qualified}/${c.schema}.${c.name}`;
      if (this.#loggedStrays.has(key)) continue;
      this.#loggedStrays.add(key);
      this.#logger.warn("partition is not one of this framework's names for the table; left alone", {
        table: tg.qualified,
        partition: `${c.schema}.${c.name}`,
      });
    }
  }

  async #removePartition(
    tg: Target,
    name: string,
    detached: boolean,
  ): Promise<{ readonly archived: boolean; readonly failedStep?: Step; readonly error?: string }> {
    if (tg.decl.retention.kind === "ARCHIVE_THEN_DROP") {
      if (!detached) {
        const detRes = await this.#detachPartition(tg, name, false);
        if (!detRes.ok) {
          this.#failures.labels(tg.qualified, Step.RETENTION).inc();
          this.#logger.error("partition detach failed", {
            table: tg.qualified,
            partition: name,
            error: detRes.error,
          });
          return { archived: false, failedStep: Step.RETENTION, error: `detach: ${detRes.error}` };
        }
        this.#logger.info("partition detached for archiving", {
          table: tg.qualified,
          partition: name,
        });
      }

      const archRes = await this.#archivePartition(tg, name);
      if (!archRes.ok) {
        this.#failures.labels(tg.qualified, Step.ARCHIVE).inc();
        this.#logger.error("partition archive failed; left detached, not dropped", {
          table: tg.qualified,
          partition: name,
          error: archRes.error,
        });
        return { archived: false, failedStep: Step.ARCHIVE, error: `archive: ${archRes.error}` };
      }

      const dropRes = await this.#dropDetachedTable(tg, name);
      if (!dropRes.ok) {
        this.#failures.labels(tg.qualified, Step.RETENTION).inc();
        this.#logger.error("partition drop failed", {
          table: tg.qualified,
          partition: name,
          error: dropRes.error,
        });
        return { archived: true, failedStep: Step.RETENTION, error: `drop: ${dropRes.error}` };
      }

      tg.droppedMetric?.inc();
      this.#logger.info("partition dropped", { table: tg.qualified, partition: name });
      return { archived: true };
    }

    const dropRes = await this.#detachPartition(tg, name, true);
    if (!dropRes.ok) {
      this.#failures.labels(tg.qualified, Step.RETENTION).inc();
      this.#logger.error("partition drop failed", {
        table: tg.qualified,
        partition: name,
        error: dropRes.error,
      });
      return { archived: false, failedStep: Step.RETENTION, error: `drop: ${dropRes.error}` };
    }

    tg.droppedMetric?.inc();
    this.#logger.info("partition dropped", { table: tg.qualified, partition: name });
    return { archived: false };
  }

  async #detachPartition(tg: Target, name: string, drop: boolean): Promise<Result<void, string>> {
    return withTransaction<void, string>(
      tg.db,
      async (tx) => {
        const timeoutRes = await tx.execute(`SET LOCAL lock_timeout = '${DDL_LOCK_TIMEOUT}'`);
        if (!timeoutRes.ok) return err(formatDbError(timeoutRes.error));

        const childIdent = targetChildIdent(tg, name);
        const detRes = await tx.execute(
          `ALTER TABLE ${targetIdent(tg)} DETACH PARTITION ${childIdent}`,
        );
        if (!detRes.ok) return err(formatDbError(detRes.error));

        if (drop) {
          const dropRes = await tx.execute(`DROP TABLE ${childIdent}`);
          if (!dropRes.ok) return err(formatDbError(dropRes.error));
          return ok(undefined);
        }

        const mark = escapeSqlLiteral(targetDetachMark(tg));
        const commentRes = await tx.execute(`COMMENT ON TABLE ${childIdent} IS '${mark}'`);
        if (!commentRes.ok) return err(formatDbError(commentRes.error));
        return ok(undefined);
      },
      (dbErr) => formatDbError(dbErr),
    );
  }

  async #dropDetachedTable(tg: Target, name: string): Promise<Result<void, string>> {
    const res = await tg.db.execute(`DROP TABLE ${targetChildIdent(tg, name)}`);
    if (!res.ok) return err(formatDbError(res.error));
    return ok(undefined);
  }

  async #archivePartition(tg: Target, name: string): Promise<Result<number, string>> {
    const store = tg.store;
    if (!store) {
      return err("no object store configured for archive");
    }

    const parts: ArchivePart[] = [];
    let totalRows = 0;
    // Zlib holds back output of its own: a small segment needs a sync flush per line to be measured.
    const smallSegmentMode = this.#segmentBytes <= ARCHIVE_WRITE_CHARS;

    let seg = new GzipSegmentBuffer(this.#segmentBytes);
    let pending: string[] = [];
    let pendingChars = 0;
    const flushSegment = async (): Promise<Result<void, string>> => {
      const { content, rows } = await seg.finish();
      const key = archivePartKey(tg.schema, tg.rel, name, parts.length + 1);
      const part: ArchivePart = {
        key,
        rows,
        bytes: content.byteLength,
        sha256: sha256Hex(content),
      };
      const putRes = await putVerified(store, part, content);
      if (!putRes.ok) return putRes;
      parts.push(part);
      seg = new GzipSegmentBuffer(this.#segmentBytes);
      return ok(undefined);
    };

    const writePending = async (): Promise<Result<void, string>> => {
      if (pending.length === 0) return ok(undefined);
      await seg.writeLines(pending, smallSegmentMode);
      pending = [];
      pendingChars = 0;
      return seg.compressedBytes >= this.#segmentBytes ? flushSegment() : ok(undefined);
    };

    // A cursor, never the whole partition in memory
    const read = await withTransaction<void, string>(
      tg.db,
      async (tx) => {
        const roRes = await tx.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
        if (!roRes.ok) return err(formatDbError(roRes.error));
        const curRes = await tx.execute(
          `DECLARE fw_partition_archive NO SCROLL CURSOR FOR SELECT row_to_json(t)::text AS row_json FROM ${targetChildIdent(tg, name)} t`,
        );
        if (!curRes.ok) return err(formatDbError(curRes.error));
        try {
          for (;;) {
            const batch = await tx.query(`FETCH FORWARD ${ARCHIVE_FETCH_ROWS} FROM fw_partition_archive`);
            if (!batch.ok) return err(formatDbError(batch.error));
            for (const row of batch.value.rows) {
              const line = asString(row["row_json"]);
              pending.push(line);
              pendingChars += line.length;
              totalRows++;
              if (smallSegmentMode || pendingChars >= ARCHIVE_WRITE_CHARS) {
                const wr = await writePending();
                if (!wr.ok) return wr;
              }
            }
            if (batch.value.rows.length < ARCHIVE_FETCH_ROWS) break;
          }
          const wr = await writePending();
          if (!wr.ok) return wr;
          return seg.rowCount > 0 || parts.length === 0 ? await flushSegment() : ok(undefined);
        } catch (e: unknown) {
          return err(e instanceof Error ? e.message : String(e));
        }
      },
      (dbErr) => formatDbError(dbErr),
    );
    if (!read.ok) return read;

    const manifestRes = await this.#recordManifest(tg, name, parts, this.#clock.now());
    if (!manifestRes.ok) {
      return err(`record manifest: ${manifestRes.error}`);
    }

    for (const staleKey of manifestRes.value) {
      const delRes = await store.deleteObject(staleKey);
      if (!delRes.ok) {
        this.#logger.warn("could not delete a stale archive object", {
          table: tg.qualified,
          key: staleKey,
        });
      }
    }

    tg.archivedMetric?.inc();
    tg.rowsMetric?.inc(totalRows);
    this.#logger.info("partition archived", {
      table: tg.qualified,
      partition: name,
      rows: totalRows,
      objects: parts.length,
    });
    return ok(totalRows);
  }

  async #recordManifest(
    tg: Target,
    name: string,
    parts: readonly ArchivePart[],
    at: Instant,
  ): Promise<Result<readonly string[], string>> {
    const atIso = formatRfc3339(at);
    return withTransaction<readonly string[], string>(
      tg.db,
      async (tx) => {
        const oldRes = await tx.query(
          "SELECT object_key FROM fw_partition_archives WHERE table_name = $1 AND partition_name = $2",
          [tg.qualified, name],
        );
        if (!oldRes.ok) return err(formatDbError(oldRes.error));
        const oldKeys = oldRes.value.rows.map((r) => asString(r["object_key"]));

        const delRes = await tx.execute(
          "DELETE FROM fw_partition_archives WHERE table_name = $1 AND partition_name = $2",
          [tg.qualified, name],
        );
        if (!delRes.ok) return err(formatDbError(delRes.error));

        const used = new Set<string>();
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i]!;
          used.add(part.key);
          const insRes = await tx.execute(
            `INSERT INTO fw_partition_archives
  (table_name, partition_name, part, row_count, byte_count, sha256, object_key, archived_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [tg.qualified, name, i + 1, part.rows, part.bytes, part.sha256, part.key, atIso],
          );
          if (!insRes.ok) return err(formatDbError(insRes.error));
        }

        const stale = oldKeys.filter((k) => !used.has(k));
        return ok(stale);
      },
      (dbErr) => formatDbError(dbErr),
    );
  }

  #recordManual(
    msg: string,
    by: Context | undefined,
    table: string,
    outcome: string,
    extra?: Readonly<Record<string, unknown>>,
  ): void {
    const fields: Record<string, unknown> = {
      table,
      outcome,
      principal: by?.principal?.id ?? "",
      ...(by?.principal?.kind !== undefined ? { principal_kind: by.principal.kind.toUpperCase() } : {}),
      ...(by?.tier !== undefined ? { tier: by.tier } : {}),
      ...(by?.correlation !== undefined ? { correlation_id: by.correlation } : {}),
      ...extra,
    };
    this.#logger.info(msg, fields);
  }
}

/**
 * Validates every declared table (statically and against PostgreSQL catalogs), creates the initial
 * current + ahead partitions synchronously, registers `partitions:<table>` critical health checks,
 * warns about missing `fw_partition_passes` tables/columns on secondary instances, and registers
 * the `"partitions"` background loop when a `Background` scheduler is provided.
 *
 * Call after migrations have run. Collects all startup problems into one `StartupError`.
 */
export async function buildPartitions(
  opts: PartitionsOptions,
): Promise<Result<Partitions, StartupError>> {
  const clock = opts.clock ?? opts.boot?.clock ?? systemClock();
  const logger = opts.logger ?? opts.boot?.logger ?? noopLogger();
  const metrics = opts.metrics ?? opts.boot?.metrics ?? new NoopMetrics();
  const health = opts.health ?? opts.boot?.health;
  const background = opts.background ?? opts.boot?.background;
  const everyMs = opts.everyMs ?? DEFAULT_EVERY_MS;
  const segmentBytes = opts.archiveSegmentBytes ?? DEFAULT_ARCHIVE_SEGMENT_BYTES;

  const problems: StartupProblem[] = [];
  const addProblem = (key: string, message: string): void => {
    problems.push({ module: PARTITIONS_MODULE_ID, key, message });
  };
  const tableProblem = (tableName: string, message: string): void => {
    addProblem(`table ${tableName}`, message);
  };

  if (!Number.isInteger(segmentBytes) || segmentBytes < 1) {
    addProblem("ArchiveSegmentBytes", "must be at least 1");
  }
  if (!Number.isFinite(everyMs) || everyMs < 10 || everyMs > 24 * 60 * 60 * 1000) {
    addProblem("everyMs", "must be between 10ms and 24h");
  }

  const aheadFamily = metrics.gauge(
    "fw_partitions_ahead",
    "Partitions that exist after the current interval, per table.",
    "table",
  );
  const failuresFamily = metrics.counter(
    "fw_partition_failures_total",
    "Failed steps of partition passes: step is ensure, retention (drop), archive or record.",
    "table",
    "step",
  );
  const droppedFamily = metrics.counter(
    "fw_partitions_dropped_total",
    "Partitions dropped by retention.",
    "table",
  );
  const archivedFamily = metrics.counter(
    "fw_partitions_archived_total",
    "Partitions written to an object store and verified.",
    "table",
  );
  const rowsFamily = metrics.counter(
    "fw_partition_rows_archived_total",
    "Rows written to archives.",
    "table",
  );

  const candidates: Target[] = [];
  const byName = new Map<string, Target>();
  const seenDecl = new Set<string>();

  for (const t of opts.tables) {
    if (seenDecl.has(t.name)) {
      tableProblem(t.name, "declared twice");
      continue;
    }
    seenDecl.add(t.name);

    const staticMsgs = validateTableDeclaration(t);
    if (staticMsgs.length > 0) {
      for (const m of staticMsgs) {
        tableProblem(t.name, m);
      }
      continue;
    }

    let store: ArchiveObjectStore | undefined;
    if (t.retention.kind === "ARCHIVE_THEN_DROP") {
      if (!opts.objectStores) {
        tableProblem(
          t.name,
          `retention names object store ${JSON.stringify(t.retention.store)}, but objectStores was not given`,
        );
        continue;
      }
      store = opts.objectStores.get(t.retention.store);
      if (!store) {
        tableProblem(
          t.name,
          `retention: unknown object store ${JSON.stringify(t.retention.store)}`,
        );
        continue;
      }
    }

    let db: Db | undefined;
    const dbName = t.database ?? "";
    if (isDatabases(opts.databases)) {
      if (dbName === "") {
        db = opts.databases.defaultDb();
      } else {
        db = opts.databases.get(dbName);
        if (!db) {
          tableProblem(t.name, `unknown database instance ${JSON.stringify(dbName)}`);
          continue;
        }
      }
    } else {
      if (dbName !== "" && dbName !== opts.databases.name) {
        tableProblem(t.name, `unknown database instance ${JSON.stringify(dbName)}`);
        continue;
      }
      db = opts.databases;
    }

    const tg: Target = {
      decl: t,
      db,
      schema: "",
      rel: "",
      qualified: t.name,
      store,
    };
    candidates.push(tg);
    byName.set(t.name, tg);
  }

  // Validate against PostgreSQL catalogs and catch duplicate resolved tables (e.g. readings vs public.readings)
  const seenResolved = new Map<string, string>();
  const validTargets: Target[] = [];
  for (const tg of candidates) {
    const msgs = await validateTargetCatalog(tg);
    if (msgs.length > 0) {
      for (const m of msgs) {
        tableProblem(tg.decl.name, m);
      }
      continue;
    }
    const resolvedId = `${tg.db.name}/${tg.qualified}`;
    const first = seenResolved.get(resolvedId);
    if (first !== undefined) {
      tableProblem(tg.decl.name, `is the same table as ${first}: declared twice`);
      continue;
    }
    seenResolved.set(resolvedId, tg.decl.name);
    tg.aheadMetric = aheadFamily.labels(tg.qualified);
    tg.droppedMetric = droppedFamily.labels(tg.qualified);
    tg.archivedMetric = archivedFamily.labels(tg.qualified);
    tg.rowsMetric = rowsFamily.labels(tg.qualified);
    validTargets.push(tg);
  }

  if (problems.length > 0) {
    return err(startupError(problems));
  }

  const lockStore =
    opts.locks !== undefined
      ? isLocksRegistry(opts.locks)
        ? opts.locks.defaultStore()
        : opts.locks
      : undefined;

  const manager = new Partitions({
    targets: validTargets,
    byName,
    clock,
    logger,
    segmentBytes,
    failures: failuresFamily,
    lockStore,
  });

  // Synchronous startup ensure pass so the first insert never finds no partition
  const now = clock.now();
  for (const tg of validTargets) {
    const ensRes = await manager.ensureCurrentForTarget(tg, now);
    if (!ensRes.ok) {
      tableProblem(tg.decl.name, `cannot create its partitions: ${ensRes.error.message}`);
    }
  }

  if (problems.length > 0) {
    return err(startupError(problems));
  }

  // Register critical health checks partitions:<declaredName>
  if (health) {
    for (const tg of validTargets) {
      health.add(`partitions:${tg.decl.name}`, "critical", async () =>
        manager.checkHealth(tg.decl.name),
      );
    }
  }

  // Warn once per database instance if fw_partition_passes or its V0003 columns are missing
  const warnedInstances = new Set<string>();
  for (const tg of validTargets) {
    const dbName = tg.db.name;
    if (warnedInstances.has(dbName)) continue;
    const auxRes = await queryAuxTables(tg);
    if (!auxRes.ok) continue;
    if (!auxRes.value.passes) {
      warnedInstances.add(dbName);
      logger.warn(
        `table fw_partition_passes does not exist in database instance '${dbName}': the last pass of its partitioned tables is not recorded (migrations run on the default instance only; create the table by hand, as in migrations/V0002__create_partition_passes_table.sql)`,
        { database: dbName },
      );
    } else if (!auxRes.value.trigger) {
      warnedInstances.add(dbName);
      logger.warn(
        `table fw_partition_passes in database instance '${dbName}' has no pass_trigger and actor columns: the last pass of its partitioned tables is recorded without what triggered it and who (migrations run on the default instance only; add the columns by hand, as in migrations/V0003__add_partition_pass_trigger.sql)`,
        { database: dbName },
      );
    }
  }

  // Register background loop "partitions"
  if (background && validTargets.length > 0) {
    const initialDelayMs = opts.initialDelayMs ?? Math.min(everyMs, FIRST_PASS_DELAY_MS);
    const gate = lockStore
      ? lockGate(lockStore, LockKey.service(LOCK_NAME), LOCK_LEASE_MS)
      : undefined;
    background.loop(
      LOOP_NAME,
      {
        intervalMs: everyMs,
        initialDelayMs,
        ...(gate !== undefined ? { gate } : {}),
      },
      async (tick) => {
        const res = await manager.pass(tick.signal);
        if (!res.ok) return err(res.error);
      },
    );
  }

  return ok(manager);
}
