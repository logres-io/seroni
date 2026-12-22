---
name: flowcatalyst-workflow
description: Use when a process in an application built on the FlowCatalyst framework lasts minutes to weeks and has to wait for a person's decision, another system's callback or a deadline, then branch, loop or retry (an approval, onboarding, an identity check, a dunning schedule) (Go `workflow`, Java `seroni-data` `Workflows`, Rust `seroni-workflow`, TypeScript `@seroni/workflow`). Covers declaring a kind with its states and transitions, starting a run from a use case, waits with signals, token claims and timeouts, completing with an output, side effects that repeat safely, and tests with a manual clock.
---

# Durable workflows

A **workflow** writes a process that outlives a request as named **states** and the edges between them.
A **run** (one expense going through it) is a row in your PostgreSQL database; Logres dispatch jobs move it
on, so it survives restarts and deploys and holds no thread or connection while it waits. Do not build a
status column with a cron sweep, a retry counter or a state machine of your own.

Full page: <https://docs.logres.io/framework/core/workflows/>. Contract: `docs/contracts/workflows.md`.
Neighbours: <https://docs.logres.io/framework/core/process-managers/>, <https://docs.logres.io/framework/core/long-running-operations/>.

## Before you start

1. Check that the process is a workflow (table below).
2. Copy a complete example: Go `go/workflow/example_test.go`, `example_usecase_test.go`; Java
   `java/seroni-data/src/test/java/io/logres/seroni/workflow/WorkflowTest.java`; Rust
   `rust/crates/seroni-workflow/tests/workflows.rs`; TypeScript `ts/packages/workflow/test/expense.ts`.
3. The platform delivers the wake-up jobs: receivers on and `logres.subscription-target-base-url` set. Only
   with `APP_ENV` `local` or `test` can the module deliver them in process (`WithLocalDelivery`).

## Is it a workflow

| The process | Use |
|---|---|
| One service owns it; it waits for a person, a callback or a deadline, then branches, loops, retries or compensates | a workflow |
| Events that several systems publish, in any order, with flows a customer can pick | a process manager |
| One piece of work that takes minutes and shows progress; it never waits or branches | a run: skill `flowcatalyst-long-run` |
| One thing later (a reminder) | a durable timer: skill `flowcatalyst-events-and-dispatch` |
| A reaction to one event | a receiver or a subscription |
| A nightly sweep nobody asked for | a scheduled job (it can start workflows) |

## The parts

| Part | Go | Java (`io.logres.seroni.workflow`) | Rust (`seroni-workflow`) | TypeScript (`@seroni/workflow`) |
|---|---|---|---|---|
| Kind | `workflow.NewKind[In, Data, Out](name, workflow.InitialState(s), workflow.Stages(workflow.NewStage(k, label)))` | `WorkflowKind.builder(name, In.class, Data.class, Out.class).initialState(s).stages(new Stage(k, label)).build()` | `WorkflowKind::new(name, s).stages(vec![Stage::new(k, label)])` | `defineKind<In, Data, Out>(name, { initialState, stages })` |
| Token | `workflow.NewToken[T](prefix)`, `.For(key)` | `Token.of(prefix, T.class)`, `.forKey(key)` | `Token::new(prefix)`, `.for_key(&key)` | `defineToken<T>(prefix)`, `.for(key)` |
| States | `workflow.Define(kind, init).TxState / WaitState / ExternalState(name, fn, opts...)` | `WorkflowSpec.define(kind, init).txState / waitState / externalState(name, fn, StateOptions)` | `WorkflowSpec::define(kind, init).tx_state / wait_state / external_state(name, StateOptions, fn)` | `kind.define(init).txState / waitState / externalState(name, options, fn)` |
| Edges | `workflow.TransitionsTo(..)`, `TimeoutTo(s)`, `Terminal()`, `Retries(n)` | `StateOptions.builder().transitionsTo(..).timeoutTarget(s).terminal().retries(n)` | `StateOptions::new().transitions_to([..]).timeout_target(s).terminal().retries(n)` | `{ transitionsTo, timeoutTo, terminal, retries }` |
| Wait | `workflow.OnSignal(workflow.NewWait[D](), tok.For(k), fn, workflow.WaitMeta{..})`, `.WithTimeout(d, s, update)`, `.KeepTokens()` | `WaitSpec.<D>create().onSignal(tok.forKey(k), fn, WaitMeta.forRole(r, label)).withTimeout(d, s, update).keepTokens()` | `WaitSpec::<D>::new().on_signal(tok.for_key(&k), WaitMeta::for_role(r, label), fn).with_timeout(d, s, update).keep_tokens()` | `w.onSignal(tok.for(k), fn, { assigneeRole, label }).timeout(ms, s, update).keepTokens()` |
| Leave a state | `workflow.Goto(next, data)`, `kind.Complete(output, data)`, `workflow.Fail(code, msg, data)` | `Transition.goTo(next, data)`, `kind.complete(output, data)` | `Transition::go_to(next, data)`, `Transition::complete(&output, Some(data))` | `s.goto(next, data)`, `s.complete(output, data)` |
| Start | `workflow.Start(wf, cx, kind, in, opts...)`; `started.Step()`, `.ID()` | `workflows.start(c, KIND, in, StartOptions.create())`; `started.step()`, `.id()` | `wf.start(ctx, &kind, in, StartOptions::new())?`; `into_step()`, `id()` | `workflows.start(ctx, Kind, in, opts)` (a `Result`); `addTo(plan)`, `.id` |
| Signal | `workflow.Resume(wf, cx, tok.For(k), payload, workflow.RequireActive())`; `.Step()` | `workflows.resume(c, tok.forKey(k), payload, ResumeOptions.create().requireActive())` | `wf.resume(ctx, &tok.for_key(&k), Some(&payload), ResumeOptions::new().require_active())?` | `workflows.resume(ctx, tok.for(k), payload, { requireActive: true })` |
| Claim at start | `workflow.ClaimTokens(tok.For(k))` | `StartOptions.create().claim(tok.forKey(k))` | `StartOptions::new().claim(&tok.for_key(&k))` | `{ claim: [tok.for(k)] }` (a token reference) |
| Cancel | `workflow.Cancel(wf, cx, runID, reason)` | `workflows.cancel(c, runId, reason)` | `wf.cancel(ctx, &run_id, &reason)?` | `workflows.cancel(ctx, runId, reason)` |
| Wiring | `workflow.Declare(app)`, `.Build(ctx, b, db, parts)`, `workflow.Register(wf, spec)`, `logres.ServeWorkflows(platform, wf)` | `Workflows.declare(app)`, `WorkflowReceiver.declare(app)`, `Workflows.builder(...)`, `wf.register(spec)`, `WorkflowReceiver.mount(...)` | `Workflows::new(db, clock, WorkflowConfig::default())`, `wf.register(spec)?`, `serve_workflows(&receivers, app, &wf)?` | `workflowModule()`, `wfDecl.build(boot, { db, partitions })`, `wf.register(spec)`, `serveWorkflows(platform, wf)` |
| Test kit | `workflowtest.New(wf, db, clock)`, `.Run(ctx)` | `WorkflowTestPlatform.of(wf, clock)`, `.run()` | `WorkflowTestPlatform::new(wf, clock)`, `.run().await?` | `new WorkflowTestPlatform(wf, db, clock)`, `.run()` |

## A state

A state is a function of the run's stored data that returns the next transition. Its kind decides what it may touch.

| State | Runs | Use it for |
|---|---|---|
| `TxState` | inside the engine's transaction | your own writes and events, committed with the transition |
| `ExternalState` | outside any transaction, with bounded retries | an HTTP call: pass the run's idempotency key, ask for a later retry on a `429` |
| `WaitState` | parked, using nothing | typed signals and a timeout |

The expense approval of the docs page: the wait takes a typed decision, escalates after 48 hours and keeps its token
because the same question comes back; the external state pays with a key that is stable across retries.

```go
// in Register:
spec := workflow.Define(Kind, func(in Input) Data { return Data{Input: in} }).
	WaitState("await-manager", awaitManager, workflow.TransitionsTo("disburse"), workflow.TimeoutTo("escalate")).
	ExternalState("disburse", disburse(gw), workflow.Retries(3), workflow.Terminal()) // and the other states

func awaitManager(meta workflow.RunMeta, d Data) workflow.WaitSpec[Data] {
	w := workflow.OnSignal(workflow.NewWait[Data](), ManagerDecision.For(meta.ID()),
		func(s *workflow.SignalContext[Data], dec Decision) (Next, error) {
			s.Data.ApprovedBy = s.ResumedBy()
			return workflow.Goto("disburse", s.Data), nil
		}, workflow.WaitMeta{AssigneeRole: "finance-manager", Label: "Approve"})
	return w.WithTimeout(48*time.Hour, "escalate", func(d Data) Data {
		d.Escalated = true
		return d
	}).KeepTokens() // the question comes back after escalation
}

type external = *workflow.ExternalContext[Data]

func disburse(gw PayoutGateway) func(external) (Next, error) {
	return func(s external) (Next, error) {
		key, cents := s.IdempotencyKey(), s.Data.AmountCents // the key is stable across retries
		ref, retry, err := gw.Disburse(s.Ctx(), key, cents)
		if retry > 0 {
			return Next{}, workflow.RetryAfter(retry, err) // the gateway answered 429
		}
		if err != nil {
			return Next{}, err
		}
		return Kind.Complete("PAID:"+ref, s.Data), nil
	}
}
```

## Starting and signalling, in a use case

`Start` and `Resume` write nothing: each returns a step for the plan, so the run or the signal commits with the use
case's own change, and a failed use case leaves no run. From `go/workflow/example_usecase_test.go`:

```go
run, err := workflow.Start(u.Workflows, cx, returnKind, ReturnRequest{OrderID: order},
	workflow.Unique("return:"+order), workflow.ClaimTokens(verdictToken.For(order)))
return usecase.NewPlan(ev, usecase.Insert(usecase.NewFresh(cx, ret), u.Returns), run.Step()), nil
```
```go
signal, err := workflow.Resume(u.Workflows, cx, verdictToken.For(r.OrderID),
	ReturnVerdict{Approved: true, By: cmd.Command().By}, workflow.RequireActive())
```

The use case is audited as its own aggregate: the start, resume and cancel steps never name the audit subject, in
whatever order the plan lists them (a use case that saves no record is audited as its first event's subject).

## Rules

- **Declare every transition target** (`TransitionsTo`, `TimeoutTo`) and mark each ending state terminal. Registration
  refuses an unreachable state or an undeclared target before the service opens its port; `spec.Validate()` (Java `validate()`) lists them in a test.
- **A wait's timeout target is checked when the run enters the wait**: an undeclared one fails the run at once with
  `UNDECLARED_TRANSITION`, not days later when the timer would fire.
- **A signal comes from your own use case, never from the browser.** The approve use case checks permission and record, then calls
  `Resume`; an agent, an API client or a webhook reaches the same use case. Never give a person's approval a signed callback URL: it carries no identity.
- **Use `RequireActive` and check your own record.** Without it a signal no run owns vanishes; with it a late decision is
  still accepted while the run owns the token, so the use case checks the expense is still pending.
- **A wait releases its tokens when it ends**, so a late or repeated answer cannot count for the next question. Call
  `KeepTokens` only when the same question comes back (a timeout, an escalation, the same wait again); a new question gets a new token (add the round to the key).
- **Claim a token at start** when a signal can arrive before the first wait. The claim needs a business key known
  before the start, and the wait must listen on that key, not the run id.
- **`Unique(key)` allows one active run per client and key**; a second start is `BUSINESS_RULE` / `WORKFLOW_ALREADY_ACTIVE`.
- **Complete with a typed output**: `kind.Complete(output, data)` (Java `kind.complete`) checks the output's type; the
  state must be terminal. Fail with a code and a message safe to show, never personal data.
- **Make an external call safe to repeat**: pass `IdempotencyKey()`; `RetryAfter` for a `429`, `Fatal` to skip the retries. An
  attempt that passes its step timeout (30s unless set) has failed, so pass the handler's context or signal to the call.
- **A failed attempt leaves nothing behind**: its writes are rolled back and a signal it took is there for the next one.
- **Never call an API from a `TxState`**, and read time from the run's clock (`s.Now()`), never `time.Now()`.
- **Never rename a state name with runs in flight** (reword the label, or bump the version), and set no `messageGroup` on workflow jobs.
- **A flag is pinned on the run** (`workflow.PinBoolFlag`, `pinBoolFlag`): a toggle half-way changes nothing for it.

## When you are done

- A test drives the run with the test kit and a manual clock, not a sleep:

```go
plat := workflowtest.New(wf, db, clock) // clock is an *fwtest.Clock
_, err := plat.Run(ctx)                 // the run advances to await-manager
clock.Advance(49 * time.Hour)           // the 48h timeout fires
_, err = plat.Run(ctx)
v, ok, err := wf.View(ctx, cx, runID)   // v.CurrentState
```

- The test covers a signal, the timeout edge, a late or repeated signal, and a run that fails or is cancelled.
- The kind's graph has no problems (`spec.Validate()`), and the use cases that start and signal are tested through the runner.
- The module is wired once (`Declare`, `Build`, `Register`, `ServeWorkflows`); a kind that end users watch declares `Stages`.
