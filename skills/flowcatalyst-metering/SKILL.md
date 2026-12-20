---
name: flowcatalyst-metering
description: Use when an application built on the FlowCatalyst framework must count what a client uses (documents rendered, shipments dispatched, pages, bytes) for the platform's usage statements, or must stop expensive work when a client's quota is used up (Go `metering`, Java `seroni-data` `Meters`, Rust `seroni-metering` `Meters`, TypeScript `@seroni/metering` `Meters`). Covers declaring a meter, recording usage in a use case, checking a quota before the work, the drivers, refused usage rows, tests with meteringtest, and what never to build (a usage table, a counter of your own, prices, a USAGE row by hand).
---

# Metering usage

A **meter** is a named quantity that adds up, declared in code and synced to the platform. A use
case **records** usage on it as one `USAGE` row of the outbox, written in its transaction, so the
usage is counted exactly when the change that caused it commits, and once. A **check** asks the
platform whether a client may use more before expensive work. The platform owns the counts, the
quotas (an operator sets them per client) and the statements, and stops at the statement: there are
no prices anywhere.

Built in Go (`metering`, test kit `metering/meteringtest`), Java (`seroni-data` `Meters` and
`MeteringTestPlatform`; platform half `PlatformMetering` in `seroni-logres`), Rust
(`seroni-metering`: `Meter`, `Meters`, `testing::{MeteringTestPlatform, recorded}`) and TypeScript
(`@seroni/metering`: `Meter`, `Meters`, `HttpMeteringPlatform`, `TestMeteringPlatform`, `recordedUsage`). No docs page yet.

**It needs the platform's metering half.** That half is built on the platform but not yet deployed.
A platform without it fails every `USAGE` row its outbox processor meets, and a check against it is
unavailable. Until the platform your service talks to has it, run with `metering.driver=log`, which
is allowed only when `APP_ENV` is `local` or `test`: each committed `USAGE` row is logged once in
place of delivery, and every check is allowed. Do not deploy code that records usage before then.

## Is it a meter

| You want | Use |
|---|---|
| What a client used, for its statement or a quota: documents, shipments, pages, bytes | a meter |
| To protect the service from too many requests | rate limiting, never a meter |
| A limit that must hold exactly (at most five users on a plan) | state in your own aggregate, checked in the use case |
| An operational count (requests, latency, errors) | a metric |
| A price, an invoice | nothing in the application: the platform stops at the statement |

## Before you start

1. Find where the meters are declared (Go `metering.Declare`, Java `Meters.declare`, Rust
   `MeteringModule::new`, TypeScript `meteringModule(meters)`). A new meter is one more argument there.
2. Choose the code `{application}:{subdomain}:{aggregate}:{meter}`, each segment `[a-z][a-z0-9-]*`,
   the first the application's code on the platform. The unit is a label (`count`, `pages`,
   `bytes`), never converted. Never change a unit once usage is recorded: a new unit is a new meter.
3. Decide, for each check, what happens when the platform cannot be asked (below).

Meters are package-level values. The Go wiring, from the package's documentation:

```go
var ShipmentsDispatched = metering.NewMeter("orders:fulfilment:shipment:dispatched", "count",
	"Shipments dispatched", "One per shipment handed to a carrier.")

declared := metering.Declare(app, ShipmentsDispatched)
// in the build function, after logres.Build:
meters, err := metering.Build(ctx, b, declared, metering.WithPlatform(logres.Metering(platform, declared)),
	metering.WithDatabase(db), metering.WithLocks(locks))
```

`logres.Metering` also adds the meters to `sync` (the category `METERS`).

| Part | Go | Java | Rust (`seroni-metering`) | TypeScript (`@seroni/metering`) |
|---|---|---|---|---|
| A meter | `metering.NewMeter(...)` | `new Meter(code, unit, name, desc)` | `Meter::new(code, unit, name, desc)` | `new Meter(code, unit, name, desc)` |
| Wiring | `metering.Declare`, `metering.Build` (`WithPlatform`, `WithDatabase`, `WithLocks`) | `Meters.declare`, `PlatformMetering.declare`, `Meters.builder(...)` | `app.module(MeteringModule::new(ms))`; `Meters::builder(boot, &d).platform(...).db(&db).locks(&locks).build()` | `app.module(meteringModule(ms))`; `buildMeters({ boot, declared, platform, db, lockGate })` |
| Record, in execute | `meters.Record(cx, m, n, metering.Reference(id))` | `plan.andStep(meters.record(cx, m, n, id))` | `plan.and_step(meters.record(cx, &m, n, RecordOptions::default().reference(id))?)` | `andRecordUsage(plan, step)`, `step` from `meters.record(ctx, m, n, { reference })` |
| Check | `meters.Check(ctx, cx, m, n, metering.RefuseWhenUnavailable)`, `answer.Refusal()` | `meters.check(cx, m, n, WhenUnavailable.REFUSE)`, `answer.throwIfRefused()` | `meters.check(cx, &m, n, WhenUnavailable::Refuse).await?`, `answer.refusal()` | `await meters.check(ctx, m, n, WhenUnavailable.REFUSE)`, `answer.refusal()` |
| A bug (undeclared, bad qty) | an error: return it | `IllegalArgumentException` | `Err(MeteringError)` | an error `Result` (`MeteringError`) |
| Test kit | `meteringtest.New(app)`, `meteringtest.Recorded` | `new MeteringTestPlatform(app)`, `MeteringTestPlatform.recorded(ds)` | `testing::MeteringTestPlatform::new(app)`, `testing::recorded(db.pool())` | `new TestMeteringPlatform(app)`, `recordedUsage(db)` |

## Recording

In the use case's `Execute`, with the step in the plan (from the framework's tests):

```go
rec, err := e.meters.Record(cx, dispatched, 1, metering.Reference(id))
if err != nil {
	return nil, err
}
return usecase.NewPlan(e.dispatched(cx, id), usecase.Insert(usecase.NewFresh(cx, shipment{id: id}), shipmentRepo{}), rec), nil
```

An error from `Record` / `record` is a bug (an undeclared meter, a quantity outside 1 to 10^12, a
reference over 200 characters, the platform's own context): return it.

## Checking a quota

Before the work, from a route or a handler:

```go
answer, err := meters.Check(ctx, cx, DocumentsRendered, int64(pages), metering.RefuseWhenUnavailable)
if err != nil {
	return nil, err
}
if refusal := answer.Refusal(); refusal != nil {
	return nil, refusal // 429 QUOTA_EXCEEDED or 503 UNAVAILABLE
}
```

| Answer (`CheckAnswer`) | Means | Do |
|---|---|---|
| `Allowed` | go ahead (`Limited` and `Remaining` when a quota is set; `NotAsked` when allowed while unavailable) | the work, then record it |
| `Exceeded` | the quantity would take the client over a quota | from a route, return the refusal (`429 QUOTA_EXCEEDED`, `Retry-After` to window end); from a handler, skip or defer |
| `Unavailable` | platform could not be asked and you chose `Refuse` | from a route, return `503`; from a handler, fail so the job is retried |

Allow or refuse when unavailable (`WhenUnavailable::Allow` / `WhenUnavailable::Refuse` in Rust, `ALLOW` / `REFUSE` of
`WhenUnavailable` in TypeScript) is
required at every check, with no default: letting work through unbilled during an outage is a
business decision made where the work is.

## Rules

- **Record only in the use case that caused the usage, as a step of its plan.** It then commits with
  the change and is counted once; recorded anywhere else it can be lost or counted twice.
- **Never write a `USAGE` row yourself** (Go `usecase.ItemStep`, Java `ModuleStep.item`, Rust
  `ModuleStep::item`): they are the framework modules' seam, and the payload must match the platform.
- **Never record per HTTP request, and never in a no-change outcome.** A request count is rate
  limiting; a use case that changed nothing used nothing.
- **Usage is always for the `Context`'s client, never a client named in request input.** The
  platform's own context names no client and is refused.
- **The reference is an id** (an order's, a file's). Never a person's name, address or e-mail: the
  ledger is kept as written and an application's erasure does not reach it.
- **The check is advisory, cached and never a permission.** Two checks at one moment may both pass,
  and an answer is kept per client and meter for `metering.check.cache-ttl` (default `10s`). The
  operation still checks the caller's permission; a limit that must hold exactly is your aggregate's.
- **Check before the work, not after.** A check after the work stops nothing.
- **No local usage table, no counter of your own, no prices, no invoices, no statement.** The count
  every replica shares and the statement are the platform's; a second count disagrees with it.
- **A `USAGE` row the platform refuses is a bug, not an outcome.** With the `platform` driver the
  loop `metering-refusals` counts each once in `fw_usage_refused_total{meter,code}` and logs one
  `ERROR` line: alert on it. It needs the database (unless `metering.refusals.interval` is `0s`)
  and, with more than one replica, locks (`WithLocks`, `.locks(lockStore)`, `.locks(&locks)`,
  TypeScript `lockGate`).
- **Never touch a refused row.** Do not write the header key `fw-usage-refusal-counted`, and do not
  change a row's status or message to silence it: requeueing is an operator's act. Add no sweep or
  table of your own for refusals.
- **`metering.driver=log` only when `APP_ENV` is `local` or `test`.** Start-up refuses it elsewhere;
  it also needs the database.

## When you are done

- A use-case test builds the module with the test kit as its platform, runs the use case and reads
  the rows back: one row with the meter, the quantity, the reference and the client.
- A test shows that a rejected command or a failed run records nothing.
- A test sets an exceeded answer (`answer` on the test kit) and shows the route answers `429` and the
  work was not done; one with `fail` shows the choice made when the platform cannot be asked.
- The meter is declared, and the platform half (`logres.Metering`, `PlatformMetering`,
  `Meters::meter_definitions` + `HttpMeteringPlatform`; TypeScript `HttpMeteringPlatform` and the
  definitions' `meters` from `declared.definitions()`) is wired so `sync` sends it.
- An alert exists on `fw_usage_refused_total`.
