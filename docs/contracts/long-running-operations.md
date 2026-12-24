# Contract: long-running operations

Status: **written and built in Go 2026-12-03** (`go/longrun`, with the receiving half in
`go/flowcatalyst`), for plan item N8; **built in Java 2026-12-04** (`framework-longrun`, with the
receiving half `LongRunReceiverModule` in `framework-flowcatalyst`; section 23 has the Java names and
differences); built in TypeScript 2026-12-17 (`@seroni/longrun`, with the receiving half in `@seroni/logres`; the
server-rendered component is `LongRun` in `@seroni/kit` and `LongRuns` in `@seroni/ui`). The plan's row fixes the outline; the points this
contract decides beyond it are listed in section 21 (confirmed by the owner 2026-12-03), and what it leaves
open is in section 22. The six build choices at the end of section 21 were confirmed on 2026-12-04. The progress component of
the UI kits (section 18) was built on 2026-12-04, at the owner's request, in both server-rendered kits and
the SPA kit; it added `canCancel` to the view (section 12.1). Signed download links for
results were added on 2026-12-03, after plan item N7 (section 11).

*Added 2026-12-03 by owner ruling, built in Go:* a slow repair loop for runs whose jobs the platform
lost (section 9.1), a local driver that delivers the jobs in process when `APP_ENV` is `local` or
`test` (section 6a), and an event when a run ends (section 10a). They answer open questions 1 and 3
of section 22.

An export, an import or a bulk change takes minutes. An HTTP request cannot wait for it, a replica
may restart in the middle, and the person who asked wants to see how far it is and to be able to
stop it. Without help each application writes a status table, a loop that polls it, and its own
answers to "what if it runs twice" and "what if it never finishes". This contract gives one answer:

1. The work is described by a **record** in the application's database: its state, its progress,
   its result or its error. It belongs to one client.
2. The record is written **in the transaction of the use case that asked for the work**, together
   with the dispatch job that starts it. The HTTP answer is `202` with the record's address.
3. The work runs as **dispatch jobs on a named dispatch endpoint of its own**, in **bounded steps**.
   Each step commits its work, a **checkpoint** and, when another delivery must go on, the next
   dispatch job, in one transaction. A restart continues from the last checkpoint.
4. Progress is **pushed** as a hint; the read route is the truth. A **cancel** is a mark on the
   record that the work sees at the next step.
5. Nothing new is asked of the platform: dispatch jobs (with `scheduledFor`) and push are enough
   (owner rule: the platform takes only what is genuinely shared or needs central control).

There is no in-process timer, no loop that polls the table for work and no workflow engine. (The
repair loop of section 9.1 reads the table once an hour for runs that nothing ended; section 9.1 says
why that is not the loop this sentence refuses.)

## 1. Who does what

| | The platform | The framework | The application |
|---|---|---|---|
| The record | Nothing | The table, its states, the read, list, cancel and result routes | Chooses the retention |
| The work | Delivers dispatch jobs, at least once | Loads the record, runs one step at a time, saves the checkpoint, hands over, retries, times out | Writes the step function of each kind |
| Starting | Nothing | One plan step | Adds the step to the plan of its own use case; serves its own `202` route |
| Progress | Delivers pushes (when it hosts push) | Writes a throttled push | Declares who may subscribe |
| Limits | Nothing | Enforces them | Chooses them per kind |

## 2. Names

`httpfw` already calls a typed HTTP route an **operation** (`httpfw.Operation`, the OpenAPI
contract). The capability keeps the plan's title, "long-running operations", because that is what a
reader looks for, but nothing in the code or on the wire is called an operation:

| Thing | Name | Why not another |
|---|---|---|
| The record, and the work it describes | a **run** (`longrun.Run`) | "operation" is a typed route; "job" is a dispatch job and a scheduled job; "task" is the platform's dispatch-job kind `TASK`, MCP's tasks, and the helper the owner refused |
| The Go package | `longrun` (module id `longrun`, settings `longrun.*`) | |
| The table | `fw_long_runs` (framework tables carry the `fw_` prefix) | |
| A run's id | `run_` followed by a TSID | |
| The routes | `{base}/long-runs` | |
| The dispatch endpoint | `long-runs` | |
| One kind of work | a **kind** (`longrun.Kind`), named `[a-z][a-z0-9-]{0,62}` | |

## 3. The record

### 3.1 The table

`fw_long_runs`, created by the module's migration set (module `longrun`, on the default database
instance). Everything a query filters or orders on is a relational column; `JSONB` holds only the
four values the framework never looks inside.

| Column | Type | Meaning |
|---|---|---|
| `id` | `text COLLATE "C"`, primary key, **the partition key** | `run_<TSID>` |
| `client_id` | `varchar(100)`, not null | the client the run belongs to; every statement filters on it |
| `kind` | `varchar(63)`, not null | the kind's name |
| `state` | `varchar(16)`, not null, checked | section 3.2 |
| `principal_id` | `text`, null | who started it; null for a run started without a principal |
| `correlation_id` | `text`, not null | the correlation id of the request that started it; every job of the run carries it |
| `created_at`, `updated_at` | `timestamptz`, not null | from the injected clock |
| `started_at`, `finished_at` | `timestamptz`, null | the first delivery; the terminal transition |
| `deadline_at` | `timestamptz`, not null | `created_at` plus the kind's time limit (section 9) |
| `cancel_requested_at`, `cancel_requested_by` | `timestamptz`, `text`, null | the cancel mark (section 8) |
| `dispatch_seq` | `integer`, not null, from 1 | which dispatch job is in charge (section 6.3) |
| `steps` | `integer`, not null, from 0 | steps committed; the version of the work |
| `step_failures` | `integer`, not null | failed attempts of the current step, in a row |
| `next_attempt_at` | `timestamptz`, null | when a failed step is tried again |
| `progress_done`, `progress_total` | `bigint`, not null | the count so far and the whole; a total of 0 means unknown |
| `progress_detail` | `jsonb`, null | the application's own detail of the progress, an object |
| `progress_pushed_at` | `timestamptz`, null | the last progress push (section 10) |
| `params` | `jsonb`, not null | what the work was asked to do |
| `checkpoint` | `jsonb`, null | where the work is; null before the first step commits |
| `result` | `jsonb`, null | the small result of a run that succeeded |
| `result_store`, `result_key`, `result_content_type`, `result_filename`, `result_bytes` | text and `bigint`, null | the large result, in an object store (section 11) |
| `error_code`, `error_message` | `varchar(100)`, `text`, null | why a run failed |

Indexes: `(client_id, id DESC)` for a client's list, `(client_id, principal_id, id DESC)` for a
person's own list, and `(client_id, kind)` where the state is `QUEUED` or `RUNNING`, which the limit
of section 4 counts. The repair loop's look (section 9.1) reads the same partial index.

The table is `PARTITION BY RANGE (id)`. A run's id is time ordered, so the primary key stays `id`
and a read by id prunes to one partition (partitions contract, section 2). Section 17 says how it is
registered and kept.

### 3.2 States

| State | Meaning | Terminal |
|---|---|---|
| `QUEUED` | written; no delivery has reached it yet | no |
| `RUNNING` | a delivery has reached it | no |
| `SUCCEEDED` | a step returned the result | yes |
| `FAILED` | a step failed it, the attempts ran out, the time limit passed, or a stored value could not be used | yes |
| `CANCELLED` | the work saw the cancel mark | yes |

Transitions, all of them:

| From | To | When |
|---|---|---|
| (none) | `QUEUED` | the starting use case commits (section 5) |
| `QUEUED` | `RUNNING` | the first delivery, before the first step, in a transaction of its own, so that a reader sees `RUNNING` while the first step works |
| `QUEUED`, `RUNNING` | `CANCELLED` | a delivery finds the cancel mark (section 8) |
| `QUEUED`, `RUNNING` | `FAILED` | section 7 and section 9 |
| `RUNNING` | `RUNNING` | a step commits and there is more to do |
| `RUNNING` | `SUCCEEDED` | a step returns the result |

A terminal state never changes. **The state has one writer, the worker** (section 6): a cancel
request only writes the mark, and the deadline is a delivery like any other. So no two statements
ever race to decide a state.

## 4. Kinds and their limits

A **kind** is one sort of work: an orders export, a price import. It is declared in code, once, with
the three types the work uses and its limits:

- `P`, the **parameters**: what this run was asked to do. Written when the run starts, never changed.
- `C`, the **checkpoint**: where the work is. The zero value before the first step.
- `R`, the **result**: the small value a successful run returns.

Each is stored as JSON. The limits of a kind (code, because an application has several kinds with
different values; config-and-code contract section 1):

| Limit | Default | Range | Meaning |
|---|---|---|---|
| active runs per client | 2 | 1 to 1,000 | how many runs of this kind one client may have `QUEUED` or `RUNNING` at once |
| time limit | 1 hour | 1 minute to 24 hours | how long after it was created a run that has not finished is failed (section 9) |
| step attempts | 5 | 1 to 20 | how many times in a row one step may fail before the run is failed (section 7) |

A kind's step function is registered in the build function. A kind with no step function cannot be
started (the start fails as a programming error). A kind's name is stored on every run, so it is
never reused for different types.

## 5. Starting a run

A run is started **inside a use case**, by one plan step:

1. The use case's `Execute` asks the module for a start: the kind, the parameters, the `Context`.
   The module checks the parameters' size (over `longrun.max-checkpoint-bytes`: `VALIDATION` /
   `LONG_RUN_PARAMS_TOO_LARGE`), makes the id and returns a value that carries the id and **one plan
   step**. It writes nothing: a start whose step is in no plan starts nothing.
2. The use case puts the step in its plan, beside whatever else it changes and the event it emits.
3. When the runner applies the plan, the step, in the attempt's transaction:
   - takes a transaction-scoped advisory lock on the client and kind, counts the client's active
     runs of the kind, and refuses with `BUSINESS_RULE` / `LONG_RUN_LIMIT` when the kind's limit is
     reached (the use case fails and nothing is written);
   - inserts the record in state `QUEUED`;
   - writes two rows of type `DISPATCH_JOB` to the outbox with the framework's outbox writer: the
     **work job** (deliverable at once) and the **deadline timer** (`scheduledFor` the record's
     `deadline_at`).

So the record and its jobs exist exactly when the change that asked for them committed, and a
failed or retried attempt leaves none. The start is a module's step of the plan, not an aggregate
step: it is checked against the `Context`'s client, and the run is the audit row's subject (entity
type `LongRun`) only when the plan has **no aggregate step** of the application's, wherever the
start sits among the steps *(amended 2026-12-20, write-path contract section 7, "the audit
subject"; it used to be "when the plan has no aggregate before it", which made the subject depend
on the order of the steps)*. Built in Go, Java, Rust and TypeScript 2026-12-20.

*This amends the write-path contract, section 7a, which says only the runner writes dispatch-job
rows:* the long-run module writes them too, with the same writer, in the same transaction, in the
start step and in the worker's step transaction (section 6). One step instead of a step and two
`Plan.Dispatch` calls means a use case cannot write the record and forget the job that runs it.

**The HTTP answer** is the application's own route: a typed operation with the success status `202`
whose handler runs the use case and then answers the run's view (section 12) with the header
`Location: {base}/long-runs/{id}`. The module provides both in one call.

A request repeated by its sender starts a second run. An application that must not allow that uses
the `Idempotency-Key` support of the HTTP layer, or a limit of 1.

### 5.1 The jobs

Every job of a run is a dispatch job to the application's own receiver:

| Field | Work job and follow-up jobs | Deadline timer |
|---|---|---|
| `code` | `{application}:long-run:{kind}` | the same |
| `targetUrl` | `{flowcatalyst.subscription-target-base-url}{flowcatalyst.receivers.path}/dispatch/long-runs` | the same |
| `payload` | `{"run":"run_…","seq":n}` | `{"run":"run_…","deadline":true}` |
| `messageGroup` | the run's id, so the platform delivers a run's jobs one at a time, in order | none: a job held until its time must not hold up the group |
| `idempotencyKey` | `{run id}:{seq}` | `{run id}:deadline` |
| `externalId` | the run's id | the same |
| `scheduledFor` | only on a retry (section 7) | `deadline_at` |
| `dispatchPoolId` | `longrun.dispatch-pool-id`, when set | the same |
| client | the `Context`'s client, as `clientCode` (write-path contract 7a) | the same |

`{application}` is the application's code on the platform (`flowcatalyst.application`): the platform
confines an application's jobs by the first segment of the code and signs the delivery with that
application's service account.

## 6. Running

### 6.1 The endpoint

The receiving half registers one handler on the named dispatch endpoint `long-runs`
(`POST {flowcatalyst.receivers.path}/dispatch/long-runs`), for the pattern
`{application}:long-run:*`. It is never chained on the default endpoint, and nothing else is
registered on it. The delivery is checked like every delivery (signature, the client named by the
signed envelope) and the handler runs with the delivery's `Context`: the application's service
principal, acting for the run's client. It hands the payload to the module and answers what the
module decides: acknowledge, defer, or (an error) `503`.

### 6.2 One step

A **step** is one bounded piece of the work: a page of an export, a batch of an import. For each
step the module opens one transaction (READ COMMITTED) and, in it:

1. takes the run's **lock**: a transaction-scoped advisory lock keyed by the run's id, without
   waiting. Held by another delivery: this one is **deferred** (2 seconds) and does nothing;
2. reads the record by id and the `Context`'s client. Missing: acknowledged, with a warning. Terminal:
   acknowledged. A job whose `seq` is below the record's `dispatch_seq`: acknowledged (section 6.3);
3. decides from what it found, in this order: the cancel mark makes the run `CANCELLED`; a passed
   deadline makes it `FAILED` / `TIMED_OUT`; a job that arrives before the time of its retry
   (section 7) is deferred until then; a kind with no step function in this process is deferred
   (30 seconds: during a deployment another replica may know it); a `QUEUED` run becomes `RUNNING`
   (this transaction commits and the next one runs the first step);
4. calls the kind's step function with the parameters, the checkpoint, the step number, who started
   the run and **the open transaction**;
5. writes the outcome: the new checkpoint and progress with `steps + 1`, or the result, or the
   failure; the next dispatch job when one is needed (section 6.3); a push when one is due
   (section 10). The update names the `steps` and `dispatch_seq` it read: exactly one row, or the
   transaction is rolled back and the delivery fails as a bug;
6. commits.

The step function returns one of three outcomes, or an error:

| The step returns | The transaction | The run |
|---|---|---|
| **continue**, with the next checkpoint and the progress | commits | stays `RUNNING` |
| **done**, with the result (and optionally an object, section 11) | commits | `SUCCEEDED` |
| **fail**, with a code and a message for the reader | commits | `FAILED` with that code |
| an error, or a panic | rolls back | section 7 |

What a step writes to the database through the transaction it is given (directly, or by a use case
joined to it, write-path contract 4a) commits with the checkpoint or not at all: a batch of an import
is applied exactly once. Anything a step does outside that transaction (an object-store write, an
HTTP call) can happen again when the step is repeated, so it must be safe to repeat: an object key
derived from the run and the step number is.

**Locking, decided:** the worker is protected by the run's advisory lock (one worker per run at a
time, without blocking a reader or a cancel request, which never wait for a step) and by the guarded
update (the `steps` and `dispatch_seq` it read). There is no version column and no row lock held
across a step.

### 6.3 Several steps in a delivery, and handing over

A delivery does not end after one step: a round trip through the outbox and the platform for each
page would make a 200-page export take minutes for nothing. The handler runs step after step, each
in its own transaction, until the run ends or the delivery has used its **budget**
(`longrun.delivery-budget`, default 10 seconds, measured with the injected clock from the start of
the delivery). The step that crosses the budget **hands over**: in its own transaction it adds 1 to
`dispatch_seq` and writes a follow-up job carrying the new number. The delivery is then
acknowledged, and the follow-up job continues from the checkpoint.

A delivery therefore lasts at most the budget plus one step, and that must stay below
`flowcatalyst.receivers.dispatch-timeout` (default 25 seconds). A step is bounded by the
application: aim for a second or two.

`dispatch_seq` says which job is in charge:

- a job whose `seq` **equals** the record's may run the next step, whatever `steps` is. So a replica
  that dies between two steps loses nothing: the platform delivers the same job again and it
  continues from the last committed checkpoint;
- a job whose `seq` is **lower** was superseded by a hand-over and is acknowledged without doing
  anything. That is what makes a duplicate delivery, and a redelivery after a lost response, safe;
- a `seq` **higher** than the record's cannot happen (the job is written in the transaction that
  raises the number); it is logged as a bug and acknowledged.

Two deliveries of the job in charge at once exclude each other step by step through the lock; the
one that finds it held is deferred, and when it comes back the run has moved on or ended.

## 6a. The local driver (owner ruling 2026-12-03)

Without the platform nothing delivers a dispatch job, so a developer who runs a service alone could
not use runs at all. **When `APP_ENV` is `local` or `test`, an application may ask in code
(`longrun.WithLocalDelivery()`, an option of `Build`) for the module to deliver the runs' jobs
itself, in the same process.** It is a stand-in for the platform's delivery and nothing else: the
start step, the records, the jobs, the worker, the retries, the deadline, the cancel and the end
event are the code that runs in production.

- **Where the jobs come from.** The start step and the worker write the same `DISPATCH_JOB` rows to
  the outbox as in production. A loop (`long-runs-local`, every 250 milliseconds) reads the pending
  rows (`status = 0`) whose target is the local target, in the order written, and gives each one
  that is due by the application's clock to `Runs.Deliver`, with the `Context` a platform delivery
  has: the job's client and correlation id, a service principal (`svc_longrun_local`), the job as
  the cause. It goes on until no job is due, so the jobs a delivery writes are delivered in the same
  poll.
- **What the answer does.** An acknowledged job's row is marked as the platform's outbox processor
  marks a row it has sent (`status = 1`), so it is not delivered again, in this process or after a
  restart. A deferred job waits until the application's clock has passed the wait. A delivery that
  returns an error (a `503` to the platform) ends the poll and is made again at the next.
- **The target** written on the jobs is `http://long-runs.invalid/dispatch/long-runs`: a host that
  can never be resolved, so a platform later pointed at the same outbox delivers these rows nowhere.
  The application code in the jobs' code and in the type of the end event is the application's
  name (`fw.New`).
- **Refused, at start-up:** in any environment but `local` and `test` (`Build` returns the
  problem, and no loop of the driver is registered); and together with the platform's receiver
  (`flowcatalyst.ServeLongRuns` with the FlowCatalyst module enabled, and `Runs.DeliverTo`): a run
  has one deliverer. With the FlowCatalyst module disabled `ServeLongRuns` registers nothing, so the
  two may stand in one build function.

**How it differs from production**, which a test that depends on delivery must not forget:

| | Production | The local driver |
|---|---|---|
| Who delivers | the platform, over HTTP, signed | a loop of this process; no HTTP, no signature check, no receiver |
| How many at once | a run's jobs one at a time (its message group), different runs in parallel, on every replica | one job at a time for the whole process: a slow step holds up every other run |
| When | at once, or at `scheduledFor`, by the platform's clock | at the next poll (up to 250 ms later), by the application's clock: with a fixed test clock a retry or a timer waits until the test moves it |
| After a restart | the platform redelivers what was not acknowledged | pending rows are read again, so a job that was not acknowledged is delivered again; the waits of deferred jobs are forgotten, and such a job is simply delivered and deferred again |
| A delivery that fails | retried by the platform with its own backoff and budget | made again at the next poll, without limit |
| Two processes on one database | each job to one replica | both deliver every job (the worker's lock and `dispatch_seq` keep that safe) |
| The rest of the outbox | events, audit rows, pushes and the application's other dispatch jobs are delivered too | only the runs' jobs: everything else still waits for a platform, the end event included |

The reading of the outbox rows is shared with `longruntest` (section 14), which stays the way to
drive a run step by step in a test.

## 7. Failure

**A step that returns an error or panics** has failed one attempt. Its transaction is rolled back,
and then, in a transaction of its own (on a context that the delivery's cancellation does not end),
the module adds 1 to `step_failures` and:

- below the kind's step attempts: hands over to a follow-up job with `scheduledFor` now plus the
  backoff, records `next_attempt_at`, and acknowledges the delivery. The backoff is
  `longrun.retry-backoff` (default 5 seconds) doubled for each failure in a row, at most 5 minutes;
- at the kind's step attempts: the run is `FAILED` with `STEP_FAILED`, and the delivery is
  acknowledged.

A committed step sets `step_failures` back to 0. The error's text is logged (with its type and
origin, tracing contract section 9) and never stored on the record or shown to a reader: a run
failed this way carries a fixed message. A step cut short because the delivery timed out or the
process is shutting down returns an error like any other and counts as an attempt.

A deferral is at least 1 second and at most 5 minutes; a job put off for longer is deferred again
when it comes back.

**Decided: the retry is the record's, not the platform's.** The delivery is acknowledged and the
next attempt is a job of its own, so the count, the wait and the end are on the record, where the
reader sees them, and do not depend on a job's retry budget on the platform. The platform's own retry
(a `503`) is left for what the module cannot record: the database is down, or the process died. Such
a delivery is repeated by the platform, runs the step again and does not count as an attempt. If the
platform gives up on a job, nothing delivers the run any more, and the deadline timer ends it.

The codes the framework writes in `error_code`:

| Code | When |
|---|---|
| `STEP_FAILED` | a step failed the kind's number of attempts in a row |
| `TIMED_OUT` | the run was not finished at its deadline |
| `PARAMS_INVALID`, `CHECKPOINT_INVALID` | the stored value does not decode into the kind's type (a deployment changed the type) |
| `CHECKPOINT_TOO_LARGE`, `RESULT_TOO_LARGE`, `PROGRESS_INVALID`, `RESULT_INVALID` | the step returned a value over a limit of section 13, one that does not encode, or a result object that breaks section 11 |

The last two rows are programming errors: the step's transaction is rolled back, the run fails at
once, and the cause is logged at `ERROR`. Any other code is the application's own, from a step that
returned **fail**; its message is written for the reader.

## 8. Cancel

A cancel request writes `cancel_requested_at` and `cancel_requested_by` on a run that is `QUEUED` or
`RUNNING` and carries no mark yet. It changes no state and writes no job. On a terminal run, or one
already marked, it changes nothing; in every case it answers the run as it now is, so it is safe to
repeat.

The worker reads the mark at the start of each step (section 6.2, point 3) and makes the run
`CANCELLED` instead of running the step. A step that is running when the mark is written finishes and
commits; if that step ends the run, the run is `SUCCEEDED` or `FAILED` and the mark is left as a
record of the request. A run that is `QUEUED` is cancelled when its first job is delivered.

A dispatch job cannot be taken back (write-path contract 7a). The jobs of a cancelled run are still
delivered: they find a terminal record and are acknowledged. The same holds for the deadline timer of
every run that ended in time.

## 9. The time limit

`deadline_at` is `created_at` plus the kind's time limit. It is enforced twice, both by deliveries:

- the worker fails a run whose deadline has passed instead of running its next step;
- the **deadline timer**, the durable timer written when the run started, is delivered at
  `deadline_at`. Its handler takes the run's lock (deferred 2 seconds while a step holds it), and
  makes a run that is not terminal `FAILED` / `TIMED_OUT`. This is what ends a run that nothing
  delivers any more.

### 9.1 The repair loop (owner ruling 2026-12-03)

If the platform loses both a run's work job and its deadline timer, nothing ever delivers the run
again and it stays `QUEUED` or `RUNNING` for ever: it counts against the kind's limit, and its
reader waits. A lost timer cannot report itself, so the module looks.

- **The loop** `long-runs-repair` runs every `longrun.repair-interval` (default one hour; `0s`
  turns it off), the first time at most a minute after start-up, behind the service lock
  `fw-long-runs-repair` when the module is given the locks (`longrun.WithLocks`), so that one
  replica runs each pass. Without the locks every replica looks, which is safe and only repeats the
  look.
- **A pass** reads the runs that are `QUEUED` or `RUNNING` and whose `deadline_at` is more than
  `longrun.repair-grace` (default 10 minutes) in the past, and gives each **the delivery of its
  deadline timer** (`{"run":…,"deadline":true}`), as the service, for the run's client. So the run
  is ended by the code of the bullet above and by no other: the run's lock, the guarded update,
  `FAILED` / `TIMED_OUT`, the push, the end event (section 10a), the log line and the metrics.
  **There is no second way to end a run, and the state keeps its one writer.** A run whose lock a
  delivery holds is left for the next pass; a run that ended in the meantime is not touched.
- **The grace** keeps the loop from standing in for a timer that is only late: within the grace the
  timer is still expected, and a run it ends is not a repair. What the loop does is never wrong,
  only early or not: after its deadline any delivery would end the run the same way.
- **Every repaired run is an alert.** It is counted in `fw_longrun_repaired_total{kind}` and logged
  at `WARN` (`long run repaired: …`, with the run's id, its kind and the `Context`'s ids, nothing
  else). Above zero means the platform lost dispatch jobs.
- **Cost.** One statement per pass, on the partial index of the active runs
  (`fw_long_runs_active`): each partition is read through that index, so a pass costs what the
  active runs cost and not what the table holds. No index was added.

**Why this is not the forbidden polling loop.** The capability guidance forbids a loop over a
due-date table as the *mechanism* of a deadline: that is the durable timer's work, and it stays so.
This loop is a repair for a rare loss. In normal operation it finds nothing, because every run is
ended by its worker or its timer; it runs once an hour, not at the resolution of a deadline; and it
exists because the thing it repairs, a lost job, has no other witness. A deadline is never made to
wait for it: an application that needs a run ended on time has the timer.

## 10. Progress

A step that continues gives the progress: a count done, a total (0 when unknown) and an optional
detail object of the application's own (at most 4,096 bytes of JSON). The record always holds the
latest, and a run that succeeds has its count set to its total when the total is known. **The read
route is the source of truth; a push is a hint to read again.**

When the push module is given to the module, the worker writes a push in the step's transaction:

- **topic:** `{application}:long-run:{principal}:{run id}`, where `{principal}` is the id of who
  started the run, or `_` for a run started without a principal. A principal id that is not a topic
  segment (`[0-9A-Za-z_.-]+`) gives a run no topic and no pushes. `{application}` is the push
  module's application code;
- **type:** `long-run.changed`;
- **data:** `{"id","kind","state","done","total","steps"}`. Never the parameters, the checkpoint,
  the detail, the result or an error message;
- **when:** on every change of state after the start (to `RUNNING`, `SUCCEEDED`, `FAILED`,
  `CANCELLED`), always; on a step that continues, only when at least `longrun.progress-interval`
  (default 1 second) has passed since the run's last push. Nothing is pushed when the run is
  written: the caller that started it holds the answer.

Who may subscribe is the push module's rule (push contract 6.3), declared by the application with
the patterns the module gives: `{application}:long-run:{principal}:{run}` lets each principal follow
the runs it started and nothing else; `{application}:long-run:{owner}:{run}` with a required
permission lets a holder of that permission follow every run of the client. A push reaches only
subscribers of the run's client, as every push does.

## 10a. The event of a run that ended (owner ruling 2026-12-03)

When a run reaches a terminal state (`SUCCEEDED`, `FAILED`, `CANCELLED`; a run stopped at its time
limit is `FAILED` with the code `TIMED_OUT`), the worker writes a domain event to the outbox **in
the transaction of the terminal transition**, with the framework's outbox writer. Other code can
then react without the last step having to do it: mail the person that the export is ready, or
notice a failed run at once ([client lifecycle](tenant-lifecycle.md)).

- **Type:** `{application}:long-run:run:ended` (`longrun.EndedType`): the house shape
  `{application}:{domain}:{aggregate}:{action}` (write-path contract section 6) with the domain
  `long-run` and the aggregate `run`. `{application}` is the application's code on the platform, as
  in the jobs' code; the application's name when nothing gave one (section 6a).
- **Subject** `long-run.run.{run id}`, **message group** `long-run:run:{run id}`, the row's client
  the run's. **Correlation id:** the run's own (`correlation_id`), whoever delivered the job that
  ended it. **Principal:** the one of the delivery that ended it (the application's service
  principal; `svc_longrun_repair` for the repair loop); the causation id is the job of that
  delivery, when a job was delivered.
- **Data** (`longrun.Ended`):

  | Field | Value |
  |---|---|
  | `id`, `kind` | the run's id and its kind's name |
  | `state` | `SUCCEEDED`, `FAILED` or `CANCELLED` |
  | `errorCode` | only for `FAILED`: a code of section 7, or the application's own |
  | `startedBy` | the id of the principal that started the run; absent when none did |
  | `createdAt`, `finishedAt` | when it was started and when it ended |
  | `startedAt` | the first delivery; absent for a run that ended before one reached it |

  **Never** the parameters, the checkpoint, the progress detail, the result or the error message:
  they can hold customer data, and an event is copied to every subscriber. A subscriber that needs
  more reads the run for the event's client.
- **Exactly once per run.** The event is inserted after the guarded update that ended the run
  changed its one row, in the same transaction. A run has one ending, so it has one event; a late
  or repeated job finds a terminal record and writes nothing. No event is written for any other
  change (`RUNNING`, a step, a retry, a cancel request).
- **Declared and synced.** The receiving half (`flowcatalyst.ServeLongRuns`) adds the type to the
  definitions the sync sends, unless the application declared the code itself, so an application
  subscribes to it like any event type of its own: a `Subscription` naming `longrun.EndedType(app)`
  and a handler on a named dispatch endpoint of its own. *This amends the write-path contract,
  section 7 (the module writes an event row, which only the runner did), and the FlowCatalyst
  contract, section 2 (a framework module contributes an event type).*
- The event is for every kind of the application. A subscriber filters on `kind`.

## 11. Results

- **A small result** is the kind's `R`, stored on the record as JSON, at most
  `longrun.max-result-bytes`, and returned in the view.
- **A large result** is an object in an object store. The step writes it with the store's own `Put`
  or `PutObject` (the object-stores contract as it stands: whole values) and returns, with the
  result, a reference: the store's name, the key, and optionally a content type and a file name
  (`[A-Za-z0-9._-]{1,100}`, starting with a letter or digit). The key the module proposes is
  `long-runs/{client}/{run id}/{file name}` (`longrun.ObjectKey(client, run, file)`, Java
  `ResultObject.key(client, run, file)`), where the client is the run's; the reference is stored
  in the `result_*` columns, and the view shows the content type, the file name, the size and a
  link, never the store or the key.
- **The client segment (owner ruling 2026-12-04).** Until 2026-12-04 the proposed key was
  `long-runs/{run id}/{file name}`, with no client segment, against the rule for keys in a service
  with several clients ([object stores](object-stores.md)); `go/v0.5.0` was released with it. The
  key gained the client so that the client lifecycle's purge deletes a client's results by the
  prefix `long-runs/{client}/` (`longrun.ObjectPrefix`, Java `ResultObject.prefix`, ending with
  `/`) even after a dropped partition took their records ([client lifecycle](tenant-lifecycle.md)
  section 21, item 12). The client comes after `long-runs/` so that a lifecycle rule on the prefix
  `long-runs/` (section 22, question 2) still reaches every result. The route reads the key stored
  on the record and never computes it, so an object written under the old key stays readable. The
  key stays a proposal: the module does not refuse another key.
- **The result route**, `GET {base}/long-runs/{id}/result`, exists when the module is given the
  object stores. Under the read rule of section 12 it answers the object's bytes with its content
  type and `Content-Disposition: attachment`. A run without an object, or one not `SUCCEEDED`, is
  `404`. The value passes through the application's memory, so it is bounded by the store's limit.
- **A signed link (built 2026-12-03, after plan item N7).** Built with `longrun.WithSignedResults()`,
  the result route answers `303` with a signed read URL of the object instead of its bytes
  ([object stores](object-stores.md) section 12), so the value goes from the store to the caller
  and is not bounded by the application's memory. The order is fixed: the read rule of section 12
  first, on every request; then a look-up of the key, so that a value that is gone is this route's
  `404` and not the store's error page; then the URL, made at that moment, as a download with the
  run's file name, working for one minute (`longrun.ResultLinkExpiry`). The answer carries
  `Cache-Control: private, no-store` and `Referrer-Policy: no-referrer`. The view's link stays the
  path of the result route, never a signed URL: a signed URL is a credential and a view is a JSON
  body that is cached, logged by clients and pushed. A store that cannot sign or cannot list (a
  memory or folder store without the signed routes) answers as without the option. A step that
  writes a result larger than it wants in memory uses `objectstore.Write`. Neither the record nor
  the step function changed. In Java (2026-12-04) the option is `LongRunModule.builder().signedResults()`,
  which needs `objectStores()` (start-up refuses it alone), and the expiry is
  `LongRuns.RESULT_LINK_EXPIRY`; a store that cannot list or sign is one whose capability call throws
  `ObjectStoreUnsupportedException`.

The object is the application's. Dropping the run's partition does not delete it (section 22).

## 12. Reading and cancelling

### 12.1 The routes

Typed operations, declared with the HTTP module so that they are in the OpenAPI document, under a
base path given in code (default `/api`):

| Route | Operation id | Answers |
|---|---|---|
| `GET {base}/long-runs/{id}` | `getLongRun` | `200` the run's view |
| `GET {base}/long-runs` | `listLongRuns` | `200` a page of views, newest first |
| `POST {base}/long-runs/{id}/cancel` | `cancelLongRun` | `200` the run's view after the request |
| `GET {base}/long-runs/{id}/result` | (not a typed operation: it answers bytes) | section 11 |

The list takes `kind`, `state`, `all` (default false), `limit` (default 20, 1 to 100) and `after` (the
last id of the page before); its answer is `{"items":[…],"nextCursor":"…"}` with the cursor left out
on the last page. A refused start is the use case's error: `409` `LONG_RUN_LIMIT` for the limit of
section 4.

The view:

```json
{"id":"run_0HZXEQ5Y8JY5Z","kind":"orders-export","state":"RUNNING",
 "createdAt":"…","startedAt":"…","updatedAt":"…","cancelRequested":false,"canCancel":true,"steps":3,
 "progress":{"done":300,"total":1000},
 "topic":"orders:long-run:prn_1:run_0HZXEQ5Y8JY5Z"}
```

and, as they apply: `finishedAt`; `progress.detail`; `nextAttemptAt` and `stepFailures` while a
failed step waits; `result`; `resultObject` (`contentType`, `fileName`, `bytes`, `href`); `error`
(`code`, `message`); `topic` only when pushes are written for the run. The parameters and the
checkpoint are never in the view.

`canCancel` *(added 2026-12-04, for the progress component of section 18)* is the reader's: true when
the run is `QUEUED` or `RUNNING`, carries no cancel mark, and the reader may cancel it (section 12.2:
its starter, or a holder of the cancel-all permission). A view is always answered to one reader (the
read, the list, the cancel and the `202` of a start), so a page shows the cancel button from the
view alone and never works the rule out again. It is a hint for the page: the cancel route still
applies the rule.

### 12.2 Who may read and cancel

- **Always the client.** Every read filters on the `Context`'s client. Another client's run does not
  exist: `404`.
- **Read:** the principal that started the run, or a holder of the **read-all permission** the
  application names in code. Anyone else gets `404`, the same answer as for a run that does not
  exist. Without a read-all permission named, only the starter reads a run, and a run started without
  a principal can be read by no caller of the routes.
- **List:** a caller's own runs. With `all=true` every run of the client, for a holder of the
  read-all permission; `403` otherwise.
- **Cancel:** the principal that started the run, or a holder of the **cancel-all permission** named
  in code. A caller who may read the run but not cancel it gets `403`; one who may not read it,
  `404`.
- The routes require a `Context` (a signed-in caller). They name no permission of their own, because
  the starter's right comes from having started the run; the right to start one is the application's
  own route's permission.

## 13. Configuration and code

Service settings (configuration), component `longrun`:

| Key | Type | Default | Meaning |
|---|---|---|---|
| `longrun.delivery-budget` | duration | `10s` | How long a delivery goes on taking steps before it hands over; 0 to 10 minutes. `0s` hands over after every step |
| `longrun.retry-backoff` | duration | `5s` | The wait before a failed step is tried again; doubled for each failure in a row, at most 5 minutes. 0 to 5 minutes |
| `longrun.progress-interval` | duration | `1s` | The shortest time between two progress pushes of one run; 0 to 1 minute |
| `longrun.max-checkpoint-bytes` | int | `65536` | The largest checkpoint, and the largest parameters, in bytes of JSON; 1,024 to 1,048,576 |
| `longrun.max-result-bytes` | int | `65536` | The largest result stored on the record; 1,024 to 1,048,576 |
| `longrun.dispatch-pool-id` | string | none | The platform's id of the dispatch pool the runs' jobs use (`[0-9A-Za-z_-]{1,17}`). Give long work a pool of its own so that it does not hold up other deliveries |
| `longrun.repair-interval` | duration | `1h` | How often the repair loop looks for runs that nothing ended at their deadline (section 9.1); 1 minute to 24 hours. `0s` turns the loop off |
| `longrun.repair-grace` | duration | `10m` | How long past its deadline a run must be before the repair loop ends it; 1 minute to 24 hours |

Code: the kinds with their types, limits and step functions; the routes' base path; the read-all
and cancel-all permissions; the retention of the table; the push rules; which object stores results
may be read from; the locks the repair loop runs behind; whether the module delivers the jobs
itself (section 6a), which is code and not a setting so that no configuration file can turn it on.

Start-up problems, reported together: a kind that breaks a rule of section 4, a kind given two
step functions, a base path that is not literal segments, the table not registered with the partition manager
(section 17), an invalid `longrun.dispatch-pool-id`, a repair setting out of its range, the locks
given without a default lock instance, the local driver asked for while `APP_ENV` is not `local` or
`test`. With the receiving half: the FlowCatalyst module enabled without
`flowcatalyst.subscription-target-base-url`, or enabled beside the local driver.

When the FlowCatalyst module is disabled nothing delivers dispatch jobs, so a run cannot be started:
the start fails and start-up logs a warning that says so. The one exception is the local driver of
section 6a.

## 14. The split between modules

The core Go module does not import the FlowCatalyst module. The split follows dispatch jobs (written
by `usecase`) and their receivers (`go/flowcatalyst`):

- **`go/longrun`** (core): the migration set, the settings, kinds, the start step, the worker's
  logic as a function of a decoded payload and a `Context` (it knows nothing of HTTP deliveries),
  the reads, the cancel and the routes. It writes dispatch-job rows with `usecase.OutboxWriter`.
- **`go/flowcatalyst`** (the receiving half): one function that gives the module the application's
  code and the address of the endpoint (which only this module knows), registers the handler on the
  named endpoint and maps the module's decision to `Ack`, `Defer` or an error.
- **`go/longrun/longruntest`**: delivers a run's jobs to the module in process, from the outbox
  rows, for an application's tests. It is test support and is not a way to run work in production.
- **`go/longrun/internal/jobrows`**: reads the runs' job rows from the outbox. `longruntest` and the
  local driver (section 6a) share it; nothing else may import it.

The functions, in Go: `longrun.Declare(app, web, options)`, `Declared.Build(ctx, boot, db,
partitions, options)`, `longrun.Table(retention)`, `longrun.NewKind[P, C, R](name, limits)`,
`longrun.Handle(runs, kind, step)`, `longrun.Start(runs, cx, kind, params)` with `Started.ID()` and
`Started.Step()`, `Runs.Deliver(ctx, cx, delivery)`, `Runs.DeliverTo(application, targetURL)`,
`Runs.Routes()`, `Runs.Accepted`, `Runs.View`, `Runs.List`, `Runs.Cancel`, `Runs.Read`, and in the
FlowCatalyst module `flowcatalyst.ServeLongRuns(platform, runs)`. Added 2026-12-03: the options
`longrun.WithLocks(locks)` and `longrun.WithLocalDelivery()`, `Runs.Repair(ctx)` (one pass of the
repair loop, now), `Runs.DeliversLocally()`, the event `longrun.Ended` and `longrun.EndedType(application)`. Added
2026-12-04, in the UI module (`go/ui/fwui`, section 18): `fwui.NewLongRuns(mod, runs, pushes, options)`
with `LongRuns.Routes()`, `LongRuns.Show(ctx, cx, id)`, `LongRuns.Component(view)` and
`LongRuns.Props(ctx, view)`, and the options `fwui.LongRunPrefix`, `fwui.LongRunTitle` and
`fwui.LongRunLive`; in the kit `kit.LongRun(kit.LongRunProps)`.

## 15. Tracing, logs and metrics

- **No span of the module's own for a platform delivery.** A delivery's span is the receiver's `dispatch long-runs
  {pattern}`; the statements' spans hang beneath it; a use case a step joins has its own. The module
  adds to the delivery's span the attributes `fw.longrun.id`, `fw.longrun.kind` and
  `fw.longrun.state` (as the delivery left it), and one event `step` per step with its number and
  outcome. Where there is no receiver the module makes the delivery's span itself, beneath the
  loop run's: `long-run repair` for each overdue run a repair pass takes up, and `dispatch
  long-runs local` (kind `CONSUMER`) for each delivery of the local driver.
- The outbox rows the module writes carry the trace context like any other (tracing contract
  section 5), so when the platform passes it through, a run is one trace.
- Every line is logged with the context. One `INFO` line when a run ends (`long run finished`, with
  `run`, `kind`, `state`, `steps`, `error_code` when it failed, `took_ms` since it was created); one
  `WARN` line for a failed attempt, with the error's fields; `DEBUG` for a hand-over; one `WARN`
  line for each run the repair loop ended (`long run repaired: …`, with `run` and `kind`); one
  `INFO` line at start-up when the local driver is on. The
  parameters, the checkpoint, the progress detail and the result are never logged and never put on a
  span.
- Metrics: `fw_longrun_started_total{kind}` (runs that reached `RUNNING`),
  `fw_longrun_finished_total{kind,state}`, `fw_longrun_steps_total{kind,outcome}` (`continued`,
  `succeeded`, `failed`, `error`), `fw_longrun_step_duration_seconds{kind}` and
  `fw_longrun_repaired_total{kind}` (runs the repair loop ended; alert when it rises). The two loops
  have the loops' own metrics and health checks (`background:long-runs-repair`,
  `background:long-runs-local`).

## 16. Security rules

1. A run belongs to one client. Every statement names the client of the `Context` it runs for; the
   worker's `Context` comes from the signed delivery and is never re-scoped from the payload. The
   payload carries a run id and a number only, so a payload naming another client's run finds
   nothing.
2. A reader is the starter or holds the permission the application named. Everyone else is told the
   run does not exist.
3. The work runs as the application's service principal, not as the person who started it. Who
   started it is given to the step as a fact, not as an identity.
4. Parameters, checkpoints and results are stored as written, for as long as the retention says.
   Never put a credential or a `Secret` in them. They are not logged, traced or pushed.
5. A result object is reached only through the read rule; the view never shows its store or key.
6. Every run is bounded: active runs per client, the time limit, the step attempts, the sizes.
7. The endpoint that runs the work is a receiver: it accepts only deliveries the platform signed.
8. The local driver (section 6a) delivers without a signature, so it exists only when `APP_ENV` is
   `local` or `test`: it is chosen in code, start-up refuses it anywhere else, and no setting turns
   it on.
9. The end event (section 10a) carries ids, a state, a code and instants. It never carries a value
   the application stored on the run.

## 17. Retention

`fw_long_runs` grows without bound, so it is a partitioned table kept by the partition manager
(partitions contract). The module gives the table's declaration: partitioned on the id, by week, four
weeks created ahead, with **the retention the application chooses** (drop, archive then drop, or keep
forever; there is no default, as for every partitioned table). The application registers it with the
partition manager, and **the module refuses to build unless the manager has the table**, so a
forgotten registration is a start-up problem and not a failed insert on the first run.

A retention is at least one week (the partition manager's rule), which is longer than the longest
time limit, so a run is never dropped while it can still change.

## 18. The progress component of the UI kit (built 2026-12-04)

A run's reader waits for it on a page. The component shows that page one run: its state, a bar and a
count, a retry or stop note, why it failed, a link to its result, and a button that asks for it to
stop. It is the view of section 12.1 and nothing more: the read route stays the truth, a push is a
hint to read it again, and nothing polls while pushes are written.

**The markup** is a component of the UI kit, `long-run` (`ui-kit/components/long-run.md`, fixtures
`ui-kit/fixtures/long-run`, catalog keys `kit.long_run.*` in English and Afrikaans). Both
server-rendered kits render it from the same props and pass the same fixtures: Go `kit.LongRun`
(`go/ui/kit`), Java `Kit.longRun` (`framework-ui`). It composes the kit's own `tag`, `progress`,
`alert` and `button`. The props are the view's fields, mapped and never computed: the state, the
counts, `cancelRequested`, `retrying` (a failed step waits: the view has `nextAttemptAt`), the error
message, the result link (`resultObject.href`, the result route of section 11; **never a signed
URL**), and the two paths of the server's routes below. The cancel button is given its path only when
the view's `canCancel` is true, and the kit shows it only while the run is active and carries no mark.

**Server-rendered, the module** (Go `fwui.NewLongRuns`, Java `LongRunViews`) reads the run as the
caller with `Runs.View` / `LongRuns.view` (so the read rule of section 12.2 and its `404` apply) and
serves these routes under a prefix given in code (default `/ui`), each requiring a `Context`:

| Route | What it does |
|---|---|
| `GET {prefix}/long-runs/{id}/live` | A Datastar stream (`fwui.Live`, `PushLive.stream`). It renders the component on connect and again on the bridge's poll (by default every 15 seconds), morphing it by its id (`long-run-{run id}`). After it renders a final state it ends; a run that is already final when the stream is asked for is answered `204`, which ends the browser's retries. *Corrected 2026-12-18:* the stream does not watch the run's pushes. A service has no push stream to watch ([push](push.md) section 18), so a view with a topic and one without are served alike; a page that must show a step at once uses the refresh route below (decision 7). |
| `POST {prefix}/long-runs/{id}/cancel` | `Runs.Cancel` / `LongRuns.cancel` (the cancel rule of section 12.2 and its `403`/`404`), then the component patched with the view it answers. A refusal is a flash message (`Module.Fail` in Go). |
| `GET {prefix}/long-runs/{id}/refresh` (added 2026-12-18, Go) | One render of the component as a patch, then the response ends; `200` for a final run too. It is what the component's push listener fetches in gateway mode (decision 7 below). The read rule is its guard, as for the stream. |

The component opens the stream itself, from an attribute (`data-init` reads the path from
`data-live-url`, with Datastar's `retry: 'always', retryMaxCount: Infinity`, so a stream a shutting-down replica ended is
opened again elsewhere), only while the run is active. The live route's own guard is the read rule:
the bridge does not apply the push module's topic rules, and needs none, because `Runs.View` already
decided that this caller may see this run. A run's title for the reader comes from the application
by kind (Go `fwui.LongRunTitle`, Java `title`); without one the kit's catalog says "Background work".

**The SPA kit** (`ui/packages/ui`, Vue) has a composable, `useLongRun({load, cancel, initial, hub})`,
over the page's push hub (`useLiveRecord`): `load` and `cancel` are the application's own generated
`getLongRun` and `cancelLongRun` calls, and `initial` a view in hand (the `202` answer). It holds the
topic the view names (a view without a topic is read and not followed), reads again on a
`long-run.changed` push for that run or a `reset`, and releases the topic when the run is final, so a
late read can never make a final run active again. A push's version is `steps × 4` plus a rank of the
state (`QUEUED` 0, `RUNNING` 1, final 2), which rises with every push of a run. `cancel()` keeps the
view the cancel answers and then reads again, because a cancel request writes no push. The component
`FwLongRun` (`:run`, `title`, `labels`) renders it with Nuxt UI under the kit's rules: the same states
and words (the catalog's English strings, replaceable through `labels`; the package has no catalog of
its own), the state in a `role="status"` region, the result link `resultObject.href` as given (never a
URL it builds), and the cancel button only with the view's `canCancel` while the run is active.

Decided in the build (2026-12-04), not ruled by the owner:

1. **The view says whether its reader may cancel** (`canCancel`, section 12.1), instead of the page
   working the cancel rule out, which it cannot do from the view (it has no starter) and should not
   repeat.
2. **The server-rendered cancel posts to the UI module's own route**, not to the JSON route of
   section 12.1: Datastar would apply a JSON answer as signals, and the page needs the component
   patched. Both routes call the same `Cancel`, so the rule is one.
3. **The component carries its own stream**: one component is one stream (one push watch). A page that
   shows many runs at once would open many streams; it renders them without `live` and keeps the list
   current itself (not built here: a list of runs).
4. **The bar is shown only while the run is active**; a final run shows its count, its failure or its
   result. A `QUEUED` run, and a run whose total is unknown, has an indeterminate bar, never a bar at 0.
5. **Numbers are plain digits** ("300 of 1000"), so both kits render the same text in every language.
6. **The live route answers `204` for a final run**, which is what stops Datastar's `retry: 'always'`.
7. **Superseded 2026-12-18** ([push](push.md) section 18): the server-rendered component's stream has no
   push watch; it renders on connect and on its poll. Progress is still written as a push (a `PUSH`
   row), which the SPA kit's component receives from the gateway. **What replaced the watch
   (2026-12-18, [server-rendered UI](server-rendered-ui.md) section 21 and section 17 rule 5):** the
   server-rendered component has a gateway mode. When the UI module is given the platform's push
   gateway address and the view names a topic, the component holds a push listener for that topic: the
   browser gets a ticket from the service, listens at the gateway, and on the run's push fetches the
   refresh route above, which answers one render. The window the watch closed is closed there by one
   more render when the browser's stream reports `subscribed`. The ticket is minted under the push
   rules of section 10, so an application that wants this declares the runs' topics. Without a gateway
   address the component keeps its stream and its poll. Built in Go and in TypeScript (`LongRuns` in
   `@seroni/ui`, its `push` option); Java and Rust follow. The decision
   as it stood: **the bridge
   starts its push watch before its first render** (`fwui.Live` and `PushLive.stream`
   both, for every caller): a push written between the first render's read and the watch would
   otherwise not be shown until the next push, and for a run's last push the stream would stay open
   until the browser's next retry. The watch is opened on another goroutine or thread, and the
   bridge waits until it says it is open (Go `push.OnOpen`, Java `Pushes.watch(..., onOpen)`; push
   contract amendment 19, 2026-12-04) before the first render, for at most two seconds; past that it
   renders anyway, as before. The window is closed: a change committed after the watch opened is
   delivered, and the render reads after it.

## 19. Not in scope

- A workflow engine: steps of one function, in order, with a checkpoint. No branches, no child runs,
  no waiting for an outside signal. A process that waits for events is a process manager on its own
  named dispatch endpoint.
- Running the steps without the platform in any environment but `local` and `test` (section 6a),
  and running them by polling the table of runs anywhere.
- Scheduling a run for later, and recurring runs: a scheduled job starts a run.
- Pausing and resuming a run by hand, restarting a failed run, changing a run's parameters.
- Multipart uploads of a result by a client (plan item N7 has them; a run's result is written by the step).
- A list across clients, and an admin section.

The Java side was here until 2026-12-04; it is built (section 23).

## 20. What the platform must provide

Nothing new: dispatch jobs with `scheduledFor`, `messageGroup` and `idempotencyKey`, and push, exist.

Wanted, and none of it blocks this contract:

1. A dispatch pool named by its code on a job (`dispatchPoolCode`, which the batch endpoint already
   takes and the framework does not write yet): `longrun.dispatch-pool-id` would then be a name the
   definitions declare instead of a generated id.
2. The trace context passed through deliveries (tracing contract section 11), so that a run is one
   trace.

## 21. Decisions, confirmed by the owner 2026-12-03

Decisions 1 to 16 are confirmed. The owner was asked decision 10 with its alternative (the steps
running as the person who started the run) and kept the service principal; three more questions
became rulings 17 to 19 below (a repair loop, a local driver, an event at the end). What the build
of those three decided beyond the rulings is listed at the end, confirmed by the owner on 2026-12-04.

The plan's N8 row fixed: a record per client with state, progress, result and error; `202` with its
location and a read route; the work as dispatch jobs on a named endpoint of its own, resumable from
a checkpoint; progress as pushes; cancel; results in an object store; retention by the partition
manager; a progress component. This contract adds:

1. **The names** of section 2: a run, `longrun`, `fw_long_runs`, `long-runs`.
2. **Starting is one plan step** that writes the record and both jobs, instead of a step and
   `Plan.Dispatch` calls; the module writes dispatch-job rows with the outbox writer (an amendment
   of write-path 7a).
3. **The state has one writer.** A cancel is a mark, also for a queued run, which is cancelled when
   its first job arrives and not at once.
4. **Locking:** an advisory lock per run for the length of a step and a guarded update on `steps`
   and `dispatch_seq`; no version column, no row lock across a step.
5. **Several steps per delivery**, within `longrun.delivery-budget`, and a hand-over by a follow-up
   job numbered with `dispatch_seq`.
6. **A failed step is retried by the record** (an acknowledged delivery and a scheduled follow-up
   job, with a backoff), not by the platform's retry of the job; the platform's retry is left for
   what cannot be recorded.
7. **The step is given the transaction**, and every outcome but an error commits it.
8. **The time limit is a durable timer** written at the start: default 1 hour, at most 24 hours.
9. **The read rule:** the starter, or a permission named in code; `404` for anyone else. The routes
   name no permission of their own.
10. **The work runs as the service principal**, not as the starter.
11. **The push:** one topic per run with the starter's principal in it, counts only in the data, the
    rule declared by the application.
12. **The result route** serves an object through the application, or, when the application asks
    for it in code (`WithSignedResults`), redirects to a signed URL made for that request and good
    for one minute. The view never carries a signed URL.
13. **Kinds and their limits are code; six settings are configuration** (section 13).
14. **Partitioned on the id by week**, the retention chosen by the application, and a build that
    refuses to start without the registration.
15. **The view leaves out the parameters and the checkpoint.**
16. **A run cannot be started while the FlowCatalyst module is disabled** (the start fails), instead
    of leaving a record that nothing will ever run. (Since ruling 18: unless the local driver
    delivers.)

Ruled by the owner on 2026-12-03, and built:

17. **A slow repair loop** (section 9.1): hourly by default, behind a lock, it ends a run that is
    still active after its deadline and a grace as `TIMED_OUT`, through the deadline timer's own
    delivery. A repair for lost jobs, counted and logged as an alert; the durable timer stays the
    mechanism.
18. **A local driver** (section 6a): with `APP_ENV` `local` or `test`, asked for in code, the module
    delivers the runs' jobs from the outbox in the same process. Refused in every other environment
    and beside the platform's receiver.
19. **An event when a run ends** (section 10a): `{application}:long-run:run:ended`, written by the
    worker in the transaction of the terminal transition, once per run, without the parameters, the
    checkpoint, the result or the error message.

What the build decided beyond the three rulings, confirmed by the owner on 2026-12-04 as built:

- the repair loop's lock is an option (`longrun.WithLocks`), as the partition manager's is: without
  it every replica looks, and a run is still ended once;
- the grace defaults to 10 minutes and the first pass comes at most a minute after start-up;
- the local driver is an option of `Build`, not a setting; it marks the rows it had acknowledged
  with the outbox's status `1` and writes a target that cannot be resolved;
- `flowcatalyst.ServeLongRuns` refuses the local driver only when the FlowCatalyst module is
  enabled; with the module disabled it registers nothing, and one build function may hold both;
- `ServeLongRuns` adds the event type to the synced definitions by itself;
- the event's correlation id is the run's, and it has no `steps`, `client` or `deadlineAt` field.

## 22. Open questions

1. **Running without the platform.** *Answered 2026-12-03 (owner ruling): yes, the local driver of
   section 6a.* Should there be a driver that runs the steps in process when
   `APP_ENV` is `local` or `test`, as mail has its `log` driver?
2. **The life of a result object.** Dropping a partition leaves the objects of its runs in the
   store. Should the partition manager call the module before it drops a partition, or is a lifecycle
   rule of the store on the `long-runs/` prefix the answer?
3. **An event when a run ends.** *Answered 2026-12-03 (owner ruling): yes, section 10a.* Should the
   module emit a domain event on a terminal transition, so that another subscriber can react (mail
   the person when the export is ready)?
4. **Cancelling a queued run at once**, with a second writer of the state and a guarded update,
   instead of at its first delivery.
5. **A limit per client across kinds**, and whether the count of runs is usage the platform should
   meter (plan item N4).
6. **What the platform does with a held job in a message group.** The contract keeps the deadline
   timer out of the run's group to be safe, and puts a retry in it; whether a job with `scheduledFor`
   holds up later jobs of its group should be read from the platform's source and written here.
7. **Java.** *Answered 2026-12-04: built, section 23.* The same contract; the module follows
   `framework-usecase` for the start step and `framework-flowcatalyst` for the receiving half.

## 23. Java (built 2026-12-04)

The module is `framework-longrun` (package `io.flowcatalyst.framework.longrun`); the receiving half is
`LongRunReceiverModule` in `framework-flowcatalyst`. The migration is Go's, byte for byte (a test
compares the files), so a Go and a Java service read one table the same way, and the job payloads,
the push data and the end event's data are the same JSON.

The names, against section 14:

- `LongRunModule.builder()` with `basePath`, `readAll`, `cancelAll`, `pushes()`, `objectStores()`,
  `signedResults()`, `locks()`, `localDelivery()` and `build()`: the options of Go's `Build`, each
  taking its object from the application (`Pushes`, `ObjectStores`, the default lock instance)
  instead of an argument. `LongRunModule.table(retention)` is `longrun.Table`; the eight settings
  are the module's `Setting` constants (`DELIVERY_BUDGET` … `REPAIR_GRACE`).
- `Kind.of(name, P.class, C.class, R.class)` with `maxActive`, `timeLimit` and `stepAttempts` is
  `longrun.NewKind`; the classes are the JSON types, read by Jackson, not by reflection for wiring.
- `LongRuns` (from `app.get(LongRuns.class)`) is Go's `*Runs`: `handle(kind, step)`,
  `start(context, kind, params)`, `deliver(context, delivery)`, `deliverTo(application, target)`,
  `deliversLocally()`, `read`, `view`, `accepted`, `list`, `cancel`, `repair()`, `path(id)`, and the
  static `jobCodePattern`, `ownTopicPattern` and `anyTopicPattern`. The routes are bound by the module.
- A step function is `StepFunction<P, C, R>`: `run(Context, Step<P, C, R>)` answers a
  `StepOutcome` (sealed: `Continue`, `Done`, `Fail`) made with `step.continueWith`, `step.done`,
  `step.doneWithObject` and `step.fail`; an exception is a failure that may pass. `Step.tx()` is the
  transaction; `Step.checkpointOr(first)` reads the checkpoint.
- The end event is the record `Ended` and its type `Ended.type(application)`.
- The test kit is `LongRunTestPlatform.of(runs, clock)`, Go's `longruntest`: `jobs()`, `deliver(job)`,
  `run()`, `context(job)`; its deliveries run as `svc_longruntest`.

Java-shaped points:

- **Starting is a sealed result.** `start` answers `Starting`: `Started` (its `id()`, `runId()` and
  `plan(event)` / `addTo(plan, event)`, the plan step of section 5) or `Refused(UseCaseError)` for
  parameters larger than `longrun.max-checkpoint-bytes` (`LONG_RUN_PARAMS_TOO_LARGE`). The kind's limit is counted inside the attempt's
  transaction, so the start step refuses it with `RefusedWriteException` (write-path contract
  section 4), and the use case fails with `LONG_RUN_LIMIT` (`409`, details `kind` and `limit`) and
  no retry, where Go's repository returns a `*usecase.Error`.
- **A delivery's decision is sealed:** `Disposition.Ack` or `Disposition.Retry(in)`; the receiving
  half maps `Retry` to `DispatchResult.defer`.
- **The reads answer `Outcome`** (`framework-http`'s `Ok` or `Failed(ServiceError)`), so a route returns
  them as they are; `read` (client rule only) answers `Optional<Run>`.
- **The receiving half is a module**, listed after `LongRunModule`, where Go has the function
  `ServeLongRuns`; the start-up problems and the warning are those of section 13. It adds the end
  event's type to the synced definitions through a contribution of `framework-flowcatalyst`'s catalog,
  skipped when the application declared the code itself.
- **Pushes** go through `framework-push`'s `Pushes` (the outbox or the log), as every Java push does;
  Java has no driver that sends a push to the platform directly.
- **Start-up problems** that Go reports as a panic (a kind given two step functions, a kind that
  breaks a rule of section 4) are a `StartupException` from `handle`, called in a module's `boot`,
  naming every problem of the kind. A kind is a record, so there is no kind "not made by `NewKind`".
- **The local driver** takes the application's code from `App.name()`; it is the same loop
  (`long-runs-local`, every 250 ms, the target `http://long-runs.invalid/dispatch/long-runs`, the
  principal `svc_longrun_local`, status `1` on a handled row), refused outside `local` and `test`
  and by `LongRunReceiverModule` when the platform is enabled.
- **Spans:** a local delivery is a `CONSUMER` span of the module's own, as in Go; a platform delivery's
  span is the receiver's.

The progress component (section 18) is `Kit.longRun(Props.LongRun)` in the kit and `LongRunViews`
in `framework-ui` (which takes `framework-longrun` as an optional dependency, as it takes
`framework-push`). Where it differs from Go:

- The stream ends through the package-private `PushLive.streamUntil`, whose render answers whether
  the stream goes on; Go ends `fwui.Live` with an error of its own that the route maps to a clean end.
  A re-read that fails (the run gone, or no longer the caller's) ends the stream without a patch.
- `live(options)` always renders on connect (`initialRender` is forced on); Go passes the options as
  they are, and its default renders on connect.
- The routes are bound with `routes.forModule(UiModule.ID)`; a refused cancel outside Datastar is the
  plain error answer (`HttpErrors.of`), inside Datastar a `200` flash with the headlines of Go's
  `fwui.Failure.Title`.
- `show(context, id)` answers an `Outcome`; Go's `Show` answers the component or an error.

Not built in Java either: the clean-up of result objects (section 22, question 2).
