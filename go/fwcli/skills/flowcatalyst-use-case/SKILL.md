---
name: flowcatalyst-use-case
description: Use when adding or changing anything that writes business data in an application built on the FlowCatalyst framework (Go `usecase`, Java `seroni-data` `UseCases`, Rust `seroni-usecase` `UseCases`, TypeScript `@seroni/usecase` `UseCaseRunner`), such as a new command, a change to an aggregate, a domain event, a rule, a handler that saves something, or composing multiple use cases in one transaction. Covers phases, composable plans, events and audit rows, no-change outcomes, conflict policies, and what must never be done inside a use case.
---

# Writing a use case

Every write in a FlowCatalyst application goes through a **use case**. The runner executes it in one
transaction and commits the changed aggregates, the domain event, the outbox row and the audit row
together, or none of them. There is no other way to write business data, and you do not add one.

Full page: <https://docs.logres.io/framework/core/write-path/>.
Events, the outbox, dispatch jobs and timers: <https://docs.logres.io/framework/core/events-and-outbox/>.

## Before you start

1. Find a use case of the same kind in the application and copy its shape. The orders example in
   the framework's repository has one of each kind (Go `go/examples/orders-demo/orders`, Java
   `java/examples/orders-demo`, Rust `rust/examples/orders-demo`, TypeScript `ts/examples/orders-demo`).
2. Decide the name: `[a-z][a-z0-9-]*`. It appears in logs, metrics and the audit row. Do not rename
   an existing one. In Go it is the argument of `usecase.Define` (`usecase.MustName("add-line")`),
   not a method of the use case.
3. Decide the event the change produces. A plan needs at least one event.

## The three phases

A use case has three phases, run in this order. Put each check in the phase it belongs to.

| Phase | Does | Must not |
|---|---|---|
| validate | checks the command's shape: required fields, ranges, formats | load anything |
| authorize | checks the caller may do this, from the `Context`'s principal and permissions | be skipped: a use case without it does not compile (Go, Rust, TypeScript) or cannot be defined (Java) |
| execute | loads what the decision needs, applies the rules, returns the outcome | write, call out, or begin a transaction |

In Go a use case implements `usecase.UseCase[C, E]`:

```go
type UseCase[C any, E event.Event] interface {
	Validate(ctx context.Context, cx fw.Context, cmd C) error
	Authorize(ctx context.Context, cx fw.Context, cmd C) (Grant, error)
	Execute(ctx context.Context, cx fw.Context, cmd Authorized[C], db database.Conn) (*Plan[E], error)
}
```

Read through `db` (pass it to the repository's `Find`), not through a `*database.DB` the use case
kept: in a joined run `db` is the caller's transaction.

A Go use case with nothing to validate embeds `usecase.NoValidation[C]` instead of writing an empty
`Validate`; `Execute`, `Load` and `AuthorizeLoaded` receive `usecase.Authorized[C]`, the proof only
the runner makes.

`Authorize` returns `usecase.Require(cx, permission)`, `usecase.RequireService(cx)` for a receiver
or scheduled job, or `usecase.Public()` for an operation that is open on purpose. In Go implement
`usecase.UseCase[C, E]` / `usecase.LoadedUseCase[C, E, L]` (there is no struct-of-functions form:
a missing `Authorize` there compiled and was refused only at run time) and register it with
`usecase.Define(runner, name, uc)` / `usecase.DefineLoaded(runner, name, uc)`. In Java prefer a per-use-case class
wired with method references on `UseCase.named(name, Cmd.class, Event.class)` (`.validate(validator)`,
`.authorize(...)` / `Authorize.PUBLIC` / `Authorize.SERVICE`, `.load(this::load, NOT_FOUND)`,
`.authorizeLoaded(this::authorizeLoaded)`, `.execute(this::execute)`) over large inline lambdas;
Java returns sealed `UseCaseResult` (`Committed`, `Unchanged`, `Failed`, folded with
`UseCaseResult.fold(...)`) for expected outcomes and lets unchecked infra exceptions bubble to the
runner. In Rust (`seroni-usecase`) implement `UseCase` or `LoadedUseCase` (`Grant::require`,
`Grant::require_service`, `Grant::public`, `Grant::no_record_check`), build plans with `Plan::save`,
`Plan::delete`, `Plan::emit`, `Plan::and_step` (`ModuleStep`), read through the `&Reader<'_>` you are
handed (`db.conn().await?`, one statement per guard), and run through `UseCases::run` / `run_loaded`
(`run_with` with a policy, `run_joined` / `run_loaded_joined` in a caller tx). In TypeScript (`@seroni/usecase`) return explicit `Result<T, E>` (`ok` / `err`) across
`validate`, `authorize` (`requirePermission` or public/service grant), optional `load`, and `execute`
(`save`, `remove`, `emit`, `andSave`, `andDispatch`), and run through `runner.run` / `runner.runJoined`.

## Composing use cases in one transaction

A use case never owns a transaction or a conflict policy. When one command must commit several
use cases atomically, plan the sub-use-cases without opening a transaction and merge their plans so
the outer runner commits every step, event and audit row in one transaction (use `RunJoined` /
`run_joined` / `runJoined` only when joining an external transaction such as a receiver `once` or
long-run step):

- **Go:** `usecase.PlanOf` / `usecase.PlanLoadedOf` / `usecase.PlanAuthorizedOf` (or `Defined.Plan` /
  `Defined.PlanAuthorized`) + `Plan.Merge` (inspect with `Plan.Event()`); run standalone with
  `usecase.Run` / `usecase.RunLoaded`.
- **Java:** `UseCases.plan` / `UseCases.planAuthorized` + `Plan.andPlan` / `Plan.andDecision`.
- **Rust:** `UseCases::plan` / `plan_loaded` / `plan_authorized` (`seroni_usecase::plan_of` /
  `plan_loaded_of`) + `Plan::and_plan`.
- **TypeScript:** `runner.plan` / `runner.planAuthorized` + `andPlan(plan, decision)`.

## Choosing the outcome of execute

| The situation | Return |
|---|---|
| The change should happen | a plan: the aggregates to save, the event, and any dispatch jobs |
| Nothing needs to change (already cancelled, a repeated delivery) | no change: Go `usecase.NoChange[E]()` or `NoChangeBecause[E](reason)`, Java `Decision.noChange()` or `Decision.noChange(reason)`, Rust `Plan::no_change()` or `Plan::no_change_because(reason)`, TypeScript `noChange(reason?)` |
| A business rule forbids it | a business-rule error with a stable code |

Never report a no-op as a business-rule error. It pollutes the error metrics and makes a redelivery
fail where it should be acknowledged.

## Rules

- **No side effects in a use case.** No HTTP call, no mail sent, no message, no file write. A retried
  attempt runs all three phases again, and a rolled-back transaction does not unsend anything. Work
  for another system is a **dispatch job in the plan**, done later in a receiver. A mail is a step of
  the plan too (Go `mails.Mail(cx, m)` for a `mail.New` message; Java `Mails` in `seroni-data`;
  Rust `Mails::mail` in `seroni-mail`; TypeScript `andMail` of `@seroni/mail`; skill `flowcatalyst-mail`): the platform sends it once the
  transaction commits. Usage on a meter is recorded the same way (skill `flowcatalyst-metering`).
- **No transaction of your own, and no write outside the plan.** A row written on the side has no
  version check, no event and no audit row.
- **Every query on an aggregate's table names the client.** `find` and every write of the root row
  filter on `client_id`. The runner refuses a plan that crosses clients, but a query that forgets
  the filter leaks data.
- **Every `UPDATE` and `DELETE` of an aggregate matches `id`, `client_id` and `version`.** Without
  the version guard, concurrent edits overwrite each other silently. In Go, `seronivet`'s
  `versioncheck` analyzer flags `Repository.Update` and `Repository.Delete` implementations that
  write through the transaction while discarding `usecase.VersionCheck`.
- **Model domain commands, not CRUD `PATCH` updates.** The framework intentionally omits a
  three-state `Patch<T>` (`Absent` / `Null` / `Value`) type: express state changes as explicit
  task-based commands (`ClearDeliveryNote`, `AssignDriver`, `CancelOrder`) or full master-data
  saves with `expectedVersion`.
- **Check client-supplied expected versions on human edit forms.** Reloading in `Execute` guards
  in-flight DB races, not two people submitting from the same stale screen. Pass the version the
  caller read and check it with `loaded.RequireVersion(expected)` / `usecase.RequireVersion` (Go),
  `aggregate.requireVersion(expected)` / `Aggregate.requireVersion` (Java), or
  `loaded.require_version(expected)` / `seroni_usecase::require_version` (Rust), or
  `requireVersion` (TypeScript, `@seroni/usecase`), returning `CONFLICT` /
  `STALE_AGGREGATE` (HTTP 409) on mismatch.
- **Something later is a durable timer**, never `time.AfterFunc`, a sleeping goroutine, a scheduled
  executor, `tokio::time::sleep`, or a loop over a due-date table: a dispatch job with a scheduled
  time (Go `usecase.ScheduledFor`, Java `scheduledFor` on `DispatchJob.Builder`, Rust
  `DispatchJob::builder(...).scheduled_for(due)`, TypeScript `createDispatchJob` with `scheduledFor`),
  added to the plan, with the instant taken from the injected clock. Its handler loads the record and
  returns no change when nothing is left to do.
- **Time comes from the injected clock**, ids from the injected id source.
- **Pass a retry conflict policy at the runner when called by a receiver, timer or loop** (default
  is fail on stale version, which suits a person reloading a form): Go
  `usecase.WithConflictPolicy(usecase.MustRetry(attempts, backoff))` (on `Define` / `usecase.Run` /
  `RunLoaded`), Java `useCases.run(uc, cx, cmd, ConflictPolicy.retry(attempts, backoff))`, Rust
  `use_cases.run_with(&uc, &cx, cmd, ConflictPolicy::retry(attempts, backoff))`, TypeScript
  `runner.run(uc, ctx, cmd, { conflict: retryOnConflict(attempts, backoffMs) })`.
- **Audit data is explicit and checked at compile/vet time.** Never put a secret or personal data in
  it: it is stored and sent to the platform. Every command either declares its audit fields
  exhaustively or explicitly opts out:
  - **Go (`seronivet` `auditdata`):** implement `usecase.AuditData` and either reference every field
    in `AuditData()` or tag omitted fields `` `audit:"omit"` `` (required for `config.Secret`,
    `protect.Value`, and `doclinks.Link`), or embed `usecase.NoAuditData` to record no `operationData`.
  - **Java (`seroni-errorprone` `AuditDataCheck`):** implement `AuditData` and either reference every
    component/field in `auditData()` or annotate omitted ones with `@AuditOmit` (required for
    `Secret`, `ProtectedValue`, and `DocumentLink`), or implement `NoAuditData`.
  - **TypeScript (`@seroni/usecase`):** pass `auditData: auditCommand<Cmd>({ ... })` (exhaustive over
    `keyof Cmd`, rejecting `Secret`) or `auditData: auditNone()`.
- **The client id in an event is the client's code** (such as `acme`), not the platform's `clt_...`
  id. An unknown code makes the platform refuse the whole batch.
- Fields used in `WHERE`, `ORDER BY`, joins or paging are real indexed columns on the aggregate's
  table, not JSONB.

## When you are done

- A test runs the use case and asserts the committed aggregate, the event and the outbox row; a
  second test covers the rejection and the no-change outcome.
- The event type exists in the application's definitions, so that the platform accepts it.
- If the use case is reached over HTTP, see the skill `flowcatalyst-http-operation`.
- If public behaviour changed, the application's own documentation says so.
