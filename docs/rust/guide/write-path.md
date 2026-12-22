# Rust: the write path

`fw-usecase` is the Rust counterpart of `framework-usecase` ([contract](../../contracts/write-path.md),
Java guide [The write path](https://docs.flowcatalyst.tech/framework/core/write-path/)): use cases, the runner that applies a plan in one
transaction with optimistic locking and client scoping, and the outbox rows (events, audit rows,
dispatch jobs) in the FlowCatalyst SDK's shape. The full example is `rust/examples/orders-demo`,
the Java demo on the Rust framework ([the design's walk-through](../orders-showcase.md)).

## Aggregates: `Fresh` and `Loaded`

The aggregate holds what its rules need; the client and version are the framework's. A new
aggregate is `Fresh::new(ctx, value)` (the context's client, inserted with version 1); one a
repository found is `Loaded` (the row's client and version). `Plan::save` inserts a `Fresh` and
updates a `Loaded`: the type decides, not `version == 0`. The orders demo models the states as
types, so lines can only be added to an open order:

```rust
let (order, line_count) = order.try_map(|o| match o {
    Order::Open(open) => {
        let open = open.with_line(line.clone());
        let count = open.lines().len();
        Ok((Order::Open(open), count))
    }
    Order::Cancelled(_) => Err(not_open()),        // the match must handle it
})?;
```

## Use cases

A use case is a trait implementation. `authorize` has no default, so a use case without an
authorisation step does not compile; `execute` receives an `Authorized` command, which only the
runner can make; a success is a `Committed` event, which only the runner can make.

```rust
impl UseCase for PlaceOrderUseCase {
    const NAME: UseCaseName = UseCaseName::of("place-order");     // checked when the crate compiles
    type Command = PlaceOrder;
    type Event = OrderPlaced;

    async fn authorize(&self, ctx: &Context, _cmd: Valid<'_, PlaceOrder>) -> Result<Grant, UseCaseError> {
        principal_required(ctx)
    }

    async fn execute<'a>(&'a self, ctx: &'a Context, cmd: Authorized<'a, PlaceOrder>, _db: &'a Reader<'_>) -> Result<Plan<'a, OrderPlaced>, UseCaseError> {
        let id: OrderId = self.ids.next();
        let order = Fresh::new(ctx, Order::Open(OpenOrder::place(id.clone(), cmd.customer.clone())));
        let event = OrderPlaced { meta: self.events.metadata::<OrderPlaced>(ctx, id.as_str()), order_id: id, customer: cmd.customer.clone() };
        Ok(Plan::save(order, &self.repo, event))
    }

    fn audit_data(&self, cmd: &PlaceOrder) -> Option<AuditData> {
        Some(AuditData::new().with("customer", cmd.customer.as_str()))
    }
}
```

Run it with `use_cases.run(&uc, &ctx, command).await`: `Ok(Committed<Event>)` or
`Err(UseCaseError)`. `UseCases::build(boot, &databases)` builds the runner on the default database
instance; `OutboxModule` contributes the outbox migrations.

Commands hold domain values parsed at the edge (`PlaceOrder::parse`, `AddLine::parse` in the demo),
so `validate` (optional) has little left to check. Plans: `Plan::save`, `Plan::delete`,
`Plan::emit`, then `and_save`, `and_delete`, `and_emit` (each with its event) and `and_dispatch`.

## Reading in a use case: the `Reader`

`load` and `execute` are handed a `&Reader<'_>` (from `seroni_db`), and a repository's
`find(&self, db: &Reader<'_>, client, id)` reads through it. A repository asks the reader for a
connection and runs **one statement** on it:

```rust
let row = sqlx::query!(/* ... WHERE id = $1 AND client_id = $2 */ id as &OrderId, client as &ClientId)
    .fetch_optional(&mut *db.conn().await?)
    .await?;
```

In a run of its own the reader hands out a connection from the pool. In a run joined to a
caller's transaction (below) it hands out the caller's connection, so the same `find` sees what the
caller wrote. Read through the reader you were given, and pass it on to the repositories you call;
a database handle the use case kept would read on the pool, outside the transaction. The guard from
`conn()` is for one statement: do not hold it while you call `conn()` again, which waits forever in
a joined run (there is one connection, and reads started together, as with `join!`, take turns).
A read in a handler outside a use case is `repository.find(&db.reader(), &client, &id)`.
Composing plans is the same: `UseCases::plan(&uc, ctx, auth, db, &cmd)` and its three siblings take
the reader of the use case that composes them.

## What the runner does

One attempt: validate, authorize, execute, the client check (a planned write for another client's
aggregate is `INTERNAL`/`CROSS_CLIENT_WRITE`), then in one `READ COMMITTED` transaction on the default
instance: the writes in plan order, the events in step order, the dispatch jobs, one audit row,
commit. The failure table is the contract's:

| Failure | Result |
|---|---|
| a phase's own rejection | that error |
| row count 0 from `update`/`delete`, SQLSTATE `40001` or `40P01` | conflict: the policy (`Fail` gives `CONFLICT`/`STALE_AGGREGATE`; `ConflictPolicy::retry(n, backoff)` runs again from the start, 2 to 10 attempts, waiting `backoff` times 0.5 to 1.5) |
| `23505` | `CONFLICT`/`UNIQUE_VIOLATION`, details `constraint`, not retried |
| anything else, or a panic | `INTERNAL` with the step's code: `VALIDATE`, `AUTHORIZE`, `LOAD`, `EXECUTE`, `BEGIN`, `PERSIST`, `OUTBOX`, `AUDIT`, `COMMIT` (a joined run: `BEGIN` for the savepoint, `SAVEPOINT` for its release); the cause is logged, never put in the message |

A use case that changes nothing returns `Plan::no_change()`: no transaction is opened and nothing
is written. A step that wants something to happen only after the commit (a metric, a mail sent with
a direct driver) is `ModuleStep::after_commit(f)` or `after_commit_async(f)`, added with
`Plan::and_step`: `f` is `'static`, owns what it uses, runs once and in plan order after the commit,
and not for a run that failed or was retried. A panic in it is caught and logged, and the run stays
committed.

A phase meeting an unexpected failure returns `UseCaseError::failure(e)` (or uses `?` on a
`sqlx::Error`); the runner turns it into the row above. Every failed attempt rolls back. The
runner records `fw_usecase_runs_total{usecase,outcome}` and `fw_usecase_duration_seconds{usecase}`.

## Running inside the caller's transaction

`use_cases.run_joined(&uc, &ctx, command, &mut tx)` (and `run_loaded_joined`, and the `_with`
forms that take a `ConflictPolicy`) runs the same attempt on a `Tx` that the caller owns, for work
that must commit with something else: the dispatch handler that records a job as done
(`Delivery::once`) and runs a use case in the same transaction. Contract section 4a has the rules; in Rust:

- **The savepoint comes first.** After `validate` and `authorize` (no database) the runner takes a
  savepoint, then `load`, `authorize_loaded` and `execute` run under it, then the writes, the events
  and the audit row, and the savepoint is released. A failure at any step, a rejection, a no-change
  result or a panic rolls back to the savepoint, so the caller's earlier work stays and its
  transaction is usable, also after a read that failed with a SQL error. `BEGIN` is the step when the
  savepoint cannot be taken (the caller's transaction is already aborted), `SAVEPOINT` when it
  cannot be released.
- **Reads join.** The `Reader` the use case is handed is the caller's connection: a run sees the
  caller's uncommitted writes and those of an earlier joined run, and takes **no second connection**
  from the pool, so a pool whose connections are all held by callers does not wait on itself.
- **The runner never commits or rolls back the caller's transaction.** `Ok` means "applied in your
  transaction".
- **After-commit functions wait for the caller's commit.** They are queued on the `Tx` when the
  savepoint is released, and `Tx::commit` runs them, in order, once the database commit has
  succeeded, so after `run_joined` has returned. `Tx::rollback`, dropping the `Tx`, a commit that
  fails and a run rolled back to its savepoint drop them. Every `Tx` is the framework's type and its
  `commit` runs the queue, so there is no joined transaction for the runner to refuse.

```rust
let done = delivery
    .once(&db, HANDLER, async |tx| use_cases.run_joined(&flag, &ctx, FlagSampleItem { id }, tx).await)
    .await;                                               // commits, then runs the after-commit functions
```

`once` answers `Once::Ran(value)` or `Once::AlreadyDone`. When the use case fails, nothing is kept, the job's
record included, and the answer is `OnceError::Work(error)`: a redelivery runs it again.

## Events and the outbox

An event is a struct with `#[derive(Serialize)]`, its metadata `#[serde(skip)]`, and a
const-checked type:

```rust
impl DomainEvent for OrderPlaced {
    const TYPE: EventType = EventType::of("orders:sales:order:placed");
    fn metadata(&self) -> &EventMetadata { &self.meta }
}
```

`Events::metadata::<E>(ctx, subject_id)` fills the id, time, source, subject, message group and the
context's ids. The rows are the Java writer's **byte for byte**: the vectors in
`conformance/outbox/` are written by the Java `OutboxWriter` and the Rust tests compare every
column, the payload text and its size. Null fields are left out of the event data (the Java
`NON_NULL` inclusion), so an `Option` field needs no attribute.

Times are `jiff::Timestamp` from the application's clock: `EventMetadata::time()` and
`AuditEntry::performed_at`, written into the audit payload as Java's `Instant.toString()`
(`instant_text`). A time field in event data takes `instant_serde`, so it is written as Jackson
writes an `Instant` (from the conformance test's event):

```rust
    /// Java's form, as Jackson writes an `Instant` (jiff's own serde form trims the fraction).
    #[serde(with = "instant_serde")]
    placed_at: Timestamp,
```

`DispatchJob::builder(code, target_url)` builds a dispatch job with the Java builder's rules and
messages (also in the vectors); `build()` returns `Err` for a job the platform would refuse.
*Amended 2026-11-07 (the fulfil-go fixes, item A1, kept equal to the Java writer):* the writer names
the context's client as `clientCode` unless the job has a `platform_client_id` or the client is
`PLATFORM_CLIENT` (`_platform`), and the builder takes `connection_id` and `idempotency_key` (not
blank, at most 100 bytes; explicit only). *Amended 2026-11-18 (write-path contract section 7):* an
event or an audit row written in the context of `PLATFORM_CLIENT` names no client either (no
`clientCode`); the row's `client_id` is still `_platform`.

## Where Rust differs from Java

- `Fresh`/`Loaded` instead of `client()` and `version()` on the aggregate.
- `INTERRUPTED` does not occur: a caller that drops the `run` future cancels the attempt and the
  transaction rolls back.
- The audit entity type is the aggregate type's name without its module path (Java: the simple class
  name); `Aggregate::entity_type` can override it.
- Load-once is not checked (the design's debug-build count is an open ruling).
