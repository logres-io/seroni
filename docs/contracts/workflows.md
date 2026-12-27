# Contract: durable workflows

Status: **written and built in Go 2026-12-11** (`go/workflow`, `go/workflow/workflowadmin`, `go/workflow/workflowtest`, receiving half `flowcatalyst.ServeWorkflows` in `go/flowcatalyst`, server-rendered admin page `adminui.Workflows` and progress component `fwui.Workflows` / `kit.WorkflowProgress`, `fwvet` analyzer `workflowdet`). Built in TypeScript 2026-12-17 (`@seroni/workflow` with `defineKind`, its
`workflowtest` kit and local delivery, the receiving half in `@seroni/logres`, the admin section `workflowsAdmin` in
`@seroni/admin`, the admin pages in `@seroni/admin-ui`, the progress component `WorkflowProgress` of `@seroni/kit`
and `Workflows` of `@seroni/ui`); it runs `conformance/workflows/mermaid.json` and `ledger.json`. The lint rule
`clock` of `@seroni/lint` refuses reading the machine's clock and its randomness, what `workflowdet` checks in Go.

A multi-day, multi-actor business process — an expense approval with escalation, client or vendor onboarding, an order fulfilment saga with compensation, KYC verification waiting on an external webhook and a manual review, or a dunning schedule — spans hours to months across sleeps, human approvals, external callbacks, deployments, and restarts.

FlowCatalyst already has two narrower primitives:
- **Durable timers** (`usecase.ScheduledFor`, [write-path](write-path.md) section 7a): one-shot reminders and deadlines with no state table.
- **Long-running operations** (`longrun`, [long-running-operations](long-running-operations.md)): bounded batch work with a progress bar and result object, lasting minutes to 24 hours.

Durable workflows fill the space between them without adding a separate orchestration cluster or pushing domain logic into the platform:

1. **Explicit durable state machine — no replay.** A workflow is declared in code as a finite graph of named states (`TxState`, `ExternalState`, `WaitState`) with typed input `I`, durable state data `D`, and output `O`. Each state handler executes once per transition and returns a sealed `Transition` (`Goto`, `Sleep`, `SleepUntil`, `Complete`, `Fail`). There is no replay from the top, eliminating replay non-determinism bugs by construction across Go, Java 25, and Rust.
2. **Graph validated at start-up; Mermaid generated from code.** Every state declares its allowed outgoing transitions (`TransitionsTo`) or `Terminal()`. Start-up validates reachability and target existence, runtime enforces declared transitions, and the framework generates a deterministic Mermaid `stateDiagram-v2` both for platform `Process` catalog sync and for live run highlighting in the admin UI.
3. **Atomic write path.** Starting a workflow (`workflow.Start`), resuming a wait (`workflow.Resume`), and cancelling a run (`workflow.Cancel`) are `usecase.Step` plan steps that commit atomically with the business aggregate change and outbox `DISPATCH_JOB` rows. Inside a `TxState`, local DB writes and `usecase.RunJoined` commit in the **same transaction** as the state transition and follow-up job. `ExternalState` runs **outside** any DB transaction with a deterministic idempotency key, retry/backoff, `RetryAfter`, timeout, and optional `OnPermanentFailure` compensation state.
4. **Zero extra infrastructure; hardened for `flowcatalyst-go`.** Runs live in the application's PostgreSQL database (`fw_workflow_*`, weekly TSID partitions managed by `partitions`) and advance through `flowcatalyst-go` signed dispatch jobs on a dedicated named endpoint `workflows`. Workflow jobs intentionally omit `messageGroup` so delayed sleep/timeout jobs never head-of-line block immediate resume jobs (per `flowcatalyst-go`'s `group_hold.go`), and long sleeps chain through `workflow.max-sleep-hop` so pending jobs stay inside recent platform partitions.

## 1. Who does what

| | The platform (`flowcatalyst-go`) | The framework (`workflow`) | The application |
|---|---|---|---|
| **Records & history** | Nothing | Tables (`fw_workflow_*`), weekly TSID partitions, transition waterfall, unique keys, waits, buffered resumes, searchable attributes | Chooses partition retention |
| **Execution** | Signed HTTP dispatch jobs with `scheduledFor`, `idempotencyKey`, `dispatchPoolCode` | Advisory lock + `dispatch_seq` hand-over, `TxState`/`ExternalState`/`WaitState`, retries, `max-sleep-hop`, local dev driver, slow repair loop | Declares kinds, state graphs, and state handlers |
| **Triggering & resuming** | Nothing | `Start`, `Resume`, `Cancel` as `usecase.Step` plan steps; optional signed `POST` webhook route | Wires into its own authenticated typed operations and event handlers |
| **Observability & UI** | Existing Activity view + trace pass-through | Standard `admin` section `workflows`, `adminui` pages with live Mermaid diagram & waterfall, `kit.WorkflowProgress` stepper, OTel spans/links, Prometheus metrics, `{app}:workflow:run:ended` event, `Process` Mermaid sync | Declares permissions/roles; optionally embeds progress stepper & pending-waits inbox |

## 2. Names

| Thing | Name |
|---|---|
| Go packages | `go/workflow` (core), `go/workflow/workflowadmin` (admin section), `go/workflow/workflowtest` (test harness), `flowcatalyst.ServeWorkflows` (receiver) |
| Module ID & config component | `workflow` (`workflow.*`) |
| Run ID | `wfr_<TSID>` (`IDPrefix = "wfr"`) |
| Named dispatch endpoint | `workflows` (`POST {receivers.path}/dispatch/workflows`) |
| Dispatch job code | `{application}:workflow:{kind}` (pattern `{application}:workflow:*`) |
| End domain event | `{application}:workflow:run:ended` |
| Platform process diagram code | `{application}:workflow:{kind}` (`DiagramType: "mermaid"`) |
| Partitioned tables | `fw_workflow_runs`, `fw_workflow_transitions`, `fw_workflow_resumes`, `fw_workflow_attributes` |
| Active-only tables (unpartitioned) | `fw_workflow_unique_keys`, `fw_workflow_waits` |
| Admin section ID & path | `workflows`, `/admin/workflows` |

## 3. Data model

Migration `V0001__create_workflows.sql` creates six tables on the default database instance.

### 3.1 Partitioned tables (weekly by TSID)

All four tables are registered via `workflow.Tables(retention)` with `partitions.WithTable` (`Ahead: 4`, `Interval: partitions.Week`). `Declared.Build` refuses to start unless every table is registered with the partition manager.

1. **`fw_workflow_runs`** (`PARTITION BY RANGE (id)`, `ByID("wfr")`):
   - `id TEXT COLLATE "C" NOT NULL PRIMARY KEY` (`wfr_<TSID>`)
   - `client_id VARCHAR(100) NOT NULL`
   - `workflow VARCHAR(63) NOT NULL` (kind name)
   - `version INTEGER NOT NULL DEFAULT 1`
   - `state VARCHAR(16) NOT NULL CHECK (state IN ('QUEUED','RUNNING','SLEEPING','WAITING','RETRYING','COMPLETED','FAILED','CANCELLED'))`
   - `current_state VARCHAR(63) NOT NULL` (state machine state name)
   - `stage VARCHAR(63)` (optional business-facing stage of the current state)
   - `started_by TEXT`, `correlation_id TEXT NOT NULL`, `start_traceparent TEXT`
   - `dispatch_seq INTEGER NOT NULL DEFAULT 1`
   - `transitions INTEGER NOT NULL DEFAULT 0` (committed state executions)
   - `state_attempts INTEGER NOT NULL DEFAULT 0` (consecutive failed attempts of `current_state`)
   - `wake_at TIMESTAMPTZ` (next scheduled sleep, retry, or wait timeout instant)
   - `created_at`, `updated_at TIMESTAMPTZ NOT NULL`, `started_at`, `finished_at TIMESTAMPTZ`
   - `deadline_at TIMESTAMPTZ` (optional overall run deadline)
   - `cancel_requested_at TIMESTAMPTZ`, `cancel_requested_by TEXT`, `cancel_reason TEXT`
   - `purge_when_finished BOOLEAN NOT NULL DEFAULT FALSE`, `purged_at TIMESTAMPTZ`
   - `input JSONB`, `data JSONB`, `pinned_flags JSONB`, `output JSONB`
   - `error_code VARCHAR(100)`, `error_step VARCHAR(63)`, `error_message TEXT`
   - Indexes: `(client_id, id DESC)`, `(client_id, workflow, id DESC)`, partial active index `(client_id, workflow, state, wake_at) WHERE state NOT IN ('COMPLETED','FAILED','CANCELLED')`.

2. **`fw_workflow_transitions`** (`PARTITION BY RANGE (run_id)`, `ByIDColumn("run_id", "wfr")`):
   - `run_id TEXT COLLATE "C" NOT NULL`, `seq INTEGER NOT NULL`, `PRIMARY KEY (run_id, seq)`
   - `client_id VARCHAR(100) NOT NULL`, `state_name VARCHAR(63) NOT NULL`, `state_kind VARCHAR(16) NOT NULL` (`TX`, `EXTERNAL`, `WAIT`, `SLEEP`, `SYSTEM`)
   - `outcome VARCHAR(24) NOT NULL` (`GOTO`, `SLEEP`, `WAIT`, `RESUMED`, `TIMED_OUT`, `COMPLETED`, `FAILED`, `RETRY`, `CANCELLED`, `OPERATOR_RETRY`, `OPERATOR_SIGNAL`)
   - `next_state VARCHAR(63)`, `signal_token VARCHAR(255)`, `attempts INTEGER NOT NULL DEFAULT 1`
   - `error_code VARCHAR(100)`, `error_message TEXT`, `detail JSONB`
   - `actor_id TEXT`, `started_at TIMESTAMPTZ NOT NULL`, `finished_at TIMESTAMPTZ NOT NULL`, `duration_ms BIGINT NOT NULL DEFAULT 0`.

3. **`fw_workflow_resumes`** (`PARTITION BY RANGE (run_id)`, `ByIDColumn("run_id", "wfr")`):
   - `run_id TEXT COLLATE "C" NOT NULL`, `token VARCHAR(255) NOT NULL`, `seq BIGINT NOT NULL`, `PRIMARY KEY (run_id, token, seq)`
   - `client_id VARCHAR(100) NOT NULL`, `payload JSONB`, `resumed_by TEXT`, `traceparent TEXT`, `consumed_at TIMESTAMPTZ`, `created_at TIMESTAMPTZ NOT NULL`.

4. **`fw_workflow_attributes`** (`PARTITION BY RANGE (run_id)`, `ByIDColumn("run_id", "wfr")`):
   - `run_id TEXT COLLATE "C" NOT NULL`, `name VARCHAR(63) NOT NULL`, `PRIMARY KEY (run_id, name)`
   - `client_id VARCHAR(100) NOT NULL`, `value VARCHAR(255) NOT NULL`, `updated_at TIMESTAMPTZ NOT NULL`.
   - Index: `(client_id, name, value, run_id DESC)` for fast business-key search (`order_id=ord_123`, `phase=escalated`).

### 3.2 Active-only tables (unpartitioned)

Per the partitions ruling ([AGENTS.md](../../AGENTS.md) section "Unbounded tables"), global uniqueness constraints cannot be partitioned on `run_id`. Rows in both tables are deleted atomically when a run reaches a terminal state, keeping both tables bounded by active runs only:

5. **`fw_workflow_unique_keys`**:
   - `client_id VARCHAR(100) NOT NULL`, `workflow VARCHAR(63) NOT NULL`, `unique_key VARCHAR(255) NOT NULL`, `PRIMARY KEY (client_id, workflow, unique_key)`
   - `run_id TEXT COLLATE "C" NOT NULL`, `created_at TIMESTAMPTZ NOT NULL`.
   - Index: `(run_id)` for fast cleanup on terminal transition.

6. **`fw_workflow_waits`**:
   - `client_id VARCHAR(100) NOT NULL`, `token VARCHAR(255) NOT NULL`, `PRIMARY KEY (client_id, token)`
   - `run_id TEXT COLLATE "C" NOT NULL`, `state_name VARCHAR(63)`, `waiting BOOLEAN NOT NULL DEFAULT FALSE`
   - `timeout_at TIMESTAMPTZ`, `assignee_role VARCHAR(100)`, `assignee_principal TEXT`, `label VARCHAR(255)`, `created_at TIMESTAMPTZ NOT NULL`.
   - Indexes: `(run_id)`, partial inbox index `(client_id, assignee_role, timeout_at) WHERE waiting = TRUE`, `(client_id, assignee_principal, timeout_at) WHERE waiting = TRUE`.

## 4. State machine definition and graph validation

A workflow is declared with `workflow.NewKind[I, D, O](name, opts...)` and defined with `workflow.Define(kind, initData)`:
- `name`: `[a-z][a-z0-9-]{0,62}`.
- `Version(v)`: positive integer (default 1), persisted on `fw_workflow_runs.version`.
- `InitialState(s)`: required entry state.
- `MaxActivePerClient(n)`: default 100 (1..10,000).
- `MaxTransitions(n)`: default 256 (1..10,000), preventing infinite loops.
- `DefaultTimeout(d)`: optional overall run deadline (0 = none; up to 365 days).
- `PurgeWhenFinished()`: wipes `input`, `data`, `output`, `fw_workflow_resumes.payload`, and `fw_workflow_transitions.detail` when the run reaches a terminal state, whichever it is (completed, failed or cancelled), stamping `purged_at`, in the transaction that ends the run. *(Until 2026-12-22 Java and Rust purged completed runs only and kept the signal payloads.)*
- `Stages(Stage{Key, Label}...)`: optional ordered business-facing milestones rendered by `kit.WorkflowProgress`.

Each state is one of three kinds:
- **`TxState(name, handler, opts...)`**: executes inside a PostgreSQL transaction (`s.Tx()`). Handler returns `(Transition[D], error)`. Returning an error rolls back the transaction and retries according to state retry policy.
- **`ExternalState(name, handler, opts...)`**: executes **outside** any DB transaction. Context carries `s.IdempotencyKey()` (`{run_id}:{state}:{transitions}`, the count as it was at the first attempt: each failed attempt adds a `RETRY` row and raises the count, so the key takes `attempt - 1` off and every attempt of one entry into the state gives the same key; corrected 2026-12-18, Go and Java gave a new key on each retry), `s.Attempt()`, `s.MaxAttempts()`, and deadline from `StepTimeout` (default 30s). Returning `RetryAfter(d, err)` overrides the retry backoff; returning `Fatal(code, err)` skips remaining retries. When permanent failure occurs and `OnPermanentFailure(compState)` is declared, the engine transitions into `compState` with `s.LastError()` populated; otherwise the run transitions to `FAILED`.
- **`WaitState(name, specFn, opts...)`**: declares one or more wait branches (`OnSignal(token, handler)` — supporting multi-event waits and ordered inbox consumption of pre-claimed tokens!) and optional `OnTimeout(duration, nextState)` + `WaitMeta{AssigneeRole, AssigneePrincipal, Label}`. A wait may also declare that it **keeps its tokens** (`KeepTokens()` in Go; the same option in each language's idiom); see "Wait tokens" below.

**Wait tokens** (owner ruling 2026-12-19; shared test case `conformance/workflows/tokens.json`). A token is a signal's name and key. A run **owns** a token while a `fw_workflow_waits` row names it; a `Resume` for a token no live run owns is a no-op, or `NOT_FOUND` / `WORKFLOW_WAIT_NOT_FOUND` under `RequireActive()`.
1. **By default a token belongs to its wait.** The run owns it from entering the wait (or from its start, if `Claim` named it) until the wait ends. When the wait ends, by a signal taken or by its timeout, every token of the wait is released (its row deleted) and every other unconsumed signal stored for those tokens on that run is discarded (marked consumed without running a handler), in the transaction that ends the wait. So a stale or repeated decision never answers a later wait: a duplicate approval from a first review cannot approve a second review after "request changes".
2. **A wait that keeps its tokens** leaves them with the run when it ends (row kept, `waiting = FALSE`), and keeps their stored unconsumed signals, until the run ends. A signal sent between visits is stored (accepted under `RequireActive()`) and taken the next time the run waits on that token. For a loop where the same question comes back: an approval that escalates and returns to the same wait.
3. A new question gets a new token: a review that can be repeated after changes keys its token by the round, not by the run alone.
4. The run's end (every terminal status, a cancel included) releases all its tokens.
5. A multi-branch wait applies the choice to all of its tokens.

Before 2026-12-19 Go and TypeScript kept every token until the run ended and Java and Rust released it at the wait's end; none discarded the other stored signals.

**Start-up validation (`Register` / `Build`):**
1. Initial state exists.
2. No duplicate state names; all names match `[a-z][a-z0-9-]{0,62}`.
3. Every `TransitionsTo(...)` and `OnPermanentFailure(...)` target names an existing state.
4. Every state either declares at least one outgoing transition or is marked `Terminal()`.
5. Every declared state is reachable from `InitialState` (prevents dead states).
6. Runtime enforcement: a handler returning a `Goto`/`Sleep` target not listed in its state's `TransitionsTo(...)` fails the run with `UNDECLARED_TRANSITION`. *(2026-12-20: Java and Rust reported these as `INVALID_TRANSITION`; both use `UNDECLARED_TRANSITION` now. Not settled: a state that completes without being declared terminal is `UNDECLARED_TRANSITION` in Go and TypeScript and `INVALID_TRANSITION` in Java and Rust.)*
7. A wait's timeout target is checked when the wait is **entered** (amended 2026-12-20). A wait is built by a function of the run's data, so its timeout target (`w.WithTimeout(d, target)`) cannot be checked at registration. A target the state did not declare (`TimeoutTo(target)`, or `TransitionsTo(...)`) fails the run with `UNDECLARED_TRANSITION` at once, where it used to fail only when the timer fired, which can be days later. Built in all four languages 2026-12-20. Java also reported these failures (this one, the timer's, and an undeclared goto or sleep target) as `INVALID_TRANSITION`; they are `UNDECLARED_TRANSITION` now, as the contract says, and `INVALID_TRANSITION` remains for a state that completes without being declared terminal.
8. The output of a completed run is typed where the kind is in reach (2026-12-20): Go `kind.Complete(output O, data D)` and Java `kind.complete(O output, D data)` check the output against the kind's `O` when the code compiles; the package function `workflow.Complete(output any, data D)` (Java `Transition.complete`) does not. A token is claimed at the start by its typed reference: Go `workflow.ClaimTokens(refs ...)` beside `workflow.Claim(tokens ...string)`; Java's `StartOptions.claim` and Rust's `StartOptions::claim(&TokenRef<T>)` already take the reference, and TypeScript's `claim` takes a reference or a string. Rust's `Transition::complete` and TypeScript's `s.complete` are typed by the kind already.
9. A use case's start, resume and cancel steps are **module steps, never the subject of the use case's audit row** (amended 2026-12-20, write-path contract section 7, "the audit subject"). The use case is audited as its own aggregate, wherever the workflow step sits in the plan, and as its event's subject when it has no aggregate. Go and TypeScript used to make the step the subject (`WorkflowRun`, with the run's id, or for a resume the raw token) when it was written before the aggregate; Java and Rust never did. The entity type `WorkflowRun` remains for the audit rows the module writes itself, for what an administrator does to a run. Go and TypeScript built 2026-12-20.

## 5. Mermaid diagram generation and Process catalog sync

Every registered workflow generates a deterministic Mermaid `stateDiagram-v2` via `spec.Mermaid()` / `wf.Mermaid(kind)` (verified by `conformance/workflows/mermaid.json`):
- A state is called `{id}`: `s_` and its name with `_` for every `-`. *Amended 2026-12-27:* until then it was the name itself, and Mermaid
  refused every diagram with a hyphen in a state's name, or with a state called `note`, `class` or `default`.
- `[*] --> {id of initial}`
- One declaration per state: `state "{label}" as {id}`, with the state's name when it has no label, and `'` for every `"`
- Edges in sorted declaration order, with ` : timeout` or ` : on error` where applicable
- `{id} --> [*]` for terminal states
- `wf.MermaidForRun(detail)` appends `classDef current`, `classDef visited`, `classDef failed` and `class` directives for live rendering inside `kit.Diagram` on the admin detail page.
- `flowcatalyst.ServeWorkflows(platform, wf)` automatically adds a `flowcatalyst.Process` entry (`{app}:workflow:{kind}`, `DiagramType: "mermaid"`, `Body: spec.Mermaid()`) to the platform sync catalog unless the application declared that code itself.

## 6. Starting, resuming, and cancelling (atomic `usecase` plan steps)

1. **`workflow.Start(wf, cx, kind, input, opts...)`** returns `(Started, error)`:
   - Options: `Unique(key)` (returns `Started.Existing() == true` inside `Start` or on conflict? Inside the plan step, if `UniquePolicySkip` is set it becomes a no-op referencing the active run; default `UniquePolicyReject` refuses with `BUSINESS_RULE` / `WORKFLOW_ALREADY_ACTIVE`!), `Claim(tokens...)` (pre-claims wait tokens atomically at start so early webhooks/events are buffered in `fw_workflow_resumes`!), `Attr(k, v)`, `PinFlags(flagsInstance, flagHandles...)` (resolves and freezes declared feature flags at workflow start!), `RunTimeout(d)`.
   - Plan step commits: active-run limit check (advisory lock on `(client_id, workflow)`), `fw_workflow_runs` insert (`QUEUED`), `fw_workflow_unique_keys` insert, `fw_workflow_waits` pre-claim inserts, `fw_workflow_attributes` inserts, and immediate wake-up `DISPATCH_JOB` (plus optional deadline timer job) in one transaction.
2. **`workflow.Resume(wf, cx, token, payload)`** returns `(Resumed, error)`:
   - Plan step runs inside the caller's `usecase` transaction (preserving RBAC, validation, domain mutation, and audit attribution):
     - Looks up `(client_id, token)` in `fw_workflow_waits`.
     - If no active run owns the token (see "Wait tokens": released when its wait ended, unless the wait keeps its tokens): no-op (optionally `RequireActive()` refuses with `NOT_FOUND` / `WORKFLOW_WAIT_NOT_FOUND`).
     - Appends the payload into `fw_workflow_resumes` with `resumed_by = cx.Principal()` and `traceparent` from `ctx`.
     - If the run is currently `WAITING` on this token, increments `dispatch_seq` and writes an immediate wake-up `DISPATCH_JOB` (no `messageGroup`!) in the same transaction.
3. **`workflow.Cancel(wf, cx, runID, reason)`** returns `(usecase.Step, error)`:
   - Plan step marks `cancel_requested_at`, `cancel_requested_by`, `cancel_reason` on an active run and enqueues an immediate wake-up `DISPATCH_JOB` so sleeping/waiting runs cancel promptly without waiting for their wake timer.

## 7. Execution engine, locking, delivery budget, and sleep hopping

- **Named endpoint:** `POST {receivers.path}/dispatch/workflows`, job code `{app}:workflow:{kind}`.
- **No `messageGroup` on workflow jobs:** Prevents `flowcatalyst-go` `group_hold.go` from blocking an immediate resume job behind a future-scheduled sleep or wait-timeout job.
- **Per-run serialization:** Each turn acquires a PostgreSQL transaction-scoped advisory lock keyed on `run_id` (`pg_try_advisory_xact_lock`). If held, returns `Defer(2s)`.
- **Delivery budget (`workflow.delivery-budget`, default `10s`):** Consecutive `Goto` transitions execute in one HTTP delivery until the run sleeps, waits, ends, fails, or exceeds the delivery budget, at which point the engine increments `dispatch_seq` and writes a follow-up `DISPATCH_JOB` (with `dispatchPoolCode` / `dispatchPoolId` when configured).
- **Sleep hopping (`workflow.max-sleep-hop`, default `7d`):** Any sleep or wait timeout further in the future than `max-sleep-hop` schedules a wake-up job at `now + max-sleep-hop`. When that hop fires, if `now < wake_at`, it schedules the next hop.
- **Repair loop (`workflows-repair`):** Runs every `workflow.repair-interval` (default `5m`, behind `locks` when given), finding active runs whose `wake_at < now - repair-grace` (default `2m`) or that have an unconsumed resume while `WAITING`, and delivers/re-enqueues a wake-up. Increments `fw_workflow_repaired_total{workflow}` and logs `WARN`.
- **Local driver (`WithLocalDelivery()`):** Refused outside `APP_ENV=local|test` and refused beside an enabled `flowcatalyst` module; polls `outbox_messages` targeting `LocalTarget` (`http://workflows.invalid/dispatch/workflows`) via shared `internal/jobrows`.

### 7a. Failures, repeated deliveries and time limits (2026-12-22; vector `conformance/workflows/failures.json`)

Written after a review found that the four engines had drifted apart here and no shared test covered it. Delivery is at-least-once and an external state runs without the run's lock, so two deliveries of one state can overlap.

1. **A failed attempt leaves nothing behind but its record.** When a transactional state's handler or a signal's handler fails (an error, a throw, a panic, or an SQL error that aborted the transaction), its transaction is rolled back, and the attempt is recorded in a **new** transaction. So the rows it wrote are gone, the attempt is counted even when PostgreSQL refused the handler's SQL, and a signal it had taken is unconsumed again, with its token still owned by the run, for the next attempt.
2. **A result is recorded only on the entry into the state it belongs to.** Before the outcome of an external state is recorded, success or failure alike, the engine takes the run's lock, reads the run again and compares `current_state` and `transitions` with the values the attempt started from. When either differs, or the run has ended, the outcome is dropped and the delivery acknowledged: no ledger row, no job, no push. Another delivery has already decided that state.
3. **`StepTimeout` bounds every external attempt.** The handler's cancellation (context, `AbortSignal`, interrupt, dropped future) fires at the step timeout or when the delivery itself is cancelled, whichever is first. An attempt that passes its step timeout is a failed attempt (`STEP_FAILED`, retried as any other), whether or not the handler reacts; what a handler that ignores cancellation returns later is dropped.
4. **Application code never escapes the engine.** A panic or throw in a wait's function or in its timeout-data function ends the run as an error from it does (`DATA_DECODE_FAILED`). One in a state's or a signal's handler is a failed attempt. Neither ends the repair loop, and one run's failure never stops a repair pass from reaching the next run.
5. **A repeated delivery to a run already waiting changes nothing.** With no stored signal and no timeout due it writes no ledger row, does not count a transition and does not write the wait again.
6. **A wait token another active run owns** fails the run with `WORKFLOW_TOKEN_IN_USE` when the wait is entered.
7. **A signal and a run entering its wait cannot miss each other.** `Resume` locks the wait row (`FOR UPDATE`) before it decides whether to write a wake-up.
8. **Repair also finds a stranded `RUNNING` run**: one not updated for the repair grace plus the longest step timeout the language accepts (5 minutes in Go and TypeScript, 10 minutes in Java and Rust), whose hand-over job was lost.

## 8. Signed `POST` webhook callbacks (external third parties only)

- `wf.WebhookURL(cx, token, expiresIn)` generates an HMAC-SHA256 signed URL pointing to `POST {publicBaseURL}{webhookPrefix}/webhooks/{signature_payload}` (`Cache-Control: no-store`, never `GET`).
- Mounted via `wf.WebhookRoutes()` behind a required rate limiter (`WithWebhookRateLimit`) and `WithWebhookSigningKey(secret)` (required outside `local`/`test`).
- Validates signature, expiry, `POST` method, `application/json` body (400 on invalid JSON, 404 when no active run owns `(client_id, token)`, 202 when delivered). Never used for authenticated human approvals.

## 9. Observability, tracing, metrics, and end event

- **Tracing:** Receiver span `dispatch workflows {kind}` gets attributes `fw.workflow.id`, `fw.workflow.kind`, `fw.workflow.version`, `fw.workflow.state`, `fw.workflow.current_state`, `fw.workflow.start_traceparent`. Each executed state gets a child span `workflow.state {state_name}` with `fw.workflow.state_kind`, `fw.workflow.attempt`, `fw.workflow.outcome`. Payloads and customer error texts are never placed on spans or logs.
- **Metrics:** `fw_workflow_started_total{workflow}`, `fw_workflow_finished_total{workflow,state}`, `fw_workflow_transitions_total{workflow,state,outcome}`, `fw_workflow_state_duration_seconds{workflow,state}`, `fw_workflow_wait_duration_seconds{workflow,state}`, `fw_workflow_repaired_total{workflow}`.
- **Domain event:** `{application}:workflow:run:ended` emitted once in the terminal transition's transaction with `{id, workflow, version, state, currentState, errorCode, startedBy, createdAt, startedAt, finishedAt}` — never `input`, `data`, `output`, or `errorMessage`.
- **The record of an ending (owner ruling 2026-12-18; vector `conformance/workflows/ledger.json`, which every language runs):**
  - Every ending the engine decides, and not a state's own outcome, writes one `SYSTEM` ledger row at the run's current state, counted in `transitions`: `CANCELLED` for a cancel (actor = who asked), `FAILED` with the error code and the fixed message for a run past its deadline (`TIMED_OUT`) or past its maximum number of transitions (`MAX_TRANSITIONS_EXCEEDED`). `error_step` is set only when a state's own execution failed, so it is empty for these.
  - A cancel's reason is the caller's text: it is stored in `cancel_reason` only, never in `error_message` of the run or of the ledger row, which hold reader-safe fixed texts.
  - A state that fails with a non-retryable (`Fatal`) error and has no error target ends the run with `State failed permanently.`; `State failed after exhausting retries.` is only for a state whose retries ran out.
  - The other engine-decided failures (an undefined state, a transition the state did not declare, a payload over the limit, a wait token in use, data that does not decode) still write no ledger row: not yet aligned to this rule.
- **Live pushes:** Optional `WithPushes(pushes)` writes throttled `workflow.changed` pushes on `{application}:workflow:{run_id}` (state, currentState, stage, transitions — never payloads).

## 10. Admin UI, business UI, and client lifecycle

- **Admin section (`workflowadmin`, section id `workflows`, path `/admin/workflows`):**
  - Permissions: `{app}:admin:workflows:view`, `{app}:admin:workflows:inspect-payload` (reveals input/data/output/step details with `Cache-Control: no-store` and audit row), `{app}:admin:workflows:retry`, `{app}:admin:workflows:cancel`, `{app}:admin:workflows:signal`.
  - Operations under `/api/admin/workflows`: `listAdminWorkflows`, `getAdminWorkflow`, `getAdminWorkflowPayload`, `retryAdminWorkflow`, `cancelAdminWorkflow`, `wakeAdminWorkflow`, `signalAdminWorkflow`, `listAdminWorkflowDefinitions`.
  - `adminui.Workflows` renders `/admin/workflows` (filters: workflow, state, attribute `k=v`, overdue, cursor pager) and `/admin/workflows/{id}` (live Mermaid `kit.Diagram` highlighting visited/current/failed states, deep link to `/admin/activity?correlationId=...`, transition waterfall, gated payload reveal dialog, retry/cancel/wake forms).
- **Business UI (`kit.WorkflowProgress`, `fwui.Workflows`):**
  - Renders localized milestone stepper from declared `Stages`, active wait/retry status, and live Datastar SSE updates via `fwui.Live` (answering `204` once terminal).
  - *Added 2026-12-18 (Go):* with `fwui.WorkflowPush(listeners)` and a push gateway given to the UI module, the component is in gateway mode while the run is active: it holds a push listener for the run's topic, and each push fetches one render from `GET {prefix}/workflows/{id}/refresh` ([server-rendered UI](server-rendered-ui.md) section 21 rule 7). The ticket is minted under the declared push rules, so declare `workflow.TopicPattern`. Without a gateway the stream above is unchanged.
  - *Added 2026-12-27:* the texts of the run page's forms and columns that only Blood shows (`admin.workflows.answer.*`, `actor`, `finished`, `note`, `attributes`, `cancel_asked`, `no_reason`, `any`, `reason.too_long`) are in the shared catalogs. Blood opens a run in the drawer from `GET /admin/workflows/{id}/drawer`.
  - `wf.PendingWaits(ctx, cx, filter)` queries active waits for building authenticated approval/task inboxes.
- **Client lifecycle (`wf.RegisterClientLifecycle(registry)`):**
  - Registers `OnExport` (writes client's workflow runs & transitions NDJSON) and `OnPurge` (cancels active runs, deletes client rows from all six `fw_workflow_*` tables), both under the name `workflows`. Java `registerClientLifecycle`, TypeScript the same, Rust `Workflows::register_client_lifecycle` (crate feature `client-lifecycle`), Blood `seroni.clients.workflows`.
  - The export writes `runs-NNNN.ndjson` and `transitions-NNNN.ndjson`, 200 runs a step, never the input, data, output or an error's message.
  - The purge deletes 200 runs a step with everything of theirs, the row of the run last, and sweeps all six tables in its last step. It first takes the lock of each run that has not ended: it waits for a delivery that is running it, so that nothing the delivery writes is left behind. *(2026-12-25: until then Go and Java exported no transitions and took no locks, and Rust had neither hook.)*
  - An application that registers neither keeps a purged client's runs until their partitions are dropped.

## 11. Configuration and code

Settings (component `workflow`):
| Key | Type | Default | Range |
|---|---|---|---|
| `workflow.delivery-budget` | duration | `10s` | `0s`..`10m` |
| `workflow.max-sleep-hop` | duration | `168h` (7d) | `1h`..`720h` |
| `workflow.max-payload-bytes` | int | `65536` | `1024`..`1048576` |
| `workflow.progress-interval` | duration | `1s` | `0s`..`1m` |
| `workflow.dispatch-pool-id` | string | none | `[0-9A-Za-z_-]{1,17}` |
| `workflow.dispatch-pool-code` | string | none | `[a-zA-Z0-9_-]{1,100}` |
| `workflow.repair-interval` | duration | `5m` | `0s` or `30s`..`24h` |
| `workflow.repair-grace` | duration | `2m` | `10s`..`24h` |
| `workflow.webhook-public-base-url` | string | none | absolute http(s) URL |
| `workflow.webhook-signing-key` | secret | none | required outside `local`/`test` when webhooks enabled |

## 12. Static analysis (`fwvet` `workflowdet`)

`cmd/fwvet/workflowdet` inspects workflow state handlers and reports direct calls to `time.Now()` or `math/rand` inside handlers (handlers must use `s.Now()` from the injected clock for deterministic test time-travel).
