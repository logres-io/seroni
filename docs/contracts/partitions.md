# Contract: partitioned tables

Status: Go first, 2026-11-14 (guide: `guide/go/partitions.md`); Java 2026-11-15 for sections 1 to 13 (modules
`framework-partitions`, package `io.flowcatalyst.framework.partitions`, and `framework-partitions-admin`, package
`io.flowcatalyst.framework.partitions.admin`; guide: `guide/partitions.md`; see "Java" after section 12 and the end of
section 13). PostgreSQL only: MySQL is not supported, because the framework's database layer is PostgreSQL only.
Amended 2026-11-14: the `Year` interval and date keys (sections 1 to 3), the status read, the last-pass record, the
two operator actions and the operators-only admin section (sections 10 to 13); sections 10 to 13 are built in Java.
TypeScript 2026-12-17 for sections 1 to 13 (`@seroni/partitions`, `buildPartitions` and `Partitions`; the admin
section is `partitionsAdmin` in `@seroni/admin`); section 13a is not built there either.

A large append-mostly table (readings, telemetry, logs, history, audit) cannot be cleaned with `DELETE` at
volume: the WAL and vacuum cost equal what is deleted. A range partition dropped whole is O(1). Without
help every application writes its own manager. The platform's experience with one: partitioning on a
timestamp forces the primary key to `(id, ts)`, loses database-enforced uniqueness on `id`, and makes a
lookup by id scan every partition. Framework ids are `<prefix>_<TSID>` with a fixed prefix per kind and a
fixed-width, time-ordered TSID (write-path contract section 8), so a table can be range-partitioned **on its
id**: the primary key stays `id` and an id lookup prunes to one partition. This contract specifies the module
that creates partitions ahead of time, removes old ones (optionally writing them to an object store first)
and fails loudly when it cannot.

## 1. Declaration (code, not configuration)

Which tables are partitioned and how long they are kept are facts of the application, the same in every
deployment, so they are code (config-and-code contract, section 1): there is no `partitions` configuration
section and no configuration key. Each table is one value:

| Field | Meaning |
|---|---|
| `Name` | the table, optionally schema-qualified (`readings`, `telemetry.readings`); each part `[a-z_][a-z0-9_]*` |
| `Database` | a database instance name; empty = the default instance |
| `By` | `ByID(prefix)` (key column `id`; `ByIDColumn(column, prefix)` for another column), `ByColumn(column)` (a `timestamptz` column) or `ByDateColumn(column)` (a `date` column) |
| `Interval` | `Day`, `Week`, `Month` or `Year` |
| `Ahead` | future partitions kept beyond the current one: 1 to 24 |
| `Retention` | **required**: `DropAfter(d)`, `ArchiveThenDropAfter(d, storeName)` or `KeepForever()` |

Retention has no default and a missing one is a start-up error: nothing is deleted that nobody wrote down.
`d` must be at least one interval (the nominal widths: day 24 h, week 7 days, month 31 days, year 366 days). Start-up errors,
all reported together as the framework's `StartupError` naming `table <name>`: a table declared twice (also
under two spellings of one table, `readings` and `public.readings`), a name whose partition names would pass
63 bytes (`len(table) + 10 > 63`), an unknown object store (or none given while one is named), a prefix that
fails `ValidIDPrefix`, `Ahead` out of range, a missing key, interval or retention.

## 2. Intervals, names and bounds

All intervals are in **UTC**. `Day` is the calendar day; `Week` is the ISO week starting Monday 00:00 UTC;
`Month` is the calendar month; `Year` is the calendar year, 1 January 00:00 UTC to the next 1 January (for
long-retention, low-volume tables: a retention of several years is then a handful of partitions). The start of
the interval that contains an instant, and the start of the next interval, are the only two operations (a
month's next start is the first of the following month, a year's the next 1 January).

**Partition name:** `<table>_p<YYYYMMDD>` of the interval's start, the same shape for every interval so names
sort in time order (a yearly table's are `<table>_p20260101`). The partition is created in the parent's schema.
`<table>` is the unqualified name. A name parses as the table's only when its date is a real start of the
declared interval: for a yearly table only a 1 January.

**Bounds** are `FOR VALUES FROM (lower) TO (upper)`: lower inclusive, upper exclusive (PostgreSQL's RANGE),
where `upper` is the bound of the next interval's start.

- `ByColumn(col)`: the bound of an instant `t` is `t` in UTC as the `timestamptz` literal
  `YYYY-MM-DD HH:MM:SS+00` (for example `2026-11-01 00:00:00+00`).
- `ByDateColumn(col)`: the bound of an instant `t` is the UTC date of `t` as the literal `YYYY-MM-DD` (for example
  `2026-11-01`). Every interval starts at UTC midnight, so the date of an interval's start and of its end is exact.
  The declaration says it is a date column (rather than start-up reading the column's type and the bound
  following it) so that a bound stays a pure function of the key and the instant, which the vectors need; start-up
  refuses the other pairing (section 3).
- `ByID(prefix)`: the bound of an instant `t` is `prefix + "_" + EncodeTSID(uint64(t.UnixMilli()) << 22)`: the
  TSID layout is 42 bits of milliseconds, a 12-bit sequence and 10 random bits, so `ms << 22` is the smallest
  TSID that carries that millisecond. An instant before 1970 is bound as 1970-01-01 (milliseconds clamped to
  0). The encoded text is 13 characters of the Crockford alphabet, whose characters ascend in ASCII, so
  **byte order of the text is TSID order**.

An id belongs to the interval that its **own** millisecond decides. The generator may borrow the next
millisecond when more than 4096 ids are made in one (write-path section 8); such an id, made at the last
millisecond of an interval, carries the next interval's millisecond and sorts into the next partition. That
is correct, not a defect: the partition an id belongs to is a function of the id alone.

**Time-window queries** on a `ByID` table use `IDRange(prefix, from, to) (lo, hi)` (the two id bounds):
`WHERE id >= lo AND id < hi` selects the rows whose id carries a millisecond in `[from, to)` and prunes to the
overlapping partitions. A function of the id in the predicate defeats pruning. The rows' ids must carry the
declared prefix: a row with another prefix has no partition (and the insert fails).

**Advisory lock key** (section 4): the FNV-1a 64-bit hash (offset `14695981039346656037`, prime
`1099511628211`) of the UTF-8 bytes of `fw-partitions:<schema>.<table>` (the resolved schema and table
names), as a signed 64-bit integer. It is distinct from the migration runner's `AdvisoryLockKey`.

The shared vectors are `conformance/partitions/bounds.json` (80 cases: every interval, the three keys, a month and
a year rollover, an ISO week that crosses the year (2026-12-31 and 2027-01-03 are both in the week starting
2026-12-28), a leap day and a leap year, the millisecond before and at a bound, the epoch; 15 id bounds of arbitrary
instants, among them the starts of years; three lock keys).

## 3. Collation and start-up validation

Text range bounds compare under the partition key's collation. The id column of a `ByID` table **must be
declared `COLLATE "C"`** (byte order). With a locale collation the bounds would not match TSID order.

After the application's migrations ran (the application calls `Migrate` first, then `Build`), for each table
on its database instance the module checks and, for any mismatch, fails start-up with a message that names
the table, says what is wrong and the DDL it expects:

1. the table exists;
2. it is `PARTITION BY RANGE` on exactly one plain column, the declared one (read from
   `pg_partitioned_table`; `LIST`, `HASH`, an expression or another column is a mismatch);
3. `ByID`: the key column is `text` or `varchar`, and both the partition key's collation and **the column's own
   collation** are `C` (or `POSIX`);
   `ByColumn`: the column is `timestamptz` (PostgreSQL itself already requires every unique constraint and
   the primary key to include the partition key); `ByDateColumn`: the column is `date`. A `timestamp` without
   time zone is refused for both, and so is the other pairing (`ByColumn` on a `date`, `ByDateColumn` on a
   `timestamptz`), the message naming the declaration to use;
4. the table has **no DEFAULT partition** (a default partition holding rows blocks creating the later
   partitions that would overlap them; the module fails loudly instead of collecting strays);
5. when the retention archives: `fw_partition_archives` exists on that database instance (the framework's own
   migration, section 7, runs on the default instance only).

Then one **ensure pass** runs synchronously inside `Build`, before the application's started actions, so the
first insert never finds no partition.

The column's own collation matters, not only the key's: with `id text` in the default collation and
`PARTITION BY RANGE (id COLLATE "C")`, PostgreSQL routes rows by the key collation but does **not** prune
`WHERE id = $1` (the comparison runs in the column's collation; the plan scans every partition; tested with
`EXPLAIN`), and it refuses a primary key on such a table. So the column itself must be declared
`id text COLLATE "C"`, and start-up says so with the column DDL.

## 4. Ensure pass (create ahead)

For the interval containing `now` and the next `Ahead` intervals, create the missing partitions:

```sql
CREATE TABLE IF NOT EXISTS <schema>.<name> PARTITION OF <parent> FOR VALUES FROM ('<lower>') TO ('<upper>')
```

in one transaction that first runs `SET LOCAL lock_timeout = '10s'` and takes
`pg_advisory_xact_lock(<LockKey>)` (section 2), then lists the attached partitions and creates only the
missing ones. Replicas start together, and concurrent `CREATE ... IF NOT EXISTS` can still fail on the
catalog; the advisory lock serialises them per table. `CREATE TABLE ... PARTITION OF` takes a strong lock on
the parent; creating ahead keeps it off the insert path, and `lock_timeout` makes a pass fail (and retry)
rather than queue every insert behind a long query. A **DEFAULT partition is never created.** `CREATE TABLE IF NOT EXISTS ... PARTITION OF` silently does nothing
when a table of that name exists, attached or not; so the ensure checks first, and a table of a partition's
name that exists but is **not attached** (a detached leftover in a current or future range) fails the pass
loudly, naming the table, counted as `ensure` failure; at start-up it is a start-up error.

`Ensure(table, from, to)` creates the partitions that cover an arbitrary window (imports, backfills). It is
bounded: more than 400 partitions in one call, or `from` before 1970, or `to` before `from`, is refused. Retention
removes a backfilled partition at the next pass if it is older than the retention; the result therefore says how
many partitions of the window are **already due** (`AlreadyDue`: past retention, removed by the next pass), so a
caller can warn before an import relies on them. The table is named as declared or schema-qualified. The
refusals are typed errors usable with `errors.Is` (Go: `ErrTableNotDeclared`, `ErrRangeInvalid` (`to` before
`from`, or before 1970), `ErrRangeTooLarge`, `ErrDetachedLeftover`).

## 5. Retention pass

A partition is **due** when its upper bound is not after `now - retention` (its whole range lies past the
cutoff). `KeepForever` has no retention pass. Only partitions whose names parse as this framework's names for
the table (section 2: the right table, `_p`, eight digits that are a real start of the declared interval, and
the parent's schema) are considered; anything else attached to the parent is left alone and logged once at
WARN per process.

**Skew guard.** Whatever the retention says, the pass refuses a partition whose upper bound is after
`now - one interval` (the nominal width of section 1). The current and future partitions are therefore never
removed, whatever the clock says or a mis-set retention would. The guard is defence in depth: a declared
retention is at least one interval, so it is not reached by a valid declaration unless the clock moves.

- **`DropAfter`:** in one transaction, `SET LOCAL lock_timeout`, `ALTER TABLE parent DETACH PARTITION p`, then
  `DROP TABLE p`. A failure rolls the detach back; the partition stays attached and the next pass retries.
  **`DETACH ... CONCURRENTLY` is not used:** it cannot run in a transaction and leaves a detached-pending
  state that an interrupted run must finish, which is state to recover across passes and replicas. The plain
  form takes a stronger lock on the parent for an instant; `lock_timeout` bounds the wait.
- **`ArchiveThenDropAfter(d, store)`: detach first, so the archive is exactly what is dropped.** A row count
  after the archive cannot see an UPDATE, or a delete balanced by an insert, made between the snapshot and the
  drop; detaching first removes the window instead of checking for it.
  1. **Detach** the due partition in a short transaction (`lock_timeout` as above). From then on no write
     reaches it through the parent: an insert into its range fails (no partition), an update or delete through
     the parent finds no row. Past retention that is correct, and loud.
  2. **Archive from the detached table:** stream the rows in a read-only transaction, `SELECT
     row_to_json(t)::text FROM <partition> t`, one JSON object per line (NDJSON), gzip-compressed, never the
     partition in memory.
  3. **An object store takes whole values only** (object-stores contract section 1: put and get of byte
     arrays, at most `maxBytes`), so the archive is cut into objects of about 16 MiB compressed (settable,
     `ArchiveSegmentBytes`): each is a complete gzip stream. Object 1 has the key
     `partitions/<schema>.<table>/<partition name>.ndjson.gz`; object `k > 1`
     `partitions/<schema>.<table>/<partition name>.part<k>.ndjson.gz`. A partition without rows is one empty
     object. Content type `application/gzip`.
  4. Every object is **verified** right after its put: read back, same size, same SHA-256.
  5. A **manifest** row per object is recorded in `fw_partition_archives` (section 7), replacing the rows of
     an earlier archive of the same partition (keys of an earlier, longer archive are then deleted).
  6. **`DROP TABLE`** the detached table.

  Any failure after the detach **leaves the table detached** (it is never re-attached: the data is intact and
  the state is visible), is logged at ERROR, counted (section 6), and retried by the next pass. The retry is
  idempotent: re-archiving overwrites the same keys and replaces the manifest rows. A partition whose archive
  keeps failing is never dropped.
  **Recovery:** every retention pass of an archiving table also looks, in the parent's schema, for plain
  tables (not partitions, not partitioned) whose names parse as this table's partition names and whose range is
  due, **and that carry the detach mark**, and archives and drops them as above. That finishes a pass that died
  between the detach and the drop. The mark is the table comment `fw-partitions: detached from <schema>.<table>
  for archiving`, set in the detach's own transaction, so a table of a partition's name that this module did not
  detach (a manual copy, a restore) is never archived or dropped. A detached table that is not due, whose name is
  not ours, or that has no mark, is left alone.

## 6. The loop, health and metrics

**One background loop** named `partitions` (background-and-metrics contract section 1) serves all tables on
all database instances: one lock, one health check, tables run one after another and a table's failure does
not stop the others (the pass returns the joined errors, so the loop counts a failed run and its own health
check follows). The default wait is **1 hour**; it is a code default changed with the `Every` option (not
configuration, config-and-code contract). The first run is one minute after start (`Build` already ran the
ensure pass; the first loop pass is for retention). With `WithLocks`, the loop is gated by the service lock
`fw-partitions` (lease 5 minutes, refreshed while a pass runs), so one replica runs each pass; without it every
replica runs, which is safe (creation is serialised by the advisory lock, a drop is one transaction) but
wasteful. Each pass runs, per table, the ensure pass then the retention pass.

**Health:** the check `partitions:<table>` is **critical** and is down when the partition for the **next**
interval does not exist (inserts start failing at the boundary), read from the catalog on every check, not
from memory. Its reason names no more than the interval's date.

**Metrics** (names follow the background-and-metrics rules; `table` is the schema-qualified name):

| Name | Type | Labels | |
|---|---|---|---|
| `fw_partitions_ahead` | gauge | `table` | partitions that exist after the current interval, set at each pass |
| `fw_partition_failures_total` | counter | `table`, `step` | `step` is `ensure`, `retention` (a failed drop or listing), `archive`, or `record` (the last-pass record could not be written, section 11) |
| `fw_partitions_dropped_total` | counter | `table` | |
| `fw_partitions_archived_total` | counter | `table` | partitions archived and verified (a retried archive counts again) |
| `fw_partition_rows_archived_total` | counter | `table` | |

Each create, drop and archive is logged at INFO with `table` and `partition`.

## 7. The manifest table

The framework's own migration set (module id `partitions`, `Declare` contributes it like the locks database
driver contributes `fw_lock`) creates:

```sql
CREATE TABLE fw_partition_archives (
    table_name     text        NOT NULL,   -- schema.table
    partition_name text        NOT NULL,
    part           int         NOT NULL,   -- 1-based object number
    row_count      bigint      NOT NULL,   -- rows in this object
    byte_count     bigint      NOT NULL,   -- size of this object
    sha256         text        NOT NULL,   -- hex digest of this object
    object_key     text        NOT NULL,
    archived_at    timestamptz NOT NULL,
    PRIMARY KEY (table_name, partition_name, part)
);
```

A plain small table, no foreign key. It is created for every application that declares the module, whether
or not any table archives (the cost is one empty table; declaring the module is the application's decision to
use partitions). It lives on the default instance (where migrations run); a table on another instance that
archives needs the table created there by hand, and start-up says so.

## 8. Not in this contract

Deliberately **not provided**, in the module and in the admin section (section 13): dropping or detaching a
partition by hand, changing a table's retention (it is a fact of the code, written down), and restoring an
archive. Also not here: converting an existing large table to a partitioned one is **planned, not built**: a new
partitioned parent, the old table attached as one partition with a pre-validated `CHECK` constraint (the approach in
`docs/large-table-schema-changes.md` of the platform repository), so no rows are rewritten. Also not here:
`HASH` and `LIST` partitioning, sub-partitioning, a different retention per partition, reading an archive back
into a table, and MySQL.

## 8a. What is not partitioned (owner ruling 2026-12-03)

The rule "every table that only grows is partitioned" has two exceptions, and the framework's own tables
follow them:

1. **A table that is correct only because of a unique key with no time in it**: deduplication and
   idempotency records. PostgreSQL requires the partition column in every unique constraint, so on a table
   partitioned by time the key becomes `(key, time)` and the same key can be written twice, once in each
   partition; the guarantee the table exists for is gone. Partitioning by the key's own id does not help
   either when the id is made long before the row is written (a durable timer's job id is made when the
   timer is set and its record is written at delivery, possibly in a partition already dropped). Such a
   table stays plain, keeps its unique key, and is pruned by a batched `DELETE` on an indexed timestamp.
   The framework's are `fw_dispatch_once` (the receivers' `Once`, kept `flowcatalyst.receivers.once-retention`)
   and `fw_idempotency_keys` (kept the idempotency middleware's retention, 24 hours by default).
2. **A queue whose rows are deleted when they are delivered.** It holds what is waiting, not a history,
   and does not grow. The framework's are `outbox_messages` (read and emptied by the platform's outbox
   processor; its shape is the platform's, and the SDK's migration may create the same table) and
   `fw_push_outbox` (emptied by the push relay).

An application's table of either kind follows the same rule. Where a partitioned table also needs a unique
business key, the key lives in a small unpartitioned table written in the same transaction.

## 9. Tests (sections 1 to 8)

Unit: the conformance vectors; every generated TSID sorts into `[lower, upper)` of the interval its own
millisecond belongs to, and into no other, including the borrowed-millisecond edge; `IDRange`; name parsing;
declaration errors; due-ness including the skew guard. Integration on PostgreSQL (`fwtest`): both key types;
the start-up ensure; `EXPLAIN` of an id lookup and of an `IDRange` window touches only the matching partitions;
the loop with a fake clock creating and dropping as it advances; the archive (NDJSON compared row for row, the
manifest, several objects); an archive failure and a corrupt put leave the table detached, drop nothing and are
retried; a write between archive and drop cannot reach the detached table, so the archive holds the final data;
recovery of a detached table; ensure refusing a detached table of a partition's name; key versus column
collation (no pruning, start-up refusal); two replicas sharing a lock store, the one that does not hold the
lock skipping and doing no DDL; concurrent ensure on one table from two replicas; every start-up validation
failure; the health check going down when the next partition is dropped by hand.

## 10. The status read

Go API, no HTTP; one value per declared table, read from the catalog and the module's own tables with a **fixed
number of queries per table** (at most five: the module's two tables' existence, the attached children with
their sizes and estimates in one query, the manifest summary, the detached tables, the last pass), whatever the
number of partitions. It never counts rows.

```go
func (p *Partitions) Status(ctx context.Context) ([]TableStatus, error)                       // declaration order
func (p *Partitions) TableStatus(ctx context.Context, table string) (TableStatus, bool, error)  // as declared or schema-qualified
func (p *Partitions) Archives(ctx context.Context, table, after string, limit int) ([]ArchiveRecord, error)
```

`TableStatus`: `Name` (schema-qualified), `Database` ("" is the default instance), `Key` (the declared `Key`
value, not text: `Kind()` is `ID` for `ByID` and `ByIDColumn` and `COLUMN` for `ByColumn` and `ByDateColumn`, `""`
for the zero `Key`; `Column()`; `Prefix()` for an ID key; `ColumnType()` is `TIMESTAMPTZ` for `ByColumn` and `DATE`
for `ByDateColumn`, `""` for an ID key; `String()` is still the text `ByID("rdg") on id`, which problems and logs
use), `Interval` (`DAY`, `WEEK`, `MONTH`,
`YEAR`), `Ahead`, `Retention` (`Kind` `DROP`, `ARCHIVE_THEN_DROP` or `KEEP`; `After` and `Store` as declared, none
for `KEEP`), `Healthy`, `LastPass` (section 11; absent when none is recorded), `Partitions` (oldest first),
`Detached`, `Strays`, `Bytes` (the sum of the partitions), `Rows` and `PartitionsWithoutEstimate`.

- `Rows` is a `*int64`: the sum of the known estimates of the listed partitions (the module's own, the ones in
  `Partitions`). It is **nil** when the table has partitions and none has an estimate (the total is not known: a
  table nobody analysed is not an empty table), and a non-nil 0 for a table with no partitions.
  `PartitionsWithoutEstimate` counts the listed partitions that have no estimate, so a reader can tell a partial
  sum (some partitions not analysed) from a complete one.

- `Healthy` is the decision of the health check `partitions:<table>` (section 6): the partition of the next
  interval is attached. One function decides both.
- `PartitionStatus`: `Name`, `From` (inclusive) and `To` (exclusive) in UTC, `Position` (`PAST`: ended; `CURRENT`:
  contains now; `FUTURE`: starts after now, against the module's clock), `Bytes` (`pg_total_relation_size`: the
  partition with its indexes and TOAST), `Rows` (the planner's estimate `pg_class.reltuples`; **absent** while it
  is negative, which is a partition never analysed or vacuumed), `RemovalDue`, `Archived`.
  A partition dropped or detached while the status is read (its size reads as NULL) is left out; the read
  does not fail.
- `RemovalDue` is the first instant at which the retention pass removes the partition, the skew guard of
  section 5 included: its upper bound plus the longer of the retention and one interval. It is the same rule as
  the pass's (a partition is due at the instant and not one nanosecond before). Absent for `KeepForever`.
- `Archived` (from the manifest, section 7): objects, rows, bytes and the time of the latest archive; absent when
  the manifest has none. A partition is normally gone once it is archived, so it is set on a partition that was
  created again (a backfill) after being removed.
- `Detached` lists (schema-qualified) the plain tables of the parent's schema that carry the module's **detach mark**
  (section 5) and are not attached: a pass that died between the detach and the drop, finished by the next pass.
  `Strays` lists the attached partitions that are not this framework's names for the table, which the module
  leaves alone.
- `ArchiveRecord` (`Archives`, newest first, one per archived partition): `Table`, `Partition`, `From` and `To`
  (parsed from the name), `Objects`, `Rows`, `Bytes`, `ArchivedAt`, and `Key`, the key of the first object in the
  store (`partitions/<schema>.<table>/<partition>.ndjson.gz`; the others sit beside it). **The object key is on the
  wire** (owner ruling): it is not a credential, and an operator who restores an archive by hand needs it.
  Paging is by key: `after` is the `Partition` of the last record of the previous page, `limit` is 1 to 200.

## 11. The last pass, shared across replicas

The loop runs on one replica (section 6), so what it did must be readable on every replica. At the end of each
table's pass, by the loop and by a manual pass alike, the module upserts one row into the table's own database
(next to the manifest):

```sql
CREATE TABLE fw_partition_passes (
    table_name       text        NOT NULL PRIMARY KEY,   -- schema.table
    ended_at         timestamptz NOT NULL,
    ensure_status    text        NOT NULL,               -- OK | FAILED | SKIPPED
    retention_status text        NOT NULL,
    archive_status   text        NOT NULL,
    created          int         NOT NULL,               -- partitions of that pass
    dropped          int         NOT NULL,
    archived         int         NOT NULL,
    pass_trigger     text,                               -- LOOP | MANUAL; NULL: recorded before the column existed
    actor            text                                -- the principal id of a manual pass; NULL for the loop's
);
```

`LastPass` carries the same: `EndedAt`, the three step statuses, the three counts, `Trigger` (`LOOP` for the
loop's pass, `MANUAL` for `RunPass`; `""` when it was not recorded) and `Actor` (the principal id of the `fw.Context`
that `RunPass` was given, as text; `""` for the loop's pass, for a manual pass whose context has no principal, and
when it was not recorded). A manual pass the module refuses (section 12) records nothing. The row is overwritten by
the next pass of the table, so it shows what ran the latest pass and who; it is not a history and not an audit
trail (the log line of section 12 is the record of an operator's action).

`SKIPPED` is a step that does not apply: retention for `KeepForever`, archive unless the retention archives. No
failure message is stored: the log has it (the table is read by every operator). The migration is the module's
`V0002__create_partition_passes_table.sql`, and `V0003__add_partition_pass_trigger.sql` adds the two columns `pass_trigger`
and `actor`. Both run on the default instance only: a table on another instance needs the table by hand, and
start-up says so at WARN, once per instance that has a declared table. Without the table nothing is recorded and
the status shows no last pass. A table made by hand in the shape of V0002 (without the two columns) keeps working:
the pass is recorded without them, the status reads it with `Trigger` and `Actor` empty, and start-up says at WARN,
once per such instance, that the columns are missing and that V0003 adds them. The module finds out in the same
query that checks that the tables exist, so the status read makes the same number of queries. If the upsert fails, it is logged at ERROR and counted
(`fw_partition_failures_total{step="record"}`); it never fails the pass.

## 12. The two operator actions

Both are for an operator who acts on a declared table; both take the acting principal's `fw.Context`, which the
record names.

- **`RunPass(ctx, by, table)`** runs the ensure-then-retention pass now for one table (as declared or
  schema-qualified), or for every table when `table` is `""`, and returns one `PassResult` per table: `Table`,
  `Created`, `Dropped`, `Archived` and `Failed`, the steps (`ensure`, `retention`, `archive`) that failed. The
  loop's pass produces the same results. The pass is recorded (section 11) as `MANUAL`, with the principal's id
  as the actor when `by` has a principal. When the pass ran the error is nil and a failed step is in `Failed`; the
  error is for refusals.
- **`EnsureAs(ctx, by, table, from, to)`** is `Ensure` (section 4) for an operator.

**Concurrency with the loop.** A manual pass must not overlap a pass of the loop, here or on another replica. With
a lock store (`WithLocks`) it tries the loop's own service lock `fw-partitions` once, without waiting; in every case
it first tries a mutex it shares with the loop in this process. When either is held it is refused with
`ErrPassRunning` (HTTP 409): **a manual pass is refused while another pass runs, never queued**, so a page that
retries does not stack passes. The loop's pass waits for a manual pass of its own process to end (it is the shorter
wait) and is skipped by the lock, as always, when another replica holds it.

**The record.** The framework has no audit store for an operator's action that is not an aggregate change, so the
record is a log line at INFO: `partitions: manual pass` or `partitions: manual ensure`, with `principal` (the id),
`principal_kind`, `tier`, `correlation_id`, `table` (`all` for a pass of every table), for an ensure the `from` and
`to`, and the `outcome` (`ok`, `steps failed: <tables>`, `refused: <why>` or `failed: <why>`) with the counts.
(admin contract section 12.3, item 5: admin actions are not audited by the framework.)

The typed refusals, usable with `errors.Is`: `ErrTableNotDeclared`, `ErrRangeTooLarge` (more than 400
partitions), `ErrRangeInvalid` (`to` before `from`, or before 1970), `ErrDetachedLeftover`, `ErrPassRunning`.

### Java

The Java module is `framework-partitions` (package `io.flowcatalyst.framework.partitions`), optional like the other
modules. Its names for the concepts above:

| Contract | Java |
|---|---|
| `Declare`, `Build`, `WithTable`, `WithObjectStores`, `WithLocks`, `Every`, `ArchiveSegmentBytes` | `PartitionsModule.builder()` with `table(Table)`, `locks()` (the default lock store), `every(Duration)`, `archiveSegmentBytes(int)`; the object stores come from `ObjectStoresModule`, the databases from `DatabaseModule`. Start-up runs when the `Partitions` service is built (after every module's migrations), so a `StartupException` lists every problem as `module 'partitions': key 'table <name>': ...` |
| `Table`, `ByID`, `ByIDColumn`, `ByColumn`, `ByDateColumn`, `Day`..`Year` | `Table.named(..).by(..).interval(..).ahead(..).retention(..)`, `Key.byId`, `byIdColumn`, `byColumn`, `byDateColumn`, `Interval.DAY`..`YEAR`; the missing parts of a `Table` are start-up problems, not constructor failures |
| `DropAfter`, `ArchiveThenDropAfter`, `KeepForever` | `Retention.dropAfter`, `archiveThenDropAfter`, `keepForever` |
| `PartitionName`, `LockKey`, `Key.Bound`, `IDRange` | `PartitionNames.name`, `PartitionNames.lockKey`, `Key.bound`, `Key.idRange` |
| `Partitions` | `Partitions` (the service): `ensure`, `ensureAs`, `pass`, `runPass`, `status`, `tableStatus`, `archives` |
| the typed refusals (`ErrTableNotDeclared`, ...) | `PartitionRefusedException` with `reason()` `TABLE_NOT_DECLARED`, `RANGE_TOO_LARGE`, `RANGE_INVALID`, `DETACHED_LEFTOVER`, `PASS_RUNNING` (HTTP 404, 400, 400, 409, 409 in section 13) |
| `TableStatus.Rows` (`*int64`), `LastPass.Trigger`, `Actor` | `OptionalLong rows()`, `Optional<PassTrigger> trigger()`, `Optional<String> actor()` |

The health check is named `partitions:<table>` with the table **as declared**, as in Go. Where Java differs from the
text of the contract: the log line of an operator action (section 12) is `message key=value ...` text; it carries
`principal`, `principal_kind`, `tier` (when the `Context` has one, which the auth module sets from the token's `tier`
claim), `correlation_id`, the table, the range and the outcome.
The pass failing (`Partitions.pass()`, the loop's work) throws a `PartitionsException` listing the failed tables,
which is how the loop counts a failed run.

## 13. The admin section (operators only)

Package `partitions/partitionsadmin` (Go) and module `framework-partitions-admin` (Java, package
`io.flowcatalyst.framework.partitions.admin`) add the section `partitions` to the application
admin ([admin contract](admin.md), section 3a): id `partitions`, title "Partitions", path `/admin/partitions`,
permission `{app}:admin:partitions:view`. It is **headless**: typed operations, permissions and a navigation
entry; the application draws its own page (a server-rendered one gates on the same permission,
`partitionsadmin.View(app)` and `Manage(app)`). It lives in a subpackage so that `admin` does not import
`partitions`. Declare it at declaration time (`partitionsadmin.Declare(adm)`) and bind it in build after
`partitions.Build` (`pa.Build(ps)`), like the platform sections.

| Operation | Id | Permission | Answers |
|---|---|---|---|
| `GET /api/admin/partitions` | `listAdminPartitions` | view | `tables`: each table's declaration, `healthy`, `lastPass`, `partitionCount`, `bytes`, `rows`, `partitionsWithoutEstimate`, `oldestFrom`, `nextRemovalDue` (the earliest `removalDue`), without its partitions |
| `GET /api/admin/partitions/{table}` | `getAdminPartitionTable` | view | the table with every partition, `detached` and `strays`; `404 PARTITION_TABLE_NOT_FOUND` |
| `GET /api/admin/partitions/{table}/archives` | `listAdminPartitionArchives` | view | `Page<AdminPartitionArchive>` (`items`, `nextCursor`; `limit` 50, 1 to 200; `after`, the `partition` of the last item), newest first; `404 PARTITION_TABLE_NOT_FOUND` |
| `POST /api/admin/partitions/passes` | `runAdminPartitionPass` | manage | body `{"table": "..."}` or `{}`; `{"results": [PassResult]}`; `404 PARTITION_TABLE_NOT_FOUND`, `409 PARTITION_PASS_RUNNING` |
| `POST /api/admin/partitions/{table}/ensure` | `ensureAdminPartitions` | manage | body `{"from", "to"}` (RFC 3339); `{"created", "alreadyDue"}`; `404 PARTITION_TABLE_NOT_FOUND`, `400 PARTITION_RANGE_INVALID`, `400 PARTITION_RANGE_TOO_LARGE`, `409 PARTITION_DETACHED_LEFTOVER` |

Wire notes. `key` is an object, `AdminPartitionKey`: `kind` (`ID` or `COLUMN`), `column`, `prefix` (only for an
ID key) and `type` (`TIMESTAMPTZ` or `DATE`; only for a COLUMN key); the text form of the key is not on the wire.
`lastPass` has `trigger` (`LOOP` or `MANUAL`) and `actor` (the principal id of a manual pass), each omitted when it
was not recorded. `rows` (in the list and in the table) is the sum of the known partition estimates and is omitted
when the table has partitions and none has an estimate; `partitionsWithoutEstimate` (an integer) is always present.

`{table}` is the table as declared or schema-qualified (`readings`, `public.readings`; a dot in a path segment needs
no encoding). The answers use the framework's wire formats: instants RFC 3339 UTC, durations ISO-8601
(`PT2160H`, the `after` of a retention), an absent optional field omitted. The pass answer is an object with
`results` because a response is a struct, never a bare array (openapi contract). A missing or malformed
body field is `400 VALIDATION`.

**Operators only.** A partition holds the rows of every client, so besides its permission every operation requires a
platform operator: the principal's tier is `ANCHOR` (admin contract section 3a). A `PARTNER`, a `CLIENT` and a
principal with no tier are refused with `403 FORBIDDEN` ("this is for platform operators only"), and the navigation
does not list the section for them. The application must never give `{app}:admin:partitions:*` to a role that
client administrators may assign (a client-managed role): the FlowCatalyst module refuses that at start-up
(admin contract section 3a, rule 4).

The vector is `conformance/admin/partitions.json` (the gate for every tier and permission, the durations, the
projection of a status to the wire, the refusals). The projection cases cover each key kind, a last pass
by the loop, by a manual pass with its actor and with neither recorded, `rows` absent with a non-zero
`partitionsWithoutEstimate`, `rows` present with a partial estimate, and a table with no partitions.

**Java:** the section is the module `framework-partitions-admin`, a module of its own because `framework-admin` must not
depend on `framework-partitions` (Go's subpackage reason) and `framework-partitions` needs neither HTTP nor the admin
registry (the Java split of `framework-locks-database` and `framework-auth-database`). An application lists
`PartitionsAdminModule.of(application)` after `AdminModule` and `PartitionsModule`; the module registers the section
in `register` and binds the five operations in `boot`, calling `Partitions.status()`, `tableStatus`, `archives`,
`runPass` and `ensureAs` and mapping `PartitionRefusedException.reason()` to the statuses above, with Go's messages.
`PartitionsAdminModule.view(app)` and `manage(app)` are the permissions; `section(app)` is the declared section
without handlers. The wire types are `PartitionsAdminApi.AdminPartition...` (the names of Go's document), the wire
step names are lower case (`ensure`, `retention`, `archive`), an absent optional field is omitted. The `limit` of the
archives is 1 to 200 and the partitions module serves at most 200 records, so the handler asks for one more and, at
`limit=200`, asks again for one after the last record to know whether `nextCursor` is due.

## 13a. The stock pages (written 2026-11-17, not built)

Owner ruling 2026-11-17: the section also gets pages in the framework's own kit, so that a host that draws
with it (the FlowCatalyst platform's pages) can show partitions as the applications do. The section of
section 13 stays as it is; this adds to it.

- Go package `fwui/partitionspage` in the `go/ui/fwui` module, drawn with `go/ui/kit`. Java (JTE) follows.
- It is mounted on a host, the adapter an application writes over its own page site (`Get`, `Post`, `Page`,
  `Stream`): `partitionspage.Mount(host, Config{Application, Base, Service, Clock})`. `Service` is the five
  calls of sections 10 and 12 (`Status`, `TableStatus`, `Archives`, `RunPass`, `EnsureAs`), which
  `*partitions.Partitions` satisfies. This is the shape of `acme/mono-repo`'s
  `libs/go/adminpages/partitionpages`, which its three applications mount; those pages are in that
  organisation's kit and stay there, so the pages exist once per kit (accepted by the same ruling).
- The gate moves into `partitionsadmin`: `MayView(cx, app)` and `MayManage(cx, app)`, the permission and the
  operator tier together, checked in the package as well as by the application's route.
- Routes under `Base`: the list, one table (its partitions and its archives, paged), a pass for every table
  or for one, and creating the partitions of a range; the two actions are form routes under the sessions
  CSRF check, shown only with `manage`. A pass while another runs is refused with a message, never queued.
- What they show is what sections 10 and 11 give: per table the declaration, health, the last pass with its
  trigger and actor, sizes and estimated rows (unknown shown as unknown, never as zero), the next removal,
  detached tables and strays; per partition its bounds, position, size, estimate and removal time.
- The platform keeps its partitions with its own manager, not this module; its pages show nothing until it
  moves onto the module or adapts its manager to `Service`. That is decided there.
- Tests: the gate in the package, each state rendered, the two actions with their refusals, the CSRF check,
  the kit's XSS sweep and axe, the pages on a fake `Service`.

## 14. Tests of sections 10 to 13

Java runs every item below that belongs to sections 10 to 12 (`PartitionsStatusTest`, `PassRecordTest`) and to section 13 (`PartitionsAdminOperationsTest`, `PartitionsAdminOperatorsTest`, `PartitionsAdminProjectionTest` in `framework-partitions-admin`, and the start-up refusal against the real section in `OperatorsOnlyGuardTest`).

Status on PostgreSQL for `ByID`, `ByColumn` and `ByDateColumn` tables: sizes present, estimates absent before
`ANALYZE` and present after, a detached (marked) table listed and an unmarked one not, a stray listed, an archived
partition with `Archived` filled (a partition created again after its archive), `RemovalDue` for each retention
kind (and `due` true at it, false one nanosecond before), `Position` against a fake clock, a table on a second
database instance (its own last-pass row, and the start-up warning when that instance lacks the table); the
archives paged newest first; the last pass written by the loop and read by a second `Partitions` instance; a manual
pass refused while the loop's pass holds the lock (in process, and another replica's lock), and accepted after;
`Ensure`'s `AlreadyDue` and each typed refusal; the number of queries of `Status` (counted on the wire by a proxy)
independent of the number of partitions; a failed record never failing the pass. The pass record: a loop pass
recorded `LOOP` with no actor and a manual pass `MANUAL` with the principal's id (a manual pass with a context
that has no principal: `MANUAL`, no actor), each read through a second `Partitions` instance; a row with NULL in
the two columns (recorded before V0003) read with `Trigger` and `Actor` empty; a table made in the shape of V0002
that still records and reads, with the start-up warning once. The rows total: nil with the count of partitions
without an estimate before any `ANALYZE`, the sum of the analysed partitions and the count of the rest after
analysing some, a non-nil 0 for a table with no partitions. The key: `Kind`, `ColumnType`, `Column` and `Prefix`
of each key constructor, and the status of a table of each kind. The section: the five operations
under every tier (`ANCHOR` with the permission 200; `CLIENT`, `PARTNER`, no tier and a lower-case `anchor` 403 with
every permission and with the wildcard; `ANCHOR` without the permission 403; not signed in 401), the section absent
from the navigation of everyone but an operator, the OpenAPI document (`x-fw-operators-only`), and the vector.
