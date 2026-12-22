---
name: flowcatalyst-events-and-dispatch
description: Use when an application built on the FlowCatalyst framework must tell another system that something happened, react to an event, queue work for after the commit, or do something later (Go `usecase` and `logres`, Java `seroni-data` and `seroni-logres`, Rust `seroni-usecase` and `seroni-logres`, TypeScript `@seroni/usecase` and `@seroni/logres`). Covers declaring an event type, a dispatch job in a plan, a receiver, a named dispatch endpoint for a subscriber or a process manager, acknowledging a delivery, idempotent handlers, syncing definitions to the platform, and durable timers.
---

# Events, dispatch jobs and receivers

A use case never calls another system. It returns a plan, and the runner writes the event, any
dispatch jobs and the audit row to the table `outbox_messages` in the transaction that saves the
change. The platform's outbox relay reads those rows, and the platform posts signed deliveries back
to your **receivers**. The framework writes the outbox and never delivers it, and a delivery can
arrive more than once.

Events, the outbox, dispatch jobs and timers: <https://docs.logres.io/framework/core/events-and-outbox/>.
Receivers: <https://docs.logres.io/framework/logres/receivers/>.
Definitions and the sync: <https://docs.logres.io/framework/logres/module/>.

## Before you start

1. Find a receiver and its definitions in the application and copy their shape. Worked examples: Go
   `go/logres/examples/receivers-demo` and `tickets-trial`, Java `java/examples/tickets-trial`, and
   TypeScript `src/sample-items/review.ts` in the service `seroni new --lang ts` writes.
2. Choose the mechanism from the table below; most mistakes here are a wrong choice.
3. The event or the job is written by a use case: see the skill `flowcatalyst-use-case`.

## Which one

| You need | Use |
|---|---|
| Another system, or another module, to know that something happened | a domain event in the plan; each consumer has its own subscription |
| Work done after the commit, with retries (a call that may fail) | a dispatch job in the plan, delivered to a receiver |
| Something later: a deadline, a reminder, a timeout | a durable timer (below) |
| A process in your own service that waits for a person, a callback or a deadline, then branches | a durable workflow: the skill `flowcatalyst-workflow` |
| A process driven by events that several systems publish, in any order | a process manager (<https://docs.logres.io/framework/core/process-managers/>); the platform keeps its state |
| Work a caller waits minutes for (an export, an import, a bulk change) | a run: the skill `flowcatalyst-long-run` |

## The parts

An event type is `application:domain:aggregate:action`, each segment `[a-z][a-z0-9-]*`. A job's code
starts with the application's code, and its target is an absolute URL. A job reaches the handler
registered for its code, as an event reaches the handler registered for its type.

| Part | Go | Java | Rust (`seroni-usecase`, `seroni-logres`) | TypeScript (`@seroni/usecase`, `@seroni/logres`) |
|---|---|---|---|---|
| Event type | `event.MustType("orders:sales:order:placed")` | `new EventType("orders", "sales", "order", "placed")` | `EventType::of("orders:sales:order:placed")` | `eventTypeCode("orders:sales:order:placed")` |
| Job type | `usecase.MustJobType[T](code)`, `jobType.Job(url, payload, opts...)`, `logres.OnJob(fc.Receivers(), jobType, h)` | `JobType.of(code, Payload.class)`, `jobType.builder(url, payload)...build()`, `receivers.onJob(jobType, h)` | `JobType::<T>::of(code)` in a `const` (a bad code does not compile), `jobType.job(url, &payload)...build()`, `receivers.on_job(&jobType, h)` | `jobType(code, schema)`, `jobType.job(url, payload, options)`, `receivers.onJob(jobType, h)` |
| Job in a plan | `usecase.NewDispatchJob(code, url, opts...)` (a code built at run time, a payload that is not JSON), `plan.Dispatch(job)` | `DispatchJob.builder(code, url)...build()`, `plan.andDispatch(job)` | `DispatchJob::builder(code, url)...build()`, `plan.and_dispatch(job)` | `createDispatchJob({...})`, `andDispatch(plan, job)` |
| Handler, default | `logres.OnDispatch(fc.Receivers(), pattern, h)` | `receivers.onDispatch(pattern, h)` | `receivers.on_dispatch(pattern, h)` | `receivers.onDispatch(pattern, h)` |
| Handler, named | `logres.OnDispatchNamed(fc.Receivers(), endpoint, pattern, h)` | `receivers.onDispatch(endpoint, pattern, h)` | `receivers.on_dispatch_named(endpoint, pattern, h)` | `receivers.onDispatchNamed(endpoint, pattern, h)` |
| Own target URL | `fc.DispatchTarget(endpoint)` | `receivers.dispatchTarget(endpoint)` | `receivers.dispatch_target(endpoint)` | `receivers.dispatchTarget(endpoint)` |
| Definitions | `d.Definitions(mod).EventTypeOf(...)`, `logres.NewSubscription(...).InPool(pool)` | `Definitions.in(app.module(id)).eventType(...)`, `Definition.Subscription.of(...).inPool(pool)` | `Definitions::new()`, `defs.module(id).event_type(...)`, `SubscriptionDef::new(...).in_pool(pool)`, `defs.catalog(...)`, `SyncCommand::new(platform, catalog)` | `DefinitionsCatalog` + `PlatformClient` |

**A job with a fixed code and a JSON payload is a job type**, declared once next to
its payload type: the sender's `JobType.Job` and the receiver's `logres.OnJob` (`logres.OnJobNamed`)
use the one value, so a misspelt code or another payload type does not compile instead of failing at
delivery. The row is the one `usecase.NewDispatchJob` writes; keep that string form for a code built
at run time, a payload that is not JSON, or a pattern. `Platform.JobTypes` lists the received ones;
declare one you only send with `d.Definitions(mod).JobTypes(...)`. A code has one payload type. TypeScript's payload type is a schema (`jobType(code, schema)`, lint rule `job-type`; sent-only ones in `definitions.jobTypes`, listed by the built module's `jobTypes()`).

A named endpoint is `POST {logres.receivers.path}/dispatch/{endpoint}` (prefix `/fc` by
default), its name `[a-z0-9][a-z0-9._-]{0,63}`; a subscription's target is that path on
`logres.subscription-target-base-url` (the settings are `logres.*`; the older spelling `flowcatalyst.*` is still read, with a warning). A job (or timer) to your own endpoint targets what
`Platform.DispatchTarget` (Java `Receivers.dispatchTarget`, Rust `Receivers::dispatch_target`,
TypeScript `receivers.dispatchTarget`) returns: ask once during wiring and pass the string to the use case. In Go `d` is
`logres.Declare(app)` and `fc` is `logres.Build`.

## Answering a delivery

| The handler | Go | Java | Rust (`DispatchResult`) | TypeScript | The platform then |
|---|---|---|---|---|---|
| did the work, or nothing left to do | `Ack{}` | `DispatchResult.ack()` | `DispatchResult::Ack` | `ack` | completes the job |
| cannot take it yet; wait will end | `Defer{Delay: d}` | `DispatchResult.defer(d)` | `DispatchResult::Defer(d)` | `defer(ms)` | tries later; no attempt spent |
| can never succeed (bad payload, gone) | `Reject{Reason: r}` | `DispatchResult.reject(r)` | `DispatchResult::Reject(r)` | `reject(reason)` | fails the job for good |
| hit a failure that may pass | returns error | throws | `Err(msg)` | returns `err` / throws | retries with backoff |

A handler that writes runs its use case inside `once`, so the job record and use-case rows commit
together and a repeat is skipped (in a handler pass `ctx, d.Meta, db`):

```go
res, err := logres.Once(t.Context(), deliveryMeta("dj_1"), r.db, "mark-paid", func(ctx context.Context, tx *database.Tx) (string, error) {
	done, err := r.d.RunJoined(ctx, r.cx, paidCmd{ID: "inv_1"}, tx)
	if err != nil { return "", err }
	ev, _ := done.Event()
	return ev.ID, nil
})
```

In Java use `d.once(db, name, work)` with `useCases.run(useCase, context, command, Tx.of(connection))`; in Rust `delivery.once(&db, name, async |tx| use_cases.run_joined(&uc, &ctx, cmd, tx).await)`; in TypeScript `delivery.once(db, name, tx => runner.runJoined(...))`. **Work that fails is not done**: return the use case's result
from the work. A failure rolls all of it back, the job's record included, and comes out as `OnceResult.Failed` (Java),
`OnceError::Work` (Rust) or an `err` (TypeScript, Go's `error`): `reject` one that can never succeed, else fail the delivery.

A delivery carries the job's **context data**, the `{key, value}` strings of its event (or a direct
job's metadata) in order: Go `DeliveryMeta.ContextValue(key)`, Java `DispatchDelivery.contextValue(key)`,
Rust `DeliveryMeta::context_value(key)`, TypeScript `delivery.contextValue(key)` give the first value.
It is empty for a data-only subscription and from a platform older than 2026-12-10: reject only when useless without it.

## Durable timers

A deadline, a reminder or a process manager's timeout is a dispatch job to your own named endpoint
that the platform holds until it is due, added to the plan so that it commits with the change that
needs it. `due` comes from the injected clock (Java `InstantSource`, Rust `Clock`):

```go
var ShipmentOverdue = usecase.MustJobType[OverdueCheck]("acme:logistics:shipment-overdue")
reminder, err := ShipmentOverdue.Job(target, OverdueCheck{ShipmentID: "shp_1"}, usecase.IdempotencyKey("overdue-shp_1"),
	usecase.ScheduledFor(clock.Now().Add(48*time.Hour)), usecase.ExpiresAt(clock.Now().Add(72*time.Hour)))
```
```rust
let job = DispatchJob::builder("orders:sales:payment-reminder", &reminders)
    .scheduled_for(due).expires_at(due + SignedDuration::from_hours(24))
    .idempotency_key(&format!("remind:{}", cmd.id)).build()?;
```

Java: `jobType.builder(target, new OverdueCheck(id)).scheduledFor(due)...build()` for a job type, or `DispatchJob.builder(...).scheduledFor(due).expiresAt(due.plus(Duration.ofHours(24))).idempotencyKey(...).build()`; TypeScript: the same options to a job type's `job(target, payload, options)`, or `createDispatchJob({ code, targetUrl, scheduledFor: due, expiresAt, idempotencyKey })`.

## Rules

- **One named endpoint per independent subscriber or process manager**, each with its own subscription
  (and pool where it needs its own pace). Never call unrelated consumers one after another in one handler:
  they would share one result, retry budget, timeout and ordering lane, so one's failure repeats or blocks the other.
- **Every handler is safe to repeat.** The platform learns the outcome only from your answer, so a
  lost answer means a second delivery. Use `once`, or a use case that decides from the stored state.
- **A repeat that finds nothing to do is no change and an ack.** Return Go `usecase.NoChange[E]()`,
  Java `Decision.noChange()`, Rust `Plan::no_change()`, or TS `noChange()`, never a business-rule error.
- **Give each step in a handler its own `once` name.** The record is keyed by the name and the job
  id, so a second step under the same name is skipped.
- **A call made inside the work is not undone by a rollback.** Send the job id as the other system's idempotency key.
- **Reject only what can never succeed, and fail only what may pass.** An error for a bad payload
  spends every attempt; a reject for a database blip needs an operator to requeue the job.
- **A use case run by a receiver admits the service principal** (Go `usecase.RequireService(cx)`,
  Java `Authorize.SERVICE`, Rust `Grant::require_service(ctx)`, TS service grant) and passes a retry
  conflict policy to the runner (`usecase.WithConflictPolicy`, Java `ConflictPolicy.retry`, Rust
  `run_joined_with(..., ConflictPolicy::retry(...))`, TS `retryOnConflict`). A handler has no user.
- **Declare every event type, subscription and dispatch pool in code, and run `sync` as a deploy
  step** (`app sync`; `app sync --dry-run` validates and sends nothing). The platform delivers only
  types it knows, overwrites console edits on sync, and does not delete removed definitions.
- **Do not deliver the outbox yourself, or write to `outbox_messages`.** Ordering, retries and delivery are the platform's.
- **Keep credentials out of events and job payloads.** They are stored in the outbox and copied to every subscriber.
- **A timer cannot be taken back**: its handler decides from the state it finds. It names an idempotency key (Go `usecase.IdempotencyKey`, Java and TypeScript `idempotencyKey`,
  Rust `DispatchJobBuilder::idempotency_key`) so a retried use case sets one timer, and an expiry (`usecase.ExpiresAt`,
  `expiresAt`, `expires_at`) when a late delivery is worse than none.
- **No in-process timer** (`time.AfterFunc`, a goroutine, a scheduled executor, `tokio::time::sleep`),
  **no loop over a due-date table, no state machine of your own** (a process that waits is a workflow or a
  process manager). One is lost on restart; the other is load needing a lock.
- **Do not check a client's state in a handler**: the receiver holds a held client's deliveries first
  (skill `flowcatalyst-client-lifecycle`).
- Register handlers before `fc.Routes()` (Go), before `Receivers::mount` (Rust) or before start-up completes: a late one is an error.

## When you are done

- A test delivers the job the use case wrote, twice, and asserts one effect: Go `fakeplatform`
  (`JobFromOutbox`, `JobFromEvent`, `Deliver`, `DeliverTo`), Java `ReceiverTesting.deliver` with
  `ReceiverTesting.Delivery.ofJob` / `ofEvent`, Rust `seroni_logres::{TestDelivery, deliver, deliver_to}`
  (`TestDelivery::of_job` / `of_event`), TypeScript `deliver`, `jobFromOutbox`, `jobFromEvent`
  (`@seroni/logres/testing`). Context data reaches the test as Go `Job.ContextData`, Java
  `Delivery.withContextData`, Rust `TestDelivery::with_context_data`, TypeScript `contextData`.
- A test covers the handler's reject for data it can never process, and a timer delivered after the
  record has moved on (no change, an ack).
- The event type, subscription and pool are in the definitions (`app sync --dry-run` lists them); each new
  consumer has its own named endpoint, which is its subscription's target.
