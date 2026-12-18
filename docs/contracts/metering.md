# Contract: metering and usage statements

Status: **written 2026-12-03 for plan item N4; approved 2026-12-04; the framework's half built in
Go 2026-12-04 (`go/metering`, section 15) and in Java 2026-12-04 (`framework-metering`, section 16); in TypeScript 2026-12-17 (`@seroni/metering`).** The owner ruled one point on 2026-12-03,
confirmed seven on 2026-12-04 and ruled one more that day, on refused rows (section 13). It works end to end only against a
platform with its half deployed (section 12; built on the platform's branch `platform/metering`,
not released when this was written). Section 15 lists what the build settled and where it differs
from this text, for the owner; section 16 lists where Java differs from Go.

An application that serves many clients sooner or later has to answer two questions: how much did
this client use this month, and may this client do this expensive thing now? Answered inside one
service, the count is wrong as soon as there are three replicas or two services, and it is lost
when a counter in memory dies with its process. Answered with a table and a nightly job in each
application, every application builds the same ledger slightly differently.

This contract splits the work by the owner's rule (the platform takes only what is genuinely shared
or needs central control):

- **A count that every replica of every service must share is the platform's.** So are the quotas
  an operator sets per client and the statement of what a client used.
- **What is counted, and when, is the application's.** A meter is declared in code, and usage is
  recorded by the use case that caused it, in the same transaction, so that it is counted exactly
  when the change happened and exactly once.

Mail is the first consumer on the platform side: the limits of the [mail contract](mail.md),
section 7, count on the same counters.

## 1. Who does what

| | The platform | The framework | The application |
|---|---|---|---|
| Meters | Holds the synced definitions | Syncs them | Declares them in code |
| Usage | The ledger, the counters per hour, day and month | The `USAGE` outbox row, written by a plan step | Records a quantity in the use case that caused it |
| Quotas | Set per client by an operator; answers a check | The check call, its cache, the refusal | Checks before expensive work; chooses what happens when the platform cannot be asked |
| Statements | Closes a statement per client and period; serves it | Nothing | Shows a client its usage, if it wants to |
| Prices, invoices, tax, payment | **Nothing** (ruling 1) | Nothing | A billing system of the business's own reads the statements |

## 2. Meters

A meter is declared in code beside the application's event types and synced by the `sync` command
([flowcatalyst](flowcatalyst.md) section 2), in a new category `meters`.

- **Code:** `{application}:{subdomain}:{aggregate}:{meter}`, four segments, the grammar of an event
  type code, for example `orders:fulfilment:shipment:dispatched` or `files:storage:object:bytes-written`.
  The first segment is the application's code; a code naming another application is a start-up
  problem. Application and subdomain are the scope the platform keys quotas and statements on, as
  for event types and mail types.
- **Unit:** a label, `[a-z][a-z0-9-]{0,31}`, such as `count`, `bytes`, `seconds`, `pages`. It is
  shown on statements and is not converted.
- **Name** and **description**, for the operator's pages and the statement.
- A meter **adds up**: its value in a period is the sum of the quantities recorded in it. Meters
  that hold a level (storage in use, seats) are not in this version (section 11).

A meter's unit cannot change once synced (the platform refuses the sync item,
`METER_UNIT_CHANGED`): a statement that added bytes to kilobytes would be wrong without anyone
noticing. A new unit is a new meter.

Recording on a meter that was not declared fails when the plan is built. The platform refuses an
item whose meter it does not hold (`METER_NOT_FOUND`): sync before the first record, as for event
types.

## 3. Recording usage

Usage is recorded by a **plan step** in a use case (write-path contract): the step writes one
`USAGE` row to the outbox in the use case's transaction.

- **It commits with the change that caused it.** A shipment that was not dispatched is not counted,
  and a use case that is retried after a failure counts once, because nothing of the failed attempt
  was committed.
- **It is counted once.** The row's id is the entry's id on the platform. A row delivered twice is
  answered `DUPLICATE` and adds nothing.
- **Recording never fails because of a quota.** The usage happened. A quota is consulted before the
  work (section 5), never applied to the record of it.

A record carries:

| Field | Rule |
|---|---|
| meter | A declared meter |
| quantity | A whole number from 1 to 1,000,000,000,000. Zero and negative quantities are refused when the plan is built. Choose a unit small enough that a whole number will do |
| occurred at | The use case's instant, from the injected clock. It decides the hour, day and month the usage belongs to |
| client | The `Context`'s client. Never taken from request input |
| correlation id | The `Context`'s |
| reference | Optional, at most 200 characters: the id of the thing the usage is for (an order, a file). Not a person's name, address or e-mail: the ledger is not covered by an application's erasure |

A use case that changes nothing records nothing (`NoChange`). A use case may record on several
meters, and a quantity above one stands for many units in one row.

**What to meter.** Business events a client would recognise on a statement: shipments dispatched,
documents rendered, bytes stored, messages sent. Not HTTP requests: a row per request turns the
outbox into a request log, and how often a caller may call is rate limiting
([rate limiting](rate-limiting.md)).

## 4. The outbox row and the batch item

The platform's outbox processor delivers `USAGE` rows to `POST /api/usage/batch` as
`{"items":[...]}`, each row's payload unchanged, results positional, as it does for `PUSH`.

The item, in this order; a field is written only when set, except those marked always:

`id` (always), `meter` (always), `quantity` (always; a JSON number without a fraction),
`occurredAt` (always; as `Instant.toString()`), `clientCode` (always), `correlationId` (always),
`reference`.

The trace context travels in the row's `headers` column, never in the payload
([tracing](tracing.md)).

Results per item: `ACCEPTED`; `DUPLICATE` (the id was seen: nothing is added); or a terminal refusal
with a code: `METER_NOT_FOUND`, `METER_NOT_OWNED`, `CLIENT_NOT_FOUND`, `CLIENT_FORBIDDEN` (the
application does not serve that client), `INVALID_ITEM`. A whole-batch `429` with `Retry-After` is
retried by the processor without spending attempts, as for `PUSH`.

A refused item is a bug in the application, not a business outcome: it is logged at ERROR with the
meter and the code, counted (`fw_usage_refused_total{meter,code}`), and not retried.

**Who sees a refusal (owner ruling 2026-12-04): the framework reads its own outbox.** The answer goes
to the platform's outbox processor, not to the service, and the processor keeps a refused row in the
outbox: status `2` (`BAD_REQUEST`) or `5` (`FORBIDDEN`), both terminal, with the code at the start
of `error_message` behind the processor's marker (`[blocking] METER_NOT_FOUND: ...`). With the
`platform` driver a loop of the module (`metering.refusals.interval`, section 8) finds those rows,
counts each once and logs one `ERROR` line for it: the row's id, the meter, the code, the status and
the client; never the reference, the quantity or the rest of the platform's message.

- *Once per row, across passes and replicas.* The loop marks a row it counts by adding the key
  `fw-usage-refusal-counted` (the instant) to the row's `headers` column, and reads only rows without
  it; the mark and the read are one statement (`UPDATE ... RETURNING` over a `FOR UPDATE SKIP LOCKED`
  selection), so a row is handed to one pass of one replica. It counts after the statement commits: a
  process that stops in between has marked a row it did not count, never the reverse.
- *Nothing the platform wrote changes.* Not the status, the message, the retry count or `updated_at`;
  the row is never deleted. The `headers` column is the framework's (the trace context, [tracing](tracing.md)
  section 5); the platform reads only `traceparent` and `tracestate` from it. No table is added: the
  mark lives on the row it is about and goes with it.
- *An operator's acts.* A skip (the processor's `[skipped by operator] ` marker) changes the message,
  not the mark: a counted row stays counted, and one skipped before any pass saw it is counted with
  the code behind the marker. A row an operator requeues keeps its mark: if the platform refuses it
  again, it is not counted again (once per row).
- *The labels are bounded.* `meter` is the payload's meter when the build declares it, else
  `undeclared`; `code` is the upper-case word before the first colon of the stored message (at most
  64 characters), else `UNKNOWN` (a processor failure such as `marshal: ...`). The processor's own
  terminal codes (`PAYLOAD_TOO_LARGE`, `SKIPPED`) are counted like the platform's.
- *Bounded per pass.* At most 200 rows, oldest first; a backlog is worked off over several passes.
  With [the locks module](locks.md) given, one replica runs each pass (service lock
  `fw-metering-refusals`); without it every replica looks, which is safe.
- The `log` driver has no such loop: it marks its rows handled itself and nothing is refused.

## 5. Quotas and the check

An operator sets quotas on the platform, per client: for a meter, a quantity per hour, per day or
per calendar month (UTC), each optional. Quotas are data the operator owns; an application declares
none and cannot raise one.

Before work that is expensive or that a client pays for, the application **checks**:

- The check names a meter and the quantity about to be used and is answered for the `Context`'s
  client: **allowed** (with what remains in the tightest window, when a quota is set), **exceeded**
  (with the quota, its window and the instant the window ends), or **unavailable** (the platform
  could not be asked).
- **Exceeded** is an expected outcome. From a route it is `429` with the code `QUOTA_EXCEEDED`,
  `Retry-After` to the end of the window, and the meter in the details. From a dispatch handler or
  a scheduled job the application decides: skip, or ask to be run again after the window.
- **Unavailable** is decided per check **in code**, and the choice is required, with no default:
  *allow* (the client is not stopped by the platform's trouble; some usage over quota is possible)
  or *refuse* (`503`, for work whose cost the business will not carry unbilled). An application that
  silently allowed everything during an outage, or silently refused everything, would have made a
  commercial decision by accident.
- **The check is not a reservation.** It reads the counters as they are. Two requests that check at
  the same moment may both be allowed and together go over, and usage is added to the counters when
  its row is delivered, shortly after the commit. A quota is therefore enforced to within the usage
  of a few seconds, which is what a commercial allowance needs. A limit that must hold exactly (a
  balance that may never go negative) is not a quota: keep it as state in the application's own
  aggregate, under its optimistic lock.
- **The answer is cached** in the process per (client, meter) for `metering.check.cache-ttl`
  (default `10s`, `0` to `5m`). An *exceeded* answer is cached until the earlier of that and the
  window's end. The cache bounds what a busy client costs the platform; it widens the overshoot by
  at most its length.

| | A rate limit | A quota |
|---|---|---|
| Question | How often may this caller call? | How much may this client use this month? |
| Window | Seconds to minutes | Hour, day, calendar month |
| Counted | In the process or in the service's Redis | On the platform, across every service |
| Set by | The developer, in code | An operator, per client |
| Protects | The service | The commercial agreement |

## 6. The ledger and the counters (platform)

- Every accepted item is an **entry** in an append-only ledger: nothing is updated or deleted. A
  correction is a new entry made by an operator (an *adjustment*, positive or negative, with a
  reason, audited), never an edit.
- Counters are kept per client, application, subdomain and meter, by hour, by day and by calendar
  month, in UTC. An entry is counted in the windows its `occurredAt` falls in, not those of its
  arrival: a row the outbox delivered ten minutes late still belongs to the hour it happened in.
- An `occurredAt` more than five minutes in the future, or older than the period that is still open
  (section 7), is counted in the current window instead and the entry is marked `LATE`, so that a
  closed statement never changes.
- The platform's own metered features (mail deliveries, and others as they come) write entries to
  the same ledger under the `platform` application, so that a statement shows everything a client
  used.

## 7. Usage statements (platform)

A statement is what one client used in one calendar month (UTC): per application, subdomain and
meter, the total quantity, the unit and the number of entries, with adjustments shown apart.

- A statement is `OPEN` during its month and for a grace period after it (default three days), then
  `CLOSED`. A closed statement never changes; late entries and later adjustments appear on the next
  one, marked.
- Closing emits the platform event `platform:usage:statement:closed` with the client, the period
  and the statement's id, which a billing system subscribes to.
- A statement can be read as JSON and downloaded as CSV by an operator, by the billing system
  through the platform's API, and by an application for the clients it serves (so that it can show
  a client its own usage in its admin area).

**A statement carries no price and no currency** (ruling 1). Rating, invoicing, tax, credit and
payment differ for every business and are not shared capability.

## 8. Configuration and the local driver

Service settings, component `metering`:

| Key | Type | Default | Meaning |
|---|---|---|---|
| `metering.driver` | `platform`, `log` | `platform` | `log` is allowed only when `APP_ENV` is `local` or `test`: a `USAGE` row is written as usual and, in place of delivery, one INFO line names the meter, the quantity and the client; every check is *allowed* |
| `metering.check.cache-ttl` | duration | `10s` | `0` to `5m` |
| `metering.check.timeout` | duration | `500ms` | `50ms` to `5s`. A check that takes longer is *unavailable* |
| `metering.refusals.interval` | duration | `1m` | `0s` (off) or `10s` to `1h`: how often the `platform` driver looks for refused `USAGE` rows (section 4) |

Code: the meters, each check's choice for *unavailable*.

Start-up problems, reported together: a meter code of another application, two meters with one
code, a malformed unit, the `log` driver outside `local` and `test`, the `platform` driver without
the FlowCatalyst module, the `platform` driver with a refusals interval but without the database
whose outbox it reads, the locks module given without a default lock instance.

## 9. Tracing, logs and metrics

- A record is a row of the use case's transaction and makes no span of its own. A check is one
  outgoing HTTP call and is traced as any other ([tracing](tracing.md)); a cached answer makes no
  span.
- Metrics: `fw_usage_recorded_total{meter}` (rows committed), `fw_usage_refused_total{meter,code}` (rows
  the platform refused, each once: section 4),
  `fw_usage_checks_total{meter,outcome}` (`allowed`, `exceeded`, `unavailable`, and `cached` beside
  each).
- A refusal for quota is logged at INFO with the meter, the window and the client; never the
  reference.

## 10. Security rules

1. The client of a record and of a check is the `Context`'s. A caller cannot record usage for, or
   read the quota of, another client.
2. An application records only on its own meters, for clients it serves; the platform checks both.
3. The quantity is bounded, so that one bug cannot write a statement no one can correct.
4. The reference carries no personal data.
5. A client's usage and quotas are visible to that client's administrators and to operators, and to
   no other client.
6. A quota is never a permission: an operation still checks the caller's permission, and an allowed
   check grants nothing.

## 11. Not in scope

- Prices, rating, invoices, tax, credits and payment (ruling 1).
- Meters that hold a level rather than add up (storage in use at the end of the month, the peak
  number of seats). A level can be approximated today by recording a quantity over time (byte-hours).
- Dimensions on a record beyond application, subdomain and meter. A breakdown that matters is a
  meter of its own.
- Reservations and exact enforcement (section 5).
- Negative records from an application. A reversal is a business decision; today it is an
  operator's adjustment.
- Metering of HTTP requests.

## 12. What the platform must provide

New platform work, following the `PUSH` row's path as mail does (mail contract section 12):

1. The `USAGE` outbox item type and `POST /api/usage/batch` (permission
   `platform:messaging:batch:usage-write`, granted to `platform:application-service`).
2. Meters as a synced definition category.
3. The ledger, the counters of section 6, and their use by the platform's own features (the mail
   limits first).
4. Quotas per client, with operator pages, and the check endpoint, confined like every
   application-service call to the application's own meters and the clients it serves.
5. Statements: the close job, the event, the JSON and CSV reads, the operator's pages, adjustments.

## 13. Rulings and decisions

Owner rulings:

1. **(2026-12-03) The platform stops at the usage statement.** No prices, no invoices.

Confirmed by the owner on 2026-12-04, as written:

2. Meters use the four-segment code of event types (section 2).
3. Quantities are whole numbers; a meter only adds up (sections 2 and 3).
4. A record carries no dimensions (section 11).
5. The check is advisory, cached for ten seconds by default, and is not a reservation (section 5).
6. What happens when the platform cannot be asked is chosen in code at each check, with no default
   (section 5).
7. Usage is attributed to the instant it happened, in UTC windows; a statement closes three days
   after its month and never changes afterwards (sections 6 and 7).
8. Applications cannot record negative quantities; corrections are operators' adjustments
   (sections 6 and 11).

Owner ruling, 2026-12-04, on the point section 15 left open:

9. **The framework reads its own outbox for refused `USAGE` rows** (section 4): it counts and logs
   each once, without changing what the platform wrote.

## 14. Open questions

1. Should a client's quota be visible to the application as a number (to show "740 of 1,000 used"),
   or only as the answer to a check? This contract returns what remains with an allowed check.
2. Do statements need a period other than the calendar month in UTC (a client's own billing day, a
   time zone)?
3. Should a level meter (storage in use) come in a second version, and measured how: the last value
   of the period, the peak, or the average?
4. Which platform features are metered from the start beside mail (events delivered, dispatch jobs,
   push messages, stored bytes)?

## 15. As built in Go (2026-12-04)

The framework's half, package `go/metering` with the test kit `go/metering/meteringtest`, the
platform adapter `flowcatalyst.Metering` and the sync category `METERS` in `go/flowcatalyst`. Read
against the platform's specification (`docs/metering-spec.md` on the platform's branch
`platform/metering`, at commit `bef1f5a0`) for the paths and payloads.

**API.**

- `metering.NewMeter(code, unit, name, description) Meter`, a package-level value; `metering.Declare(app,
  meters...) *Declared` (module and component `metering`, the four settings of section 8);
  `Declared.Definitions() []Definition`.
- `metering.Build(ctx, b, declared, metering.WithPlatform(p), metering.WithDatabase(db),
  metering.WithLocks(locks)) (*Meters, error)` (`WithLocks` optional, for the refusals loop);
  `flowcatalyst.Metering(platform, declared) metering.Platform` gives the platform and adds the meters
  to the sync.
- `Meters.Record(cx, meter, quantity, metering.Reference(ref)) (usecase.Step, error)`: the step goes
  in the plan.
- `Meters.Check(ctx, cx, meter, quantity, metering.AllowWhenUnavailable | metering.RefuseWhenUnavailable)
  (Answer, error)`; `Answer` is sealed: `Allowed`, `Exceeded`, `Unavailable`, each with `Refusal() error`
  (nil, `*QuotaError`, `*UnavailableError`).

**What the build settled where the text is open.**

1. *How a record becomes a plan step.* The write path gained one generic step, `usecase.ItemStep`
   (write-path contract section 7, amendment 2026-12-04): a row of `outbox_messages` of a type a
   framework module owns (the closed set has `USAGE`), written in plan order with the `Context`'s
   client in `client_id`. It is neither an aggregate step nor an append, so a plan of an event and a
   usage record is allowed (the audit row names the event's subject). A malformed item is
   `INTERNAL` / `INVALID_OUTBOX_ITEM`; a failure to write it `INTERNAL` / `OUTBOX`.
2. *"Fails when the plan is built".* `Record` returns an error for a bug: the zero `Context`, the
   platform's own context (`fw.PlatformClient`: usage always names a client), a meter not given to
   `Declare`, a quantity outside 1 to 10^12, a reference over 200 characters, and a correlation id over
   100 characters (the platform refuses it). Returned from `Execute`, it is `INTERNAL` / `EXECUTE`.
3. *The row.* The id is a TSID the module generates (no option to choose one); no message group and no
   `pg_notify` (the platform's specification section 3.1). The payload is byte for byte the platform
   Go SDK's (`conformance/outbox/outbox-usage.json`, copied from the platform at `0e4ccd6d`; its cases
   for a caller's id, a message group, a missing instant, correlation id or client have no way in
   through the framework and are skipped with the reason).
4. *Meter codes.* Each segment is `[a-z][a-z0-9-]*`, the platform's rule, stricter than the event-type
   segment of the flowcatalyst contract. The first segment is checked against the application's code
   on the platform (`flowcatalyst.application`) with the platform driver, and against the application's
   name with the log driver. A name is 1 to 100 characters and a description at most 1000, as the
   platform's sync requires.
5. *The check's cache.* An allowed answer with a quota is kept with its headroom (quota minus use in the
   tightest window); a later check for more than the headroom asks again. An exceeded answer answers
   from the cache only a quantity that cannot fit its window either; a smaller one asks again. An
   unavailable answer is never cached. At most 10,000 entries per process.
6. *Metrics.* `fw_usage_checks_total{meter,outcome}` has the outcomes `allowed`, `exceeded`,
   `unavailable`, `allowed_cached` and `exceeded_cached`. `fw_usage_recorded_total{meter}` counts the
   rows committed: the step `Record` returns is `usecase.Steps` of the item and a `usecase.AfterCommit`
   ([write-path](write-path.md) section 7) that counts the row once the run has committed, so an
   attempt that rolls back (a conflict retried, a failure) counts nothing (amended 2026-12-04; it was
   counted in the attempt's transaction before).
7. *A check the platform refuses* (`4xx`: `METER_NOT_FOUND`, `METER_NOT_OWNED`, `CLIENT_NOT_FOUND`,
   `CLIENT_FORBIDDEN`, `INVALID_CHECK`) is *unavailable*, decided by the check's choice, and logged at
   `ERROR` with the status and the code, because it is a bug (a meter not synced, a client not served).
   A timeout, a `5xx` or an answer that cannot be read is *unavailable* and logged at `WARN`.
8. *The refusals' shape.* `Exceeded.Refusal()` is `429 QUOTA_EXCEEDED` with the details `meter`, `window`
   and `windowEndsAt`, and `Retry-After` to the end of the window; the quota and the use are not shown
   to the caller (open question 1). `httpfw` gained `RetryAfterError` for this ([http](http.md) section
   5, amendment 2026-12-04). `Unavailable.Refusal()` is `503 UNAVAILABLE` with `Retry-After: 1`.
   `Exceeded` carries `RetryAfter` for a dispatch handler or a job that asks to run again.
9. *The log driver* needs `metering.WithDatabase(db)`. A loop `metering-log` (every second) marks the
   committed `USAGE` rows handled (status 1, as the platform's processor marks a row it sent) and logs one
   `INFO` line for each, after the commit, so a rolled-back attempt logs nothing. Every check is allowed
   without asking.
10. *The check's span.* One `CLIENT` span `POST flowcatalyst` (`fw.http.service` `flowcatalyst`,
    `fw.http.path` `/api/usage/check`), whose `traceparent` the request carries; the token refresh after
    a `401` is inside it.
11. *Sync.* `METERS` is sent after `FLAGS`. With no meter declared nothing is sent: the platform's sync
    takes the payload as the set and would retire every meter.

12. *Refused rows* (section 4, ruling 9). A loop `metering-refusals` (health check
    `background:metering-refusals`), with the `platform` driver and `metering.refusals.interval` above
    zero only; its first pass waits one interval and each wait is spread by a tenth. The `platform`
    driver therefore needs `metering.WithDatabase(db)` unless the interval is `0s`, and
    `metering.WithLocks(locks)` puts it behind the service lock `fw-metering-refusals` (lease one
    minute). Read against the platform's processor at `origin/main` `8aa05055` (statuses
    `internal/common/outbox.go`; `MarkFailed` and the markers in `internal/outbox`) and its `USAGE`
    test on `platform/metering` (`processor_usage_test.go`). The mark's key is exported as
    `metering.RefusalCountedKey`, the bound as `metering.RefusalsPerPass`. The coordinator's brief
    named the metric `fw_usage_refused_total{code}`; the build keeps this contract's `{meter,code}`,
    with the meter bounded to the declared meters.

**Where the platform's half differs from this text** (its specification section 11, for the owner;
none changes the framework's code):

- The batch answers `status` `SUCCESS` / `BAD_REQUEST` / `FORBIDDEN` with the contract's result in a
  `code` member (section 4 names only the codes); `DUPLICATE` is a `SUCCESS`.
- The batch endpoint does not answer `429` yet (section 4 describes one).
- An `occurredAt` older than the ledger's retention (400 days) or more than 31 days ahead is refused
  `INVALID_ITEM`; section 6 counts every late instant as `LATE`.
- The exceeded window reported is the one that ends last; `clientCode` may be the identifier or the
  `clt_` id; the deduplication key is per application, not platform-wide.
- The platform's outbox processor must be released before any application writes a `USAGE` row: an
  older one posts the row to the bare platform URL and fails it.

## 16. As built in Java (2026-12-04)

The framework's half in Java: the module `framework-metering` (package
`io.flowcatalyst.framework.metering`, with the test kit `MeteringTestPlatform` in the main jar), the
platform adapter `PlatformMetering` and the sync category `METERS` in `framework-flowcatalyst`. The
rules, the payload, the cache, the metrics, the log lines, the refusals loop and its SQL are Go's
(section 15); the same vectors (`conformance/outbox/outbox-usage.json`) are compared, with the same
cases skipped for the same reasons.

**API.**

- `new Meter(code, unit, name, description)`, a record held as a constant;
  `MeteringModule.builder().meter(m)....platform(PlatformMetering.platform()).locks().build()` (module and
  component `metering`, the four settings of section 8 as `MeteringModule.DRIVER`, `CHECK_CACHE_TTL`,
  `CHECK_TIMEOUT`, `REFUSALS_INTERVAL`); the service `Meters`.
- `Meters.record(Context, Meter, long quantity)` and `record(Context, Meter, long, String reference)`
  return a `ModuleStep` for `plan.andStep(...)` (write-path contract section 7, Java note).
- `Meters.check(Context, Meter, long quantity, WhenUnavailable.ALLOW | REFUSE)` returns the sealed
  `Answer`: `Allowed`, `Exceeded`, `Unavailable`, each with `Optional<RuntimeException> refusal()` and
  `throwIfRefused()`.

**Where Java differs from Go, and what it decided where the text left a choice** (for the owner):

1. *A bug throws.* `record` and `check` throw `IllegalArgumentException` where Go returns an error (the
   platform's own context, a meter not given to the builder, a quantity out of range, a reference over
   200 characters, a correlation id over 100). Thrown from `execute`, it is `INTERNAL` / `EXECUTE`, as
   in Go. An empty reference is refused too, where Go's `Reference("")` means none: a record without a
   reference is the three-argument `record`.
2. *Which meter.* A meter is the declared one when it is equal to it (a record: code, unit, name and
   description), not by identity; one with a declared code but another unit is refused as "not given".
3. *`WhenUnavailable` is an enum*, so the "no choice" and "unknown choice" bugs of Go cannot be
   written; a `null` is a `NullPointerException`.
4. *The refusals are exceptions.* `Exceeded.refusal()` is `QuotaExceededException`, an `HttpException`
   (`429 QUOTA_EXCEEDED`, details `meter`, `window`, `windowEndsAt`) that overrides `toResponse()` to
   add `Retry-After` (whole seconds, rounded up, at least 1): every place that answers an
   `HttpException` (routes, the dispatch receiver, MCP) answers it the same way. So `framework-metering`
   depends on `framework-http`; Go's `RetryAfterError` had no Java counterpart to amend.
   `Unavailable.refusal()` is `QuotaUnavailableException`, which the module registers with
   `Unavailability` at boot: `503 UNAVAILABLE` with `Retry-After: 1`, logged at `WARN`.
5. *The check's wait.* `metering.check.timeout` is passed to `MeteringPlatform.check(question, timeout)`
   (Java has no context deadline); `PlatformMetering` gives it to the HTTP request as its timeout
   (`PlatformHttp` gained a call with a wait of its own). A check is asked on the caller's thread, so its
   `CLIENT` span is a child of the caller's.
6. *The database.* Both drivers use the default database instance of `DatabaseModule` (Go's
   `WithDatabase`); there is no option to name another. With `metering.refusals.interval` `0s` and the
   platform driver the module needs no database.
7. *The platform and the sync.* `MeteringModule.PlatformFactory` makes the platform from the
   application's services; its default method `register(app, meters)` lets `PlatformMetering.platform()`
   contribute the meters to the sync (Go's `flowcatalyst.Metering(platform, declared)`). The test kit's
   factory contributes nothing. `framework-metering` is an optional dependency of
   `framework-flowcatalyst`: an application that does not meter never loads `PlatformMetering`.
8. *The log driver* checks the meter codes against the application's name (`App.builder().name(...)`)
   at boot, when it is set.
9. *The test kit.* `MeteringTestPlatform(application)` stands in for the platform (`answer(client, meter,
   Reply)`, `fail(exception)`, `disable()`, `questions()`, `factory()`), and
   `MeteringTestPlatform.recorded(dataSource)` reads the `USAGE` rows back. A refusal by the platform is
   `CheckRefusedException(status, code)` (Go's `RefusedError`).
