---
name: flowcatalyst-schema
description: Use when changing the database of an application built on the FlowCatalyst framework (Go `database`, `sqlfw` and `partitions`; Java `seroni-data` `Databases`, `Partitions`, `SqlFilter`, `SqlBuilder`, `seroni-sql` `@SqlQueries` and `seroni-sql-maven-plugin`; Rust `seroni-db`, `seroni-partitions` and `cargo-seroni`; TypeScript `@seroni/db` and `@seroni/partitions`). Covers a migration, a new table, column or index, a query written as checked SQL, a list query with optional filters, a table that only grows, and the choice between a column and JSONB.
---

# Changing the database

PostgreSQL is the only database. The schema changes only through **migrations**: plain SQL files
that every replica applies at start-up. A query with a fixed shape is **checked SQL**: you write the
SQL, a generator or compiler checks it against the migrated schema and writes typed code or offline
metadata, and that output is committed. There is no ORM, and you do not add one: the SQL you read is
the SQL that runs. A typed builder (go-jet in Go, Kysely in TypeScript) is only for a statement whose shape
changes with the input: a read query with optional filters, or an insert of a variable number of
rows. An aggregate's update, delete or single-row insert is never written with it.

Migrations and connections: <https://docs.logres.io/framework/core/database-and-redis/>.
Checked SQL and dynamic queries: <https://docs.logres.io/framework/core/checked-sql/>.
Partitioned tables: <https://docs.logres.io/framework/core/partitions/>.

## Before you start

1. Find the application's migration directory and its query files and copy their shape. The orders
   example in the framework's repository has both (Go `go/examples/orders-demo`, Java
   `java/examples/orders-demo`, Rust `rust/examples/orders-demo`, TypeScript `ts/examples/orders-demo`).
2. Find the highest version in your module's migration set. The new file is the next one.
3. Choose from the table below. A write to business data is the skill `flowcatalyst-use-case`.

## Which one

| The change | Do |
|---|---|
| A table, a column, an index, a constraint | a new migration file |
| A query whose text is the same every time | checked SQL: add it and regenerate / prepare |
| A query whose text changes with the input (optional filters, variable `IN` list) | a hand-written dynamic query: Go `database.Filter` or go-jet; Java `SqlFilter` + `SqlBuilder` (`seroni-data`); Rust `sqlx::QueryBuilder`; TypeScript `Kysely` via `SeroniKyselyDialect` (`execKysely`, never Kysely transactions) |
| A table that only grows (readings, history, audit, decisions) | a range-partitioned table, declared to the partition manager |
| Where a field of a record goes | a column or JSONB (the last table below) |

## Migrations

A file is `V<version>__<description>.sql`, forward only, in the module's one migration set. In Go
the module contributes its embedded directory with `app.Module(id).Migrations(files)` and build
calls `database.Migrate(ctx, b, dbs)`. In Java declare calls
`MigrationSet.contribute(app.module(id), owner, location)` and `Databases.build(boot)` applies what
is pending. In Rust a `Module::declare` calls `d.migrations(MigrationSet::new(id, [MigrationFile::embedded(...)]))`
and `Databases::migrate` applies them on `fw_schema_history`. In TypeScript call `runMigrations(db, sets)`
with each module's `MigrationSet` on `fw_schema_history`.

## Checked SQL

| | Go (sqlc) | Java (`@SqlQueries` / legacy plugin) | Rust (`cargo-seroni` + sqlx) | TypeScript (`@seroni/db`) |
|---|---|---|---|---|
| Query | `.sql` file; `-- name: FindHeader :one`, `@name` params | `@SqlQueries` interface with `@Sql` / `@SqlFile` (`seroni-sql`), or `.sql` with `seroni-sql-maven-plugin` | `sqlx::query!` / `sqlx::query_as!` macros in Rust source | `defineQueries({...})` with `-- name:` and `:param` |
| Generate | `go run ./tools/fwsql generate` | compiled by `seroni-sql` into `*Impl` (legacy: `./mvnw io.logres:seroni-sql-maven-plugin:generate`) | `cargo seroni sql prepare` (reads `fw-sql.toml`) | none (typed directly in TS) |
| Commit | generated code and `.fw/schema` | interface only (legacy plugin: `src/main/java-generated/`) | `.sqlx/` offline query cache | query module |
| Check | `go run ./tools/fwsql check` in CI | `SqlSchemaCheck.verify` on generated `QUERIES` in tests (legacy: `./mvnw verify`) | `cargo seroni sql check` in CI | `checkQueries` / `assertQueriesValid` against PG 18 |

In Go `tools/fwsql` wraps `sqlfw.Main`. From the Go orders example's query file:

```sql
-- name: FindHeader :one
SELECT version, customer, status
  FROM orders
 WHERE id = @id AND client_id = @client_id;

-- name: UpdateOrder :execrows
UPDATE orders
   SET version = @new_version, customer = @customer, status = @status
 WHERE id = @id AND client_id = @client_id AND version = @version;
```

## A table that only grows

Partitions are built in Go, Java, Rust and TypeScript. The migration creates the
partitioned parent and nothing else; code declares the table, its key, its interval and its
retention, and the partition manager creates partitions ahead and removes old ones.

| Partition on | Go | Java | Rust (`seroni-partitions`) | TypeScript | In the migration |
|---|---|---|---|---|---|
| framework id, `<prefix>_<TSID>` | `partitions.ByID("rdg")` | `Key.byId("rdg")` | `PartitionKey::by_id("rdg")` | `byId("rdg")` | `id text COLLATE "C" PRIMARY KEY`, `PARTITION BY RANGE (id)` |
| a `timestamptz` column | `partitions.ByColumn("recorded_at")` | `Key.byColumn("recorded_at")` | `PartitionKey::by_column("recorded_at")` | `byColumn("recorded_at")` | `PRIMARY KEY (id, recorded_at)`, `PARTITION BY RANGE (recorded_at)` |
| a `date` column | `partitions.ByDateColumn("service_day")` | `Key.byDateColumn("service_day")` | `PartitionKey::by_date_column("service_day")` | `byDateColumn("service_day")` | as for a timestamp, with the date column |

Go: `partitions.WithTable(partitions.Table{Name: "samples", By: partitions.ByColumn("recorded_at"), Interval: partitions.Week, Ahead: 1, Retention: partitions.DropAfter(30 * 24 * time.Hour)})`
(retention: `DropAfter`, `ArchiveThenDropAfter`, `KeepForever`). Java: `Table.named("readings").by(Key.byId("rdg")).interval(Interval.MONTH).ahead(3).retention(Retention.dropAfter(...))`
given to `Partitions.builder(boot, dbs).table(...)`. Rust: `ManagedTable::new("samples", Interval::Week, PartitionKey::by_column("recorded_at")).lookahead(1).retention(Duration::from_secs(30 * 86_400))`
passed to `PartitionManager::new` (built-in tables: `seroni_longrun::table`, `seroni_doclinks::table`).
TypeScript (`@seroni/partitions`): `{ name: "samples", by: byColumn("recorded_at"), interval: Interval.WEEK, ahead: 1,
retention: dropAfter(30 * 86_400_000) }` in the `tables` given to `buildPartitions(...)` (retention
`dropAfter`, `archiveThenDropAfter`, `keepForever`; built-in tables are each module's `table()`).

## Column or JSONB

| The field | Store it as |
|---|---|
| Used in `WHERE`, `ORDER BY`, a join, client or site scoping, or paging | a real indexed column on the aggregate's table |
| A cohesive value object, read and written whole | JSONB |
| A shape that varies from record to record, or an archived snapshot | JSONB |

## Rules

- **Never edit a migration that has run.** Its checksum no longer matches and every replica refuses
  to start. A change is a new file with a higher version, never one below the highest applied.
- **Each file runs in one transaction, unless its first line is `-- no-transaction`.** An index on a
  table that may be large is built with `CREATE INDEX CONCURRENTLY IF NOT EXISTS`, which PostgreSQL
  refuses in a transaction: put it alone in a file whose first line is `-- no-transaction` (Go, Java,
  Rust and TypeScript). Such a file holds one statement, safe to run again, and is not rolled back when it fails.
  When a concurrent build fails it leaves an INVALID index; the runner then refuses to start and
  names it, and an operator drops it (`DROP INDEX CONCURRENTLY name`) before the next start.
- **Migrations run on the default database instance only**, in module registration order. Register
  your module after the modules whose tables it refers to. A table on another instance you create
  yourself and check at start-up (Go `RequireTable`, Java and TypeScript `requireTable`, Rust `Db::require_table`).
- **An aggregate's table has `client_id` and `version`, and a query on it names the client.** A
  query without the filter leaks one client's data to another.
- **Regenerate and commit after every change to a query or a migration, and never edit generated
  code (or `.sqlx/`).** The check compares committed output against the migrated schema and fails CI.
- **Leave the `-- name:` line at the start of a generated statement.** It names the statement on its
  trace span and in the `query` metric label. Put nothing before it, and write no such comment on an
  ad-hoc statement (Java `SqlBuilder.named(name, sql)` prepends it safely with a fixed code name).
- **In Java projects using `seroni-sql-maven-plugin`, never pass `-Dfw.sql.skip=true`.** It skips
  `add-source`, so the committed generated sources leave the compile path and the build fails.
- **A dynamic query binds every value as a parameter.** Column names and SQL fragments are constants
  in the source, never input. Use `database.Filter` (Go), `SqlFilter` + `SqlBuilder` (Java, with
  `SqlFilter.escapeLike` and allowlisted `orderBy`), `sqlx::QueryBuilder` (Rust), or `Kysely` (TS),
  and test every filter branch.
- **Never clean a growing table with a `DELETE` sweep.** A delete costs as much WAL and vacuum as
  the data it removes; dropping a partition costs the same whatever it holds.
- **Create no partition and no `DEFAULT` partition in the migration.** The module creates every
  partition, the first included, and start-up refuses a table that has a default one.
- **On a table partitioned by id, put `COLLATE "C"` on the id column, give every id the declared
  prefix, and query a time window with `partitions.IDRange` (Java `Key.idRange`, Rust `seroni_partitions::id_range`,
  TypeScript `idRange`).**
  A function of the id, or a filter on time alone, scans every partition.
- **A unique constraint on a partitioned table contains the partition key.** Keep a unique business
  key in a small unpartitioned side table written in the same transaction.
- **Do not partition master data, small tables, or tables mostly queried without the key.** Every
  such query scans every partition.
- **Do not partition a deduplication or idempotency table, or a queue.** The first needs a unique
  key without time; the second is emptied as it is delivered. Prune deduplication with batched `DELETE`.
- **Take connections from the framework** (Go `db.Pool()` / `tx.Conn()`, Java `Database.dataSource()`,
  Rust `Reader::conn` in a use case, else `Db::pool` / `Tx::conn`, TypeScript `Db` / `Tx`), never from a second pool:
  statements elsewhere are not traced.

## When you are done

- The change is one new migration file, and a test starts on real PostgreSQL (Go
  `fwtest.NewDatabase(t)`, Java `PostgresFixture`, Rust `seroni_test::postgres`, TypeScript
  `acquireTestPostgres`).
- Checked SQL passes (Go `go run ./tools/fwsql check`, Java `SqlSchemaCheck.verify` or `./mvnw verify`,
  Rust `cargo seroni sql check`, TypeScript `assertQueriesValid`).
- A new partitioned table is declared with a retention someone decided, its health check
  `partitions:<table>` is up, and an alert exists on `fw_partition_failures_total`.
- A new query on an aggregate's table names `client_id`, and what it filters or sorts on is indexed.
