# Contract: the write path (use cases, unit of work, optimistic locking, outbox)

Status: M2a. Adopts the use-case envelope of the FlowCatalyst SDKs (Go `pkg/fcsdk/usecaseop`):
validate, authorize, execute returning a plan, and one runner that applies the plan atomically.
What this contract adds: optimistic locking, a declared conflict policy, client scoping, and the
local outbox. Build-time SQL checking is M2b and has its own contract.

## 1. Aggregates

An aggregate is a record implementing `Aggregate`:

| Method | Meaning |
|---|---|
| `id()` | its id, a typed id record |
| `client()` | the `ClientId` it belongs to (design rule 8) |
| `version()` | `long`; `0` for an aggregate not yet stored |

The aggregate holds what its rules need to decide (framework-plumbing.md section 7). Methods
that change it return a new value; they do not write anything. Child collections belong to the
aggregate: they are saved with it and covered by its version.

## 2. Repositories

Written by the application, with explicit SQL. A repository for aggregate `A`:

| Operation | Runs in | Contract |
|---|---|---|
| `find(db, client, id)` | no transaction (reads) | returns `Optional<A>`; filters by `client_id`; `db` is the `Database` instance, `id` the aggregate's typed id (`Repository<I, A>`) |
| `insert(tx, a)` | the attempt's transaction | stores `a` with version `1` |
| `update(tx, a)` | the attempt's transaction | updates the root row with `SET version = <a.version() + 1> … WHERE id = ? AND client_id = ? AND version = <a.version()>`, then writes children; returns the root update's row count |
| `delete(tx, a)` | the attempt's transaction | `DELETE … WHERE id = ? AND client_id = ? AND version = ?` (children by cascade or explicitly); returns the root delete's row count |

The runner calls `insert` when `version() == 0` and `update` otherwise. A row count of `0` from
`update` or `delete` means the aggregate is stale: someone else committed a change since it was
loaded. A count above `1` is a bug and fails the attempt as `INTERNAL`.

A unique-constraint violation (SQLSTATE `23505`) from any write fails the use case as `CONFLICT`
with code `UNIQUE_VIOLATION` and the constraint name in the details. It is not retried.

### 2a. Client-supplied expected version

The repository version check guards against concurrent in-flight writes inside one attempt, but
reloading an aggregate in `execute` does not by itself detect a lost update across two separate
HTTP requests (two people open the same form at version 3; the first saves version 4; the second
submits from version 3). When a command carries the version the caller read, `execute` checks it
against the loaded aggregate using the framework's helper:

- Go: `loaded.RequireVersion(expected)`, `loaded.RequireOptionalVersion(expected)`, or
  `usecase.RequireVersion(expected, found, loaded.Version())` (create-or-update where absent = `0`).
- Java: `aggregate.requireVersion(expected)`, `aggregate.requireOptionalVersion(expected)`, or
  `Aggregate.requireVersion(expected, aggregate)`.
- Rust: `loaded.require_version(expected)`, `loaded.require_optional_version(expected)`, or
  `fw_usecase::require_version(expected, loaded.map(|l| l.version()))`.
- TypeScript: `requireVersion(expected, found)` of `@seroni/usecase`, where an `expected` of `undefined` is no
  check and a missing record is version `0`.

A mismatch returns `CONFLICT` with code `STALE_AGGREGATE` (HTTP 409) and `expected` / `current` in
the error details.

### 2b. Why three-state `Patch<T>` is intentionally omitted

The framework deliberately does **not** provide a three-state `Patch<T>` (`Absent` / `Null` / `Value`)
type for partial resource updates. FlowCatalyst targets business-domain-centric, event-driven
applications rather than CRUD APIs:

- State changes are modelled as explicit, task-based domain commands (`CancelOrder`,
  `ClearDeliveryNote`, `AssignDriver`, `ApproveQuote`) where intent is unambiguous and produces a
  meaningful domain event.
- Master-data or configuration saves (`SaveSite`, `SaveCarrier`) submit the complete representation
  together with an optional expected version (section 2a), avoiding partial-merge ambiguity.

## 3. Use cases

A use case is defined once, with:

| Part | Required | Contract |
|---|---|---|
| name | yes | `[a-z][a-z0-9-]*`, for logs and the audit row |
| validate | no | checks the command's shape without loading data; returns `Optional<UseCaseError>` |
| authorize | **yes** | resource-level access check; returns `Optional<UseCaseError>`. `Authorize.PUBLIC` declares an operation deliberately open. A use case built without one fails when it is defined (the builder's `execute(...)` is the last call and throws `IllegalStateException`). |
| execute | yes | loads what it needs (once), applies the rules, returns a `Decision`: `Plan` or `Rejected(UseCaseError)` |
| load, authorizeLoaded | no (amendment 2026-10-18, friction F1) | for a use case that works on one stored record: `load(Load<C, L>, whenMissing)` finds it once per attempt, `authorizeLoaded(LoadedCheck<C, L>)` is the record-level access check, and `execute` then receives the record: `LoadedExecute<C, L, E>`. See "The load phase" below. |
| conflict policy | no | `ConflictPolicy.fail()` (default) or `ConflictPolicy.retry(maxAttempts, backoff)` |

Each phase receives the `Context` and the command. **Load once:** execute finds each aggregate
once. If it needs fresh state, the attempt has failed and runs again from the start.

**Plan:** what to write. Built with `Plan.save(aggregate, repository, event)`,
`Plan.delete(aggregate, repository, event)`, `Plan.emit(event)`, and `.andSave(...)`,
`.andDelete(...)`, `.andEmit(...)` to add further aggregates and events. Every plan carries at
least one event; the first is the use case's result. Events are written in step order.

*Amended 2026-11-07 (fulfil-go fixes A2, A3):*

- **Append-only rows.** `plan.andAppend(row, Appender<R>)` (Go `usecase.Append(row, appender)`)
  adds a row that is only ever inserted. The runner writes it in the attempt's transaction in plan
  order: right after the steps added before it, before the steps added after it (step 5 of section
  4, still step code `PERSIST`). It is never version-checked, produces no event, and is never the
  audit row's subject (section 7 still takes the first aggregate, else the first event's subject).
  A plan of appends only is refused. Java refuses it when the plan is built
  (`IllegalArgumentException` naming it; an append follows a step, and a plan whose only step is an
  `Emit` is valid). Go refuses it when the plan runs (`INTERNAL` / `APPEND_ONLY_PLAN`, logged as a
  bug: the appends belong to an aggregate change), allows an append before the first aggregate step,
  and its `Appender[R]` has `Append(ctx, tx, row)` with no client argument (the row carries its own
  client; the runner checks aggregates only). An appender's error fails the attempt as a repository's
  does (`23505` is `UNIQUE_VIOLATION`). Use an aggregate for anything loaded, changed or deleted
  later; use an append for rows only ever inserted.
- **`Authorize.SERVICE`** (and `Authorize.requireService(context)` for use inside a check; Go
  `usecase.RequireService(cx)`): granted only when the context has a principal of kind `SERVICE`,
  else `AUTHORIZATION` / `SERVICE_REQUIRED`. `Context.ofService(client, principal)` (Go
  `fw.ServiceContextFor`) builds such a context for an inbound webhook with no platform principal.

### 3a. The load phase and the record-level check (amendment 2026-10-18)

`authorize` sees the command and the context only; a rule that depends on the stored record ("a
requester may comment only on a ticket they opened") used to live inside `execute` as a rejection,
away from the other access checks. A use case that works on one record can say so:

```java
UseCase.named("add-comment", AddComment.class, TicketCommented.class)
    .validate(...)
    .authorize(requires(Permissions.COMMENT))          // permission-level, no record yet
    .load((ctx, cmd) -> tickets.find(db, ctx.client(), new TicketId(cmd.ticketId())), TICKET_NOT_FOUND)
    .authorizeLoaded((ctx, cmd, ticket) -> ...)        // record-level, optional
    .execute((ctx, cmd, ticket) -> ...);               // gets the record that was checked
```

Order inside one attempt: validate, authorize, **load**, **authorizeLoaded**, execute. Rules:

1. `load` runs once per attempt, after `authorize`, so a caller who is refused at the permission
   level never causes a read. A conflict re-runs the attempt from step 1, so the record is loaded
   and checked again (the retry reads the other writer's change).
2. `load` returns `Optional<L>`. Empty ends the run with the `whenMissing` error given to `load`
   (conventionally `NOT_FOUND`); `authorizeLoaded` and `execute` do not run. The repository's `find`
   already filters by client, so another client's record is missing.
3. `authorizeLoaded` returns an error or empty, like `authorize`; its error is the result (kind
   `AUTHORIZATION` by convention) and `execute` does not run. It is optional (in Go it is part of the use case's type and "none" is written explicitly, so it cannot be skipped by accident). The check chooses its
   error: a rule that must not reveal that the record exists answers with `whenMissing`'s error
   instead of an authorization error.
4. A throwing `load` is `INTERNAL` with code `LOAD`, a throwing `authorizeLoaded` is `INTERNAL` with
   code `AUTHORIZE`, as for the other phases: the cause is logged, never put in the message.
5. A use case with a load phase still needs `authorize` (or `Authorize.PUBLIC`); the load phase is
   additional, never a replacement. Defining one without fails as in section 3.
6. The loaded value is a plain value of the application's type; the runner does not look at it. The
   plan still has to hold aggregates of the context's client (section 4, step 3).

### 3b. Composing plans and use cases (amendment 2026-12-16)

A use case never owns a transaction or a retry policy: it validates, loads what it needs, enforces
domain rules, and returns a `Plan` (or `NoChange` / rejection). The **runner** owns the transaction
and `ConflictPolicy`.

Most commands invoke a single use case and hand it directly to the runner (`UseCases.run` /
`usecase.Run` / `runner.run`). When one business command must perform mapping or enrichment and
compose **multiple** use cases into a single atomic transaction:

1. **Plan without committing.** The outer command runs `validate` and `authorize` once for the
   composite intent, performs any read-only mapping/enrichment outside a transaction, then invokes
   each sub-use-case's planning phases without opening a transaction:
   - Go: `usecase.PlanOf(ctx, cx, auth, db, uc, cmd)` (or `PlanLoadedOf`, `d.Plan`) — requires the
     outer command's sealed `AuthorizedProof`.
   - Java: `useCases.plan(uc, ctx, cmd)`.
   - TypeScript: `runner.plan(uc, ctx, auth, cmd)` — requires the outer command's sealed `Authorized`.
   - Rust: `seroni_usecase::plan_of(&uc, &ctx, auth, db, &cmd)` (or `plan_loaded_of`, `use_cases.plan`), where `db` is the reader the composing use case was handed.
   Each runs the sub-use-case's `validate`, optional `load` + `authorizeLoaded`, and `execute`.
   Coarse authorization belongs to the outer command (supporting least-privilege composite
   permissions); use the `planAuthorized` / `PlanAuthorizedOf` / `plan_authorized_of` variant when
   the sub-use-case's own `authorize` check must also run.
2. **Merge plans into one transaction.** Combine returned plans in order:
   - Go: `plan1.Merge(plan2, ...)`; inspect step 1's planned event with `plan1.Event()`.
   - Java: `plan1.andPlan(plan2)` / `plan1.andDecision(decision2)`; inspect with `plan1.result()`.
   - TypeScript: `andPlan(plan1, decision2)`; inspect with `plan1.primaryEvent`.
   - Rust: `plan1.and_plan(plan2)`; inspect with `plan1.result()`.
   All aggregate writes, appends, pushes, module steps, events and dispatch jobs from merged plans
   execute in order inside the runner's **single** transaction, with **one** audit row naming the
   outer command and **one** conflict-retry loop covering the entire command.
3. **`NoChange` merge rules.** Merging a `NoChange` plan into a real plan is a no-op; merging two
   `NoChange` plans stays `NoChange`; merging a non-empty plan into a `NoChange` plan (which has no
   result event) is refused as `INTERNAL / MERGE_INTO_NO_CHANGE`.

## 4. Running a use case

`UseCases.run(useCase, context, command)` (or `run(..., policy)` with an explicit `ConflictPolicy`)
returns `UseCaseResult<E>`: `Committed(E event)` or `Failed(UseCaseError)`. It never throws for an
expected outcome. The **runner** owns both the transaction and the conflict policy (default
`ConflictPolicy.fail()`); a use case itself does not carry a conflict policy. One attempt:

1. validate, then authorize; the first error is the result.
2. execute (with a load phase: load, then the record-level check, then execute; section 3a); `Rejected` is the result.
3. Check every aggregate in the plan belongs to `context.client()`. A mismatch fails as
   `INTERNAL` with code `CROSS_CLIENT_WRITE` and is logged as a bug. A plan of appends only fails as
   `INTERNAL` / `APPEND_ONLY_PLAN` (section 3, amended 2026-11-07), also logged as a bug.
4. Begin a transaction (READ COMMITTED) on the default database instance.
5. Apply the plan's writes in order, then write each event to the outbox, then one audit row.
6. Commit.

Outcome of a failed write:

| Failure | Result |
|---|---|
| stale aggregate (row count 0) | conflict: apply the policy |
| SQLSTATE `40001` or `40P01` (serialization failure, deadlock) | conflict: apply the policy |
| `23505` | `CONFLICT` / `UNIQUE_VIOLATION`, not retried |
| a write refuses the run with an expected error (Go: a repository or step returns a `*usecase.Error`; Java: it throws `RefusedWriteException(UseCaseError)`, amendment 2026-12-04) | that error is the result, not retried; logged once at `ERROR` only when it is `INTERNAL` |
| any other exception from a phase, a repository or the database | `INTERNAL`, code naming the step (`VALIDATE`, `AUTHORIZE`, `LOAD`, `EXECUTE`, `BEGIN`, `PERSIST`, `PUSH` (a push to clients, [push contract](push.md) section 2), `OUTBOX`, `AUDIT`, `COMMIT`); the cause is logged, never put in the error message |
| a plan with another client's aggregate | `INTERNAL` / `CROSS_CLIENT_WRITE` (step 3), not retried |
| a plan of appends only (no aggregate step) | `INTERNAL` / `APPEND_ONLY_PLAN` (step 3), not retried |
| the thread is interrupted while waiting between attempts | `INTERNAL` / `INTERRUPTED`, the interrupt flag is restored |

A refusal from a write is for a rule that can only be decided inside the attempt's transaction,
such as a count taken under a lock (the long-run start step's `LONG_RUN_LIMIT`, long-running
operations contract section 5). A rule that can be decided before it belongs in execute.

Every failed attempt rolls back fully. **Conflict policy:** `fail` returns `CONFLICT` with code
`STALE_AGGREGATE`. `retry(n, backoff)` runs the whole use case again from step 1, up to `n`
attempts in total, waiting `backoff` (with jitter) between them; when attempts run out, the result
is `CONFLICT` / `STALE_AGGREGATE`. `n` is 2 to 10.

Application code never begins, commits or rolls back a transaction, and never writes outside a
plan in a use case.

## 4a. Running inside the caller's transaction (amendment 2026-10-18, friction F13; amended 2026-12-20)

`UseCases.run(useCase, context, command, Tx joined)` runs the same attempts on the caller's
connection instead of opening its own, so a use case composes with work that owns the transaction
(`DispatchDelivery.once`, which hands its work an open connection).

1. `joined` is `Tx.of(connection)` for a connection in a transaction (auto-commit off); anything
   else is an `IllegalArgumentException` (a programming error, not an outcome).
2. Step 1 of section 4 (validate, authorize) is unchanged: it touches no database. Then the
   attempt **takes a savepoint**, and everything else runs under it on the caller's connection:
   step 2 (load, the record-level check, execute), the checks of step 3, the plan's writes, the
   events and the audit row. Then the savepoint is released. **The runner never begins, commits or
   rolls back the caller's transaction**; `Committed` means "applied in your transaction", visible
   to others when the caller commits and gone if the caller rolls back. *(Amended 2026-12-20: the
   savepoint was taken after execute, around the writes only.)*
3. A stale aggregate, a serialization failure, a deadlock, a unique violation, **a read that fails
   in load or execute**, or any other failed step rolls the attempt back **to the savepoint**: the
   caller's earlier work in the transaction survives and the transaction stays usable. A run that
   is rejected or changes nothing leaves the transaction as it found it. The result and the
   conflict policy are those of section 4. A retry runs the whole attempt again on the same
   transaction.
4. The isolation level is the caller's. Retrying a conflict assumes READ COMMITTED (what `once`
   uses): under a stronger level the retry would read the same snapshot and conflict again.
5. **Reads join** *(amended 2026-12-20; they did not)*. What load and execute read through the
   connection the runner hands them is read on the caller's connection, inside the caller's
   transaction:
   - the use case **sees the caller's uncommitted writes**, and those of an earlier joined run in
     the same transaction. A second run on a record the first one changed finds the version the
     first left, so it is not stale; a run can load what the caller inserted a statement earlier;
   - the run **takes no second connection**. The old rule made a joined run wait for a pooled
     connection while holding the caller's, so a pool whose connections were all held by callers
     in a joined run waited on itself until a time-out;
   - a plan composed from another use case (section 3b) reads on the same connection, because the
     composing use case hands its own on.

   In Go, Rust and TypeScript a use case that reads from a database handle it kept (not the
   connection it was handed) still reads on the pool, outside the transaction: that is the mistake
   this rule exists to prevent, and no analyzer sees it. In Java there is nothing to hand over
   (the use case holds its `Database`), so the runner binds the caller's connection to that
   `Database` for the phases, and only another `Database` instance reads elsewhere. What a run
   reads when it is **not** joined is unchanged: on the pool, before its transaction begins.
6. What does **not** join is anything that is not the database. An HTTP call, an email or a
   message send is outside every transaction and is not made atomic by this: make such a call
   idempotent (the dispatch job id is the key).
7. **After-commit functions wait for the caller's commit** *(amended 2026-12-20; section 7,
   "a function run after the commit")*. The functions of a joined run are handed to the caller's
   transaction when the savepoint is released. The transaction's owner runs them once, in the
   order the runs were applied, after its commit succeeds; a rollback, or a commit that fails,
   drops them. A run rolled back to its savepoint leaves none. So a joined run needs a transaction
   whose commit the framework sees, which is every transaction a framework helper hands to
   application code; one that is not is refused (Go and TypeScript: `INTERNAL` / `BEGIN`, logged
   as a bug; Java: `IllegalArgumentException`, as for auto-commit; Rust has no such transaction).

Per language (2026-12-20):

| | the connection load and execute are handed | who runs the after-commit functions |
|---|---|---|
| Go | `database.Conn` (was `*database.DB`): the five statement methods sqlc's `DBTX` asks for, so `dbq.New(db)`. `*database.DB` is one (the pool); in a joined run it is the savepoint. `Repository.Find(ctx, db, ...)`, `PlanOf(ctx, cx, auth, db, uc, cmd)` and its three siblings, `Defined.Plan(ctx, cx, auth, db, cmd)` and `Defined.PlanAuthorized(ctx, cx, db, cmd)` take it | every transaction the framework hands out is begun through the internal `dbtx.Own`, whose `Commit` runs them and whose `Rollback` drops them |
| Java | unchanged in signature: `Repository.find(Database db, ...)`. For the phases of a joined attempt the runner binds the caller's connection to its `Database`, and `db.dataSource().getConnection()` answers with it (closing it does nothing; ending the transaction through it throws). Framework code that begins a transaction of its own, or reads state that is no part of a use case (a flag, a lock, a session), takes `db.pooledDataSource()`, which is never bound | the connection every `Database` hands out: its `commit()` runs them, its `rollback()` and `close()` drop them. A joined run on a connection that is not a framework `Database`'s is an `IllegalArgumentException` |
| Rust | `&Reader<'_>` (was `&Db`): `reader.conn().await?` is the connection to run one statement on, a pooled one or the caller's. In a joined run the reader serialises its users, so the guard is for one statement. `UseCases::plan` and its variants take the reader as an argument | `Tx::commit` runs them after the database commit; `Tx::rollback`, a failed commit and dropping the `Tx` drop them. A run of its own uses the same queue |
| TypeScript | unchanged: `Db \| Tx`, the caller's `Tx` in a joined run (it already was; the savepoint is new) | the runner queues them through `Tx._afterCommit` (the framework's own member); `OwnedTx.commit()` runs them in order after the database commit, and `rollback()` or a failed commit drops them. A hand-made `Tx` without the member is refused |

**Go: the transaction's connection is sealed (2026-12-20).** `(*database.Tx).Conn()` returned the
`pgx.Tx`, whose `Commit` and `Rollback` a repository or a receiver's work could call. It returns a
`database.Conn` now, a type of the framework's own with no way to the transaction's end, and
`mail.Mails.Send`, `doclinks.Links.Write` and `push.Pushes.Publish` take the `*database.Tx` the
helper handed out, not a `pgx.Tx`. (`push.Pushes.PublishBatch` keeps the `pgx.Tx`: it is the
host's call, and a host begins its own transactions.) The analyzer `writeboundary` reports a write statement (`Exec`, `CopyFrom`, `SendBatch`)
on the `database.Conn` or `*database.DB` inside `Load`, `Execute` or an HTTP handler: the
connection a use case is handed is for reading.

## 5. Errors

`UseCaseError`: kind, code (`UPPER_SNAKE`), message (safe to show a caller), details (string
map). It implements core's `ServiceError` (MA item 8; http contract section 1), which is what the
HTTP layer maps, so `framework-http` does not depend on this module. Kinds and their HTTP status,
the same as the SDKs:

| Kind | Status |
|---|---|
| `VALIDATION` | 400 |
| `AUTHORIZATION` | 403 |
| `NOT_FOUND` | 404 |
| `CONFLICT` | 409 |
| `BUSINESS_RULE` | 409 |
| `INTERNAL` | 500 |

*Added 2026-12-03 (built in Go and in Java; in TypeScript too, `@seroni/usecase`).* An error also carries two things for the log that
a caller never sees, neither part of the message, the details or the HTTP envelope:

- **Where it was made**: the function, file and line that called the constructor (Go:
  `Error.Origin()`; Java: `UseCaseError.origin()`, read with `StackWalker`; TypeScript: the error's `origin`, set by
  its constructor function through `@seroni/core`'s error log helpers). An `INTERNAL` the
  runner makes from a failed step has none; its code is the step.
- **A cause** (Go: `Error.WithCause(err)`, found again with `errors.Is` and `errors.As`; Java:
  `UseCaseError.withCause(throwable)`, read with `cause()`; TypeScript: the not enumerable `cause` of a
  `UseCaseError`, given to `internalUseCaseError(code, cause)`). An `INTERNAL` is made with its cause
  instead of the cause being logged by hand beside it.

In Java `UseCaseError` stays a record: the origin, the cause and the reported mark are components
that `equals`, `hashCode` and `toString` leave out, so two errors a caller cannot tell apart are
equal wherever they were made, and the four-argument constructor still makes an error (its origin
is its caller).

The runner logs every `INTERNAL` it returns once, at `ERROR`, with the use case, the step and the
fields of the tracing contract's section 9 rule 7, and marks the error as reported (rule 8). This
includes an `INTERNAL` a use case returned itself, which before this was returned without a line.
An expected outcome is not logged at `ERROR`.

## 6. Events

A domain event is a record implementing `DomainEvent`, carrying `EventMetadata` and its own data
fields. Metadata, as in the SDKs:

| Field | Rule |
|---|---|
| event id | a TSID, generated |
| spec version | `1.0` |
| type | `{application}:{domain}:{aggregate}:{action}` |
| source | `{application}:{domain}` |
| subject | `{domain}.{aggregate}.{id}` |
| time | from the injected `InstantSource` |
| correlation id, principal id | from the `Context` |
| causation id, execution id | from the `Context` when present (M2a added both to `Context`, see core.md section 3) |
| message group | `{domain}:{aggregate}:{id}` by default |

The data payload is the record's own fields as JSON (Jackson 3, records only).

**One event, several steps (amendment 2026-12-04, Java).** A Java plan's steps each carry an
event, and one event instance may be carried by more than one step: the save of a registry row and
the start of a long run in the same plan (`started.addTo(plan, event)` after `Plan.save(row, repo,
event)`), because a long run's start in Java is a step with an event while Go's `started.Step()`
has none. The runner writes each event **instance** once, in the order it first appears, and the
use case's result is that event. Two distinct instances with equal fields are two events. Go is
unchanged: its plan holds its events apart from its steps.

## 7. The outbox

Events and audit rows are written to the `outbox_messages` table in the **same transaction** as
the aggregate. The table and the payloads are exactly those of the FlowCatalyst Java SDK
(`flowcatalyst-go/clients/java-sdk`: `migrations/postgresql/001_create_outbox_messages.sql`,
`JdbcOutboxDriver`, `CreateEventDto`, `CreateAuditLogDto`), so that in M3 the platform's outbox
processor reads them unchanged:

- the migration is the SDK's file, byte for byte, contributed by the framework's outbox module
  (module id `outbox`). The framework's migration runner needs the name `V0001__...`, so the file
  is stored as `V0001__create_outbox_messages.sql`; the content, and so the recorded checksum, is
  that of the SDK's `001_create_outbox_messages.sql`. An application that already ran the SDK's
  migration by other means has the table; it must not also run this module's migration;
- an event row has type `EVENT`, the event's message group, the `CreateEventDto` JSON payload,
  status `0`, and `client_id` set;
- the audit row has type `AUDIT_LOG` and the `CreateAuditLogDto` JSON: entity type and id of the
  **audit subject** (below), operation = the use case name, principal, time,
  correlation id, client. Command data is included only when the command implements
  `AuditData`, which returns the map to record.
- **The audit subject** *(amended 2026-12-20; it used to be "the first aggregate step", which
  made the subject depend on the order the steps were written in whenever a module's step was an
  aggregate step)*. In this order:
  1. the plan's **first aggregate step**, wherever it sits among the other steps. A framework
     module's step is never an aggregate step, whatever it writes;
  2. without one, the subject that a **module's step names**. One module names one: the long-run
     start (`LongRun` and the run's id, long-running-operations contract section 5). A workflow's
     start, resume and cancel name none, and neither do mail, metering and document links;
  3. without that, the first event's subject (`domain.aggregate.id`: the aggregate and the id).

  So a use case that saves an order and starts a long run or a workflow is audited as the order,
  whichever step was written first. An append may stand beside a step that names a subject without
  an aggregate step (the audit row has its subject); beside module steps that name none, a plan of
  appends is still refused. A step that names a subject without a type or without an id fails the
  run as `INTERNAL` / `INVALID_STATEMENT`, logged as a bug. The module seam that names a subject,
  built in all four languages 2026-12-20: Go `usecase.StatementNaming(cx, entity, write)`; Java
  `ModuleStep.statementNaming(context, entityType, entityId, write)`; Rust
  `ModuleStep::statement_naming`; TypeScript the `auditEntity` of a `ModuleStep`. Before this
  amendment the long-run start was an aggregate step in Go and Java (so it took the audit row when
  it was written before the application's aggregate), named nothing in Rust, and in TypeScript
  kept the subject when it was added first. Java's refusal of a plan of appends alone is made
  when the plan is built and is unchanged; the case "an append beside a module step" is not tested
  in Java.
- `clientCode` in both payloads is the `ClientId` value. (In FlowCatalyst mode the client id is
  the platform client's identifier.) *Amended 2026-11-18:* not when the context's client is
  `ClientId.PLATFORM` (`_platform`): then neither payload has a `clientCode` member, as a
  dispatch job (7a) and a push (push contract, amendment 17.17) of that context have none. The
  row's `client_id` column is still the `ClientId` value.
- The SDK's event payload has no field for the event time, the principal or the execution id.
  The row carries the event id as `deduplicationId`, and the principal and execution id as
  `contextData` entries (`principalId`, `executionId`) when present; the event time is not sent
  (the platform stamps it on ingest; `created_at` of the row is the write time).
- The SDK's table has `client_id VARCHAR(26)`, but a `ClientId` (a platform client identifier,
  `VARCHAR(100)` in the platform) may be up to 100 characters. The outbox module's second
  migration, `V0002__widen_outbox_client_id.sql`, widens the column to `VARCHAR(100)`; the first
  stays byte-identical to the SDK file. The platform's outbox processor does not read `client_id`.

- *Added 2026-11-06 (the operator):* when the `Context` has an actor (core contract section 3), the
  platform's DTOs have no field for it, so it rides in what is open. The event row's `contextData`
  gains `operatorId` and `operatorType` (after `principalId`, before `executionId`); the audit
  row's `operationData` gains `operatorId` and `operatorType` after the command's own data (and the
  audit row has an `operationData` even when the command has none). `principalId` stays the
  subject (the worker). Without an actor nothing changes, byte for byte: the existing conformance
  vectors are unchanged. An app's audit trail then reads "done by `operatorId` as worker `principalId`".

- *Added 2026-11-18 (no `clientCode` for the platform's context):* `_platform` is no platform
  client's identifier (core contract section 3), so a payload naming it named a client the platform
  cannot resolve. The platform's events batch (flowcatalyst-go `ResolveEventClient`, read
  2026-11-18) keeps an anchor credential's event with an unknown code platform-scoped and refuses
  the whole batch with `403` for any other credential; its audit batch answered `SKIPPED` for such
  an entry and stored nothing, and its outbox processor deleted a `SKIPPED` row as delivered, so the
  audit row of every use case run in the platform's context (a scheduled job's sweep, a receiver
  run whose delivery named no client, a request whose principal has no client) was lost. Without
  the member the platform stores the event and the audit row platform-scoped for an anchor (and, for
  an event, under the credential's one client for a credential confined to one). Rule, for every
  implementation: the event payload's `clientCode` and the audit payload's `clientCode` are written
  exactly when the context's (the entry's) client is not `ClientId.PLATFORM`, in the same place
  as before (the event's after `messageGroup`, the audit row's last); nothing else changes, byte
  for byte. The vectors' platform-context cases (`conformance/outbox/outbox.json` "dispatch jobs in
  the platform's context: no clientCode", `outbox-push.json` "pushes in the platform's context: no
  clientCode") have the event and audit rows without the member, and `payload_size` 25 bytes
  smaller. A client the application chose that the platform does not know (any code other than
  `_platform`) is still written as it is: that is the application's choice of `ClientId`, against
  this section's rule that it is a platform client's identifier. Built in Go first
  (`go/usecase/outbox.go`, 2026-11-18), then in Java the same day (`OutboxWriter`, the event and
  audit payloads): `OutboxConformanceTest` with `-Dconformance.update=true` writes `outbox.json`
  byte for byte as it was edited for Go (`outbox-push.json` is Go's, push contract 17); and in
  Rust the same day (`fw-usecase` `outbox.rs`, `EventPayload` and `AuditPayload`, whose
  `clientCode` is optional), whose outbox vector test compares these rows.
- *Amended 2026-12-03 (long-running operations contract, section 10a):* the long-run module also
  writes an event row, `{application}:long-run:run:ended`, with the same outbox writer, in the
  worker's transaction that ends a run. It is the one event the framework writes that no use case
  of the application emitted; its type has the shape of section 6.
- *Amended 2026-12-04 (metering contract, section 15): an outbox item as a plan step.* A framework
  module that owns an outbox row type of its own (the closed set: `USAGE`, the metering contract's
  usage record) adds the row to a plan as a step, built in Go as `usecase.ItemStep(OutboxItem{Type,
  ID, Payload}, written)`. The runner writes it in plan order, in the attempt's transaction, with the
  `Context`'s client in `client_id`, no message group and the trace context in `headers`; `written`
  is called once it is written. It is neither an aggregate step (never the audit row's subject) nor
  an append, so a plan of events and items with no aggregate step is allowed and not
  `APPEND_ONLY_PLAN`. At step 3 an item of an unknown type, without an id or with an id over 26
  characters, or without a payload, fails as `INTERNAL` / `INVALID_OUTBOX_ITEM`, logged as a bug; a
  failure to write it is `INTERNAL` with the step code `OUTBOX`. An application never makes one:
  it calls the module (`metering.Meters.Record`). Java built 2026-12-04 (below). Rust: `ModuleStep::item`. TypeScript: a
  `ModuleStep` of `@seroni/usecase` whose `write` has the stage `outbox`, added with `andStep`.
- *Amended 2026-12-04 (mail contract, section 15; coordinator ruling): a function run after the
  commit, as a plan step.* A framework module that counts or logs what a run wrote adds
  `usecase.AfterCommit(fn)` (Go, `fn func(ctx context.Context)`) to the plan: a step that writes
  nothing, is neither an aggregate step nor an append (so a plan of events and such steps is not
  `APPEND_ONLY_PLAN`), and whose `fn` the runner calls once, in plan order with the other such
  steps, after the run's transaction commits and before `Run` returns, with the run's context (the
  one `Run` was given, carrying the run's span), so a line logged with it carries `trace_id` and
  `span_id`. It runs for the attempt that committed only: never for an
  attempt discarded by a conflict, never when the run fails or rolls back. **In a joined run**
  (section 4a, item 7; amended 2026-12-20) `fn` runs after the **caller's** commit, not when the
  run's savepoint is released, and never when the caller rolls back; it then runs after the joined
  `Run` has returned, still with the run's context. *(Until 2026-12-20 it ran when the savepoint
  was released, so a mail sent with a direct driver went out for a transaction that then rolled
  back.)* A panic in `fn` is
  recovered and logged at ERROR, and the run stays committed; a nil `fn` does nothing. A `NoChange`
  plan has no steps, so it carries none. It is the modules' seam (the mail module's metric and log
  line); an application's after-commit work is a receiver of the event, not this. Java built
  2026-12-04 (below). Rust: `ModuleStep::after_commit` and `after_commit_async`, whose function is `'static` because it can outlive the run. TypeScript: the `afterCommit` of a `ModuleStep` (`@seroni/usecase`).
- *Amended 2026-12-04 (mail contract, sections 4 and 15): the item type `MAIL`, an item outside a
  run, and a group of steps.* The closed set of item types is `USAGE` and `MAIL` (Go
  `usecase.OutboxMail`, an outbound mail, delivered to `POST /api/mail/batch`); a mail row is written
  by the mail module's step (`mail.Mails.Mail`), and a failure to write it is `INTERNAL` with the
  step code `OUTBOX`. `OutboxWriter.WriteItem(ctx, tx, cx, item)` writes the row an item step
  writes (the same checks, no message group, the trace context in `headers`) in a transaction the
  caller owns, for a module that writes outside a use case (`Mails.Send`); an item the step would
  refuse is an error and nothing is written. `usecase.Steps(steps...)` is one value standing for
  several steps, which `NewPlan` puts in its place in order, so a module whose one thing needs two
  steps (a mail: its row, then its report after the commit) hands the caller one; a nil step in it
  is refused like any nil step. Java built 2026-12-04 (below). Rust: `ModuleStep::steps`.
- *Java (2026-12-04): the three amendments above.* A Java plan's steps each carry an event, so a
  module's step is a type of its own, `ModuleStep` (sealed: `Item`, `AfterCommit`, `Group`), made
  with `ModuleStep.item(OutboxItem, Runnable written)` (or without `written`),
  `ModuleStep.afterCommit(Runnable)` and `ModuleStep.steps(ModuleStep...)` (Go's `Steps`), and added
  with `Plan.andStep(step)`, which opens groups and places each step right after the event steps
  added so far (the plan's last component, `List<Plan.Placed> moduleSteps`, as appends and pushes are
  placed). An item is written after the appends and pushes of the step it follows, through
  `Sink.writeItem(tx, context, item)` (a default that throws, so a sink that does not know items
  fails at `OUTBOX`); `OutboxWriter.writeItem(tx, context, item)` is the same row in the caller's
  transaction and throws `IllegalArgumentException` for a malformed item. `OutboxItem(Type type,
  String id, String payload)` is a record whose type is the enum `OutboxItem.Type` (`USAGE`,
  `MAIL`), so an unknown type cannot be built: the runner's step-3 refusal (`INVALID_OUTBOX_ITEM`)
  covers the id (1 to 26 characters) and the payload (not empty), named by `OutboxItem.problem()`.
  An after-commit function is a `Runnable`, run after the attempt's connection is closed and before
  `run` returns, inside the run's span (Java's span travels in a `ScopedValue`, so a line logged in
  it carries `trace_id` and `span_id` through the `MDC`); a `RuntimeException` from it is logged at
  ERROR and the run stays `Committed`. In a joined run (section 4a) it is queued on the caller's
  connection when the savepoint is released and runs after the caller's `commit()`, with the span
  the run had when it queued it (the `ScopedValue` is bound again for the call, so the `MDC` still
  carries the run's `trace_id` and `span_id` though the run has returned). A null step is refused where the group or the step is made
  (`NullPointerException` from `List.copyOf`; inside `execute` that is `INTERNAL` / `EXECUTE`, as in
  Go). Tests: `ModuleStepTest`.
- *Amended 2026-12-04 (document-links contract, section 7 and decision 12, approved by the owner):
  a module's own statement as a plan step.* A framework module that writes a row of its own table
  with a use case's change (the document-links module: the link's row, and the revocation of a
  client's links, an `UPDATE`) adds the statement to the plan as a step, built in Go as
  `usecase.Statement(cx, write)`, `write func(ctx context.Context, tx *database.Tx) error`. The step
  is bound to `cx`'s client when it is made; at step 3 a statement made for another client than the
  run's fails as `INTERNAL` / `CROSS_CLIENT_WRITE` and one without a function as `INTERNAL` /
  `INVALID_STATEMENT`, both logged as bugs. The runner calls `write` once per attempt, in plan order,
  in the attempt's transaction (under the savepoint of a joined run), and classifies its error as an
  aggregate step's is classified: a serialization failure or deadlock is a conflict (the attempt runs
  again, `Execute` included, so the module makes a new step), a unique violation is `CONFLICT` /
  `UNIQUE_VIOLATION`, anything else `INTERNAL` with the step code `PERSIST`. It is neither an
  aggregate step (never the audit row's subject, never version-checked) nor an append, so a plan of
  events and such steps with no aggregate step is allowed and not `APPEND_ONLY_PLAN`. An
  application never makes one: it calls the module (`doclinks.Link.Step`, `doclinks.Links.Revoke`);
  its own rows are aggregates or appends. Java: the Java mail port settled how a Java plan carries a
  module's row, a `ModuleStep` (the Java note above), not `plan.andMail`; Java built the statement
  step with the document links (2026-12-04, below). Rust: `ModuleStep::Statement`. TypeScript: the `write` of a `ModuleStep`
  (`@seroni/usecase`, bound to its `client`; `CROSS_CLIENT_WRITE` for another), added with `andStep`.
- *Java (2026-12-04): the statement step.* `ModuleStep.Statement(ClientId client, ModuleStep.Write
  write)`, the fourth kind of the sealed `ModuleStep`, made with `ModuleStep.statement(Context,
  Write)` (bound to that `Context`'s client) and added with `Plan.andStep` like the others: placed
  right after the event steps added so far, and written there with the items, in the order the
  module steps were added. `Write` is `void write(Tx tx) throws SQLException`. At step 3, before the
  transaction begins, the runner refuses a statement made for another client than the run's
  (`INTERNAL` / `CROSS_CLIENT_WRITE`) and one whose function is null (`INTERNAL` /
  `INVALID_STATEMENT`, which only code outside NullAway's checks can make), both logged at ERROR as
  bugs; what the function throws is classified as an aggregate step's failure (`PERSIST`, a conflict,
  `UNIQUE_VIOLATION`). As in Go, a statement is not version-checked and never the audit row's subject.
  Unlike Go, a Java module step always follows a step of the plan (a Java plan begins with a step
  that carries its event), so a statement runs after the first step: before an aggregate's write
  only when the plan begins with `Plan.emit`. Tests: `StatementStepTest`.

Nothing in M2 reads the outbox; delivering it is the platform's job (M3).

## 7a. Dispatch-job rows (MA item 4, 2026-10-10)

A plan may also carry **dispatch jobs**: `plan.andDispatch(DispatchJob)`. They are written to
`outbox_messages` in the same transaction as the aggregates, events and audit row (after the events,
before the audit row), and the platform's outbox processor delivers them to
`POST /api/dispatch-jobs/batch`. A plan still needs at least one event; dispatch jobs never replace
it. Only the runner writes them.

*Amended 2026-12-03 (long-running operations contract, section 5):* the long-run module also writes
dispatch-job rows, with the same outbox writer, in the transaction of its start step and of each
worker step.

Facts this section is built on (platform Go source, read 2026-10-10):

- The processor claims rows with `status = 0` ordered by `message_group, created_at`, maps the
  `type` column to an endpoint by exact string (`DISPATCH_JOB` → `/api/dispatch-jobs/batch`;
  `internal/common/outbox.go`), and sends **each row's `payload` text unchanged** as one element of
  `{"items":[...]}` (`internal/outbox/http_dispatcher.go`). It never reads `client_id`, `headers` or
  `payload_size`; `message_group` is used only for per-group FIFO and is not copied into the body.
  Results are positional. A whole-batch `400` is terminal (`BAD_REQUEST`) and blocks a grouped row's
  group.
- The batch item (`internal/platform/shared/sdk/dispatch_jobs_batch.go`, `BatchItem`) has exactly:
  `id, externalId, kind, code, source, subject, targetUrl, payload, payloadContentType, dataOnly,
  eventId, correlationId, clientId, subscriptionId, serviceAccountId, dispatchPoolId, messageGroup,
  mode, sequence, timeoutSeconds, maxRetries, metadata, queue, descriptor` (and, read again
  2026-11-07, `clientCode` after `clientId`, `connectionId` and `idempotencyKey` at the end). Unknown keys are ignored
  silently; `metadata` is an **array** of `{"key","value"}` (an object fails the whole batch with
  `400 INVALID_JSON`, which is what the SDKs' object-shaped `metadata` does today). Platform
  defaults: `kind` `EVENT`, `payloadContentType` `application/json`, `dataOnly` false, `mode`
  `NEXT_ON_ERROR`, `sequence` 0 → 99, `timeoutSeconds` 0 → 30, `maxRetries` 0 → 3 (so an explicit 0
  cannot be sent for those three). `targetUrl` must be an absolute `http(s)` URL with a host and no
  user info (the platform's SSRF guard may refuse more, such as loopback addresses). `source` and
  `payload` are `NOT NULL` columns although the item fields are optional, so leaving them out fails
  the insert.
- Column limits (`msg_dispatch_jobs`): ids (`id`, `eventId`, `clientId`, `subscriptionId`,
  `serviceAccountId`, `dispatchPoolId`) `VARCHAR(17)`; `code`, `source`, `subject`, `externalId`,
  `correlationId`, `messageGroup`, `queue`, `descriptor` `VARCHAR(255)`; `payloadContentType`
  `VARCHAR(100)`.
- `clientId` is stored as given (a platform client **id**, at most 17 characters). *(2026-11-07: the
  batch endpoint now also accepts `clientCode`, `connectionId` and `idempotencyKey`; see the
  amendment below the payload.)*
- ~~The insert is `ON CONFLICT (id, created_at) DO NOTHING` with `created_at` set at ingest, so a
  redelivered batch can create a second job row.~~ *Superseded by the owner ruling of 2026-12-19:*
  the platform takes the job's `created_at` from its id, which is a TSID, so the insert's conflict
  key is the same for a repeat and a batch sent again is the **same** job, created once. The
  receiver's at-least-once rule still holds for redeliveries of that one job.

The row:

| Column | Value |
|---|---|
| `id` | the job's id (below) |
| `type` | `DISPATCH_JOB` |
| `message_group` | the job's message group, or null |
| `payload` | the batch item JSON below |
| `status` | `0` |
| `client_id` | the context's `ClientId` (as for event rows; the processor does not read it) |
| `payload_size`, `headers`, `created_at`, `updated_at` | as for event rows (`headers` null; amended 2026-12-03: in Go, a row of any type written inside a trace carries `{"traceparent","tracestate"}` there, [tracing contract](tracing.md) section 5; Java still writes null) |

The payload is the batch item. Written always: `id`, `kind`, `code`, `source`, `targetUrl`,
`payload`, `payloadContentType`, `dataOnly`, `correlationId` (the context's). Written only when set:
`subject`, `externalId`, `eventId`, `clientId`, `clientCode` (below), `subscriptionId`,
`serviceAccountId`, `dispatchPoolId`, `messageGroup`, `mode`, `sequence`, `timeoutSeconds`,
`maxRetries`, `metadata` (array form, insertion order, only when not empty), `queue`, `descriptor`,
`connectionId`, `idempotencyKey`, `scheduledFor`, `expiresAt` (amendment 2026-12-03, below), in that
order (the batch item's). **Never written**, because the batch endpoint ignores them: `headers`,
`retryStrategy`, `causationId`.

*Amended 2026-11-07 (fulfil-go fixes A1; platform Go source read the same day:
`dispatch_jobs_batch.go`, `client_code.go`, `job_connection.go`, `dispatchjob/keys.go`,
`internal/server/delivery_creds.go`):*

- **`clientCode`** is the context's `ClientId` value, written right after where `clientId` goes,
  when the job has no `platformClientId` and the context's client is not `ClientId.PLATFORM`
  (`_platform`). The platform resolves it as the events batch does (`ResolveJobClient`: an explicit
  `clientId` wins; an unknown code is `400 CLIENT_NOT_FOUND` for an anchor caller and `403` for
  others, each refusing the whole batch) and delivers the job with `X-FlowCatalyst-Client` and the
  envelope's `clientCode`, so the receiver's context is that client (flowcatalyst contract section 4).
- **`idempotencyKey`** (`DispatchJob.Builder.idempotencyKey`): not blank, at most 100 bytes of UTF-8
  (the platform's limit, counted in bytes after trimming). The platform keeps a key 7 days
  (`JobKeysRetention`), scoped by the application (the code's first segment) and the client; a later
  item naming a held key creates nothing and is answered with the holding job's id. Never derived
  from `externalId`: a shared reference must not silently merge two jobs.
- **`connectionId`** (`DispatchJob.Builder.connectionId`): a platform id (`[0-9A-Za-z_-]{1,17}`).
  The platform refuses the whole batch when it does not exist (`CONNECTION_NOT_FOUND`), is outside
  the job's client or application (`CONNECTION_SCOPE_MISMATCH`), or the job's subscription has
  another connection (`CONNECTION_MISMATCH`). A paused connection holds the job.
- **Who signs the delivery** (the platform's order, first that names an account decides): the
  subscription's own service account; the subscription's connection's account; for a job with no
  subscription, its own `connectionId`'s account; otherwise the **oldest active service account of
  the application named by the code's first segment**; otherwise the delivery goes out unsigned
  with a reason on the attempt.

`DispatchJob` (a record, built with `DispatchJob.builder(code, targetUrl)`) is validated when built
(`IllegalArgumentException`), so a row the platform would refuse terminally is never written:

- `code`: `{application}:{rest}`, the application segment `[a-z][a-z0-9-]*`, at most 255 characters
  (the platform confines an application-scoped caller by this first segment).
- `targetUrl`: absolute `http` or `https` URI with a host and no user info.
- `source`: default the code's application segment; 1 to 255 characters.
- payload: `payload(text, contentType)` or `jsonPayload(value)` (the framework's Jackson 3 mapper,
  content type `application/json`); default the empty JSON object `{}` (the column is `NOT NULL`).
- `kind`: `EVENT` or `TASK`, default **`TASK`** (ruling taken: a job the application creates itself
  is a task; the platform's own default, `EVENT`, describes jobs fanned out from events).
  `dataOnly` default false (the platform envelope, which the framework's receiver understands).
- `id` (*amended by owner ruling 2026-12-19*): **always a TSID**. Leave it unset and the writer
  generates one (13 Crockford base-32 characters, section 8). An application sets it only when it
  must know the id before commit, for example to store it on its own record, and then generates it
  with the framework's TSID generator (Go `boot.Ids().Generate()`, Java `boot.ids().generate()`,
  Rust `boot.ids().generate()`, TypeScript `boot.ids.generate()`). The builder accepts only a
  canonical TSID: 13 upper-case characters of the Crockford alphabet, the first at most `7` (what
  the generator makes; lower case and `8000000000000` decode but are refused). Anything else is
  refused with `id must be a TSID (13 upper-case Crockford base-32 characters, as the framework's
  TSID generator makes them): the platform reads the job's creation time from it and treats a
  repeated id as the same job` (`conformance/outbox/outbox.json`, `invalidDispatchJobs`). The
  reason: the platform reads the job's creation time from the id, and treats a repeated id as the
  same job, so a batch the processor sends again after a lost response creates nothing new; the
  receiver's `DispatchDelivery.once` (keyed on the job id) still runs the work once if that one job
  is delivered twice.
- platform ids (`eventId`, `subscriptionId`, `serviceAccountId`, `dispatchPoolId`, `connectionId`,
  `platformClientId` → `clientId`): `[0-9A-Za-z_-]{1,17}`. `platformClientId` is the platform's id,
  never derived from the `Context`: the framework's `ClientId` is a client code, which goes in
  `clientCode` instead (amendment above). Without either the job has no client, and with no pool
  named the platform uses `platform-DEFAULT-POOL`.
- `messageGroup`, `externalId`, `subject`, `descriptor`: 1 to 255 characters. `mode`: `IMMEDIATE`,
  `NEXT_ON_ERROR`, `BLOCK_ON_ERROR`. `queue`: `DEFAULT` or `HIGH_PRIORITY`. `sequence`,
  `timeoutSeconds`, `maxRetries`: at least 1 when set. `metadata`: keys not blank, at most 100.

`Sink` gained `writeDispatchJobs(tx, context, jobs)`, a default method that throws; a `Sink` that does
not support dispatch jobs fails the attempt at step `OUTBOX` when a plan carries one.

*Amended 2026-11-07 (fulfil-go port, item 16; the platform now takes these fields, verified in
flowcatalyst-go `internal/platform/shared/sdk/dispatch_jobs_batch.go`, `client_code.go`,
`job_connection.go` and `internal/server/delivery_creds.go`):*

- **The job's client.** When the job has no `platformClientId` and the context's client is not the
  platform client (`_platform`), the item carries `clientCode`: the context's client, written right
  after `clientId`'s place. The platform resolves it to its client (`ResolveJobClient`): an unknown
  code, or one the caller may not reach, refuses the whole batch (`400 CLIENT_NOT_FOUND` for an anchor,
  `403` otherwise), so a framework application's clients must exist on the platform. An explicit
  `platformClientId` wins and no `clientCode` is written. A job that names a client is delivered with
  `X-FlowCatalyst-Client: {clientId}:{clientCode}` (and `clientId`/`clientCode` in the envelope), so
  the receiver runs its handler in that client's context (flowcatalyst contract section 4b); a
  platform-scoped job is delivered without them and runs for `_platform`.
- **`connectionId`** (optional, `[0-9A-Za-z_-]{1,17}`): the connection the job is delivered through.
  Pausing the connection holds the job; with no subscription, the connection's service account signs
  the delivery. The platform refuses the batch when the connection does not exist, is outside the
  job's client and application, or is not the subscription's own connection. **Without it** (and with
  no subscription) the platform signs with the **oldest active service account of the application
  named by the job code's first segment** (`delivery_creds.go`, step 3), and sends the delivery bare
  when that application has none.
- **`idempotencyKey`** (optional, not blank, at most 100 bytes of UTF-8): the first job to name a key
  within its application (the code's first segment) and client is created; a later item naming it
  creates nothing and answers the first job's id. The platform keeps keys 7 days. It is set explicitly
  only, **never derived from `externalId`**: two jobs that share an external reference must not merge
  silently.
- Payload order: `... correlationId, clientId, clientCode, subscriptionId, ... queue, descriptor,
  connectionId, idempotencyKey` (the platform's `BatchItem` order for the two new fields). The
  conformance vector `conformance/outbox/outbox.json` has a client's jobs with `clientCode`, a job
  with both new fields, a platform-scoped job without `clientCode`, and the builder's refusals of the
  new fields.

*Amended 2026-12-03 (durable timers, owner ruling the same day; the platform takes both fields since
flowcatalyst-go `054aeaaf`, read in `internal/platform/shared/sdk/dispatch_jobs_batch.go`,
`jobInstant` and `jobFromItem`). Built in Go, then in Java on 2026-12-04 (`DispatchJob.Builder`,
`OutboxWriter`), and in TypeScript (`@seroni/usecase`, the job's `scheduledFor` and `expiresAt`; it runs
`outbox-timers.json`):*

- **`scheduledFor`** (Go `usecase.ScheduledFor(t)`; Java `DispatchJob.Builder.scheduledFor(Instant)`):
  the platform does not deliver the job before this instant. Absent: deliverable at once. This is the
  framework's **durable timer**: a deadline, a reminder or a process manager's timeout is a dispatch
  job to the application's own receiver, written in the use case's transaction and scheduled for the
  instant it is due. There is no second mechanism.
- **`expiresAt`** (Go `usecase.ExpiresAt(t)`; Java `expiresAt(Instant)`): the platform does not deliver
  the job after this instant; a job still undelivered then becomes `EXPIRED`.
- Both are written as `Instant.toString()` writes an instant (UTC, `Z`, a fraction of 0, 3, 6 or 9
  digits), which the platform parses as RFC 3339. Payload order: `... connectionId, idempotencyKey,
  scheduledFor, expiresAt` (the platform's `BatchItem` order).
- Checked when the job is built, because the platform refuses the whole batch otherwise
  (`400 VALIDATION`): `expiresAt` must be **after** `scheduledFor` when both are set ("expiresAt must
  be after scheduledFor"); in Go the zero time is refused ("scheduledFor must be an instant, not the
  zero time"; Java refuses `null`). The builder has no clock, so it does not compare either instant
  with now: the caller takes them from the injected clock, and a `scheduledFor` in the past is
  deliverable at once.
- **A timer cannot be taken back.** The framework has no cancel. The handler decides from the state
  it finds and answers `Ack` when there is nothing left to do (a no-change use case, section 3); an
  `idempotencyKey` keeps a use case that runs twice from setting the timer twice.
- **`dispatchPoolCode` and `connectionCode`** *(amended 2026-12-11, Go `usecase.DispatchPoolCode` and `usecase.ConnectionCode`)*:
  name a dispatch pool or connection by code instead of by platform id, written after `expiresAt` in the
  platform's `BatchItem` order (`... scheduledFor, expiresAt, dispatchPoolCode, connectionCode`). Each must
  be 1 to 100 non-blank characters and cannot be set together with its corresponding id option.
- Vectors: the scheduled and bounded jobs and the two refusals are in their own file,
  `conformance/outbox/outbox-timers.json` (same layout as `outbox.json`), written by Java's
  `OutboxConformanceTest` and compared by Go's `TestOutboxTimersVector` (and by TypeScript's `@seroni/usecase`
  tests). Not in `outbox.json`, as
  first planned: Rust's outbox test reads every case of that file and the Rust writer has no timers
  yet, so they move there when Rust builds them.
- **Java** (2026-12-04): `scheduledFor(Instant)` and `expiresAt(Instant)` on `DispatchJob.Builder`,
  the record's last two components, written by `OutboxWriter` as `Instant.toString()`. Java has no
  zero time: each setter refuses `null` with `IllegalArgumentException` ("scheduledFor must be an
  instant, not null"), at the call rather than in `build()`; `build()` refuses "expiresAt must be
  after scheduledFor". Take the instant from the injected `InstantSource`.

### Platform work found

- ~~The dispatch-jobs batch should accept `clientCode` and resolve it~~: done on the platform; the
  writer sends it since 2026-11-07.
- The Java, TypeScript and Laravel SDKs write `metadata` as an object, which the batch endpoint
  rejects with `400` for the whole batch, and write fields the endpoint ignores (`headers`,
  `retryStrategy`, and when this was read `scheduledFor`, `expiresAt`, `idempotencyKey`,
  `connectionId`, which the endpoint has taken since), and their default
  `maxRetries` is 5 against the platform's 3. Reported; the framework does not copy them.

## 7b. Declared job types (amendment 2026-12-18, owner ruling)

A dispatch job's code was a bare string at both ends: the sender wrote it into the job, the receiver
wrote it again into its registration and chose the payload type on its own. A typo, or a payload type
that differs, compiled and failed only at delivery (no handler, or a decode failure). A **job type**
binds the code to the payload type once, and both ends use it. Built in Go on 2026-12-18 (below), and in
TypeScript the same day (`jobType(code, schema)` and `JobType` in `@seroni/usecase`, `receivers.onJob`,
`definitions.jobTypes` and the module's `jobTypes()` in `@seroni/logres`, rule 10); Java and Rust follow from these
rules. Only behaviour is normative here; each language
writes the API in its own idiom (AGENTS.md, ruling of 2026-12-17).

1. **What it is.** A job type is a value of the application holding a code and a payload type,
   declared once, where the payload type is declared (a package-level variable, a constant, a static
   field). The payload is that type written as JSON, exactly as the builder's JSON payload writes a
   value (Go `usecase.JSONPayload`, Java `jsonPayload`). A job whose payload is not JSON has no job
   type: it is built with the builder of section 7a, which stays.
2. **The code.** `^[a-z][a-z0-9-]*(:[A-Za-z0-9._-]+)+$`, at most 255 characters: the application's
   segment (section 7a), then one or more segments of `[A-Za-z0-9._-]`. It is the meet of three rules
   that already hold: the builder's (section 7a), an exact handler pattern's (flowcatalyst contract
   section 4: segments `[A-Za-z0-9._-]+`, never `*`), and the `X-Event-Type` header's
   (`[A-Za-z0-9._:-]{1,255}`). So every job type's code is one the builder accepts and one a receiver
   can register exactly; a pattern is never a job type.
3. **Checked where it is declared.** A refused code is refused by the declaring call, and never
   reaches a job, a row or a registration. The error is the language's own (an error value, an
   exception); its words need not agree across languages, but it names the code and the rule. A
   declaration that panics or throws during initialisation is allowed only where the language makes a
   bad literal visible before that: Go has both `usecase.NewJobType[T](code) (JobType[T], error)` and
   `usecase.MustJobType[T](code)` for a package-level variable, which panics, and the `seronivet`
   analyzer `mustliteral` reports a refused literal, or an argument that is not a constant, at
   `make vet`, as it does for `event.MustType`.
4. **Making a job.** The job type makes a job from a target URL, a payload of its type and the
   options of section 7a (`JobOption`s in Go). Every option is checked as the builder checks it, with
   the builder's words. Setting the payload through an option (Go `JSONPayload` or `TextPayload`) is
   refused, because the payload is the argument. A job type that was never declared (Go: the zero
   value) makes no job and is refused (Go `usecase.ErrZeroJobType`).
5. **The row is identical.** The job, and so the outbox row (every column, the payload text and its
   size), is byte for byte the one the builder writes for the same code, target, JSON payload and
   options. Nothing about delivery changes, and the platform cannot tell the two apart. A language
   proves it by writing the dispatch jobs of `conformance/outbox/outbox.json` and
   `conformance/outbox/outbox-timers.json` whose payload is JSON through job types and comparing
   the rows with the vectors (Go `TestOutboxVectorThroughJobTypes`); no vector changes.
6. **Receiving.** The receiver registers a handler for a job type on the default endpoint or on a
   named one (Go `logres.OnJob`, `logres.OnJobNamed`). It registers **exactly** the job type's code,
   as an exact entry in the endpoint's table (flowcatalyst contract section 4, "Declared job
   types"), never a family, and decodes the data into the job type's payload type. Everything else
   is the dispatch receiver's: the signature, the context, the answers, the timeout. Data that does
   not decode gets the answer a typed pattern handler gives (`422`, `FlowCatalyst-Outcome: reject`,
   "the data of {type} does not decode into {payload type}"), and a second handler for the code on
   the same endpoint is the duplicate error of a pattern.
7. **One code, one payload type.** Within an application a code has one payload type, across the
   job types its definitions declare and those its receivers take. A second payload type for a code
   is refused at start-up: a declaration twice by `Build` (a problem, "duplicate job type, already
   declared by module '{module}'"), a registration with another payload type by the registration
   call, which fails the build function. The same job type received on several endpoints is
   allowed. How two payload types are compared is the language's (Go compares the type's name as
   `%T` prints it).
8. **The list.** The application gives the module its job types; the module holds the list, and
   nothing is found by scanning or kept in a global registry. A job type the application receives is
   in the list through its registration and is not declared again (writing it twice would be a list
   that can drift from the handlers). A job type the application only sends (to another application,
   or to an address outside the platform) is declared in its definitions (Go
   `d.Definitions(module).JobTypes(types...)`) to be listed; its code must start with the
   application's code, because the platform creates a job only under the code of the application
   that sends it (section 7a), and the zero job type is refused. Sending does not require a
   declaration: the write path does not depend on the module, and a check at send time would need
   the module in every use case or a registry. The list (Go `Platform.JobTypes()`) has one entry per
   code: the code, the payload type's name, the declaring module (none when only received) and the
   receiving endpoints (none when only sent), sorted by code. It is complete once the receivers are
   sealed. It is for the docs, and later the admin pages and the definition sync; the sync sends
   nothing for it yet.
9. **What stays string-based.** The builder of section 7a and the pattern handlers (Go
   `NewDispatchJob`, `OnDispatch`, `OnDispatchNamed`, `OnDispatchRaw`) stay, for a code built at run
   time, a payload that is not JSON, and a pattern. The framework's own jobs keep their built codes
   (`{app}:workflow:{kind}`, the long-run and client-lifecycle jobs). Event types are not job types:
   they have their own typed value (section 6).
10. **TypeScript.** A TypeScript job type takes a **schema** as its payload type, since a type does
    not exist at run time: the sender's payload is the schema's type, and the receiver decodes the
    data with the schema, answering a failure as rule 6 says.

As built in Go (2026-12-18): `usecase.JobType[T]` with `Code`, `IsZero`, `PayloadType` and `Job`;
`usecase.NewJobType`, `usecase.MustJobType`, `usecase.ErrInvalidJobType`, `usecase.ErrZeroJobType`;
`usecase.AnyJobType`, the interface a list of job types holds (only a `JobType` implements it);
`logres.OnJob`, `logres.OnJobNamed`, `logres.Definitions.JobTypes`, `logres.Platform.JobTypes` and
`logres.JobTypeEntry`. The application template keeps the string form until a framework release
has job types, because it builds against released versions.

## 8. Ids

`Ids` (core) generates TSIDs: 13 Crockford base-32 characters, time-ordered, optionally with a
prefix (`ord_0ABC...`). Monotonic within one `Ids` instance (the framework provides one per application): when the clock
does not advance or goes backwards, the generator continues from the last value instead of
repeating or going back; more than 4096 ids in one millisecond borrow the next one.

## 9. Reads

Outside use cases, screens and lists read through plain typed queries on the database instance;
they do not load aggregates. M2a provides a small JDBC helper (prepare, bind typed values, map
rows to records); M2b replaces hand-written mapping with generated code.

## Conformance vectors (2026-10-18)

`conformance/usecase/scenarios.json` (56 scenarios, written by `UseCaseScenariosConformanceTest` against
PostgreSQL): the phase order and which phases run (section 3a), conflicts under `fail` and `retry`,
SQLSTATE `40001`, `40P01` and `23505`, every step code (`VALIDATE` through `COMMIT`, `BEGIN` included),
`CROSS_CLIENT_WRITE`, `INTERRUPTED`, and the joined runs of section 4a (commit and rollback by the caller,
the savepoint, a retry on the caller's transaction, the auto-commit argument error, and since 2026-12-20 a
run that edits the row the caller inserted in the same transaction and a second run on the record the first
changed). The sink's events stand for
the outbox rows (`outbox/outbox.json` covers the rows themselves). Not in the contract and not in the vector:
the joined run names its savepoint-release step `SAVEPOINT`, and a repository that affects more than one row is
`INTERNAL`/`PERSIST`. The codes `PERMISSION_REQUIRED` and `NOT_AUTHORIZED` do not exist in the Java framework
(`Authorize` is an application check; the application picks the error), so the vector has no such case.
