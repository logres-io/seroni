# Contract: migration management

Status: **written 2026-11-17, nothing built.** Go first, then Java (owner ruling 2026-11-17); Rust is not
changed and stays compatible (section 4). It builds on the migration runner of the
[database contract](database-and-redis.md), section 2, and amends that section where a rule below says
"amends". The rulings are in section 17, with the defaults that are the owner's to change.

The runner exists in all three languages and writes the same history (`conformance/migrations/`). What it
lacks is everything around the run:

- nothing can **read** the state: applied, pending and faulty files are found only by running, and the
  check and the apply are one private step;
- it runs **only at start-up**. With `migrate: false` nothing is even checked, so an application starts
  against a schema it does not match and fails at its first query;
- the history says when a file was applied, not how long it took, what ran it, or who;
- it migrates **only the default instance**; a table on another instance is made by hand;
- there is no page.

This contract makes the runner a public engine with a status read, a `migrate` command, a richer history,
sets on any database instance, adoption, guarded files, an operators-only admin section, and a page in both
UIs.

**What the first applications built for themselves** (read 2026-11-17 in `acme/mono-repo`; it is the
evidence for sections 6, 7 and 11). Pinpoint has its own `migrate` command with `--dry-run`, which reads the
history table itself to list what is pending; its own `baseline` command, which writes history rows by hand
"with the runner's own row shape and checksums" to take over a database another tool created; and a guard
that keeps one destructive file from being applied at start-up, with a text saying what the file will delete
on this database. Its code says why: "the framework applies every pending migration of every set in one run
and has no way to hold one back". The partitions pages (`libs/go/adminpages/partitionpages`) were written
there because the framework's section has no page, and are mounted by Haul and Pinpoint through a small
adapter. Each of these is the framework's to provide.

## 1. The engine is public and has a name

1. **One engine.** The framework's migration engine is its own runner: plain SQL files, forward only, a
   checksum per file, the history table `fw_schema_history`, one advisory lock (database contract, section
   2). No other tool is wrapped and none is pluggable. Every table a framework module owns is created by a
   migration set of that module; no module creates or alters a table another way. (Partitions of a declared
   table are data-shaped and stay with the partitions module.)
2. **Public.** The engine is a service applications, commands, tools and tests call, not a private step of
   start-up: Go `database.Migrator`, Java `Migrator` in `framework-database` (section 14). Start-up, the
   command, the admin section and both pages all go through it, so there is one code path for a run.
3. **Named.** Each implementation identifies itself with the text `fw-go <version>` or `fw-java <version>`
   (`<version>` is the framework version the binary was built with, `dev` when it is not known). The text is
   on the status (section 3), in every history row the engine writes (section 4), on both pages and in the
   command's output, so an operator of a database that several services migrate sees which engine applied
   each file.
4. **Encouraged.** The guide gets a page of its own, "Migrations", per language, in the database group
   (today the subject is two paragraphs of the lifecycle page), and the getting-started page creates its
   first table with a set. The message of a missing table (`RequireTable`, Go; the Java equivalents) names
   the fix: contribute the module's set to that instance (section 5). An application needs no code of its
   own to list what is pending, to migrate as a step of its own, to hold a file back or to take over a
   database: the engine does each (sections 3, 6, 7 and 13). An application that keeps its schema with
   another tool sets `migrate: false`; the framework then reports its own files as pending (section 8),
   because it cannot read another tool's history.

## 2. States

A **file** of a set, against the history of the database it targets, is in exactly one state:

| State | Meaning | A fault |
|---|---|---|
| `APPLIED` | a history row, the file is there, the checksums are equal | no |
| `PENDING` | the file is there, no history row, and its version is above the highest applied version of its set | no |
| `CHANGED` | a history row and the file, with different checksums | yes |
| `MISSING` | a history row whose file is gone | yes |
| `OUT_OF_ORDER` | the file is there, no history row, and a higher version of its set is applied | yes |

A **set** is `BLOCKED` when any of its files is a fault, else `PENDING` when any is pending, else `CURRENT`.
A **database** has the worst state of its sets, in that order. The faults are the ones the runner already
refuses (database contract, section 2); this contract only gives them names.

Problems of the files alone (a location that is missing or empty, a name that is not
`V<version>__<description>.sql`, a version below 1, two files with one version) are defects of the build,
not of a database. **Amends:** they fail start-up whatever `migrate` says (today they are found only when
the set is applied), so a running application never has one and the status has no state for them.

History rows of a module that has no set for that database in this application are **orphans**. They are
listed (section 3) and are not a fault: another service may migrate the same database with its own modules.

## 3. The status read

One value per database instance that has at least one set, the default instance first and the others by
name. A fixed number of queries per database (three: the history table and its columns, the history rows,
the lock), whatever the number of files. It never takes the advisory lock, never writes and never alters
anything, so the service's database role needs no DDL right to read it.

```go
func (m *Migrator) Status(ctx context.Context) ([]DatabaseStatus, error)
func (m *Migrator) DatabaseStatus(ctx context.Context, database string) (DatabaseStatus, bool, error)
func (m *Migrator) File(database, module string, version int) (FileSource, bool) // the SQL text, from the binary
```

`DatabaseStatus`: `Database` (the instance name), `Default`, `Migrates` (its `migrate` setting), `State`,
`Engine` (this process's, section 1), `Running`, `Plan`, `Sets` (module order), `Orphans`, and the counts
`Applied`, `Pending`, `Held` (the pending files that need a confirmation, section 7) and `Faults`.

- `Running` is true when a session holds the engine's advisory lock on that database: read from `pg_locks`
  (`locktype = 'advisory'`, the two halves of the key, `granted`). It is another replica's run as much as
  this one's.
- `Plan` identifies what an apply would do now: the SHA-256, in hex, of the lines
  `<module>\t<version>\t<checksum>\n` of the pending files in apply order (section 9). The hash of no lines
  when nothing is pending. An operator's apply names it (section 9), so what is applied is what was shown.
- `SetStatus`: `Module`, `State`, `Files` (version order), `Applied`, `Pending`, `Faults`,
  `LatestApplied` (version and time; absent when none).
- `FileStatus`: `Version`, `Description`, `File` (the name; absent for `MISSING`), `State`, `Checksum` (the
  file's; absent for `MISSING`), `AppliedChecksum` (only for `CHANGED`), and for a file with a history row
  `AppliedAt`, `DurationMs`, `Trigger`, `Actor` and `AppliedBy` (the engine text), each absent when it was
  not recorded (section 4). A guarded file carries `Guard` (its reason) whatever its state, and `Held` is
  true while it is pending and needs a confirmation (section 7).
- `Orphan`: `Module`, `Files` (the number of rows), `LatestVersion`, `LatestAppliedAt`.
- A database with no history table is not an error: every file is `PENDING`.
- `File` answers the SQL text of one file of a set of this application, as built into the binary, with its
  size; a `MISSING` version has none. It makes no query.

## 4. The history, richer

**Amends** the history table: four columns are added, all nullable.

```sql
ALTER TABLE fw_schema_history
    ADD COLUMN IF NOT EXISTS duration_ms int,   -- the file's run, wall time
    ADD COLUMN IF NOT EXISTS run_trigger text,  -- STARTUP | COMMAND | OPERATOR | ADOPT
    ADD COLUMN IF NOT EXISTS actor       text,  -- the principal id of an operator's run
    ADD COLUMN IF NOT EXISTS engine      text;  -- fw-go v0.5.0
```

1. A run that applies (section 9) adds the missing columns under the lock, after it creates the table and
   before it reads the history. It asks the catalog first and issues the `ALTER` only when a column is
   missing, so a normal start takes no lock on the table. The status read never alters; it reads what is
   there.
2. Every row a run writes carries the four values. `actor` is NULL unless the trigger is `OPERATOR` and the
   context has a principal. `run_trigger` is not named `trigger` because that is a reserved word (the
   partitions module's `pass_trigger` has the same reason).
3. **Compatibility.** The primary key and the five existing columns do not change. A runner that does not
   know the columns (Rust, an older Go or Java build) names its five columns on insert, so it keeps working
   on an altered table and leaves NULL, which reads as "not recorded". A row written before the columns
   existed reads the same way. The vectors in `conformance/migrations/` list `version`, `description` and
   `checksum` and stay as they are.
4. A history row is permanent, so `run_trigger` and `actor` are the durable record of who applied a file.
   (The partitions module's last-pass row is overwritten; this one is not.)
5. Failed attempts are not in the history: a failed file rolls back with its row. The log has them
   (section 9, rule 8).

## 5. Sets on any database instance

**Amends** "migrations apply to the default database instance" and removes "a module whose code needs a
table on a non-default instance must check the table exists at boot".

1. A set names the database instance it targets; none named is the default instance. Go
   `Declarer.MigrationsOn(database, files)` beside `Migrations(files)`, and `fw.MigrationSet.Database`; Java
   `MigrationSet.contribute(app, owner, location, database)` and `MigrationSet.database()`.
2. A module contributes at most one set per database. It may contribute the same files to several (the
   partitions module: its two tables in every database that has a declared table).
3. A set that names an instance the configuration does not have is a start-up problem naming the module and
   the instance.
4. Each database has its own `fw_schema_history`, keyed as before, its own advisory lock (the same key: an
   advisory lock belongs to a database) and its own `migrate` setting, which now counts on every instance.
5. Order: the default instance first, then the others by name; in a database, the sets in module order and
   the files by version. A failure in one database stops the run; the databases before it stay migrated.
6. A table made by hand on an instance that had no migrations (the lock table, the session table, the
   partitions tables) makes the file that creates it fail with "already exists". Adoption (section 6) is
   how such an instance is taken on.
7. The checked-SQL tools (the Maven plugin, `fw sql`, `cargo fw`) take their sets by path and migrate one
   throwaway database; they are not changed.

## 6. Adoption

Recording files as applied without running them, for a database whose tables already exist: an instance
whose framework tables were made by hand (section 5, rule 6), or a database another tool created (Pinpoint's
`baseline`, which today writes the rows itself).

```go
func (m *Migrator) Adopt(ctx context.Context, database, module string, through int) (AdoptResult, error)
```

1. It records the files of that set from version 1 up to `through`, in one transaction under the lock, with
   the files' own checksums, the trigger `ADOPT` and no duration. `AdoptResult` lists them.
2. It is refused, writing nothing, when the set has any history row on that database, when `through` has no
   file, and when a file up to `through` is missing (`ErrAdoptRefused`, saying which).
3. The engine does not check that the schema matches what the files would have made: it cannot. An
   application that takes over another tool's database checks that tool's journal itself (as Pinpoint does
   with Drizzle's) and then calls `Adopt`; it no longer writes a history row by hand.
4. It is reached from code and from the command (section 13). It is never an operation or a page action.

## 7. Guarded files

A file that is not safe to apply without a person's decision on a database that already holds data: one
that deletes rows, drops a column another service still reads, or rewrites a large table under a lock.
(Pinpoint's V0002 and V0004.)

1. A module declares a file of its own set **guarded**, in code, with a reason of one sentence and,
   optionally, an **effects** function that reads the database and answers a text saying what the file will
   do there ("deletes 1 204 master locations", "copies 3 100 000 rows into 14 partitions and holds the table
   locked meanwhile"). Go `database.Guard(d, version, database.GuardOptions{Reason, Effects})`; Java
   `MigrationSet.guard(app, version, reason, effects)`. Guarding a version that has no file is a start-up
   problem. A guard is code and not part of the file, so it changes no checksum.
2. A guarded pending file is **held** on a database where its set already has an applied file. On a
   database where the set has no history (a new database) it is applied with the rest: there is nothing
   there for it to harm.
3. A held file is applied only when the run confirms it by name, `<module>:<version>`:
   - a `STARTUP` run confirms nothing. With a held file it applies nothing to that database and fails
     start-up, naming the file, its reason and the command that applies it;
   - the command takes `--confirm <module>:<version>`, once per held file (section 13);
   - an operator's run names the held files in its request (section 10), and the pages ask for each
     (section 11).
   A run that does not confirm every held file of its plan is refused before anything is applied
   (`ErrConfirmationRequired`, listing them). A run never skips a held file to apply the ones after it.
4. `Migrator.Effects(ctx, database, module, version)` runs the file's effects function and answers its text;
   it answers nothing for a file without one. It is not part of the status read, because its queries are the
   application's and may be slow: the command's dry run and the file's page call it for held files only.
5. With `migrate: false` nothing changes at start-up; the status and the health check count a held file as
   pending.

## 8. Start-up and health

1. `migrate: true` (the default): start-up applies the pending files of that database with the trigger
   `STARTUP`. A fault, a held file (section 7) or a failed file fails start-up.
2. `migrate: false`: start-up applies nothing and fails on nothing in the database. **New:** it reads the
   status, and logs at WARN, once per database, the number of pending files and the faults.
3. **New: the health check `migrations:<database>`**, one per database with a set. It is up when the
   database is `CURRENT`; otherwise it is down with the detail `<n> pending` or `blocked: <n> faults`. It
   reads the status at most once in 30 seconds. It is **informational** by default (readiness answers
   `DEGRADED` with 200), because an application that applies from the page must be serving while files are
   pending. A deployment that migrates with the command before it deploys lists the check as critical
   (`app.health.critical`), and a replica with a stale schema never becomes ready.

## 9. A run

Every run, whatever started it, is these steps on one database:

1. Take the advisory lock. A `STARTUP` or `COMMAND` run waits for it, as today (by trying every 200 ms, never
   inside `pg_advisory_lock`: [database contract](database-and-redis.md), section 2). An `OPERATOR` run tries once
   and is **refused while another run holds it, never queued** (`ErrRunInProgress`), so a page that is
   submitted twice does not stack runs.
2. Under the lock: create the history table if it is missing, add its missing columns (section 4), read the
   history and work out the states.
3. A `BLOCKED` database is refused before anything is applied, listing every fault (`ErrBlocked`; at
   start-up the `StartupError` of today).
4. An `OPERATOR` run names the plan it was shown; when the plan under the lock differs it is refused
   (`ErrPlanChanged`) and nothing is applied.
5. A plan with a held file that the run does not confirm is refused (`ErrConfirmationRequired`, section 7).
6. Each pending file runs in its own transaction with its history row, in order. The first failure rolls
   that file back and ends the run; the files before it stay applied. A file whose first line is
   `-- no-transaction` runs outside a transaction, is followed by the INVALID-index check, and is not rolled
   back ([database contract](database-and-redis.md), section 2, amended 2026-12-18).
7. Release the lock.
8. One log line per applied file at INFO (file, module, database, duration), and one at ERROR for a failed
   file with the database's error.

```go
func (m *Migrator) Apply(ctx context.Context, database string, o ApplyOptions) (ApplyResult, error)                         // STARTUP, COMMAND
func (m *Migrator) ApplyAs(ctx context.Context, by fw.Context, database, plan string, confirm []string) (ApplyResult, error) // OPERATOR
```

`ApplyOptions`: `Trigger` and `Confirm` (the held files confirmed, `<module>:<version>`). `ApplyResult`:
`Database`, `Applied` (each with `Module`, `Version`, `File`, `DurationMs`) and `Failed` (absent, or
`Module`, `File` and `Message`, the database's error text). When the run ran, the error is nil and a failed
file is in `Failed`; the error is for refusals: `ErrDatabaseNotFound`, `ErrRunInProgress`, `ErrBlocked`,
`ErrPlanChanged`, `ErrConfirmationRequired`. Applying a database with nothing pending is not a refusal: it
answers an empty `Applied`.

**An operator's run and the request.** The run uses a context that the request's end does not cancel: a
browser that gives up does not abort a migration half-way through its files. Shutdown cancels it; the file
in flight rolls back and the rest stay pending. The operator reads the outcome from the status.

**The record.** Besides the history row (section 4), an operator's run writes the log line
`migrations: manual apply` at INFO with `principal`, `principal_kind`, `tier`, `correlation_id`, `database`,
the confirmed files and the `outcome` (`ok`, `failed: <file>`, `refused: <why>`) with the count, as the
partitions module does for its operator actions.

## 10. The admin section (operators only)

Section `migrations`, title "Migrations", path `/admin/migrations`, permission
`{app}:admin:migrations:view`, **operators only** ([admin contract](admin.md), section 3a): the schema is
every client's. Go package `database/migrationsadmin` (declared at declaration time, bound in build after
the migrator exists, like `partitionsadmin`); Java module `framework-migrations-admin` (section 14).

| Operation | Id | Permission | Answers |
|---|---|---|---|
| `GET /api/admin/migrations` | `listAdminMigrations` | view | `databases`: each database's `database`, `default`, `migrates`, `state`, `engine`, `running`, `plan`, the four counts, and its sets without their files (`module`, `state`, the counts, `latestApplied`) |
| `GET /api/admin/migrations/{database}` | `getAdminMigrationDatabase` | view | the database with every file of every set, and `orphans`; `404 MIGRATION_DATABASE_NOT_FOUND` |
| `GET /api/admin/migrations/{database}/{module}/{version}` | `getAdminMigrationFile` | view | the file's status and its `sql`, `bytes`, `truncated`, and for a held file `effects`; `404 MIGRATION_DATABASE_NOT_FOUND`, `404 MIGRATION_FILE_NOT_FOUND` |
| `POST /api/admin/migrations/{database}/apply` | `applyAdminMigrations` | manage | body `{"plan": "<hex>", "confirm": ["<module>:<version>"]}`; `{"applied": [...], "failed": {...}}`; `404 MIGRATION_DATABASE_NOT_FOUND`, `409 MIGRATION_RUN_IN_PROGRESS`, `409 MIGRATION_BLOCKED`, `409 MIGRATION_PLAN_CHANGED`, `409 MIGRATION_CONFIRMATION_REQUIRED` |

Wire notes.

- The answers use the framework's wire formats: instants RFC 3339 UTC, an absent optional field omitted, a
  response an object and never a bare array. A missing or malformed `plan` is `400 VALIDATION`; `confirm`
  may be left out.
- `sql` is the file's text. It is on the wire because an operator must be able to read what an apply will
  run; it is the application's own source, not a secret, and the section is operators only. Text above 256
  KiB is cut there and `truncated` is true; `bytes` is the whole size.
- `effects` is the text of the file's effects function (section 7), run for this request; it is omitted for
  a file that is not held or has no function, and a function that fails is `effectsError` with its message,
  never a failed request.
- `failed.message` is the database's error text. It goes to an operator and into the log, nowhere else.
- A `MISSING` file has a status and no `sql`: `getAdminMigrationFile` answers it with `sql` omitted.
- A file's `guard` (the reason) and `held` are on its status. The enumerations are upper case: the states
  of section 2, the triggers of section 4.

Both permissions are operators-only permissions, so the start-up refusal for client-managed roles (admin
contract section 3a, rule 4) covers them. Adoption is not an operation (section 6).

The package also holds the gate a server-rendered page and its navigation entry use, whatever kit draws them
(section 11): `MayView(cx, app)` and `MayManage(cx, app)`, the permission and the operator tier together.
(The mono-repo's partitions pages had to write this pair themselves.)

Vector `conformance/admin/migrations.json`: the gate for every tier and permission, the projection of a
status to the wire (each file state, a held file, a file with and without the recorded columns, an orphan,
a database without a history table), and each refusal.

## 11. The server-rendered pages (the default UI)

The server-rendered kit is the frameworks' default UI (section 17, ruling 2), so these are the pages that
are built first: drawn with the framework's own kit, `go/ui/kit`, in the package `fwui/migrationspage` of the
`go/ui/fwui` module. Java: JTE in the module `framework-migrations-ui` (section 14).

**Who shows them.** A host that draws with the framework's kit: the FlowCatalyst platform's own pages do, and
the owner wants them to show migrations and partitions as the applications do (section 17, ruling 9). The
applications of `acme/mono-repo` (Pinpoint, Haul, fulfil-go) draw with their organisation's own copy of the
kit, passed to the views through `look.Look` ([own kit](https://docs.flowcatalyst.tech/framework/ui/server-rendered/)), and import no component
of the framework's; they get their own pages in that kit, beside their partitions pages in
`libs/go/adminpages`, shared by the three. The same pages are therefore written twice, once per kit. That
duplication is accepted (the same ruling); what the two share is the engine, the permissions and the gate.

**The data comes through an interface.** The pages take a `Service`, the methods of sections 3, 7 and 9 that
they call, which `*database.Migrator` satisfies. The platform keeps its schema with goose and its partitions
with its own manager, not with the framework's engine and module, so its pages show nothing until it either
moves onto them or adapts its own to the interface. That is the platform's decision and is made there.

The rules below are for these pages; a page in another kit follows rules 2 to 5 and 8.

1. **Mounting.** The pages are mounted on a host, the adapter an application writes over its own page site
   (its frame, its permission option, its navigation area): `Get`, `Post`, `Page` and `Stream`. It is the
   shape `partitionpages` proved in Haul and Pinpoint.
   `migrationspage.Mount(host, Config{Application, Base, Service, Clock})`. `Base` is the application's
   (Haul's platform pages are under `/ui/platform`); it is not the section's `/admin/migrations`, which is
   the Vue route.
2. **The gate.** The pages call the migrator directly: no HTTP hop to the operations of section 10, the same
   gate, checked in the package as well as by the application's route. In order: not signed in (a navigation
   goes to the login, as any page), the permission (`view` to read, `manage` to apply), then the operator
   tier; a refusal is the application's ordinary `403`.
3. **Routes**, under `Base`: `GET {base}` (every database with its sets), `GET {base}/{database}` (one
   database: every file of every set, and the orphans), `GET {base}/{database}/{module}/{version}` (one
   file: its record, its SQL and, when held, its effects), `POST {base}/{database}/apply` (a form route
   under the sessions CSRF check, carrying `plan` and the confirmed files).
4. **What they show.** Per database: the instance name, its state, the engine, whether `migrate` is on, and
   "a run is in progress" when `Running`. Per file: version, description, state, applied at, duration,
   trigger, actor and engine. A fault in words (what changed, what is missing), with the two checksums for
   `CHANGED`. A held file with its reason. The orphans apart from the application's own sets. An empty state
   when the application has no sets.
5. **Applying.** The action is shown only with `manage`, only when the database is `PENDING`, and is
   disabled while `Running`. It opens a confirm dialog that lists the files that will run, in order. Each
   held file is shown with its reason and its effects and must be ticked; the action stays disabled until
   every one is. The answer is a redirect back to the page with a message: what was applied, or the refusal,
   or the failed file with the database's error.
6. **Components.** The stock pages use existing kit components (page header, table, badge, code block,
   confirm dialog, alert, flash banner, empty state, local time). A component the build finds missing gets
   its spec and fixtures first ([server-rendered UI contract](server-rendered-ui.md), section 2, rule 4).
7. **Words.** The texts are catalog keys under `migrations.` in `ui-kit/messages`
   ([i18n contract](i18n.md)); the SQL, the effects and the database's error text are shown as they are.
8. An application that mounts only the pages still declares the section of section 10, so that the two
   permissions are in its definitions and the client-managed-role refusal applies.

## 12. The Vue page

An eighth standard admin page, `migrations`, in `@flowcatalyst/ui` ([admin contract](admin.md), section
13): `standardAdminPages` lists it, `AdminDataApi` gains `listAdminMigrations`, `getAdminMigrationDatabase`,
`getAdminMigrationFile` and `applyAdminMigrations`, and `adminPermissions` the two permissions. It shows and
does what section 11 does, on the operations of section 10: the list page, the file drawer as a child route,
the confirm dialog naming the files and asking for each held one, the plan sent with the apply and a `409`
shown as its message. Built last, after both backends serve the section.

## 13. The `migrate` command

It does its work **at the point where start-up would migrate**: after the database instances are connected
and before any other service is built, and the launch ends there with its exit code. A table that another
module requires can therefore be created by the command on an empty database.

- **Go.** The application's build function decides what is built, and an application may have a command
  line of its own (Pinpoint's): `database.BuildMigrate(declared)` is the build function of the command,
  which connects the instances and builds nothing else, and `database.MigrateCommand(boot, migrator)` claims
  the name on a build of the application's own.
- **Java.** `DatabaseModule` claims the command and runs it inside the `Databases` provider, where it
  migrates today. The existing command phases run before configuration or after every service is built; the
  core contract, section 5, gains this one with the build.

| Invocation | Does | Exit code |
|---|---|---|
| `migrate` | applies the pending files of every database that has a set, whatever its `migrate` setting, with the trigger `COMMAND`; prints each file as it is applied | 0; 1 when a database is blocked, a held file is not confirmed or a file fails |
| `migrate --database <name>` | the same for one database | the same; 1 for an unknown name |
| `migrate --confirm <module>:<version>` | confirms a held file (section 7); may be repeated | the same |
| `migrate --dry-run` | prints what a run would apply, in order, with the reason and the effects of each held file; applies nothing | 0; 1 when a database cannot be read |
| `migrate status` | prints every database, set and file with its state | 0; 1 when a database cannot be read |
| `migrate status --json` | the same as the document of `listAdminMigrations` with every file | the same |
| `migrate check` | prints what is pending or faulty | 0 when every database is `CURRENT`, 2 otherwise, 1 when a database cannot be read |
| `migrate adopt <database> <module> <version>` | adoption (section 6) | 0; 1 for a refusal |

## 14. Java

The engine stays in `framework-database`; the admin section and the pages are modules of their own, for the
reason `framework-partitions-admin` is one (the engine needs neither HTTP nor the admin registry, and
`framework-admin` must not depend on a capability).

| Contract | Java |
|---|---|
| `Migrator`, `Status`, `DatabaseStatus`, `File`, `Effects`, `Apply`, `ApplyAs`, `Adopt` | `Migrator` (a service the `DatabaseModule` provides): `status()`, `databaseStatus(name)`, `file(..)`, `effects(..)`, `apply(database, options)`, `applyAs(context, database, plan, confirm)`, `adopt(database, module, through)`. `Migrations.apply(name, dataSource, sets)` stays for build tools |
| the refusals | `MigrationRefusedException` with `reason()` `DATABASE_NOT_FOUND`, `RUN_IN_PROGRESS`, `BLOCKED`, `PLAN_CHANGED`, `CONFIRMATION_REQUIRED`, `ADOPT_REFUSED` |
| `MigrationsOn`, `MigrationSet.Database` | `MigrationSet.contribute(app, owner, location, database)`; the record gains `database` and keeps its three-argument constructor |
| `database.Guard` | `MigrationSet.guard(app, version, reason, effects)` |
| the states and triggers | enums `FileState`, `SetState`, `MigrationTrigger` |
| `database/migrationsadmin` | module `framework-migrations-admin`, `MigrationsAdminModule.of(application)`, listed after `AdminModule` and `DatabaseModule`; `view(app)`, `manage(app)`, `section(app)` and the gate |
| `fwui/migrationspage` | module `framework-migrations-ui` on `framework-ui`, JTE |

## 15. Tests the build must have

On PostgreSQL, in each language:

- each file state and each set and database state; a database without a history table; orphans; the plan
  hash, and that it changes with the pending files and not with the applied ones;
- the number of queries of the status independent of the number of files, and that a status read takes no
  lock and alters nothing (a role without DDL rights reads it);
- the four columns: added by an applying run and not by a read; a table without them read with every
  recorded field absent; a row written by the old insert read the same way; an old runner (the five-column
  insert) accepted on an altered table; the `ALTER` not issued when the columns exist;
- each trigger and the actor recorded, with a second migrator instance reading them;
- sets on a second instance: its own history and lock, its own `migrate`, the order of databases, an
  unknown instance name as a start-up problem, a second set of one module for one database refused;
- adoption: the rows it writes equal the rows a run writes but for the trigger and the duration, a run
  after it applies only what follows, each refusal, and an instance with hand-made framework tables taken
  on;
- guarded files: held where the set has history and applied with the rest where it has none; start-up
  refused with nothing applied; the command and an operator's run refused without the confirmation and
  applying with it; a held file never skipped; the effects text, a failing effects function, and a guard on
  a version without a file;
- file problems failing start-up with `migrate: false`; the WARN line and the health check with
  `migrate: false`, informational by default and critical when listed;
- a run: the lock waited for by start-up and by the command, an operator's run refused while another holds
  it (in process, and held by another session) and accepted after; a blocked database refused with nothing
  applied; a changed plan refused; a failing file rolled back with the earlier ones kept; an operator's run
  that outlives its request; the log lines;
- the command: each invocation and exit code; `migrate` on an empty database when another module requires a
  table;
- the section: the four operations under every tier and permission (the cases of the partitions section),
  the section absent from the navigation of everyone but an operator, `x-fw-operators-only` in the
  document, the vector; SQL above the limit truncated;
- the server-rendered pages: the gate checked in the package, each state rendered, the confirm dialog's
  list and its held files, the form's CSRF check, the message after an apply, a refusal and a failure, the
  SQL and the effects escaped (the kit's XSS sweep), axe; the pages on a fake `Service`;
- the Vue page: the page list and permissions, the drawer route, the apply with its plan and confirmations,
  a `409` shown.

Shared vectors: `conformance/migrations/status.json` (files, guards and history rows in, the states, the
held files and the plan hash out; the first implementation writes, the other compares) and
`conformance/admin/migrations.json`.

## 16. Not in this contract

- **Rollback, down migrations, undo.** Migrations stay forward only (plumbing rule).
- **Repair**: rewriting a checksum or deleting a history row from a page or a command. A `CHANGED` or
  `MISSING` file is a defect in the build; the fix is in the source.
- **A history of runs** (one row per run, failed ones included). The history row and the log are the record.
- **Timeouts** (`lock_timeout`, `statement_timeout`) for a file. A file that needs one sets it itself. An
  `ALTER TABLE` that waits behind a long transaction blocks the table for everyone, on a live database above
  all; see section 17, ruling 7.
- **Reading another tool's history** (Drizzle, Flyway, goose) and **wrapping another engine**. Adoption
  (section 6) is the bridge, and the application checks the other tool's journal.
- **The pages in an organisation's own kit.** They are that organisation's, in its own repository.
- **The platform showing its own migrations and partitions** (section 11): it is not on the framework's engine
  or partitions module.
- **Headless components**: a kit split into behaviour and look, so that one page renders in any kit. It would
  remove the duplication of section 11 and is a piece of work of its own.
- **Rust**: no status, command or section. Its runner stays compatible (section 4, rule 3).
- **The about page** does not show migrations; the health check appears there like any other.

## 17. Rulings

The owner's, 2026-11-17:

1. **Scope:** the status read, the `migrate` command, the richer history, applying from the page, and sets
   on non-default instances are all in. Go first, then Java.
2. **Both UIs, and the server-rendered kit is the default UI**, the Go one first ("the default UI is the Go
   version"; Pinpoint, Haul and fulfil-go are all server-rendered on `go/ui`, and none has a Vue page). This
   **reverses the ruling of 2026-10-14**, which made the Nuxt UI package the primary UI and the kit the
   optional one. The Vue package stays, as the second option. Recorded the same day in
   `implementation-plan.md` ("UI direction"), the header of `contracts/server-rendered-ui.md`, `go/ui.md`,
   `guide/ui-jte.md`, `guide/go/ui-templ.md` and STATUS.
3. **The framework uses its own migration engine**, and surfaces it: section 1. Confirmed ("that's fine if
   we are using our own migration engine"). The platform's own schema is migrated with goose, in its own
   repository; that is the platform's and not an engine of the framework.

Defaults applied while writing, each the owner's to change:

4. **Guarded files** (section 7) are in, taken from Pinpoint's guard on its V0002. The rule "held only where
   the set already has history" is Pinpoint's, made general.
5. **The health check is informational by default** (section 8, rule 3). Critical would be the safer
   default for a deployment that migrates with the command, but it would make applying from the page
   impossible behind a load balancer, and it would fail the readiness of an existing `migrate: false`
   deployment that keeps its schema another way.
6. **File problems fail start-up whatever `migrate` says** (section 2). A behaviour change for an
   application that runs with `migrate: false` and a malformed set.
7. **No timeout is set for a file** (section 16). An apply from the page against a live database is where
   one matters most; a `lock_timeout` setting per instance is the likely follow-up.
8. **Adoption is in, from code and the command only** (section 6). Non-default instances cannot be taken on
   without it, because the framework's own files are not idempotent (`CREATE TABLE`, no `IF NOT EXISTS`),
   and Pinpoint already needed it for the default instance.
9. **The stock pages stay in the framework's kit, and the duplication is accepted** (the owner, 2026-11-17:
   "keep it in the kit"; "I would like our flowcatalyst UI to be able to visualise the partitions and
   migrations like the apps are going to"; "I understand this is some duplicate work"). The partitions
   section gets stock pages as well ([partitions contract](partitions.md), section 13a).
10. **The SQL text is on the wire** to operators (section 10).
11. **An apply names its plan** (sections 3 and 9): one more field, and what runs is what was shown.
12. **An operator's run is not cancelled by its request** (section 9).
