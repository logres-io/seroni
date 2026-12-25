# Contract: client lifecycle

Status: **approved 2026-12-03 for plan item N5 ("Tenant lifecycle"); built in Go 2026-12-04
(`go/clientlifecycle`, the receiving half in `go/flowcatalyst`); built in Java 2026-12-04
(`framework-client-lifecycle`, the receiving half `ClientLifecycleReceiverModule` in
`framework-flowcatalyst`; the differences and the Java build's decisions are section 22); built in TypeScript
2026-12-17 (`@seroni/client-lifecycle`, the receiving half in `@seroni/logres`; it runs
`conformance/client-lifecycle/`).** The owner ruled
on every decision of section 19 the day it was written; one answer differs from what was proposed
(the application's own floor is 30 days, not 7). The platform provides what section 18 lists
(flowcatalyst-go, `internal/platform/clientlifecycle`, read 2026-12-04); the wire is section 18a.
The decisions the build took where this text left a choice open are section 21, and the text
above it is amended to match. Security-sensitive: it ends in the deletion of a client's data, so
read section 14 before changing anything here. Go first, then Java.

The platform calls a tenant a **client**, and so does this contract from here on.

An application serves many clients, and three things happen to each of them sooner or later. A
client **arrives**, and something must exist before its first request (defaults, settings, a key).
A client is **suspended**, and its requests must stop without its data being touched. A client
**leaves**, and its data must be handed over and then be gone by a date, with something to show for
it afterwards. Today the framework knows none of this. It has no list of the clients an application
serves: a caller hands `fw.EachClient` a list it found itself. A request for a suspended client is
served as long as its token is valid. Nothing deletes a client's data, and nothing proves that it
was deleted.

This contract gives an application four things:

1. **A registry**: the clients this application serves, each with a state, in the application's own
   database, kept current from the platform.
2. **A gate**: a request, a delivery or a piece of scheduled work for a client that is not being
   served is refused or held at the edge, before any handler.
3. **Hooks**: what each module does when a client arrives, is suspended, and leaves, registered
   explicitly in code and run in bounded steps that survive a restart.
4. **Offboarding**: an export, a wait, then a purge that is complete by the platform's date, and a
   record that proves it.

There is no in-process timer, no workflow engine and no loop that polls for due dates. The wait is a
durable timer ([write path](write-path.md) section 7a). The long work is a long-running operation
([long-running operations](long-running-operations.md)).

## 1. Who does what

By the owner's rule (2026-12-03) the platform takes only what is genuinely shared or needs central
control. Which clients exist, whether one is suspended, which applications serve it and the date by
which it must be gone are facts every application must agree on, set by an operator in one place:
they are the platform's. What "being gone" means for one application's tables and files, and the
work of getting there, is that application's.

| | The platform | The framework | The application |
|---|---|---|---|
| Which clients exist, and their status | Decides and holds it | Reads it | Nothing |
| Which application serves which client | Decides and holds it (the entitlement) | Reads it; keeps the registry | Nothing |
| Announcing a change | Tells each application concerned | Receives the announcement, then reads the platform's state | Nothing |
| Arrival | Nothing | Runs the hooks; refuses requests until they are done | Registers hooks |
| Suspension | Decides it | Refuses requests, holds deliveries, leaves the client out of scheduled work | May register a hook |
| Offboarding: the date | Decides it, and may cancel it | Sets the timer; asks the platform before the purge starts | Nothing |
| Offboarding: the export | Nothing | Runs it, stores it, serves it by a signed URL | Registers what is exported |
| Offboarding: the purge | Records each application's report | Runs the hooks in order, destroys the key, writes the proof, reports | Registers what is deleted |
| Tokens and sessions | Issues them | Refuses a valid token for a client that is not served | Nothing |

## 2. Names

| Thing | Name | Why |
|---|---|---|
| The capability | client lifecycle | the plan's row says "tenant"; the platform, the `Context` and every table say client |
| The Go package | `clientlifecycle` (module id `client-lifecycle`, settings `client-lifecycle.*`) | beside `clientsettings` (module id `client-settings`); `clients` would be shadowed by the variable every caller of `fw.EachClient` already has |
| The registry table | `fw_clients` | framework tables carry the `fw_` prefix |
| The proof table | `fw_client_purges` | |
| The named dispatch endpoint | `client-lifecycle` | |
| The background loop | `client-lifecycle-reconcile` | |
| The long-run kinds | `client-lifecycle` (a transition's hooks) and `client-export` | |
| A client's code | what `fw.ClientID` holds: the platform's `identifier` | core contract section 3a: never the platform's id |
| A client's platform id | the platform's `id` (`clt_…`, at most 17 characters) | |

## 3. What exists today

### 3.1 The platform (read in `flowcatalyst-go`, 2026-12-03)

Paths are in the platform's repository.

**The client.** A client has an `id`, a `name`, an `identifier` and a `status`: `ACTIVE`,
`INACTIVE` or `SUSPENDED`, with a free-text `statusReason` and `statusChangedAt`
(`internal/platform/client/entity.go`). A new client is `ACTIVE`. The identifier is unique among the
clients that exist (`internal/migrate/sql/001_tenant_tables.sql`) and cannot be changed after
creation (`internal/platform/client/operations/create.go`).

**Who changes it.** An anchor-tier principal with the matching permission, through
`POST /api/clients/{id}/activate`, `/suspend`, `/deactivate` and `DELETE /api/clients/{id}`
(`internal/platform/client/api/api.go`; the gates `CanActivateClients`, `CanSuspendClients`,
`CanDeactivateClients` and `CanDeleteClients` in `internal/platform/shared/auth/auth.go`).
`deactivate` sets `INACTIVE` and is described as a soft delete that `activate` undoes. `DELETE`
removes the row (`DELETE FROM tnt_clients WHERE id = $1`, `internal/sqlc/queries/client.sql`). Only
`ing_ingestions` has a foreign key to the client (`docs/foreign-keys.md`), so nothing else is
removed with it, and a later client may be given the same identifier.

**The entitlement.** An application is enabled for a client by a row in `app_client_configs` with
an `enabled` flag (`internal/platform/application/client_config.go`). It is set and cleared through
`POST /api/applications/{id}/clients/{clientId}/enable` and `/disable`, the same two under
`/api/clients/{id}/applications/{applicationId}/`, and the bulk
`PUT /api/clients/{id}/applications` (`internal/platform/application/api/api.go`,
`internal/platform/client/api/api.go`). Disabling keeps the row with `enabled` false. The caller
needs anchor tier and `application:enable-client` or `application:disable-client`
(`CanEnableApplicationForClient`, `CanDisableApplicationForClient`).

**The events.** The platform writes these to its event store:

| Event type | Data | Source file |
|---|---|---|
| `platform:admin:client:created` | `clientId`, `name`, `identifier` | `internal/platform/client/operations/events.go` |
| `platform:admin:client:updated` | `clientId`, `name` | same |
| `platform:admin:client:activated` | `clientId` | same |
| `platform:admin:client:suspended` | `clientId`, `reason` | same |
| `platform:admin:client:deactivated` | `clientId`, `reason` | same |
| `platform:admin:client:note-added` | `clientId`, `category`, `text` | same |
| `platform:admin:client:deleted` | `clientId`, `identifier` | same |
| `platform:iam:application:enabled-for-client` | `applicationId`, `clientId`, `configId` | `internal/platform/application/operations/events.go` |
| `platform:iam:application:disabled-for-client` | `applicationId`, `clientId`, `configId` | same |
| `platform:iam:client:applications-updated` | `clientId`, `enabledApplicationIds`, `enabledAdded`, `disabledRemoved` | same (the bulk route emits this in place of the two above) |

The client events and the bulk event are in the message group `platform:client:{id}`; the two
per-application events are in `platform:application:{id}`. So the platform does not order a
suspension against a disabling.

**Can an application subscribe to them?** In effect yes, and that is a problem. The platform writes
its own events with no client (`client_id` null; `internal/platform/shared/platformsink/sink.go`).
The fan-out gives an event to every subscription whose pattern matches its type and whose client is
absent or equal to the event's (`internal/stream/fan_out.go`). The subscription sync checks that the
caller may act for its application and, for a client-scoped subscription, for that client; it does
not check which event types are named (`internal/platform/subscription/operations/sync.go`). So an
application's client-less subscription to `platform:admin:client:*` would receive the events of
**every** client, including clients it does not serve, with their names, suspension reasons and
note texts. Section 18 asks for an announcement that does not do this.

**What an application's service account can read.** `GET /api/applications/{id}/clients` lists the
application's entitlement rows: `id`, `applicationId`, `clientId`, `enabled`, `createdAt`,
`updatedAt` (`internal/platform/application/api/api.go` and `dto.go`). The service-account role
holds `platform:application-service:application:view`, which admits it for its own application
(`internal/platform/seed/permissions.go`, `CanReadApplication`). The Go SDK has it as
`Applications().ListClients(ctx, id)` and `GetClientConfig` (`pkg/fcsdk/client/applications.go`).
The answer carries the client's platform id, **not its identifier and not its status**. The routes
that carry those, `GET /api/clients` and `GET /api/clients/{id}`, need anchor tier and
`platform:admin:client:view`, which the service-account role does not hold.

**What suspension does today.**

- The platform's own client selection offers only `ACTIVE` clients and refuses a switch to another
  with `403` (`internal/platform/auth/clientselection/clientselection.go`).
- A field worker cannot sign in or keep a session for a client that is not `ACTIVE`
  (`internal/platform/fieldauth/endpoints.go`, `session.go`).
- An ingestion of a client that is not `ACTIVE` takes no jobs: `409 CLIENT_NOT_ACTIVE`
  (`internal/platform/ingestion/jobs.go`).
- A feature-flag snapshot carries client overrides only for clients that are `ACTIVE` and enabled
  for the application (`internal/platform/featureflag/snapshot.go`).
- **Tokens:** the `clients` claim of an access token is built from the principal's scope and does
  not read the client's status (`buildClients` in
  `internal/platform/auth/authservice/authservice.go`). An access token lives 3,600 seconds by
  default (`AccessTokenExpirySecs`, same file).
- **Dispatch:** the router's configuration lists every client "whatever its status"
  (`internal/platform/dispatch/document.go`), and the fan-out does not read the status. Deliveries
  for a suspended client go on.

**What disabling does today.** An application's service account reaches the platform-config values
and secrets of the clients its application is enabled for (`ReachFor` in
`internal/platform/platformconfig/service.go`, query `PlatformConfigApplicationEnabledClientIDs`).
Once the application is disabled for a client, its service account can no longer read or write that
client's secrets. This matters for erasure (section 9.4).

**Offboarding.** The platform has no offboarding of a client: no date, no announcement, no record of
what an application did. In its code the word is used only for portal identities. Its SDK guide
says that offboarding a client "currently means removing its connections and subscriptions by hand"
(`clients/typescript-sdk/docs/syncing-definitions.md`).

**Retention.** The platform's partitioned tables, which hold events and dispatch jobs, are dropped
after `FC_STREAM_PARTITION_RETENTION_DAYS`, 90 by default (`docs/environment-variables.md`).

Not established: whether the token endpoints refuse a user whose only client is suspended (no check
of the client's status was found in them); what the platform does with a dispatch job that is
deferred for days, or scheduled further ahead than the retention above.

### 3.2 The framework

- **The list of clients is the caller's.** `fw.EachClient(ctx, log, base, clients, task)` takes the
  list (`go/fw/perclient.go`; Java `PerClient.each`). The core contract, section 3a, says "where the
  clients come from is the application's": usually one query of the application's own tables.
- **A request's client** is chosen by the auth module's `ClientSelector` and checked against the
  token's `clients` claim (`authenticate` in `go/auth/authorities.go`; Java `ContextResolver` in
  `framework-http`). Nothing asks whether the client is being served.
- **A delivery's client** comes from the signed envelope (`go/flowcatalyst/dispatch.go`); a
  delivery that names none, and every scheduled-job firing, runs for `_platform`
  (`fw.PlatformClient`).
- **The platform client** (`go/flowcatalyst/platform.go`) has no call about clients. Its `SDK()`
  gives the SDK client that has `ListClients`.
- **What holds data per client:** the application's tables; `fw_client_settings`
  ([client settings](client-settings.md)); `fw_long_runs` and the result objects of its runs,
  whose proposed key had no client segment when this was written (`long-runs/{run}/{file}`; it is
  `long-runs/{client}/{run}/{file}` since 2026-12-04, section 21, item 12); object-store values under the keys the application chose
  ([object stores](object-stores.md): the client is a segment of every key); and, on the platform,
  the application's per-client secrets, config values and flag overrides.

## 4. The registry

### 4.1 The table

`fw_clients`, in the default database instance, created by the module's migration set. One row per
client the application serves or has served. It is bounded by the number of clients, so it is not
partitioned. Everything a query filters on is a relational column.

| Column | Type | Meaning |
|---|---|---|
| `client_id` | `varchar(100)`, primary key | the client's code |
| `platform_id` | `varchar(17)`, not null | the platform's id of the client |
| `state` | `varchar(16)`, not null, checked | section 5 |
| `version` | `bigint`, not null | optimistic locking; the row is an aggregate ([write path](write-path.md)) |
| `platform_entitled` | `boolean`, not null | what the platform last said: the application is enabled for the client |
| `platform_status` | `varchar(16)`, not null | what the platform last said: `ACTIVE`, `SUSPENDED`, `INACTIVE` or `GONE` |
| `platform_revision` | `bigint`, not null | the revision of the platform's answer that was applied (section 4.2) |
| `platform_checked_at` | `timestamptz`, not null | when an answer of the platform was last applied or confirmed |
| `first_seen_at`, `onboarded_at` | `timestamptz` | the row was written; the onboarding hooks finished |
| `suspended_at`, `resumed_at` | `timestamptz`, null | the last suspension and the last return |
| `offboarding_id` | `varchar(17)`, null | the platform's id of the announcement |
| `offboarding_announced_at`, `offboard_date` | `timestamptz`, null | when the platform announced it; the platform's date |
| `purge_at` | `timestamptz`, null | when the purge starts (section 9.3) |
| `exported_at`, `export_run_id` | `timestamptz`, `text`, null | the offboarding export |
| `purge_started_at`, `key_destroyed_at`, `purged_at` | `timestamptz`, null | the purge |
| `run_id` | `text`, null | the long run of the transition under way |
| `failure_code`, `failure_at`, `failures` | `varchar(100)`, `timestamptz`, `integer` | the last failure of the transition under way; a code, never a message |
| `created_at`, `updated_at` | `timestamptz`, not null | from the injected clock |
| `date_confirmed_by`, `purge_forced_by` | `text`, null | the operator who confirmed a near date; who started the purge without an export (section 21, item 2) |
| `latest_export_run_id` | `text`, null | the latest export of any kind, the one `GET {base}/client-export` shows |
| `run_transition`, `pending_transition` | `varchar(16)`, null | the transition of `run_id`; one that waits for it to end (section 21, item 4) |

Index: `(state)`. The row holds no name, no reason and no note: those stay on the platform.

### 4.2 Filling it and keeping it current

**The platform's read is the truth; an announcement is a hint.** The module never applies what an
event's payload says. An announcement names a client. The module then asks the platform for that
client's current state (section 18, item 1) and applies the answer. This one rule settles order,
duplicates, replay and forgery together: whatever arrives, in whatever order, the same answer of
the platform is applied, and applying it twice changes nothing.

- **The first time.** At start-up the module lists the clients the application serves and applies
  each answer. Until one listing has succeeded and the table is empty, the readiness check
  `client-lifecycle` is down and the listing is tried again every 15 seconds. With rows already in
  the table the service starts with them and logs a warning.
- **Kept current.** The platform's announcement is delivered to the named dispatch endpoint
  `client-lifecycle`, which is the module's own and has its own subscription (capability guidance:
  one endpoint per subscriber). The handler reads the platform's state for the client named and
  runs the use case `apply-platform-state`.
- **Applying an answer** is a use case on the registry row. The answer carries a revision that the
  platform raises on every change to that client's state for this application. An answer whose
  revision is not higher than `platform_revision` is `NoChange`, with one exception (2026-12-25): for a
  client recorded as `GONE`, the same revision counts as new. The platform also answers "not found"
  while the application's service account may not reach the client, and raises no revision when it may
  again. Any answer that finds the client clears `GONE_WITHOUT_OFFBOARDING`. Two replicas that apply at once
  are settled by the row's version: the loser loads again and finds nothing to do.
- **A client's code never comes from an event.** It comes from the platform's answer. An answer
  that gives a known code a different platform id is refused (`IDENTIFIER_REUSED`, logged at
  `ERROR`) unless the row is `PURGED` (section 5).

### 4.3 The reconcile

An announcement can be lost: a subscription paused, a receiver down for longer than the platform
retries. So the module also compares the whole registry with the platform's listing:

- the background loop `client-lifecycle-reconcile`, behind the lock gate so that one replica runs
  it, every `client-lifecycle.reconcile-interval` (default one hour);
- for each difference it runs the same use case as an announcement would;
- it also repairs what a lost message would otherwise leave stuck: a client whose `purge_at` has
  passed with no purge started is given to the purge use case (section 9.3), and a transition
  whose long run ended `FAILED` is recorded on the row and started again (section 6).

**Why this is not the forbidden polling loop.** The capability guidance forbids a loop over a
due-date table as the *mechanism* of a deadline. Here the mechanism is the announcement and the
durable timer. The reconcile is one listing call and one read of a small, bounded table per hour,
and it exists to repair a lost message. It follows the house pattern of `auth-session-purge` and
`object-stores-upload-cleanup`. Without it a lost announcement of a suspension would never be
noticed, and a lost timer would leave data past its date. Section 19, decision 5, gives the
alternatives.

### 4.4 Reading it

- `Registry.State(ctx, client)` answers a client's row. The gate (section 8) reads through a cache
  per client with a time to live of `client-lifecycle.cache-ttl` (default 15 seconds), so a
  replica notices a change within that time. The replica that applied the change drops its entry at
  once.
- `Registry.Active(ctx)` lists the codes of the clients in state `ACTIVE`, in order of code. It is
  the "one deliberate query that is not scoped to a client" of the core contract, section 3a, and
  reads the table.
- `Registry.OnlyActive(ctx, clients)` narrows a list the application found itself (the clients
  that have an overdue ticket) to those that are `ACTIVE`.
- **`fw.EachClient` does not change.** It still takes a list. The list now comes from the registry:
  `clientlifecycle.Each(ctx, registry, log, base, task)` is `Active` followed by `fw.EachClient`.
  A scheduled job or a loop that uses it leaves out every client that is not `ACTIVE` without
  further code. The core contract's section 3a is amended to say so.

### 4.5 Without the platform, and with one client

- An application with one client needs nothing special: its registry has one row.
- With `flowcatalyst.enabled` false there is no platform to ask. The clients are then named in code
  (`clientlifecycle.Static(clients...)`). At start-up each is written, its onboarding hooks are
  called in process, step after step, and it is `ACTIVE`. A static client is never suspended or
  offboarded by the module; removing one from the list logs a warning and changes nothing. Naming
  static clients while the FlowCatalyst module is enabled is a start-up problem: there would be two
  sources.

## 5. States and transitions

| State | Meaning | Requests |
|---|---|---|
| `ONBOARDING` | the platform says serve it; the onboarding hooks have not finished | refused, try again |
| `ACTIVE` | served | served |
| `SUSPENDED` | the platform says hold it; the data is untouched | refused |
| `OFFBOARDING` | the platform announced its offboarding with a date; the export is made and the wait runs | refused, but for the export |
| `PURGING` | the purge has started and cannot be taken back | refused |
| `PURGED` | the purge is complete and proved | refused |

**What the platform decides** is one of three things, worked out from its answer:

| The platform's answer | Means |
|---|---|
| An offboarding is announced and not cancelled | **offboard**, with its date |
| Otherwise: the application is enabled for the client and the client is `ACTIVE` | **serve** |
| Otherwise: the client is `SUSPENDED` or `INACTIVE`, or the application is disabled for it | **hold** |
| The client or the entitlement no longer exists, and no offboarding was announced | **hold**, with `platform_status` `GONE` and the failure `GONE_WITHOUT_OFFBOARDING` |

**Nothing is ever purged because a client was disabled, deactivated or deleted.** Only an announced
offboarding leads to a purge. A client that vanishes from the platform is held, and an operator
decides.

**What is the application's own progress:** leaving `ONBOARDING` (its hooks finished), the export,
`PURGING` and `PURGED`.

Transitions, all of them:

| From | When | To |
|---|---|---|
| (no row) | the platform says serve | `ONBOARDING` |
| (no row) | the platform says offboard | `OFFBOARDING` (an application that held data before it had this module) |
| (no row) | the platform says hold | (no row) |
| `ONBOARDING` | the hooks finished and the platform says serve | `ACTIVE` |
| `ONBOARDING` | the hooks finished and the platform says hold | `SUSPENDED` |
| `ACTIVE` | the platform says hold | `SUSPENDED` |
| `SUSPENDED` | the platform says serve | `ACTIVE` |
| `ONBOARDING`, `ACTIVE`, `SUSPENDED` | the platform says offboard | `OFFBOARDING` |
| `OFFBOARDING` | the platform cancelled the offboarding | `ACTIVE`, `SUSPENDED`, or `ONBOARDING` when `onboarded_at` is null |
| `OFFBOARDING` | `purge_at` is reached and the platform accepts the claim (section 9.4) | `PURGING` |
| `PURGING` | the purge run finished | `PURGED` |
| `PURGED` | the platform says serve, with an entitlement made after `purged_at` | `ONBOARDING`, as a new client |

Every other combination changes nothing. `PURGING` has one exit.

```mermaid
stateDiagram-v2
    [*] --> ONBOARDING: platform says serve
    [*] --> OFFBOARDING: platform says offboard
    ONBOARDING --> ACTIVE: hooks done, serve
    ONBOARDING --> SUSPENDED: hooks done, hold
    ACTIVE --> SUSPENDED: platform says hold
    SUSPENDED --> ACTIVE: platform says serve
    ONBOARDING --> OFFBOARDING: platform announces a date
    ACTIVE --> OFFBOARDING: platform announces a date
    SUSPENDED --> OFFBOARDING: platform announces a date
    OFFBOARDING --> ACTIVE: platform cancels, serve
    OFFBOARDING --> SUSPENDED: platform cancels, hold
    OFFBOARDING --> PURGING: purge instant, claim accepted
    PURGING --> PURGED: purge run done
    PURGED --> ONBOARDING: entitled again, later
```

## 6. Hooks

A hook is what one module does at one transition. It is registered **explicitly in code** on the
registry, in the build function, with a name (`[a-z][a-z0-9-]{0,62}`, unique per hook point). There
is no scanning and no reflection.

| Hook point | Runs | Order |
|---|---|---|
| `OnOnboard` | in `ONBOARDING`; the client is not `ACTIVE` until all have finished | registration order |
| `OnSuspend`, `OnResume` | after the state is written; the gate does not wait for them | registration order |
| `OnExport` | in an export run (section 9.2) | registration order |
| `BeforeErase` | at the start of the purge, while the client's key still opens its data | registration order |
| `OnPurge` | in the purge, after the key is destroyed | **reverse** registration order |

The purge runs in reverse so that a module registered later, which may hold rows that point at an
earlier module's, deletes first.

**How a hook runs.** The hooks of one transition run inside **one long run** of the kind
`client-lifecycle`, one after another. The run's checkpoint holds which hook is under way and that
hook's own checkpoint. It names the units that are done and never counts them only (2026-12-25): a
deployment that adds, removes or moves a hook while a run is under way leaves no hook out. A hook
that is new in it runs next when its place is before the one under way, which then begins again from
its first step. The same holds for `client-export`. A hook is a step function in the shape of a long run's:

- A step is bounded (a second or two). It is given the transaction and writes through it, so its
  work commits with the checkpoint. It answers "more to do" with its next checkpoint, "done" with
  what it counted, or a failure that cannot pass.
- A step may run a use case joined to the transaction.
- **A hook must be safe to repeat.** A step can run twice (a delivery repeated after a commit), and
  a whole transition can be started again after a failure, from its first hook. A hook that finds
  its work done answers "done" and writes nothing.
- A hook runs as the application's service principal with the `Context` of the client concerned.
  It deletes and reads by that `Context`'s client and by nothing taken from its checkpoint.
- Anything outside the transaction (an HTTP call, an object-store write or delete) can repeat: key
  it on the run and the step number.

The last step of the run commits the registry's transition in the same transaction, so "the hooks
finished" and "the state changed" cannot come apart.

**When a hook fails.** An error is retried by the long run with its backoff. When the attempts run
out, or a hook answers a failure that cannot pass, or the run's time limit passes (24 hours for
this kind), the run ends `FAILED`. **The client stays in the state it was in.** The next reconcile
records `failure_code`, `failure_at` and one more in `failures` on the row and starts the
transition again, up to `client-lifecycle.transition-attempts` times (default 5). After that it
waits for an operator, who can start it again at once from the admin section (section 13).

**How an operator sees progress:** the admin section shows each client's state, the hook under way,
the run's progress and the last failure code; the metrics of section 13 count clients per state and
those stuck or overdue.

One transition runs at a time per client: the kind allows one active run per client.

## 7. Onboarding

- **When.** The platform says serve and there is no row, or the row is `PURGED` and the entitlement
  is newer than the purge. The use case writes the row as `ONBOARDING` and starts the run in the
  same transaction.
- **What a hook does.** Anything that must exist before the client's first request: reference rows,
  explicit values of per-client settings where the default in code is not enough
  ([client settings](client-settings.md): a setting without a value reads its default, so most
  need no hook), and the client's data key ([data protection](data-protection.md) section 7: the
  first protected write creates it, and onboarding can do it ahead of time).
- **A request for a client in `ONBOARDING`** gets `503` `CLIENT_NOT_READY` with `Retry-After: 5`.
  It will pass shortly, and a client program should try again.
- **A request for a client that has no row** gets `403` `CLIENT_NOT_SERVED`. The gate then asks the
  platform about that client, at most once per `client-lifecycle.unknown-recheck` (default one
  minute) per client, in case the announcement was lost; if the platform says serve, onboarding
  starts and the next request gets `CLIENT_NOT_READY`. The request has already passed the token's
  `clients` check, so a caller cannot make the application ask about clients it has no claim to.
- **An application that already has clients** when it first builds this module names
  `clientlifecycle.AdoptExisting()`. The clients found by the first listing are then written
  `ACTIVE` at once and their onboarding hooks run behind them, so the first deploy does not refuse
  every request while hooks run. Hooks are safe to repeat, so a client with data is unharmed.

## 8. Suspension

A suspension is the platform's decision. The module writes `SUSPENDED` at once; hooks do not delay
it. The data is not touched, and a return to `ACTIVE` needs nothing but the platform's word.

**Where work for a client that is not `ACTIVE` stops.** At the edges, before any handler:

| Edge | Where | `ONBOARDING` | `SUSPENDED`, `OFFBOARDING` | `PURGING`, `PURGED` | no row |
|---|---|---|---|---|---|
| HTTP request (and an MCP tool call, which runs the operation's route) | right after the `Context` is resolved (Go: the auth module's `authenticate`; Java: `ContextResolver`), through a seam the module fills | `503` `CLIENT_NOT_READY` | `403` `CLIENT_SUSPENDED` | `403` `CLIENT_CLOSED` | `403` `CLIENT_NOT_SERVED` |
| Dispatch delivery | the receiver, after the signature check and before the handler | `Defer` 30 seconds | `Defer` `client-lifecycle.suspended-defer` (default 15 minutes) | `Ack`, not run | `Defer` one minute, and the recheck of section 7; `Reject` when the platform says it is not served |
| Scheduled job, background loop | the list from the registry (section 4.4) | left out | left out | left out | left out |
| A long run of the application's | its deliveries, as above | deferred | deferred; its time limit still runs | acknowledged, not run | |

- The envelope of every refusal is the standard one. The message names no reason: the reason is the
  platform's and may be about the customer.
- **Still allowed** for a client in `SUSPENDED` or `OFFBOARDING`: a platform operator (a `Context`
  whose tier is `ANCHOR`), on any route; and any caller on a route marked in code as open to a held
  client, which the module's export routes are (section 9.2). In `ONBOARDING`, `PURGING` and
  `PURGED` nobody is let through: there is nothing complete to act on.
- A `Context` for `_platform` has no client and is not gated.
- The module's own endpoint and its own long-run kinds run whatever the client's state: they are
  the work of the transition.
- **A use case is not gated.** The edges are. A use case run from a loop that built its own list
  and did not narrow it still runs; the list is where that is prevented.

**Tokens are the platform's.** The framework never revokes or shortens one. A token for a suspended
client stays valid until it expires (an hour by default) and its `clients` claim still names the
client. The gate is what closes that hour: a request with a valid token is refused as soon as the
replica knows the state, which is within `client-lifecycle.cache-ttl` of the change being applied.
An application session is not destroyed either: when the client returns, the person is still
signed in.

**A long run under way** for a client that is suspended is not continued, and its time limit is not
paused. A suspension longer than the limit fails the run, and the person starts it again later.

## 9. Offboarding

### 9.1 The announcement

The platform announces that a client is to be offboarded from this application, with a **date**:
the instant by which the application must have destroyed the client's data and its key (data
protection, ruling 2). The module reads it like any other change (section 4.2) and writes
`OFFBOARDING` with `offboarding_id`, `offboarding_announced_at`, `offboard_date` and `purge_at`,
starts the export, and sets the timer, in one transaction.

From this moment the client's ordinary requests are refused as for a suspension. What stays open is
the export.

### 9.2 The export

- The export is a long run of the kind `client-export`. It calls the `OnExport` hooks in order. Each
  writes its files to the object store named in code, with `objectstore.Write`, under
  `clients/{client}/exports/{run}/{hook}/…`. A step that is repeated writes the same keys. The run
  ends by writing `manifest.json` beside them: each file's key, size and SHA-256.
- What a hook exports, and in which format, is the application's. A protected field is exported in
  plaintext only if the hook reveals it; the export runs before the key is destroyed.
- **Fetching it** goes through routes of the application, never a bare link:

  | Route | Answers |
  |---|---|
  | `POST {base}/client-export` | `202` and the run's view: starts an export (also for a client that is `ACTIVE` or `SUSPENDED`) |
  | `GET {base}/client-export` | `200` the latest export of the caller's client: its state and its files |
  | `GET {base}/client-export/files/{hook}/{name}` | `302` to a signed URL of that file (`objectstore.ReadURL`), valid for `client-lifecycle.export-link-expiry` (default 5 minutes) |

  The caller holds the export permission the application names in code, for the client of its own
  `Context`, or is a platform operator acting for that client. The key is built from the
  `Context`'s client and the stored run id, never from the request. Without a permission named, the
  routes are not mounted and only an operator fetches an export, from the admin section.
- An export is a copy of everything. Its objects are deleted by the purge, and when an offboarding
  is cancelled. An export of that offboarding that is still under way then deletes what it wrote and
  ends with `OFFBOARDING_CANCELLED` (2026-12-25). A signed URL is a credential and is never logged.

### 9.3 The wait and the timer

- `purge_at` is `offboard_date` minus `client-lifecycle.purge-lead` (default 72 hours). The purge
  must be **complete** by the date, a purge of many rows takes hours, and a failed one needs time to
  be put right.
- **The application's own floor.** `purge_at` is never earlier than `offboarding_announced_at` plus
  `client-lifecycle.min-wait` (default 30 days; owner ruling). An announcement whose date would need an earlier
  purge is recorded with the failure `DATE_TOO_NEAR`, and the purge waits for an operator of the
  application to confirm it in the admin section. One mistaken or stolen account on the platform
  must not be able to erase a client within the hour. The dates of the row decide this, also when
  another failure has taken the place of `DATE_TOO_NEAR`, or a run that ended has cleared it
  (2026-12-25).
- **The timer** is a dispatch job to the module's own endpoint, with
  `usecase.ScheduledFor(purge_at)` and the idempotency key
  `client-lifecycle:purge:{offboarding_id}` (the platform's offboarding id is unique on its own;
  an operator's confirmation of a near date sets a second timer, `…:confirmed`), added to the plan of the use case that wrote
  `OFFBOARDING`. It cannot be taken back, so its handler decides from what
  it finds: a row that is not `OFFBOARDING`, or that carries another `offboarding_id`, or whose
  `purge_at` is later than now, is `NoChange` and `Ack`.
- **A lost timer** is repaired by the reconcile (section 4.3), which gives a client whose `purge_at`
  has passed to the same use case. So is a date further ahead than the platform keeps a scheduled
  job (section 20, question 3).
- **The export must be there.** If `purge_at` is reached and the offboarding export has not
  succeeded, the purge does not start: the row gets the failure `EXPORT_NOT_DONE`, the client
  counts as overdue (section 13), and an operator either gets the export through or starts the
  purge without it, which is recorded in the proof. Destroyed data cannot be brought back; a late
  purge can be explained.

### 9.4 The purge

A purge is started by the timer, by the reconcile's repair, or by an operator of the application in
the operators-only admin section. **It is never started by a request of a client's own user**, and
no route outside the admin section starts one. Whoever starts it, the order is fixed:

1. **The claim.** The module tells the platform that this application is about to purge under this
   `offboarding_id` (section 18, item 4). The platform answers yes, and from then on refuses to
   cancel that offboarding; or it answers that the offboarding was cancelled or is unknown, and the
   purge does not start. A read alone would leave a gap between "not cancelled" and the first
   deletion; the claim closes it. A platform that cannot be reached is a `Defer`, not a failure.
2. **`PURGING`** is written, with `purge_started_at`, and the purge run starts, in one transaction.
3. **`BeforeErase` hooks**, in order: work that needs the client's data in plaintext one last time
   (telling a third party to forget a person).
4. **The client's key is destroyed** ([data protection](data-protection.md) section 8), when the
   application has protected fields. `key_destroyed_at` is written.
   *Added 2026-12-17:* the module destroys the key with the data-protection module's protector,
   which the application hands to it when it builds the module. An application that declared the
   data-protection module and built the client lifecycle without the protector does not start:
   its purge would report the client erased and leave the key. An application without the
   data-protection module is unaffected, and so is one whose clients are named in code (section
   4.5), which never purges.
5. **`OnPurge` hooks**, in reverse order: the application's rows, in bounded batches by the
   `Context`'s client.
6. **The framework's own rows for the client**: each framework module that keeps rows per client
   registers its purge hook itself. As built (Go), the module deletes the client's rows from
   `fw_long_runs` (except the purge's own run), `fw_client_settings`, `fw_feature_flag_overrides`,
   `fw_document_links` (added 2026-12-04, [document links](document-links.md) section 9) and
   `fw_idempotency_keys`, each only when the table exists (`clientlifecycle.FrameworkTables()`
   lists them; Java `ClientRegistry.frameworkTables()`, the same tables in the same order since the
   Java document links, 2026-12-04). Before those rows go, the result objects of the client's long runs are deleted:
   first through the records that still exist (whatever the key), then by the prefix
   `long-runs/{client}/` in each object store of the long-run module, a page of the listing per
   step, which finds the objects whose records a dropped partition took (section 21, item 12).
7. **Object-store values** under each prefix the application registered for purging
   (`clients/{client}/`, which always ends with `/`: `clients/c1` is also a prefix of
   `clients/c10/…`), a page of the listing per step. The exports are among them.
8. **The proof** is written, the row becomes `PURGED` with `purged_at`, and the event is emitted, in
   the last step's transaction.
9. **The report.** The module tells the platform the purge is complete, with the instants of the
   proof. It is repeated until the platform has it. The platform then removes what it holds for
   this application and client: the entitlement, the per-client config values and secrets, and the
   flag overrides.

**Why the key goes first.** The moment the key is destroyed, every protected value of the client is
unreadable in the live database, in every replica, in every backup and in every event that carried
sealed text. That is the erasure that matters, and it is done in one call, well before the date.
Everything after it is deletion that may take hours and may be retried freely without the date
being at risk. No deletion needs the key. With the key last, a purge that fails half way leaves
readable data past the date.

**Why the entitlement must outlive the purge.** Destroying the key writes a marker through the
per-client secret. The service account reaches a client's secrets only while the application is
enabled for it (section 3.1). So the platform must not disable the application for the client, or
delete the client, until the application has reported (section 18, item 5).

**A purge hook may keep rows** that the law says must be kept (an invoice): it answers how many it
kept, a label for the basis, and until when. Those are recorded in the proof. It may also give a
count of what is left; a count that is not zero and not accounted for as kept fails the run.

### 9.5 What proves the purge

`fw_client_purges`, one row per completed purge, kept for ever. It carries no data of the client's:
its code, its platform id, ids, instants and counts.

| Column | Meaning |
|---|---|
| `id` | `cpg_` and a TSID, primary key |
| `client_id`, `platform_id`, `offboarding_id` | which client, under which announcement |
| `announced_at`, `offboard_date` | the platform's instants |
| `export_run_id`, `exported_at` | the export; null when an operator purged without one |
| `purge_run_id`, `purge_started_at`, `key_destroyed_at`, `purged_at` | the purge |
| `no_copy_after` | the date after which no backup can hold the rows or the key (section 9.6) |
| `hooks` | `jsonb`: per hook its name, how many it deleted, how many it kept with the label and the date, how many were left |
| `forced_by` | the operator who started it without an export or confirmed a near date; null otherwise |
| `reported_at` | when the platform acknowledged the report |

The use case that writes it also writes its audit row and the event `…:client:purged`, like any
use case. The table is bounded by the number of clients that ever left and must outlive every
partition's retention, so it is **not partitioned** (section 19, decision 18).

### 9.6 Backups, and what is not purged

- **The key.** Gone from the platform at once; gone from the platform's backups after 30 days (data
  protection, ruling 5).
- **The rows.** A deleted row is still in the application's own database backups until they age
  out. The application states its backup retention in `client-lifecycle.backup-retention`, which
  may not exceed 30 days (a start-up problem otherwise). The framework cannot check it; it uses it
  to compute `no_copy_after`: the later of `key_destroyed_at` plus 30 days and `purged_at` plus the
  backup retention.
- **Framework tables kept by a retention of their own** are not searched for one client's rows:
  they age out. As built: `outbox_messages` (a queue, emptied on delivery), `fw_dispatch_once`
  (pruned by its own sweep), `fw_push_log` (dropped by day) and `fw_push_outbox`. The idempotency
  keys are deleted by the purge after all (section 9.4, step 6). Section 20, question 11.
- **Not purged, and stated as such:** rows a hook kept for a legal reason; copies the application
  sent elsewhere (mail that was sent, another system's copy); and what the platform itself holds
  about the client: its events, dispatch jobs and audit rows, which the platform keeps for its own
  retention (90 days by default, section 3.1). Whether the audit trail may or must outlive the
  client is a question for the owner (section 20, question 1).

### 9.7 A cancelled offboarding

The platform may cancel an offboarding until an application has claimed it. The module reads the
change like any other: the row leaves `OFFBOARDING` for what the platform now says, the
offboarding columns are cleared, the export's objects are deleted, and the event
`…:client:offboarding-cancelled` is emitted. The timer still fires on its day, finds nothing to do
and is acknowledged. Nothing was deleted and the key was not touched, so nothing is lost.

After the claim there is no cancel. The platform refuses it.

## 10. The events the module emits

The module's transitions are use cases, so each writes an audit row and emits an event that other
subscribers can use (mail the administrator that the export is ready). The types are declared by
the module and synced with the application's own:

| Event type | When |
|---|---|
| `{application}:lifecycle:client:onboarding-started` | a row became `ONBOARDING` |
| `{application}:lifecycle:client:onboarded` | the onboarding hooks finished |
| `{application}:lifecycle:client:suspended`, `…:resumed` | `SUSPENDED`; back to `ACTIVE` |
| `{application}:lifecycle:client:offboarding-started`, `…:offboarding-cancelled` | section 9 |
| `{application}:lifecycle:client:exported` | an offboarding export succeeded |
| `{application}:lifecycle:client:purge-started`, `…:purged` | section 9.4 |
| `{application}:lifecycle:client:transition-failed` | the reconcile recorded a failed run |
| `{application}:lifecycle:client:transition-started` | an operator or the reconcile started a failed transition again |
| `{application}:lifecycle:client:export-started` | an export run was started (by the client's user, an operator or the announcement) |
| `{application}:lifecycle:client:purge-date-confirmed`, `…:purge-forced` | an operator confirmed a near date; started the purge without an export |

The data is the client's code, its platform id, the state, and the instants and ids of the row. No
name, no reason, no counts of the client's rows.

## 11. Configuration and code

Service settings (configuration), component `client-lifecycle`:

| Key | Type | Default | Meaning |
|---|---|---|---|
| `client-lifecycle.reconcile-interval` | duration | `1h` | How often the reconcile runs. 1 minute to 24 hours |
| `client-lifecycle.cache-ttl` | duration | `15s` | How long a replica may use a client's state without reading the table. 1 second to 5 minutes |
| `client-lifecycle.unknown-recheck` | duration | `1m` | The shortest time between two questions to the platform about one client that has no row. 10 seconds to 1 hour |
| `client-lifecycle.suspended-defer` | duration | `15m` | The delay answered to a delivery for a held client. 1 minute to 24 hours |
| `client-lifecycle.transition-attempts` | int | `5` | How often the reconcile starts a failed transition again before it waits for an operator. 1 to 100 |
| `client-lifecycle.purge-lead` | duration | `72h` | How long before the platform's date the purge starts. 1 hour to 30 days |
| `client-lifecycle.min-wait` | duration | `720h` | The shortest time between an announcement and a purge without an operator's confirmation. 0 to 90 days; `0` only when `APP_ENV` is `local` or `test` |
| `client-lifecycle.backup-retention` | duration | `720h` | The retention of the application's own database backups, used for the proof's date. 0 to 720 hours |
| `client-lifecycle.export-link-expiry` | duration | `5m` | How long a signed URL of an export file is valid. 1 second to 1 hour |

Code: the hooks; the object store exports are written to; the prefixes to purge and their stores;
the export permission; the routes' base path; the admin permissions; `AdoptExisting`; the static
clients.

Start-up problems, reported together: two hooks with one name at a hook point; a malformed name; no
export store while an `OnExport` hook is registered; a purge prefix that does not contain the
client segment or whose store cannot list; `backup-retention` above 30 days; static clients with
the FlowCatalyst module enabled; the module built without the long-run module; with the receiving
half, the FlowCatalyst module enabled without `flowcatalyst.subscription-target-base-url`.

Feature flags are not used anywhere in this: a client's state is not a capability toggle.

## 12. The split between modules, and the Go API

As for long runs, the core module does not import the FlowCatalyst module:

- **`go/clientlifecycle`** (core): the migration set, the settings, the registry and its use cases,
  the hook points, the gate, the two long-run kinds, the reconcile loop, the routes and the admin
  section. It asks the platform through an interface (`Source`) it declares.
- **`go/flowcatalyst`**: implements `Source` with the platform client, registers the handler on the
  named endpoint `client-lifecycle`, declares the subscription, and places the gate in the dispatch
  receiver.
- **`go/auth`** gains the seam the gate fills; it does not import the module.
- **`go/clientlifecycle/clientlifecycletest`**: section 15.

**As built** (2026-12-04; the sketch amended where the build decided, section 21). Signatures
only, in the shape of `go/longrun`:

```go
package clientlifecycle

func Migrations() fs.FS

func Declare(app *fw.App, web *httpfw.Declared, opts ...DeclareOption) *Declared
func BasePath(path string) DeclareOption             // default "/api"
func ExportPermission(p fw.Permission) DeclareOption // who may fetch an export; none: operators

func (d *Declared) Build(ctx context.Context, b *fw.Boot, db *database.DB, runner *usecase.Runner,
    runs *longrun.Runs, opts ...Option) (*Registry, error)
func ExportStore(stores *objectstore.Stores, name string) Option
func PurgePrefix(store string, prefix func(fw.ClientID) string) Option
func AdoptExisting() Option
func Static(clients ...fw.ClientID) Option // only with the FlowCatalyst module disabled

// Hooks, registered before the application starts.
func OnOnboard[C any](r *Registry, name string, step StepFunc[C]) error
func OnSuspend[C any](r *Registry, name string, step StepFunc[C]) error
func OnResume[C any](r *Registry, name string, step StepFunc[C]) error
func OnExport[C any](r *Registry, name string, step ExportFunc[C]) error
func BeforeErase[C any](r *Registry, name string, step StepFunc[C]) error
func OnPurge[C any](r *Registry, name string, step PurgeFunc[C]) error

type StepFunc[C any] func(ctx context.Context, cx fw.Context, s *Step[C]) (Outcome[C], error)

type Step[C any] struct {
    Client     Client       // the registry row
    Tx         *database.Tx // the step's work commits with the checkpoint
    Checkpoint C
    First      bool
    Run        string // key anything outside the transaction on Run and Number
    Number     int
}
func (s *Step[C]) Continue(next C) Outcome[C]
func (s *Step[C]) Done(count int64) Outcome[C]
func (s *Step[C]) Fail(code usecase.ErrorCode, message string) Outcome[C]
// A purge outcome also has Kept(count, basis, until) and Remaining(count); an export step
// (ExportStep[C]) has Write(ctx, name, contentType string, content io.Reader) error.

// Reading.
type Client struct { /* the row of section 4.1 */ }
func (r *Registry) State(ctx context.Context, client fw.ClientID) (Client, bool, error)
func (r *Registry) Active(ctx context.Context) ([]fw.ClientID, error)
func (r *Registry) OnlyActive(ctx context.Context, clients []fw.ClientID) ([]fw.ClientID, error)
func Each[R any](ctx context.Context, r *Registry, log *slog.Logger, base fw.Context,
    task func(ctx context.Context, cx fw.Context) (R, error)) ([]fw.ClientResult[R], error)

// The gate, the routes, the admin section.
func (r *Registry) Check(ctx context.Context, cx fw.Context, openToHeld bool) error
func (r *Registry) Admit(ctx context.Context, cx fw.Context) (Admission, error) // dispatch
// httpfw.OpenToHeldClients() marks a route; auth.Module.GateClients(registry.Check) places the gate
func (r *Registry) Routes() *httpfw.Routes
func WithAdmin(adm *admin.Declared) DeclareOption // the section, operators only

// What the module asks of the platform; go/flowcatalyst implements it.
type Source interface {
    List(ctx context.Context) ([]PlatformState, error)
    One(ctx context.Context, platformID string) (PlatformState, bool, error)
    Claim(ctx context.Context, offboardingID string) (ClaimAnswer, error)
    Report(ctx context.Context, offboardingID string, proof Proof) (time.Time, error) // reportedAt
}
func (r *Registry) ConnectPlatform(source Source, application, target string) error
```

and in the FlowCatalyst module `flowcatalyst.ServeClientLifecycle(platform, registry) error`, called
in the build function after both are built, beside `ServeLongRuns`.

## 13. Tracing, logs, metrics and the admin section

- **No span of the module's own.** A delivery's span is the receiver's, a step's is the long run's,
  a use case's is its own, the reconcile's is the loop's. The module adds `fw.client.state` and
  `fw.client.transition` to the span it runs in.
- **Logs**, always with the context: one `INFO` line per transition (`client state changed`, with
  `from`, `to` and the cause: `announcement`, `reconcile` or `operator`); `WARN` for a refused
  answer of the platform and a failed transition, with the code; `ERROR` for `IDENTIFIER_REUSED`,
  `GONE_WITHOUT_OFFBOARDING` and an overdue purge. Never a name, a reason, a count of a client's
  rows, a file name of an export or a signed URL.
- **Metrics**, none with a client as a label:
  `fw_client_lifecycle_clients{state}` (a gauge);
  `fw_client_lifecycle_transitions_total{to,outcome}`;
  `fw_client_lifecycle_refused_total{edge,code}` (`http`, `dispatch`);
  `fw_client_lifecycle_reconcile_total{outcome}` and
  `fw_client_lifecycle_reconcile_differences_total`;
  `fw_client_lifecycle_stuck{state}` (clients whose transition waits for an operator);
  `fw_client_lifecycle_purge_overdue` (clients whose `purge_at` has passed and that are not
  `PURGED`); `fw_client_lifecycle_platform_age` (seconds since the last successful listing; the
metrics module refuses a gauge name ending in `_seconds`, so the unit is in the help text).
- **Health:** two checks. `client-lifecycle`, critical: down only while the registry has never
  been filled. `client-lifecycle-freshness`, informational: degraded when the last listing is
  older than three intervals or a purge is overdue. A check is critical or not for its life, so
  one check could not be both.
- **The admin section** `clients` (`clientlifecycle.WithAdmin`), operations under
  `/api/admin/clients` with no page of its own yet, **operators only** (it shows every client; admin contract
  section 3a), with the permissions `{application}:admin:clients:view` and `…:manage`:
  - the list: code, platform id, state, since when, what the platform last said and when, the
    offboarding date and `purge_at`, the hook under way with the run's progress, the last failure
    code;
  - one client: the instants of the row, the hooks of the last transition with their outcome, the
    export and its files, the proofs of earlier purges;
  - actions (`manage`): start a failed transition again; run the reconcile now; start an export;
    confirm a date that is too near; start a purge without an export. The last two ask for the
    client's code to be typed (`{"confirm": "<code>"}`), and every action is a use case with its
    audit row.
  - an action that the client's state does not allow is a broken business rule, so `409`
    (`NOTHING_TO_RESTART`, `NOTHING_TO_CONFIRM`, `NOTHING_TO_FORCE`, `CLIENT_NOT_EXPORTABLE`); a code
    typed wrongly is `422 CONFIRMATION_MISMATCH`.
  - It does not suspend, resume or offboard a client: that is done on the platform, in one place.

## 14. Threats and failures

Assets: a client's data, and the certainty that it is gone when the record says so.

| Threat | Mitigation |
|---|---|
| A forged announcement tries to suspend or purge a client | The endpoint accepts only deliveries the platform signed. A payload is never applied: the module reads the platform's own state over TLS with its service account, and a purge also needs the platform to accept the claim |
| A true announcement is replayed (the signature allows five minutes) or arrives twice or out of order | The same read gives the same answer; an answer whose revision is not higher is `NoChange` |
| A client's own user tries to start a purge | No route starts one. The export routes start an export only |
| An operator of the application purges a client the platform did not offboard | Every purge begins with the claim, which the platform refuses without an announced offboarding |
| One stolen or mistaken operator account on the platform announces a date an hour away | The platform refuses a date nearer than its minimum notice (section 18, item 3); the application's own floor (`min-wait`) holds the purge for an operator's confirmation |
| A stolen service-account credential announces an offboarding | Announcing is an operator's act on the platform; the service-account role cannot do it (section 18, item 3) |
| A client is deleted or disabled on the platform by mistake | That is a hold, never a purge (section 5) |
| A purge deletes another client's rows | A hook's `Context` is the client's and comes from the signed delivery of the run; nothing in a checkpoint names a client; a purge prefix ends with `/` after the client segment |
| A new client is given the code of one that left | The registry keeps the platform id; a known code with another id is refused unless the row is `PURGED` |
| The export leaks | It is fetched through a route that checks the permission and the client, by a signed URL of minutes that is never logged; its objects are deleted by the purge and by a cancel |
| Customer data in an event, a log line, a span or an error | The module writes codes, ids, states, instants and counts only. It never stores the platform's reason or a client's name. A hook's failure code is recorded, its message is not |
| A hook reports "done" and deleted nothing | The proof records counts per hook; a hook may report what is left, and a remainder fails the run |

Failures:

| Failure | What happens |
|---|---|
| The platform cannot be reached at start-up | With rows: the service starts with them. With none: not ready until a listing succeeds |
| An announcement is lost | The reconcile finds the difference within its interval |
| The platform cannot be reached when an announcement or the timer is handled | `Defer`; nothing changes on a guess |
| A replica dies in a step | The step's transaction rolls back; the next delivery continues from the checkpoint |
| A hook keeps failing | The client stays in its state; the failure is on the row and in the metrics; the reconcile tries again a bounded number of times; then an operator |
| The key store cannot be reached during the purge | The step is retried; the client stays `PURGING`; an overdue purge is counted and logged at `ERROR` |
| The object store cannot be reached | The export fails and is started again; a purge step is retried |
| The timer is lost, or the date is further ahead than the platform keeps a job | The reconcile starts the purge within its interval of `purge_at` |
| The report to the platform fails | It is repeated; the proof is already written here |
| Two replicas handle the same client | The registry row's version and the run's lock decide; the loser finds nothing to do |

Out of scope: a compromised platform (it is the authority on clients), a compromised application
process, and a purge hook written wrongly in a way its counts do not show.

## 15. Testing

`clientlifecycletest` gives an application's tests a platform to drive in process (as built):

- `clientlifecycletest.New(registry, runs, db, clock, application)` connects a `Source` whose
  state the test sets: `Serve(client)`, `Suspend`, `Deactivate`, `Disable`, `Delete`, `Restore`,
  `Offboard(client, date)` (answers the offboarding's id), `CancelOffboarding`; each queues the
  announcement, which `Announce(ctx)` delivers. `DropAnnouncements()` loses them (to prove the
  reconcile, `registry.Reconcile(ctx)`), and `Unreachable(true)` makes every call fail;
- `Run(ctx)` delivers the module's jobs and its long runs' jobs from the outbox rows until none is
  due, as `longruntest` does. The test moves its own clock (`fwtest.Clock`) and calls `Run` again
  to deliver the timers that came due;
- `Claims()` and `Reports()`; the registry's own `State`, `Proofs` and `LatestExport` to assert on.

A test takes a client from arrival to `PURGED` in one function: the hooks ran, a request while
suspended got `403` `CLIENT_SUSPENDED`, the export's files exist, the purge left no rows and no
objects, the proof says so. It is test support and not a way to run a lifecycle in production.

The transition table of section 5 is fixed by vectors in `conformance/client-lifecycle/` (a state,
the platform's answer, the next state and what is started), so that Go and Java agree. The fake
platform of `go/flowcatalyst` gains the calls of section 18 (`fakeplatform.Platform.ClientLifecycle`,
`fakeplatform.AnnouncementJob`).

## 16. Java

The same contract, built 2026-12-04 on the durable timers, long-running operations and
object-store capabilities Java now has. The API, the differences from Go and the decisions the Java
build took are section 22. The transition and gate vectors of `conformance/client-lifecycle/` and
the migration (byte for byte Go's) hold the two languages together.

## 17. Not in scope

- Creating, suspending or offboarding a client from an application: that is done on the platform.
- A client's plan, price, seats or trial: an entitlement here is yes or no. Usage and quotas are
  [metering](metering.md).
- Offboarding without the platform (a static client).
- Moving a client between applications, regions or databases; a database or schema per client.
- Restoring a purged client. A client that returns is a new client.
- Pausing a long run for the length of a suspension.
- Encrypting the export, and a standard format for it.
- Purging the platform's own records of a client.
- Erasing one person's data inside a client (a data subject's request): that is the application's
  use case, with the tools of the data protection contract.

## 18. What the platform must provide

The first two block any build; the next three block offboarding.

1. **A read of the clients an application serves, with their state, for its service account.** For
   every client that has an entitlement row for the application: the client's id and identifier,
   its status, whether the application is enabled for it, the open offboarding if any (id,
   announced at, date), and a revision that rises with every change to any of these. As a list and
   for one client by id. Today's listing has neither the identifier nor the status (section 3.1).
   *The platform's, because* these are the facts every application must agree on. The Go SDK needs
   the two calls.
2. **An announcement delivered only to the application concerned**, whenever that answer changes
   for a client: a client's status, the entitlement, an offboarding announced or cancelled. Its
   data names the client's id and nothing else. Today's client events reach every subscriber, with
   names, reasons and note texts (section 3.1), and are not grouped so that a suspension and a
   disabling keep their order. *The platform's, because* only it knows which applications a change
   concerns. Without this the registry works from the reconcile alone, an interval late.
3. **Offboarding as an act of an operator**: for one client and one application, or for a client
   and every application enabled for it; with a date; refused when the date is nearer than a
   minimum notice the platform sets; cancellable until an application has claimed it; never open
   to a service account. *The platform's, because* the date is a central decision that every
   application must honour (data protection, ruling 2).
4. **The claim and the report.** A call by which an application says "I am about to purge under
   this offboarding", answered yes (and the offboarding can no longer be cancelled) or no (it was
   cancelled, or is unknown); and a call by which it reports the purge complete, with its instants.
   The operator sees, in one place, which applications are done. *The platform's, because* the
   order of a cancel and a purge must be decided in one place.
5. **The entitlement lasts until the report.** While an offboarding is open the application stays
   enabled for the client, so that its service account still reaches the client's secret and can
   destroy the key. After the report the platform removes the entitlement and what it holds for
   that application and client: per-client config values, secrets and flag overrides. A client is
   deleted on the platform only when every application has reported, or an operator overrides.
6. **Backups of at most 30 days** for the tables that hold secret values (data protection, section
   15, item 3), and a stated retention for a client's events, dispatch jobs and audit rows.

Wanted, and not blocking:

7. Tokens are not issued for a principal whose client is suspended. The framework's gate covers the
   gap either way.
8. The platform holds the dispatch jobs of a suspended client itself, in place of the application
   answering `Defer` to each.
9. The development binary answers the calls above, so that a local service has a lifecycle.

Also reported, as a finding: an application can today subscribe to `platform:admin:client:*` and
receive the names, suspension reasons and note texts of clients it does not serve (section 3.1).

## 18a. The platform's wire (as read 2026-12-04)

The platform built section 18 (flowcatalyst-go, `internal/platform/clientlifecycle/api`). The Go
SDK does not have the calls yet, so `go/flowcatalyst` makes them over HTTP with the service
account's token, like the other calls the SDK lacks.

| Call | Answer |
|---|---|
| `GET /api/applications/{application}/client-states` | `{"items":[ClientState]}`: every client with an entitlement row for the application |
| `GET /api/applications/{application}/client-states/{clientId}` | one `ClientState`; `404` `CLIENT_STATE_NOT_FOUND` when the platform no longer knows the client or its entitlement, which the module reads as gone |
| `POST /api/applications/{application}/client-offboardings/{id}/claim` | `{"result":"ACCEPTED","claimedAt"}`, `{"result":"CANCELLED"}` or `{"result":"UNKNOWN"}` |
| `POST /api/applications/{application}/client-offboardings/{id}/report` | body `{purgeStartedAt, keyDestroyedAt?, purgedAt, noCopyAfter}`; answers `{"reportedAt"}`; `409` `OFFBOARDING_NOT_CLAIMED` before a claim |

`ClientState` is `{clientId, identifier, status (ACTIVE, SUSPENDED or INACTIVE), enabled,
entitledAt, offboarding?{id, announcedAt, offboardDate, claimedAt?}, revision}`. A status the
module does not know is refused, not guessed at.

The announcement is the event `platform:lifecycle:client:changed`, data `{"clientId"}`, message
group `platform:client-lifecycle:{clientId}`, delivered only to the applications the change
concerns. `flowcatalyst.ServeClientLifecycle` subscribes the named endpoint `client-lifecycle` to it
(`LifecycleSubscription`), and to the module's own jobs (`{application}:client-lifecycle:*`).

## 19. Owner rulings (2026-12-03)

Every decision below is ruled as recommended, except decision 15, where the owner chose a floor of
**30 days**. The owner answered these as questions, each with its alternatives: 4 (no subscription
to today's client events; the hourly reconcile until a scoped announcement exists), 6 (only an
announced offboarding purges), 11 (deliveries for a held client are deferred), 12 (a suspended
client's long run stops and its time limit keeps running), 13 (closed from the announcement), 14
(the purge starts 72 hours before the date), 15 (the floor), 16 (a missing export stops the
automatic purge), 17 (the key is destroyed as the first step of the purge, not straight after the
export), 18 (the proof is kept for ever), 19 (a returning client is a new client) and 23 (a purge
hook may keep rows for a stated legal basis). The others were accepted together as written. The
alternatives stay in the text as the record of what was weighed.

Carried, not for decision: the platform announces offboarding with a date (data protection, ruling
2), and 30 days is the backup figure (ruling 5).

1. **The names** of section 2: `clientlifecycle`, `client-lifecycle.*`, `fw_clients`,
   `fw_client_purges`. *Alternative:* a package `clients`. Recommended: as written.
2. **The registry is a table in the application's database**, keyed by the client's code, holding
   what the platform last said beside the application's own state. *Alternative:* no table, and
   the platform asked on every request (a call per request, and no place for the application's own
   progress). Recommended: the table.
3. **An announcement is a hint and the platform's read is the truth.** *Alternative:* apply event
   payloads in order (needs ordering across two message groups, and trusts a payload).
   Recommended: the read.
4. **Do not subscribe to today's `platform:admin:client:*` events** in the meantime; wait for the
   scoped announcement and work from the reconcile until then. *Alternative:* subscribe to them as
   hints now, and receive other clients' names and reasons. Recommended: do not.
5. **The reconcile is a background loop, hourly, behind the lock gate, and it also repairs a lost
   timer and a failed transition.** *Alternatives:* at start-up only; a scheduled job fired by the
   platform; no reconcile and trust in at-least-once delivery. Recommended: the loop.
6. **Six states; the platform decides serve, hold and offboard.** A suspended client, a deactivated
   client and a disabled entitlement are all `SUSPENDED`. **A deletion or a disabling never
   purges.** *Alternative:* purge when the platform deletes a client (no date, no export, no way
   back from a mistake). Recommended: as written.
7. **The hooks of one transition run in one long run, in registration order, the purge in
   reverse.** *Alternative:* one run per hook, which needs something to start the next when one
   ends. Recommended: one run.
8. **The module's transitions are use cases that emit events** `{application}:lifecycle:client:*`.
   *Alternative:* plain writes and no events (no audit row, nothing for a subscriber).
   Recommended: use cases.
9. **A request during onboarding is `503` `CLIENT_NOT_READY`; a request for a client with no row is
   `403` `CLIENT_NOT_SERVED` and makes the module ask the platform**, at most once a minute per
   client. `AdoptExisting` for the first deploy. Recommended: as written.
10. **A suspended client's request is `403` `CLIENT_SUSPENDED`; a platform operator and routes
    marked open are let through; use cases are not gated, only the edges.** *Alternatives:* `423`;
    a check in the use-case runner as well. Recommended: as written.
11. **A delivery for a held client is deferred**, 15 minutes at a time, and run when the client
    returns. *Alternatives:* acknowledge and drop it (the client's state drifts from the systems
    that sent it); reject it. Recommended: defer, and ask the platform to hold them (section 18,
    item 8).
12. **A long run of a suspended client is not continued and its time limit keeps running.**
    *Alternative:* a pause in the long-run module. Recommended: as written, for this version.
13. **Offboarding closes the client to ordinary requests from the announcement.** *Alternatives:*
    usable until `purge_at`; read-only. Recommended: closed; an operator who wants the client to
    work until its contract ends announces on that day.
14. **The purge starts `purge-lead` (72 hours) before the date**, so that it is complete by it.
    *Alternative:* start at the date. Recommended: the lead.
15. **The application keeps a floor of its own**: no purge within 30 days of the announcement
    without an operator of the application confirming. *Alternatives:* 7 days (what was proposed);
    trust the platform's date alone. **Ruled: 30 days**, because the act cannot be undone; a client
    that asks to leave sooner needs an operator of the application to confirm.
16. **A missing export stops the automatic purge**; an operator can go on without it, on record.
    *Alternative:* the date wins and the purge runs regardless. Recommended: stop, and alert.
17. **The order of the purge**: claim, `PURGING`, `BeforeErase` hooks, the key, the application's
    hooks in reverse, the framework's rows, the object prefixes, the proof, the report. **The key
    goes first**, at the purge and not straight after the export. This changes one sentence of the
    data protection contract, section 8 ("export, then destroy the key, then purge after the stated
    wait"): the wait comes before the key, so that a cancel loses nothing. *Alternatives:* the key
    last; the key straight after the export, with no cancel after that. Recommended: as written.
18. **The proof is a row in `fw_client_purges`, kept for ever and not partitioned.** The capability
    guidance says every append-only table is partitioned; this one is bounded by the number of
    clients that left and must outlive any retention. *Alternative:* partitioned by year with
    "keep for ever". Recommended: not partitioned, as a stated exception.
19. **A purged client that the platform entitles again is onboarded as a new client**; the earlier
    proof stays. *Alternative:* refused until an operator reopens it. Recommended: as written.
20. **The export is fetched through a route of the application that redirects to a signed URL**,
    under a permission named in code, and its objects are deleted by the purge and by a cancel.
    Recommended: as written.
21. **Without the platform the clients are named in code** and only onboarding happens, in
    process. *Alternative:* no module at all when the FlowCatalyst module is disabled.
    Recommended: the static list.
22. **`fw.EachClient` keeps its signature**; the registry supplies the list, and narrows a list the
    application found. *Alternative:* a new signature that takes the registry. Recommended: keep
    it; the core module cannot import this one.
23. **A purge hook may keep rows for a stated legal basis**, and the proof says how many and until
    when. Recommended: as written.
24. **`backup-retention` is a figure the application declares** and the framework uses only to
    compute the proof's date. Recommended: as written, capped at 30 days.

## 20. Open questions

1. **The audit trail.** The application's audit rows are on the platform. May they, or must they,
   outlive the client, and for how long? If they stay, they must hold nothing of the client's
   beyond ids, which is stricter than what the data protection contract asks today (no protected
   plaintext).
2. **The platform's copies.** The platform keeps events and dispatch jobs for 90 days by default,
   payloads included. Is that within what an offboarding promises, or does the platform purge a
   client's rows when the last application reports?
3. **How far ahead may a durable timer be set?** A job scheduled beyond the platform's retention of
   dispatch jobs may not survive. The reconcile covers it; the platform's rule should be read and
   written here.
4. **A delivery deferred for weeks.** What does the platform do with a job that is deferred again
   and again past its subscription's maximum age?
5. **Does the platform refuse a token for a user of a suspended client?** No check was found.
6. **Is an offboarding always of the whole client**, or also of one application for a client that
   stays with the others? Section 18 asks for both.
7. **The minimum notice** the platform enforces. (The application's own floor is ruled: 30 days,
   decision 15.)
8. **May a client's code be reused** after the client is deleted? The schema allows it. If the
   platform forbade it, `IDENTIFIER_REUSED` could never be a mistake.
9. **An event when a long run ends** (long-running operations, open question 3). With it the module
   would learn of a failed transition at once and not at the next reconcile.
10. **A client segment in the long-run result key.** *Answered 2026-12-04 (owner ruling): yes.* The
    key is `long-runs/{client}/{run}/{file}`, and the purge deletes by its prefix (section 21, item 12).
11. **One client's rows in framework tables kept by retention** (the outbox, the idempotency keys,
    the delivery records): deleted by the purge, or left to their retention as section 9.6 says?
12. **Offboarding for an application without the platform.**
13. **The order of the Java build**: registry and gate first, offboarding when Java has timers,
    long runs and the object-store capabilities?

## 21. Decisions taken in the build (Go, 2026-12-04)

Where the text left a choice open, the build decided as below; the sections above are amended to
match. Each is for the owner to confirm or overturn.

**Owner ruling (2026-12-04).** Confirmed as built, with one exception: long-run result objects of a
purged client must be deleted (item 12 and open question 10). The long-run result key gains a client
segment, in Go and Java, so that the purge removes them. *Built 2026-12-04*: item 12 as amended.
Confirmed in particular: idempotency keys are deleted at the purge; no export hooks means no export is
required; a held delivery expires at the platform's default maximum age; the admin section has operations
only; a purge run fails when the remainder exceeds what is kept with a stated basis.

1. **Construction.** `Build` takes the `*usecase.Runner` (the transitions are use cases). The
   platform is connected after `Build` with `Registry.ConnectPlatform(source, application,
   target)`, which `flowcatalyst.ServeClientLifecycle` calls, because the core module cannot import
   the FlowCatalyst module and the platform is built after it. `Source.Report` answers the
   platform's `reportedAt`, which is stored on the proof.
2. **Extra columns** on `fw_clients`: `date_confirmed_by`, `purge_forced_by` (the operator's
   principal, copied into the proof's `forced_by`), `latest_export_run_id`, `run_transition` and
   `pending_transition` (section 4.1).
3. **Extra events** (section 10): `transition-started`, `export-started`, `purge-date-confirmed` and
   `purge-forced`, so that every operator's act has its audit row and event.
4. **One transition at a time, and a pending one.** The registry row's `run_id` keeps one
   transition per client. A change that arrives while a run is under way (a suspension during
   onboarding) is written to `pending_transition` and started by the last step of the run; when the
   run fails and is started again, it goes on waiting. A later suspension or return replaces one
   that waits, also when it has no hooks of its own. Starting a failed transition again whose hooks
   the program no longer has ends it: a client that arrives has arrived (all 2026-12-25). The
   kind `client-lifecycle` therefore allows two active runs per client (the ending one and the
   next); `client-export` allows three.
5. **Bookkeeping is not a use case.** Writing a run's id, a recorded failure or a confirmed
   `platform_checked_at` changes columns only and emits nothing; every change of state is a use
   case with its event and audit row.
6. **`purge_at`** is the later of `offboard_date - purge-lead` and `offboarding_announced_at +
   min-wait`. When that is later than `offboard_date - purge-lead` the row gets `DATE_TOO_NEAR` and
   the purge waits for an operator's `ConfirmPurgeDate`, which sets `purge_at` to the earlier
   instant (never before now) and a second timer.
7. **No export hooks, no export.** An application that registers no `OnExport` hook has nothing to
   hand over: the export counts as done at the announcement (`exported_at` is the announcement's
   instant, `export_run_id` stays null) and the purge does not wait for one.
8. **The gate's seams.** HTTP: `Registry.Check(ctx, cx, openToHeld bool) error`, placed by
   `auth.Module.GateClients(registry.Check)` and called after the `Context` is resolved (never
   for the platform client); a route is marked with `httpfw.OpenToHeldClients()` and the mark is
   read by `httpfw.RouteOpenToHeldClients(r)`. The export routes carry the mark. Dispatch:
   `Registry.Admit(ctx, cx) (Admission, error)`, a sealed type (`Admit`, `Hold{Delay}`, `Drop`,
   `Refuse{Reason}`), placed in the receiver by `ServeClientLifecycle`. The module's own endpoint
   and its long runs on the `long-runs` endpoint are exempt. A delivery for a `PURGED` client is
   acknowledged and dropped; one for a client with no row is refused (`422`) after the platform is
   asked, so the platform retries it.
9. **Health is two checks** (section 13).
10. **The export files route** is `GET {base}/client-export/files/{hook}/{name}`: a file's key is
    `clients/{client}/exports/{run}/{hook}/{name}`, so two hooks may write the same name.
    `ExportStep.Write` takes an `io.Reader` and keeps the SHA-256 for the manifest. A store that
    cannot sign answers the bytes in place of the redirect.
11. **Static clients** are onboarded in process at start-up, each hook step in a transaction of
    its own, before the application serves.
12. **The framework's rows** (section 9.4, step 6) are deleted by the module itself, not by a hook
    per framework module, because those modules cannot import this one. **Long-run result objects
    (amended 2026-12-04 by the owner's ruling).** The key the long-run module proposes is
    `long-runs/{client}/{run}/{file}` (`longrun.ObjectKey(client, run, file)`, Java
    `ResultObject.key(client, run, file)`; the prefix `longrun.ObjectPrefix(client)`, Java
    `ResultObject.prefix(client)`, ends with `/`). The client segment comes second, after
    `long-runs/`, so that a lifecycle rule of the store on the prefix `long-runs/` (long-running
    operations, section 22, question 2) still reaches every result. The purge deletes a client's
    result objects in two units before the framework's rows: through the records of
    `fw_long_runs` that still exist, by the stored key, whatever it is (an object written under
    `long-runs/{run}/{file}` by `go/v0.5.0`, or under a key of the application's own; the record
    goes with it), counted as `fw_long_runs:objects`; then, in each store of the long-run module
    (`longrun.WithObjectStores`; the module's own stores when the long-run module has none), every
    key under `long-runs/{client}/`, a page of the listing per step, counted as
    `long-runs:{store}`, which finds what a dropped partition left. A store that cannot list is
    skipped by the second unit. The module does not refuse a result key without the client
    segment (the key stays a proposal, as the long-run contract says); such an object is deleted
    only while its record exists, so an application that chooses its own key puts it under one of
    its purge prefixes.
13. **The admin section** is operations under `/api/admin/clients` (list, one client, retry,
    confirm the date, reconcile, start and read an export, its files, purge without an export),
    operators only, with no page yet. The two irreversible acts (confirm the date, purge without
    an export) take the client's code typed in the body, `{"confirm": "<code>"}`, in every
    language since 2026-12-25; before that, confirming the date took no body.
14. **The metric** `fw_client_lifecycle_platform_age` (section 13).
15. **The subscription's maximum age** is the platform's default; a delivery deferred for longer
    expires (section 20, question 4). It is not a setting.
16. **The unknown-client recheck** reads the platform's listing, because the platform reads one
    client by its platform id only and the gate knows the code.
17. **A first insert that races another** (an announcement and the fill at once) meets the
    primary key and is applied again once, as an update.

## 22. The Java build (2026-12-04)

**As built.** The module `framework-client-lifecycle`, package
`io.flowcatalyst.framework.clientlifecycle`; the receiving half in `framework-flowcatalyst`. The
migration `db/migration/client-lifecycle` is Go's byte for byte (a test compares them). Signatures
only:

```java
// The module: settings, migrations, the registry, routes, admin section, loops.
ClientLifecycleModule.builder()
    .basePath(String)                    // default "/api"
    .exportPermission(String)            // who may start and fetch their client's export
    .admin(ApplicationCode)              // the operators-only section "clients"
    .exportStore(String)                 // needs ObjectStoresModule
    .objectStores()                      // the stores without an export store (purge prefixes)
    .purgePrefix(String store, Function<ClientId, String> prefix)
    .adoptExisting()
    .staticClients(ClientId...)          // without the platform only
    .protector()                         // destroys the data key (ProtectModule)
    .locks()                             // the reconcile behind a service lock (LocksModule)
    .build();

// Hooks, registered in a module's boot (before the application starts).
<C> void onOnboard(String name, Class<C> checkpoint, Hook<C> hook)   // also onSuspend, onResume,
<C> void onExport(String name, Class<C> checkpoint, ExportHook<C> hook) // beforeErase, onPurge
interface Hook<C> { HookOutcome<C> run(Context cx, HookStep<C> step) throws Exception; }
interface ExportHook<C> { HookOutcome<C> run(Context cx, HookStep<C> step, ExportFiles files) throws Exception; }
record HookStep<C>(Client client, Tx tx, @Nullable C checkpoint, boolean first, String run, int number)
    // checkpointOr(C), continueWith(C), done(long) -> HookOutcome.Done<C>, fail(code, message)
sealed interface HookOutcome<C>  // Continue, Done (kept(count, basis, until), remaining(count)), Fail
ExportFiles.write(String name, @Nullable String contentType, InputStream content) throws IOException

// Reading and the gate.
Optional<Client> state(ClientId) throws SQLException
List<ClientId> active() throws SQLException
List<ClientId> onlyActive(Collection<ClientId>) throws SQLException
<R> Map<ClientId, PerClient.Outcome<R>> each(Context base, PerClient.Task<R> task) throws SQLException
void check(Context cx, boolean openToHeld) throws SQLException // throws ClientRefusal (an HttpException)
Admission admit(Context cx) throws SQLException  // sealed: Admit, Hold(delay), Drop, Refuse(reason)
List<PurgeRecord> proofs(ClientId) throws SQLException
Optional<ExportView> latestExport(Context cx) throws SQLException

// Operators' acts and the caller's export: use cases.
UseCaseResult<ClientEvent> retryTransition(Context, ClientId)
UseCaseResult<ClientEvent> confirmPurgeDate(Context, ClientId)
UseCaseResult<ClientEvent> purgeWithoutExport(Context, ClientId) throws Exception
UseCaseResult<ClientEvent> startExport(Context)
Reconciled reconcile() throws Exception

// The platform's half.
interface PlatformSource { list(); one(platformId); claim(offboardingId); report(offboardingId, proof); }
void connectPlatform(PlatformSource source, String application, URI target)
Disposition announced(Context, String platformId) throws Exception
Disposition deliver(Context, LifecycleJob) throws Exception
```

The gate is placed by the application: `app.get(AuthContextResolver.class).gateClients(registry::check)`
(framework-auth's `ClientGate`, called after the `Context` is resolved, never for the platform
client); a route open to held clients is bound with `RouteOptions.openToHeldClients()`, and
`Request.openToHeldClients()` reads the mark. In `framework-flowcatalyst`,
`new ClientLifecycleReceiverModule()` is Go's `ServeClientLifecycle`: the platform's client
states over HTTP, the named endpoint `client-lifecycle` (the announcement and the module's jobs),
the subscription, the fourteen event types and the gate of every dispatch receiver. The test kit is
`ClientLifecycleTestPlatform.of(registry, runs, dataSource, clock, application)` (in the main
jar, beside `LongRunTestPlatform`), and the fake platform's half is `FakeClientLifecycle.on(platform,
application, now)` with `FakeClientLifecycle.announcementJob(jobId, clientId)` in the test-jar of
`framework-flowcatalyst`.

**Where Java differs from Go**, by the language or the house style; the behaviour, the rows, the
events, the codes, the settings and the metrics are the same:

1. **A hook names its checkpoint's class** (`Class<C>`): the checkpoint is read back from JSON and
   Java keeps no generic type at run time; no reflection is used to find it.
2. **A hook registered wrongly throws** (`IllegalArgumentException` for a malformed or repeated
   name, `IllegalStateException` after the application started or for an export hook without an
   export store) where Go returns an error from the registration.
3. **The module is configured on its builder**, and takes the long-run, object-store,
   data-protection and lock modules from the application (`objectStores()`, `protector()`,
   `locks()`), where Go passes them to `Build` as options.
4. **The gate's refusal is an exception.** `check` throws `ClientRefusal`, an `HttpException`
   with the status, the code and `Retry-After` of section 8, where Go returns an error.
5. **`each`** answers `PerClient.each`'s map of outcomes by client; Go answers `[]fw.ClientResult`.
6. **Operators' acts are use cases that answer `UseCaseResult<ClientEvent>`.** A transition under
   way is `Failed` with `CONFLICT` and the code `CLIENT_TRANSITION_UNDER_WAY` (Go's `errBusy`).
7. **A long run's start carries the use case's event.** `Started.addTo(plan, event)` adds a step
   with an event, so the plan that saves the registry row and starts the run carries one event
   twice; the runner writes each event instance once (write path, section 6, amendment
   2026-12-04).
8. **The application code** is the application's name until the platform is connected, then the
   platform's; Go names it in `Declare`.
9. **The subscription** to the announcements is contributed to the definitions by the receiving
   module, its target under `flowcatalyst.receivers.path`, as Go's `ServeClientLifecycle` declares
   it.

**Decisions the Java build took** where the text left a choice open, for the owner to confirm or
overturn:

1. The dispatch receivers' gate is a package-private seam of `Receivers` (`DeliveryGate`), placed
   only by `ClientLifecycleReceiverModule`; an application does not place it itself. Its answer
   maps `Hold` to a deferral, `Drop` to an acknowledgement and `Refuse` to a rejection (`422`).
2. The HTTP gate is not placed by the module: the application calls `gateClients` on framework-auth's
   resolver, as Go's application calls `auth.Module.GateClients`, so that framework-auth does not
   depend on this module.
3. The test kit is in the main jar (`ClientLifecycleTestPlatform`), as `LongRunTestPlatform` is;
   it is connected from a test module's `boot`, so the module's loops find the platform connected
   when they first run.
4. A job of the module (`LifecycleJob`) is written without its empty fields (no `null` in the
   payload); Go writes the same JSON.
5. The admin section is registered with `.admin(ApplicationCode)`, where Go takes
   `WithAdmin(adm)`, because Java's admin sections are contributed from the application code.

