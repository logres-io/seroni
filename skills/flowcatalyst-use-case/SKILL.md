---
name: flowcatalyst-use-case
description: Use when adding or changing anything that writes business data in an application built on the FlowCatalyst framework (Go `usecase`, Java `seroni-data` `UseCases`, Rust `seroni-usecase` `UseCases`), such as a new command, a change to an aggregate, a domain event, a rule, a handler that saves something. Covers the use case's phases, the plan, events and the audit row, no-change outcomes, conflicts, and what must never be done inside a use case.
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
   `examples/orders-demo`, Rust `rust/examples/orders-demo`).
2. Decide the name: `[a-z][a-z0-9-]*`. It appears in logs, metrics and the audit row. Do not rename
   an existing one.
3. Decide the event the change produces. A plan needs at least one event.

## The three phases

A use case has three phases, run in this order. Put each check in the phase it belongs to.

| Phase | Does | Must not |
|---|---|---|
| validate | checks the command's shape: required fields, ranges, formats | load anything |
| authorize | checks the caller may do this, from the `Context`'s principal and permissions | be skipped: a use case without it does not compile (Go, Rust) or cannot be defined (Java) |
| execute | loads what the decision needs, applies the rules, returns the outcome | write, call out, or begin a transaction |

In Go a use case implements `usecase.UseCase[C, E]`:

```go
type UseCase[C any, E event.Event] interface {
	Name() Name
	Validate(ctx context.Context, cx fw.Context, cmd C) error
	Authorize(ctx context.Context, cx fw.Context, cmd Valid[C]) (Grant, error)
	Execute(ctx context.Context, cx fw.Context, cmd Authorized[C], db *database.DB) (*Plan[E], error)
}
```

`Authorize` returns `usecase.Require(cx, permission)`, `usecase.RequireService(cx)` for a receiver
or scheduled job, or `usecase.Public()` for an operation that is open on purpose. In Go you can
either implement `usecase.UseCase[C, E]` / `usecase.LoadedUseCase[C, A, E]` or pass a struct literal
to `usecase.DefineSpec` (`usecase.Spec[C, E]`, with `usecase.ValidateWith` to reuse an HTTP
validator) or `usecase.DefineLoadedSpec` (`usecase.LoadedSpec[C, A, E]`, with `usecase.NoRecordAuth`
when permission suffices). In Java use `UseCase.builder(...).validate(validator)`, `CheckResult.allow()`
/ `CheckResult.deny(...)`, `authorizeLoaded(...)`, `Context.requirePrincipal()`, and
`UseCaseResult.fold(...)` at the HTTP boundary. In Rust (`seroni-usecase`) implement `UseCase` or
`LoadedUseCase` (returning `Grant::require`, `Grant::require_service`, `Grant::public` or
`Grant::no_record_check`), build plans with `Plan::save`, `Plan::delete`, `Plan::emit` and
`Plan::and_step` (`ModuleStep`), and execute through `UseCases::run` / `UseCases::run_loaded` (or
`run_joined` / `run_loaded_joined` inside a caller transaction).

## Choosing the outcome of execute

| The situation | Return |
|---|---|
| The change should happen | a plan: the aggregates to save, the event, and any dispatch jobs |
| Nothing needs to change (already cancelled, a repeated delivery) | no change: Go `usecase.NoChange[E]()` or `NoChangeBecause[E](reason)`, Java `Decision.noChange()` or `Decision.noChange(reason)`, Rust `Plan::no_change()` or `Plan::no_change_because(reason)` |
| A business rule forbids it | a business-rule error with a stable code |

Never report a no-op as a business-rule error. It pollutes the error metrics and makes a redelivery
fail where it should be acknowledged.

## Rules

- **No side effects in a use case.** No HTTP call, no mail sent, no message, no file write. A retried
  attempt runs all three phases again, and a rolled-back transaction does not unsend anything. Work
  for another system is a **dispatch job in the plan**, done later in a receiver. A mail is a step of
  the plan too (Go `mails.Mail(cx, m)` for a `mail.New` message; Java `Mails` in `seroni-data`;
  Rust `Mails::mail` in `seroni-mail`, skill `flowcatalyst-mail`): the platform sends it once the
  transaction commits. Usage on a meter is recorded the same way (skill `flowcatalyst-metering`).
- **No transaction of your own, and no write outside the plan.** A row written on the side has no
  version check, no event and no audit row.
- **Every query on an aggregate's table names the client.** `find` and every write of the root row
  filter on `client_id`. The runner refuses a plan that crosses clients, but a query that forgets
  the filter leaks data.
- **Every `UPDATE` and `DELETE` of an aggregate matches `id`, `client_id` and `version`.** Without
  the version guard, concurrent edits overwrite each other silently. In Go, `seronivet`'s
  `versioncheck` analyzer flags `Repository.Update` and `Repository.Delete` implementations that
  touch `pgx.Tx` while discarding `usecase.VersionCheck`.
- **Model domain commands, not CRUD `PATCH` updates.** The framework intentionally omits a
  three-state `Patch<T>` (`Absent` / `Null` / `Value`) type: express state changes as explicit
  task-based commands (`ClearDeliveryNote`, `AssignDriver`, `CancelOrder`) or full master-data
  saves with `expectedVersion`.
- **Check client-supplied expected versions on human edit forms.** Reloading in `Execute` guards
  in-flight DB races, not two people submitting from the same stale screen. Pass the version the
  caller read and check it with `loaded.RequireVersion(expected)` / `usecase.RequireVersion` (Go),
  `aggregate.requireVersion(expected)` / `Aggregate.requireVersion` (Java), or
  `loaded.require_version(expected)` / `seroni_usecase::require_version` (Rust), returning `CONFLICT` /
  `STALE_AGGREGATE` (HTTP 409) on mismatch.
- **Something later is a durable timer**, never `time.AfterFunc`, a sleeping goroutine, a scheduled
  executor, `tokio::time::sleep`, or a loop over a due-date table: a dispatch job with a scheduled
  time (Go `usecase.ScheduledFor`, Java `scheduledFor` on `DispatchJob.Builder`, Rust
  `DispatchJob::builder(...).scheduled_for(due)`), added to the plan, with the instant taken from
  the injected clock. Its handler loads the record and returns no change when nothing is left to do.
- **Time comes from the injected clock**, ids from the injected id source.
- **A use case run by a receiver, a timer or a loop sets a retry conflict policy** (Go
  `usecase.WithConflictPolicy` with `usecase.Retry(attempts, backoff)`, Rust
  `UseCase::conflict_policy` returning `ConflictPolicy::retry(attempts, backoff)`). The default,
  fail on a stale version, suits a person who can reload a form.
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
