# Implementation plan (2026-10-08)

Companion to [`framework-plumbing.md`](framework-plumbing.md), which holds the rules and the
owner rulings. Java 25 first (ruled 2026-10-08). Each capability is specified in
[`contracts/`](contracts/) before it is built; the code is a port of that text.

## Milestones

| # | Scope | Depends on | Status |
|---|---|---|---|
| M1 | **Foundation and locks:** modules and the application lifecycle, named instances and the driver registry, `Context`, config (declarations, layered local sources, secrets), database connections and migrations, Redis connections, the lock capability with memory, database and Redis drivers and a shared contract test suite | — | Done (2026-10-08) |
| M2a | **Write path:** use cases (validate, authorize, execute, plan), the runner and unit of work, optimistic locking with a per-use-case conflict policy, client scoping, events and audit rows into the SDK-compatible outbox, TSIDs — see [`contracts/write-path.md`](contracts/write-path.md) | M1 | Done (2026-10-08) |
| M2b | **Checked SQL:** queries in `.sql` files, a generator that checks them against the migrated schema and produces typed Java functions and result records, committed output with a check mode — see [`contracts/checked-sql.md`](contracts/checked-sql.md) | M2a | Done (2026-10-08) |
| M3 | **HTTP:** the server on virtual threads, routing declared by modules, the one middleware pipeline shared with jobs, typed request validation, errors mapped to responses; the Datastar adapter | M2 | Done 2026-10-08 (contracts/http.md) |
| M4a | **FlowCatalyst module, client side:** the platform client as the application's service account (wrapping the Java SDK), definition sync at deploy time (event types, roles and permissions including the framework's own `admin:*`, subscriptions, connections, scheduled jobs), a health check on the outbox backlog (delivery is the platform's outbox processor, owner ruling 2026-10-09) | M3, Java SDK, platform batch-ingest permissions (done 2026-10-09) | Done 2026-10-09 (client, sync, Command, `outbox` backlog health check); the generated outbox docs page is not built |
| M4b | **Receivers:** HTTP endpoints for dispatch jobs and scheduled-job firings: signature checks, ack / defer / reject, a handler failure or timeout is a transient error (owner ruling 2026-10-09), locks | M4a | Built 2026-10-09 (contract 4a, follow-up rulings) |
| M4c | **Sessions and login** (owner rulings 2026-10-13: one language-neutral, JSON-first contract; the application is its own backend-for-frontend; no framework-rendered login pages, so no dependency on M-UI; behaviour in code, only connections and secrets in configuration). Contract `contracts/sessions-and-login.md`: `/auth/login`, `/auth/callback`, `/auth/session`, `/auth/logout`; the OIDC relying party (PKCE S256, `state`, `nonce`, discovery, JWKS, RS256-only id_token checks); platform bearer tokens; `__Host-fw_session` with `database` (default), `redis`, `cookie` stores; the platform's F16 CSRF rules and login-state binding; the real `ContextResolver` with client selection and permission mapping in code; `Context.permissions`. Guide deliverable: the sessions-and-login page and the migration page from the first application's `flowcatalyst-token` library | M3, M4a | **Built** 2026-10-13 (`framework-auth`, `framework-auth-database`, `framework-auth-redis`; nothing published). Rulings in the contract's section 12, **RULED by the owner 2026-10-14** (confirmed as written): no platform tokens in the session and no refresh; the JDK HTTP client, not `framework-httpclient`; `/auth/session` answers 200; http only in local and test; CSRF on logout; no session permissions until roles are mapped; `Context` gains `permissions` |
| MS | **Static assets and the SPA fallback** (contract [`contracts/static-assets-and-spa.md`](contracts/static-assets-and-spa.md), written 2026-10-14, mirrors the platform's F16 handler): `framework-http` serves one built SPA from a classpath root or a directory as the router's fallback; API prefixes derived from the routes answer the JSON 404; missing assets 404; `405` for other methods; `index.html` `no-cache` + ETag, hashed assets `immutable`; nosniff, Referrer-Policy, X-Frame-Options and the baseline CSP; Maven copies `web/dist`, never runs Node. Guide deliverable: a page on serving an SPA | M3 | **Built** 2026-10-14 (`Spa`, `Csp`, `Routes.spa`, `SpaTesting` in `framework-http`; `nosniff` on every response; the `conformance/http/spa.json` vector; guide `guide/static-assets-and-spa.md`). Strict CSP stays opt-in until U0 |
| MO | **Typed operations and the OpenAPI document** (contract [`contracts/openapi.md`](contracts/openapi.md), written 2026-10-14, shared with Go): `Operation` values declared in `register` and bound in `boot`, `Outcome<R>` results, permissions on operations; an emitter from records, enums and sealed interfaces with constraints from the `Validator`; the error envelope and implied statuses; security schemes from the resolving module; deterministic OpenAPI 3.1; the declaration-phase `openapi` command (core amendment); `OpenApiTesting.assertCommitted`; `/auth/session` and `/auth/logout` as operations (sessions contract 4.5); the `conformance/openapi/` vectors; the hey-api client generation and drift checks. Guide deliverable: a page on typed operations and the generated client | M3, M4c | **Built** 2026-10-14 (commits d91242b, 7de03a0); the TypeScript generation and drift check move to MU U3 |
| MU | **The shared UI package** (owner ruling 2026-10-14: Nuxt UI v4 on plain Vue 3 and Vite, strict TypeScript, no Nuxt or Nitro, the primary UI of the Java and Go frameworks; design in [`go/ui.md`](go/ui.md), now shared): U0 (**built 2026-10-14**, [`ui/u0.md`](ui/u0.md)) the pnpm workspace rooted at `ui/` (`ui/packages/ui`, `ui/apps/gallery`, `ui/samples/openapi`), tsconfig and type-aware lint, Nuxt UI wired without Nuxt, the theme from `ui-kit/theme/tokens.css`, bundled icons, the gallery under the CSP with axe; U1 the components (**built 2026-10-14**, [`ui/u1.md`](ui/u1.md)); U2 the shell, list, drawer and form partials, the composables and `@flowcatalyst/api-runtime` (**built 2026-10-14**, [`ui/u2.md`](ui/u2.md)); U3 the Java `examples/orders-demo` SPA on its generated client, served by MS; U4 the session guard and the signed-out, not-permitted and error pages on the built M4c endpoints | U0 to U2: none (may start at once); U3: MS, MO; U4: U3 | **U0, U1, U2 built** (2026-10-14, commits 48a545b, bbed2bb, 9b712b7; [`ui/u1.md`](ui/u1.md), [`ui/u2.md`](ui/u2.md)); U3 and U4 next |
| MC | **Control plane migration guide:** a guide page taking the first application's Java control plane (`acme/mono-repo`, `apps/ingest-control-plane`) from its placeholder `GET /` page and plain routes to typed operations, a committed document, a `web/` SPA on `@flowcatalyst/ui` (ingestions list, record drawer, the form for the sealed `Source`/`Split`/`DispatchTarget` unions) served by MS, and the CI order (web build, then Maven). The application-side work is the application's | MO, MU (U3, U4) | **Written** 2026-10-16 ([guide](migrating-the-ingest-control-plane.md)); the control plane already holds most of it, the open items are listed there |
| M-UI | **`framework-ui`, optional (owner ruling 2026-10-14):** JTE templates (precompiled, no reflection) for the `ui-kit/` components and a view response helper that returns a full page or a Datastar element patch from one template, for applications that want server-rendered pages without a JavaScript build. No longer the framework's UI (the shared Nuxt UI package, MU, is); lower priority, not built now ("we can add JTE later if needed"). `ui-kit/` stays its specification and fixtures | M3 | **Built** 2026-10-16 (owner-approved; optional, secondary to the Nuxt UI package; guide `guide/ui-jte.md`) |
| M4d | **Admin skeleton** (guide deliverable: a page on the built-in admin area: what ships, permissions and roles, how to add and replace pages): server side, the `admin` module's typed operations under `/api/admin` (or the application's API prefix) with `admin:*` permissions and roles declared and synced, start-up fails if an admin operation has no required permission; client side, **shared `@flowcatalyst/ui` pages** (shell, navigation from the session's permissions, permission gating) that an application mounts in its SPA and can replace. Built once for Java and Go (owner ruling 2026-10-14) | M4c, MO, MU | Not started |
| M4e | **Admin pages, one slice each, as shared `@flowcatalyst/ui` pages over typed operations:** users and invitations, event types, config and secret status, then scoped events and dispatch jobs (needs a scoped read endpoint on the platform and read methods in the Java SDK) | M4d | **Built** 2026-10-16 (all four slices, after the platform's F20); since 2026-10-18 the data pages live in `@flowcatalyst/ui` (F18). See STATUS |
| M4f | **Trial business service** on these contracts, with a Nuxt UI front end on the shared package (was: Datastar) | M4e | **Built** 2026-10-17 as `examples/tickets-trial` + `ui/apps/tickets` (support tickets: two aggregates, nine operations, receivers, a definition sync, an SLA sweep; 35 Java tests and 23 browser tests); analysis, **friction log** (25 rows, one fixed: `ReceiverTesting`) and owner decisions in [`m4f-trial-service.md`](m4f-trial-service.md); guide [`guide/second-service-tickets.md`](https://docs.flowcatalyst.tech/framework/tutorials/support-tickets/). Not run against a real platform |
| MA | **Usability gaps raised by the first application (2026-10-09), in order:** (1) a `framework-bom` and published artifacts (GitHub Packages first; the application had to import `framework-parent` and copy its compiler setup); (2) test overrides: `AppBuilder.override(Class, instance)` allowed only in test mode so a service can be replaced without leaving the App; (3) background work and metrics: a managed `Background` primitive (named loop on a virtual thread, lifecycle-owned, optionally lock-gated, stops within the drain, health-visible) and a `Metrics` capability (counters, gauges, timers with a no-op and an in-memory driver, Prometheus text endpoint); (4) dispatch-job rows in the framework's outbox writer (the platform's outbox processor already delivers `DISPATCH_JOB` rows to `/api/dispatch-jobs/batch`); (5) a `SecretResolver` for per-client credentials an application references (SFTP and similar), with env, file and platform drivers; (6) an HTTP client library and framework adapter (blocking API on virtual threads over Vert.x, a client per consumed service, auth strategies with token caching and refresh, JSON mapping, timeouts, retries, Context propagation; wanted before M4c because login uses it); (7) informational health checks: a per-check flag so a check such as `flowcatalyst` or `outbox` is reported but does not make `/health/ready` answer 503 (today a platform outage that outlasts the cached token marks every replica not ready; raised by the first application's review, 2026-10-09); (8) split `UseCaseError` and `ErrorKind` out of `framework-usecase` (or move `HttpErrors.of(UseCaseError)` to the use case side) so `framework-http` depends on `framework-core` only and an HTTP-only application no longer gets `framework-database`, HikariCP and the PostgreSQL driver; (9) rate limiting for HTTP routes (a middleware, in-memory for one process and Redis-backed across replicas); (10) rate limits per request, changing at run time (each ingestion's limit from a control plane), and, by owner ruling 2026-10-13, limiters built in code rather than declared in configuration | M3 | Built 2026-10-10 (all nine; nothing published): (7) built 2026-10-10 (core contract section 1, criticality); (8) built 2026-10-10 as a core `ServiceError` interface (http contract section 1); (2) built 2026-10-10 (core contract section 1, test overrides; test mode = `APP_ENV=test`); (1) built 2026-10-10 (`contracts/build.md`; publishing ready, nothing published); (4) built 2026-10-10 (write-path contract section 7a); (3) built 2026-10-10 (`contracts/background-and-metrics.md`); (5) built 2026-10-10 for `file` and `env`, `platform` driver blocked on the platform (`contracts/secrets.md`); (6) built 2026-10-10 (`contracts/http-client.md`); (9) built 2026-10-10 (`contracts/rate-limiting.md`); (10) built 2026-10-13 (same contract, sections 1 and 3a; removes the `rate-limits` configuration, breaking) |
| CC | **Service and connection settings are configuration; things with many instances are code** (owner ruling 2026-10-14, clarified the same day: "don't use a config to define pollers or things that can have many instances"; generalises MA item 10): lock stores, secret stores, named HTTP clients with their policies, rate limiters and loops are named in code with the driver behind each; service settings (`app.*`, `http.*`, `flowcatalyst.*`) and connection instances (database, Redis, pools included) stay configuration; removed keys of what moved fail start-up naming their replacement; framework components are claimed so misspelt keys fail. **Breaking** for locks, secrets, HTTP clients and `driver` keys ([contract](contracts/config-and-code.md), [migration](https://docs.flowcatalyst.tech/framework/core/config/)) | MA | Built 2026-10-14 in Java (nothing published); the first reading over-reached (every behavioural key to code) and was reversed the same day (contract section 11); Go and Rust to follow; conformance vector for the key rules to add with the Go port |
| MA-11 / M-UI e2e kit (**built 2026-10-17**, approved the same day; raised 2026-10-17 by the first application's agent) | **A reusable end-to-end harness.** The orders pattern (a Java launcher with Testcontainers PostgreSQL and `TestOidcProvider`, a control server for `signInAs`, truncate and seed, a Chromium Playwright suite with the CSP monitor and strict axe) was copied to a second application (`ui/apps/tickets`, `examples/tickets-trial`) and worked first time with names and the port pair changed. Evidence for the open decision *who owns the e2e harness* ([migration guide, decision 7 and gap 1](migrating-the-ingest-control-plane.md)). Suggested shape: **TypeScript** `@flowcatalyst/ui/e2e` (the fixtures: CSP monitor test extension, `signInAs`/`freshData` over the control server, the axe helper; `defineE2eConfig({ port, control })`; `startBackend({ mainClass, module, ports })` replacing each app's `start-backend.ts`); **Java** `E2eLauncher` in the `framework-auth` test-jar (provider, `PostgresFixture`, the standard control endpoints `/control/sign-in-as`, `end-session`, `provider-down`, and `control(path, handler)` for the application's own truncate and seed); each application keeps its launcher's wiring (its `App`), its specs and its port pair. **Owner ruling 2026-10-17: build it, in this repository, unpublished for now** (the orders and tickets apps are its first two users and are migrated onto it; publishing is a later decision) | M4f, MU U3 | **Built** ([guide](https://docs.flowcatalyst.tech/framework/testing/e2e-kit/)) |
| M5 | **Cache and storage;** the platform config driver; metering and messaging | M2; platform config and metering features | **First slice built** 2026-10-18: per-client settings only (`framework-client-settings`); cache, storage, platform config driver and messaging not started; metering is item N4 (the framework's half built in Go 2026-12-04) |

**Rust implementation (design only, 2026-10-11):** [`rust/design.md`](rust/design.md) with
[`rust/capabilities.md`](rust/capabilities.md), [`rust/orders-showcase.md`](rust/orders-showcase.md)
and [`rust/milestones.md`](rust/milestones.md). A `rust/` workspace in this repository honouring the
same wire and storage contracts, milestones R0 to R8 mirroring the order above, conformance vectors
shared with the Java tests. Nothing is built; it waits on the owner decisions listed in
`rust/design.md` section 6 (the first: whether to start before a second Java service has used the
contracts, plumbing section 10 step 6).

**TypeScript implementation (design only, 2026-10-13):** [`typescript/design.md`](typescript/design.md)
with [`typescript/capabilities.md`](typescript/capabilities.md),
[`typescript/orders-showcase.md`](typescript/orders-showcase.md),
[`typescript/spike.md`](typescript/spike.md) and [`typescript/milestones.md`](typescript/milestones.md).
The owner intends TypeScript as the default for new business applications; a `ts/` workspace in this
repository honouring the same wire and storage contracts, milestones T0 to T9, conformance vectors
shared with the Java tests. Nothing is built; the T0 spike (approved) informs decision 0, TypeScript or
Go, and the other decisions in `typescript/design.md` section 8.

**Parked (owner, 2026-10-13):** the TypeScript implementation; nothing more is built or designed for
it until the owner resumes it. The Rust implementation was parked with it and is **un-parked** (owner,
2026-12-07).

**Go implementation (design only, 2026-10-13):** owner decision 2026-10-13 to build a Go framework
alongside the Java one; later a part of a business application is built on both and compared.
[`go/gap-analysis.md`](go/gap-analysis.md) (every Java capability against the Go SDK `pkg/fcsdk`
and the Go platform), [`go/design.md`](go/design.md), [`go/capabilities.md`](go/capabilities.md),
[`go/orders-showcase.md`](go/orders-showcase.md) and [`go/milestones.md`](go/milestones.md). A `go/`
directory in this repository with three Go modules (core, the FlowCatalyst module, the UI kit shared
with the platform), milestones G0 to G7 in the Java order, conformance vectors shared with the Java
tests. Nothing is built; it waits on the owner decisions in `go/design.md` section 9.

**UI direction (owner ruling 2026-11-17, reversing the one below):** the frameworks' **default UI is the
server-rendered kit**, the Go implementation first (`go/ui` with templ and Datastar; Java `framework-ui` with
JTE). Every application on the Go framework is built on it (Pinpoint, Haul and fulfil-go in `acme/mono-repo`,
each with its organisation's own copy of the kit, and the platform's own pages); none has a Vue page. The shared
Nuxt UI package stays, as the second option, and its admin pages with it. New pages are specified for the
server-rendered kit first ([migration management](contracts/migrations.md), section 11, is the first). The pages
that still describe the earlier direction in detail (rows MU and M-UI below, `go/ui.md`, `handover.md`) are a
record of what was built under it and are not rewritten.

**UI direction (owner ruling 2026-10-14, reversed 2026-11-17):** the framework's UI is **Nuxt UI** (v4 on plain Vue 3
and Vite, strict TypeScript, no Nuxt or Nitro), the primary UI of both the Java and the Go framework:
**one backend-agnostic UI package** (components, page partials and pages extending Nuxt UI, plus the
shared admin pages) talking to a typed JSON API that each application describes with an emitted
OpenAPI document. The JTE + Datastar stack (`framework-ui`, M-UI, the `ui-kit/` specs and fixtures)
becomes an **optional module** for applications that want server-rendered pages without a JavaScript
build: lower priority, not built now. The first consumer is the Java control plane of the first
application (`acme/mono-repo`, `apps/ingest-control-plane`). Work order: the contracts (done
2026-10-14) -> MS -> MO -> MU (U0 to U4) -> M4d and M4e as shared pages -> MC -> M-UI later if
needed; estimates in [`handover.md`](handover.md), "UI direction".

**Owner answers, 2026-10-14** (the questions the UI-direction step left open): typed operations
omit `null`s while plain routes keep Jackson's `null`s (the split stays); Maven never runs Node (the
SPA is built separately, Maven copies `web/dist`); the UI packages are named `@flowcatalyst/ui`,
`@flowcatalyst/api-runtime` and `@flowcatalyst/gallery` (the `@fw` placeholder is gone; the npm scope
must equal the GitHub owner), consumed for now by checking out this repository and linking the
package by path (pnpm `link:` to `ui/packages/ui`; the package exports TypeScript and Vue source, the
consumer's Vite compiles it; CI checks the framework out at a pinned tag or commit), published to
GitHub Packages later; the strict CSP becomes the default if U0 shows Nuxt UI runs under it; API
prefixes derived from the routes (a client route cannot share a first segment with a server route);
`BigDecimal` as a JSON string and closed response schemas; the Go platform's templ `/ui` port
continues and the Go framework offers both options as Java does (Nuxt UI primary, an optional templ +
Datastar module later); U3 is built on the Java `examples/orders-demo`.

Order changed 2026-10-08: HTTP comes before the FlowCatalyst module, because login and both job
receivers are HTTP endpoints. The survey behind M4 (what the SDKs and the platform provide today)
found the Java SDK has no login, token validation or job receivers; those are new framework code.

Platform work the framework needs, to be built in the platform (Go first):

- ~~the application's service account cannot deliver its own outbox~~ Done 2026-10-09: the
  `application-service` role carries the three batch-ingest permissions and the batch endpoints
  confine an application-scoped caller to its own applications (Go `9c9986a`, Java `14a67de2`,
  Rust `14a1ec9f`; audit-batch permission enforcement in progress);
- a scoped read endpoint for an application's own events and dispatch jobs, and read methods for
  them in the Java SDK (M4e);
- optimistic locking on the records administrators edit;
- the config and secret store, keyed and access-controlled by client and
  `{application_code}:{sub_domain}` (framework-plumbing.md section 6); including an endpoint that
  returns a per-client secret to the application's own service account (MA-5's `platform` driver is
  blocked on it), and closing the gap that the platform-config read returns SECRET values unmasked
  to every anchor-tier caller, application service accounts included (`contracts/secrets.md`
  section 5);
- metering and outbound message tracking (M5; since 2026-12-03 items N4 and N2 below, and
  [`contracts/mail.md`](contracts/mail.md) section 12);
- the trace context carried through events, dispatch jobs and deliveries (N3 below).

## The next capabilities (owner rulings 2026-12-03)

A review of the Go framework against the platform (`flowcatalyst-go` at `09547f13`) and against what
other frameworks ship found nine things worth adding. The owner approved all nine on 2026-12-03, with
one rule for where each lives:

> **The platform takes only what is genuinely shared or needs central control.** A count every
> replica of every service must share, a credential or a reputation held once, a public endpoint a
> provider calls, a switch an operator needs in one place. Everything else is the application's, and
> the framework's job is to make it direct to write.

Not added, by ruling: a query builder as the way queries are written (checked SQL for static queries
and every fixed write; a typed builder only for a dynamic read query or an insert of a variable number
of rows: `database.Filter` and go-jet in Go, Kysely in TypeScript, by rulings of 2026-12-17), an ORM, a container, discovery or macros. Each item below gets its contract before
its code, Go first unless ruled otherwise.

| # | Capability | Framework | Platform | State |
|---|---|---|---|---|
| N1 | **Durable timers**: a dispatch job with `scheduledFor` and `expiresAt` (deadlines, reminders, a process manager's timeout). No workflow engine | two options on the dispatch job | none: the batch endpoint takes both since `054aeaaf` | **Go built 2026-12-03** ([write path](contracts/write-path.md) section 7a amendment; `usecase.ScheduledFor`, `usecase.ExpiresAt`). Java next. Open: `dispatchPoolCode` and `connectionCode` on a job |
| N2 | **Outbound mail** | message types in code, the message, a plan step, the `MAIL` outbox row, a `log` driver for local and test, typed outcome events | providers, senders, limits, repeat and loop protection, suppression, callbacks, the record, pause, sandbox | **Contract approved 2026-12-03** ([mail](contracts/mail.md), thirteen rulings, none open): Go first, then Java. **The framework half built in Go 2026-12-04** (`go/mail`: types declared in code, the message and its checks, the plan step `Mails.Mail` (a `usecase.ItemStep` row and a `usecase.AfterCommit` report), the `MAIL` row, the `log` driver, the mail-type sync and the typed outcome events in `go/flowcatalyst`; contract section 15). Nothing is sent until the platform's half exists (its specification is next; needs N4). The document-link route of ruling 12: contract [document links](contracts/document-links.md) approved 2026-12-04 and **built in Go and in Java** the same day (`go/doclinks`, `framework-document-links`); Java's mail is STATUS row JML. Not built: the admin section |
| N3 | **Tracing** | W3C trace context in and out (`httpfw`, `httpclient`), spans for a use-case run, a query and an outgoing call, the trace id on every log line and on `Context`, the context written on outbox items and read by receivers, an OTLP exporter in a module of its own so the core gains no dependency; database query metrics and a guarded profiling endpoint with it | carry the trace context through events, dispatch jobs and deliveries (neither side has `traceparent` today) | **Contract approved 2026-12-03** ([tracing and logging](contracts/tracing.md), six rulings, none open); Go first. The platform passes the context through and makes no spans. **Built in Go 2026-12-03:** the core package `go/trace` (ids, wire format, spans, the keep rule, the export queue, the OTLP exporter), the core's settings, log handler and tracer (`go/fw`), the spans of every module (request, use case, statement, outgoing attempt, dispatch handler, scheduled job, loop run, client turn, lock wait), the database timing metrics, the trace context in the outbox row's `headers` column, and the capture flag in the flags module. the guarded profiling endpoints and the `fwvet` rule `logctx`. **Built in Java 2026-12-03** (tracing contract section 15): the package `io.flowcatalyst.framework.trace` in `framework-core` with the active span in a `ScopedValue` and the log fields in SLF4J's `MDC`, the core's settings, tracer and exporter, and the spans of a request, a use case, an outgoing attempt, a dispatch handler, a scheduled job, a loop run, a client turn and a lock wait, the outbox row's `headers`, the capture flag. The database statement spans and the `fw_db_*` metrics in Java, by hand-written JDBC wrappers in `framework-database` (owner ruling 2026-12-03). The Java checked-SQL generator writes the `-- name: {name} :{kind}` comment at the start of each generated text, so a generated query is named by its name in Java as in Go (owner ruling 2026-12-03, `framework-sql`). **Open:** the platform reads that column and carries the context to deliveries (until then a delivery starts a new trace) |
| N4 | **Metering and billing** | meters declared in code and synced; `Record(meter, quantity)` as a plan step (a `USAGE` outbox row, so usage commits with the change that caused it and is counted once); a check before expensive work | the ledger, the shared counters and quotas per client, application and subdomain by hour, day and month, usage statements per client and period, the operator's pages | **Contract approved 2026-12-04** ([metering](contracts/metering.md); written 2026-12-03, the owner confirmed its seven open decisions on 2026-12-04). **The framework's half built in Go 2026-12-04** (`go/metering`, `flowcatalyst.Metering`; contract section 15 lists what the build settled and where the platform's half differs); the one item it left open, refused rows, the owner ruled the same day (the framework reads its own outbox; contract section 4, built in Go). Java not built. The platform's half is built on the platform's branch `platform/metering`, not released: nothing works end to end until it is deployed. Owner ruling the same day: the platform stops at the usage statement, with no prices and no invoices. Seven further decisions are listed in its section 13 |
| N5 | **Tenant lifecycle** | the clients this application serves as a registry (replacing the list a caller hands to `fw.EachClient`), fed by the platform's events; hooks a module registers for onboarding (defaults, per-client settings), suspension (requests refused) and offboarding (export, then purge after a stated wait) | the client and its entitlement to the application, and the events that announce a change | **Built in Go 2026-12-04** (`go/clientlifecycle`, the receiving half in `go/flowcatalyst`; contract section 21 lists the decisions the build took), on the owner's request of that day, against the platform's client-lifecycle calls (contract section 18a); Java not yet. **Contract approved 2026-12-03** ([client lifecycle](contracts/tenant-lifecycle.md)). The owner ruled on all twenty-four decisions of its section 19 the same day (the application's own floor before a purge is 30 days); thirteen open questions remain in section 20. It carries data protection's ruling 2 (the platform announces offboarding with a date). Needs platform work first (its section 18): a read of the clients an application serves with their state, an announcement delivered only to the application concerned, offboarding with a date, and the claim and the report. In Go it builds on N8 and N7; Java also needs durable timers, long runs and the object-store capabilities |
| N6 | **Data protection** | field-level encryption with a data key per client, a value type that cannot be printed or logged, a keyed hash for equality search, key rotation, erasure by destroying a key, and the export and erasure steps N5's offboarding calls | key custody (or a cloud key service behind a driver) | **Built in Go 2026-12-03** (`go/protect`; [data protection](contracts/data-protection.md) section 16), on the owner's go-ahead of the same day; Java not yet. No key service: a client's key is the per-client secret that exists (an AWS Parameter Store or Secrets Manager reference, falling back to a value the platform stores encrypted), written through a new optional capability of a secret store. Not built: the export and erasure steps as part of N5's offboarding (the module gives `Destroy` and the two dates; the flow is N5's), the platform's "create only if absent" (a client lock stands in). Not run against a real platform. The owner confirmed decisions 8 to 24 of its section 13 the same day |
| N7 | **Object stores: presigned URLs and multipart uploads** | presigned read and write URLs with expiry, content type and size bounds; multipart upload (start, part URLs, complete, abort, abandoned uploads cleaned); streaming reads and writes beside today's whole values; listing by prefix; the same on `memory` and `folder` (signed application routes) | none | **built in Go 2026-12-03** (`go/objectstore`, `go/objectstore/s3store`, the signed routes in `go/objectstore/objectroutes`; [object stores](contracts/object-stores.md) sections 10 to 21, whose section 20 lists fifteen decisions, confirmed by the owner 2026-12-03 with one change (the signing key is required outside `local` and `test`), and section 21 six open questions); Java not started. Not built: spans and metrics for object-store calls, POST-policy uploads, `Range` on the application routes |
| N8 | **Long-running operations** | an operation record (state, progress, result, error) per client; `202` with its location and a read route; the work run as a dispatch job on a named endpoint of its own, resumable from a checkpoint; progress as pushes; cancel; results in an object store (N7); retention by the partition manager; a progress component in the UI kit | none beyond dispatch jobs and push | **built in Go 2026-12-03** (`go/longrun`, the receiving half `flowcatalyst.ServeLongRuns`; [long-running operations](contracts/long-running-operations.md), whose section 21 lists sixteen decisions, confirmed by the owner the same day, and section 22 seven open questions, of which 1 and 3 are answered). The result route redirects to a signed read URL when built `WithSignedResults` (added the same day, after N7). Added the same day by owner ruling: a slow repair loop for runs whose jobs the platform lost (section 9.1), a local driver for `APP_ENV` `local` and `test` (section 6a), and the event `{application}:long-run:run:ended` when a run ends (section 10a); six build decisions beyond the rulings are listed in section 21. Built in Java 2026-12-04 (`framework-longrun` and `LongRunReceiverModule`, signed result links included; contract section 23). Not built: the UI kits' progress components, clean-up of result objects |
| N10 | **MCP adapter** (approved 2026-12-03, its place in the order left to the builder): a typed operation marked as a tool is served as an MCP tool from its existing schema, through the same validation, permission check, use case and audit row as an HTTP call; tools named explicitly in code, read-only unless marked, rate limited; the agent signs in through the platform as a principal of its own | an adapter over typed operations in `httpfw` | none for an agent that is a service account (roles and the client-credentials grant exist; the platform's own read-only MCP server covers platform data, not an application's domain). Wanted for an agent acting for a person: a token audience per resource (RFC 8707), Client ID Metadata Documents, `/.well-known/oauth-authorization-server` and the `iss` response parameter ([contract](contracts/mcp.md) section 12) | **built in Go 2026-12-03** (`go/mcp`, the in-process call in `go/httpfw`; [contract](contracts/mcp.md), whose section 13 lists seven decisions, confirmed by the owner 2026-12-03); Java not started |
| N9a | **Server-rendered admin pages** (owner ruling 2026-12-04 on the template's decision 5 (c); before N9, which uses them from its first version) | the admin area of a server-rendered service in Go's `go/ui/fwui/adminui` and Java's `framework-ui`: the shell and navigation from the admin registry, permission-aware (hidden in the page and checked on the server); the pages of the framework's sections over their typed operations called in process; Datastar drawers, filters and paging; the words in both catalogs | none: the pages call the same operations the Nuxt pages call | **Contract written and built in Go and Java 2026-12-04** ([admin-ui](contracts/admin-ui.md); STATUS row GAU) |
| N9 | **Application template** | `fw new`: a Go service wired the direct way (one aggregate, a use case, checked SQL, a receiver on a named endpoint, an admin section, the server-rendered UI, tests, CI), with `AGENTS.md` and agent skills for the framework's rules; and a **React Native app type** (below) | none for the template; for local runs, an `fcdev init` that writes the framework's keys and provisions a login client (contract decision 9); for the phone app, the shared Expo plugins and release tooling beside the field libraries | **Contract written 2026-12-04** ([application template](contracts/application-template.md)), on the owner's request of that day; **approved 2026-12-04** (the owner ruled every decision of its section 15). **The Go service built 2026-12-04** (`go/fwcli`: `fw new`, `fw skills update|install`, `fw version`; the skill `flowcatalyst-application-layout`; `make -C go template-check` in `go-check`; STATUS row GNEW). Not built: the React Native app type (section 9.5 has not happened), Java, a `release-go-fwcli` target. Open for the owner: the default port 8091 is also `fcdev`'s ingestor's (the contract's section 16, question 4) |

**Order (owner, 2026-12-03):** N1 (done in Go), N3 (done in Go and Java; every later row type should carry the
trace context from its first version), N10 (done in Go), N7 (done in Go), N8 (done in Go and Java), N4, N2, N5 (done in Go), N6 (done in Go, ahead of its turn: N4, N2 and N5 wait for the platform), with N9 last so that it scaffolds what
exists, except its React Native part, which depends on none of them and can run beside the others.
Within N7 the presigned URLs come first: mail has no attachments and links to them
([mail](contracts/mail.md) ruling 6).

### The React Native app type and the update server (read 2026-12-03)

Read in `acme/mono-repo`: three phone apps (`apps/fulfil-go/mobile`, `apps/yard/mobile`,
`apps/gatehouse/mobile`) on Expo SDK 58 and React Native 0.88, Expo used as a library only (local
`expo prebuild`, Gradle and Xcode; the repository's rule is "No EAS").

- **The update server is already the platform's.** The "expo server" is not code in that repository:
  it is the platform's app updates (`flowcatalyst-go/internal/platform/appupdate`, built), the Expo
  Updates protocol with signed manifests, staged rollout, rollback and an APK install page, published
  with `fcdev updates publish` by the application's service account. That is the right home by the
  rule above (one signing key and one public endpoint per environment). What it still lacks is on
  the platform's side: console pages, an update confined to some clients, a proven iOS path; and in
  the mono-repo updates are wired but not switched on in CI.
- **What the template takes from those apps:** field-worker sign-in through
  `@flowcatalyst/field-react-native`; an API client generated from the service's committed OpenAPI
  document; the offline queue that sends an `Idempotency-Key` (the client half of
  `httpfw/idempotency`); the push stream and flags; the update wiring (`withUpdates`, the fingerprint
  runtime version, the signing certificate); the release steps (prebuild, Gradle, publish).
- **What is copied by hand today and should be shared first:** the three Expo config plugins
  (`withVendorMaven`, `withAndroidVersion`, `withUpdates`), the release tooling
  (`tools/mobile-release`, `tools/app-updates`), the offline queue and JSON client
  (`libs/ts/api-client`) and the sign-in screens (`libs/ts/mobile-field`). Where each lives (owner,
  2026-12-03): the update plugin and release tooling beside the platform's field libraries (they are the
  client side of a platform feature); the offline queue and generated client in this repository's
  `ui/` workspace (they pair with the framework's HTTP contracts); the component kit stays each
  organisation's own copy, as the server-rendered kit does.

## M1 in detail

### Repository layout

Maven multi-module build at the repository root, beside `docs/` and `ui-kit/`:

| Module | Contents |
|---|---|
| `framework-core` | `Module`, `AppBuilder`, `App`, typed service lookup, `Drivers` and named instances, `Context` and its id types, config (declarations, sources, `Secret`), health checks, shutdown |
| `framework-database` | named database instances (HikariCP, PostgreSQL JDBC), migrations contributed per module |
| `framework-redis` | named Redis connections, shared later by cache and rate limiting |
| `framework-locks` | the lock contract, the memory driver, `withLock`, and the contract test suite published as a test-jar |
| `framework-locks-database` | the database (PostgreSQL) lock driver and its migration |
| `framework-locks-redis` | the Redis lock driver |

Group id `io.flowcatalyst.framework`, package root `io.flowcatalyst.framework`. Both are
placeholders until naming is settled (open question 6). Licence Apache-2.0, as the platform.

### Java house rules

These hold in every module. They exist to give one way of doing each thing.

- **Values are records.** No Lombok, no mutable beans.
- **Expected outcomes are sealed result types** handled with an exhaustive `switch`. Exceptions
  are for programming errors and infrastructure failure, and each contract names the ones it
  throws.
- **Nullness is checked at build time.** Every package is `@NullMarked` (JSpecify) and the build
  runs Error Prone with NullAway as an error. `Optional` is for return values only, never fields
  or parameters.
- **No reflection, no annotation scanning, no classpath scanning** for wiring. Modules are listed
  in code.
- **Blocking code on virtual threads.** No reactive APIs in public contracts.
- **Time comes from an injected `InstantSource`** (and a monotonic nanosecond source where
  elapsed time matters), never from `Instant.now()` in library code, so the fakes can control it.
- **Logging through the SLF4J API only.** Library modules bring no logging backend.

### Tests

- JUnit 5 and AssertJ.
- Real PostgreSQL 18 and Redis through Testcontainers, one container per test class.
- Every driver of a capability runs the same contract suite from the capability's test-jar. A
  driver is done when it passes it.

### Order of work

1. Build skeleton: parent POM, Error Prone and NullAway, the modules empty, `mvn verify` green.
2. `framework-core`: modules and lifecycle, service lookup, drivers and named instances,
   `Context`, config, health, shutdown.
3. `framework-database`: instances and migrations.
4. `framework-redis`: connections.
5. `framework-locks`: contract types, memory driver, `withLock`, contract suite.
6. `framework-locks-database`, then `framework-locks-redis`.
7. An example application under `examples/locks-demo` that starts with all three lock instances
   configured, so the start-up path is exercised end to end.

One commit per step, each with `mvn verify` passing.

## Documentation site (ruling 2026-10-09)

The guide's Pages site is styled with the UI kit's theme (the same tokens, light and dark, app
shell and sidebar as the admin pages) so documentation and product look alike. From MU on,
the guide's examples are the example application's real pages: each page of the guide for
login, admin and UI points at the Vue files and the typed operations that produce a screen in that
application (shown as files, never inline: Vue's double-brace interpolation is Liquid syntax to the
site), and `docs/guide/verify.sh` keeps the types it names real. Later, the site itself may be
served by a framework application using the admin shell. (Until 2026-10-14 this said JTE markup
and Datastar interactions; that applies to the optional M-UI module only.)
