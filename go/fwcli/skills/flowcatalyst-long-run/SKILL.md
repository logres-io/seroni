---
name: flowcatalyst-long-run
description: Use when a request in an application built on the FlowCatalyst framework starts work that takes minutes (an export, an import, a bulk change, a report) and the caller wants its progress, its result or a way to cancel it, or when a page must show such work (Go `longrun` with `logres.ServeLongRuns`, Java `seroni-data` `LongRuns` with `LongRunReceiver` in `seroni-logres`, Rust `seroni-longrun` `LongRuns` with `serve_long_runs`, TypeScript `@seroni/longrun` `Runs` with `serveLongRuns`). Covers declaring a kind, starting a run inside a use case, the 202 route, bounded steps and their checkpoint, failures, who may read a run, progress pushes, the progress component of the UI kits, large results, the event when a run ends, the repair loop, the local driver and tests.
---

# Work a caller waits minutes for: a run

A **run** is a record with a state, a progress count and a result or an error. A use case starts it, the
platform delivers it as dispatch jobs, and your code does the work one bounded **step** at a time, saving a
**checkpoint** with each, so a restart goes on where it stopped. Do not build a status table, a polling loop, an
in-process worker or a progress page of your own. A run only repeats one step: it never waits for a person or branches (that is a workflow).

Go, Java, Rust and TypeScript have every part below (Go `longrun`, Java `seroni-data` `LongRuns` +
`LongRunReceiver`, Rust `seroni-longrun`, TypeScript `@seroni/longrun` with `serveLongRuns` from
`@seroni/logres/longrun`). Full page: <https://docs.logres.io/framework/core/long-running-operations/>.

## Before you start

1. Check that the work is a run (table below): it is more machinery than most work needs.
2. A run's dispatch jobs are delivered either by the FlowCatalyst platform (FlowCatalyst module +
   receivers + `logres.subscription-target-base-url`) or, with `APP_ENV` `local` or `test`
   only, by local delivery (`WithLocalDelivery`). In production the platform delivers; nothing in the
   service does.
3. A complete example (kind, step, use case, route, wiring) is in the framework's tests:
   `go/longrun/harness_test.go`, Java `java/seroni-data/src/test/java/io/logres/seroni/longrun/Rig.java`,
   Rust `rust/crates/seroni-longrun/tests/`, TypeScript `ts/packages/longrun/test/rig.ts`.

## Is it a run

| The work | Use |
|---|---|
| Takes minutes; someone watches it and may cancel it | a run |
| One thing later (a reminder, a timeout) | a durable timer: the skill `flowcatalyst-events-and-dispatch` |
| A short reaction to an event | a dispatch job, or a subscription on its own endpoint |
| Waits for a person's decision, a callback or a deadline, then branches | a durable workflow: the skill `flowcatalyst-workflow` |
| Coordinates events that several systems publish | a process manager (<https://docs.logres.io/framework/core/process-managers/>) |
| On a schedule, and nobody watches | a scheduled job; if its work is long, the job starts a run |
| A second or two | do it in the request |

## The parts

| Part | Go | Java | Rust (`seroni-longrun`) | TypeScript (`@seroni/longrun`) |
|---|---|---|---|---|
| Kind (JSON params, checkpoint, result) | `longrun.NewKind[P, C, R](name, opts...)`; `MaxActive`, `TimeLimit`, `StepAttempts` | `Kind.of(name, P.class, C.class, R.class)`; `maxActive`, `timeLimit`, `stepAttempts` | `Kind::<P, C, R>::new(name)` with `.max_active`, `.time_limit`, `.step_attempts` | `defineKind<P, C, R>(name, { initialCheckpoint, maxActive, timeLimitMs, stepAttempts })` |
| Step function | `longrun.Handle(runs, kind, step)` | `runs.handle(kind, step)` | `runs.handle(kind, step)` (`StepContext` -> `StepOutcome`) | `runs.handle(kind, step)` |
| Start in execute | `longrun.Start(runs, cx, kind, params)` | `runs.start(cx, kind, params)` | `runs.start(cx, &kind, &params)` (`Started::step`, `Started::id`) | `runs.start(ctx, kind, params)` (a `Result`; `started.addTo(plan)`, `started.id`) |
| `202` route answer | `runs.Accepted(ctx, cx, hdr, id)` | `runs.accepted(cx, id)` | `runs.accepted(cx, id)` | `runs.accepted(ctx, id)` |
| Wiring | `longrun.Declare`; `partitions.WithTable(longrun.Table(ret))`; `Build`; `runs.Routes()`; `logres.ServeLongRuns(fc, runs)` | `LongRuns.declare`, `LongRunReceiver.declare`; `LongRuns.table(ret)`; `LongRuns.builder(...)...mount(routes)`; `fc.serveLongRuns(runs)` | `app.module(LongRunModule::new())`; `seroni_longrun::table(ret)`; `declared.builder()...build(boot)`; `runs.mount(&mut router)`; `seroni_logres::serve_long_runs(&receivers, app, &runs)` | `app.module(LongRunModule)`; `table(ret)` to the partitions; `declared.build(boot, opts)`; `runs.routes()`; `serveLongRuns(fc, runs)` |

A step, from the framework's tests; the use case that starts the run (`requestExport`, with `started.Step()` in
its plan) is beside it in `go/longrun/harness_test.go`:

```go
func exportPage(ctx context.Context, cx fw.Context, s *longrun.Step[ExportParams, ExportCheckpoint, ExportResult]) (longrun.Outcome[ExportCheckpoint, ExportResult], error) {
	page := s.Checkpoint.Page
	if _, err := s.Tx.Conn().Exec(ctx, "INSERT INTO exported_pages (run, client_id, page) VALUES ($1, $2, $3)",
		s.Run, cx.Client().String(), page); err != nil {
		return longrun.Outcome[ExportCheckpoint, ExportResult]{}, err
	}
	next := ExportCheckpoint{Page: page + 1, Rows: s.Checkpoint.Rows + rowsPerPage}
	if next.Page >= s.Params.Pages {
		return s.Done(ExportResult{Rows: next.Rows}), nil
	}
	return s.Continue(next, longrun.Progress{Done: int64(next.Page), Total: int64(s.Params.Pages)}), nil
}
```

## What a step returns

| Return (Java: `continueWith`, `done`, `doneWithObject`, `fail`; Rust `StepOutcome`: `cont`, `done`, `done_with_object`, `fail`; TypeScript `s.continue`, `s.done`, `s.doneWithObject`, `s.fail`) | Transaction | The run |
|---|---|---|
| `s.Continue(next, progress)` | commits, with `next` as checkpoint | goes on with another step |
| `s.Done(result)` or `s.DoneWithObject(result, object)` | commits | `SUCCEEDED` |
| `s.Fail(code, message)` | commits | `FAILED` for good; reader sees code and message |
| an error (Java: exception; Rust: `Err`; TypeScript: a throw) | rolls back | retried after wait; after `StepAttempts` failures, `FAILED` with `STEP_FAILED` |

## Rules

- **Start a run only inside a use case**, with `started.Step()` in the plan and `started.ID()` in the event
  (Java `Started.plan(event)`, Rust `plan.and_step(started.step())`, TypeScript `started.addTo(plan)`; the limit fails with `LONG_RUN_LIMIT`).
  `Start` writes nothing itself, so the run exists exactly when the change committed.
- **Keep a step to a second or two.** A delivery lasts `longrun.delivery-budget` plus one step and must end
  before `logres.receivers.dispatch-timeout`. A page or a batch is a step.
- **Write through `s.Tx`** (Go `s.Tx.Conn()` or `RunJoined`, Java `step.tx()`, Rust `tx` passed to the step
  or `UseCases::run_joined`, TypeScript `s.tx` or `runJoined`). A separate transaction commits even when the checkpoint does not.
- **Keep no state in memory between steps**: the next may run on another replica. A checkpoint is a cursor, not
  a buffer. **Anything outside the transaction can repeat**: key it on run id and step number.
- **Return an error for a failure that may pass, `Fail` for one that cannot.** Keep customer data out of error
  text: it is logged.
- **The step runs as the application's service principal**; `StartedBy` is a fact, not an identity. **No
  credential or secret in the parameters, the checkpoint or the result**: they are stored as written.
- **Add fields to a kind's types; never rename or repurpose one, and never reuse a kind's name.** Runs queued
  during a deployment still hold the old JSON.
- **Register the table** with `longrun.Table(ret)` / `LongRuns.table(ret)` / `seroni_longrun::table(ret)` /
  TypeScript `table(ret)`: it grows without bound, so the module refuses to start without it.
- **A run is read by its starter or by a holder of `ReadAll`** (`CancelAll` to cancel; Rust
  `LongRunModule::read_all` / `cancel_all`; TypeScript `readAll` / `cancelAll` of `longRunModule`); another client always gets `404`. Never expose `runs.Read` /
  `LongRuns::read` to callers: it applies the client rule only. Server code uses `View`/`List`/`Cancel`.
- **Progress is a push.** A push is a `PUSH` row of the outbox that the Logres push gateway delivers to
  the browser's stream; the service hosts no stream. Wire pushes (`longrun.WithPushes`, Java `pushes(pushes)`, Rust
  `LongRunBuilder::with_pushes`, TypeScript `pushes` in the build options) and allow topics with
  `OwnTopicPattern`/`AnyTopicPattern` (Rust `own_topic_pattern`, `any_topic_pattern`, TypeScript
  `ownTopicPattern`, `anyTopicPattern`).
- **A large result is an object.** Write under `longrun.ObjectKey(cx.Client(), s.Run, fileName)` (Java
  `ResultObject.key`, Rust `seroni_longrun::object_key`, TypeScript `objectKey`) and end with `DoneWithObject` /
  `done_with_object`; build with object stores and signed results (`WithSignedResults`, `signedResults`,
  `with_signed_results`, TypeScript `signedResults: true`).
  A signed URL is a credential: link to the result route, which redirects.
- **React to a run's end by subscribing to `{application}:long-run:run:ended`** (`Ended`, `EndedType` /
  `ended_type`, TypeScript `endedType`) on a named endpoint of your own, not in the last step: failed,
  cancelled or timed-out runs have no last step. Do not declare the type (`ServeLongRuns`, `LongRunReceiver`,
  `long_runs_definitions`, `serveLongRuns` do).
- **The endpoint `long-runs` is the module's.** Register nothing else on it, and do not handle a run's jobs on
  the default dispatch endpoint.
- **The repair loop is a repair, not the deadline** (`longrun.repair-interval`, hourly; `longrun.repair-grace`).
  Do not shorten it or add another sweep over `fw_long_runs`. Alert on `fw_longrun_repaired_total`. With
  multiple replicas, wire locks (`WithLocks`, `locks`, `with_locks`, TypeScript `lockGate`).
- **Local delivery (`WithLocalDelivery`, `localDelivery`, `with_local_delivery`, TypeScript `localDelivery: true`) is for `APP_ENV` `local` and
  `test` only.** Choose it from the environment, never a setting: start-up refuses it elsewhere and beside the
  platform's receiver. It delivers one job at a time and not the end event.

## Show a run on a page: the progress component

Do not render the view yourself or poll the read route: the kits' component shows the state, the bar, the count,
the failure, the result link and the cancel button, and stops when the run ends. The SPA kit's component
re-renders on the run's pushes, from the gateway. So does Go's server-rendered component when the UI module is
given the gateway's address, and TypeScript's with `push`: the browser listens at the gateway and fetches the
component again on the run's push. Without that, and in Java, the server-rendered components refresh on their poll (every 15 seconds).

| Kit | Wiring | On the page |
|---|---|---|
| Go, server-rendered | `fwui.NewLongRuns(ui, runs, pushes, fwui.LongRunTitle(fn))`; mount `Routes()` | `lr.Show(ctx, cx, id)` or `lr.Component(view)` |
| Go, server-rendered, at once | build the UI module with `fwui.WithPushGateway(url)`, then `fwui.NewPushListeners(ui, pushes)` (mount its `Routes()`: the ticket route) and add `fwui.LongRunPush(listeners)` to `NewLongRuns` | the same |
| Java, server-rendered (`seroni-ui`) | `LongRunViews.builder(views, runs).title(fn).build()`, `routes(routes)` | `runViews.show(cx, id)` or `runViews.component(view)` |
| TypeScript, server-rendered (`@seroni/ui`) | `LongRuns.create(built.value, runs, { title, push })` (`push` the `PushListeners`, for at once); mount `routes()` | `await lr.show(ctx, id)` or `lr.component(view)` |
| SPA kit (Vue) | `useLongRun({ load, cancel, initial })` over the page's push hub | `<FwLongRun :run="run" title="Orders export" />` |

For the Go row "at once": the gateway address is the platform's push base URL as a browser reaches it
(`Platform.PushBaseURL()` of the `logres` module gives the configured one). It is `https`; in `local` and `test`
it may be plain `http` on `localhost` or `127.0.0.1`, for a platform on your own machine. The reader's ticket is minted under
the declared push rules, so declare the runs' topics (`OwnTopicPattern`, `AnyTopicPattern`); an operator adds the
service's origin to the gateway's allowed origins. If the gateway cannot be used the page still updates, every 15
seconds, and the browser console says why (`docs/contracts/server-rendered-ui.md` section 21).

Server-rendered long-run view helpers exist in Go, Java and TypeScript; Rust services expose the `seroni-longrun` routes
for the SPA kit or render from `LongRuns::view`. Give the component the reader's view (`canCancel` decides the
button), name the run in the reader's language, and never sign a URL for the page.

## When you are done

- A test with Go `longruntest.New(runs, db, clock)`, Java `LongRunTestPlatform.of(runs, clock)`, Rust
  `seroni_longrun::testing::LongRunTestPlatform::new(runs, db, clock)` or TypeScript
  `new LongRunTestPlatform(runs, db)` starts a run, delivers until it ends
  (`Run` / `run`) and asserts the state, result and rows. Move the clock for retries or deadlines. Use the
  test platform or the local driver, never both.
- A test delivers one job twice (`Jobs`/`jobs`, `Deliver`/`deliver`) and asserts one effect.
- A test reads the run as another principal and as another client and gets `404`.
- A page that shows a run uses the component, and the run's topics are allowed in the push module.
- The committed OpenAPI document has the run routes (`seroni_longrun::operation_specs` in Rust) and your `202` op.
- An alert exists on `fw_longrun_repaired_total`, and a lifecycle rule on `long-runs/` for result objects.
