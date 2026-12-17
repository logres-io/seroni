# Ergonomics, Guardrails & Agent-Readiness Plan (2026-12-03)

Status: **Phases 1, 2 & 3 complete for both Go and Java (2026-12-05).** Captures the Go and Java ergonomics review, the
LLM-authored / human-read audit, and the applicable takeaways from Laravel for Go's documentation
(`laravel.com/go/docs`).

All proposals respect the existing owner rulings in [`framework-plumbing.md`](framework-plumbing.md)
and [`implementation-plan.md`](implementation-plan.md): no ORM, no reflection container, no macro
code generation, no global state, explicit `Context` with mandatory client, contracts first, Go
first then Java.

---

## Context and goals

The framework's structural choices — contracts-first specs, shared conformance vectors, explicit
`fw.Context` / `Context`, checked SQL, `skillscheck`, mandatory record-level auth opt-out
(`NoRecordCheck`), and explicit MCP risk flags — are already unusually strong for applications
written by coding agents and reviewed by humans.

The remaining friction falls into four buckets:

1. **Java patterns translated literally into Go** (per-use-case 7-method structs, wide `Repository`
   interfaces, boxed domain primitives in `orders-demo`, per-field closures in `validate.FieldOf`).
2. **Duplicated sources of truth** that coding agents drift out of sync (HTTP validation vs.
   domain/use-case validation, error codes in `usecase` vs. raw strings in `Operation.Error`, role
   tables in auth vs. platform sync definitions).
3. **Prose rules in `AGENTS.md` / `skills/` that should be mechanical** (`fwvet` in Go, Error Prone
   in Java) so agents get immediate compiler/linter errors instead of relying on context recall.
4. **Operational, tracing, testing, and offline-docs ergonomics** highlighted by comparing against
   Laravel for Go.

---

## Phase 1: Quick, high-leverage cleanups (Go & Java)

Low-risk changes that remove existing footguns, fix live drift, and bring canonical examples in line
with current rules before more services copy them.

### Go *(built 2026-12-04)*

1. **Narrow `usecase.Insert` / `Update` / `Delete` to single-method interfaces** *(done)*
   - In `go/usecase/aggregate.go`, split `Inserter[A]`, `Updater[A]`, and `Deleter[A]` and compose
     `Repository[A, I]` from `Find` plus those three.
   - Change `usecase.Insert`, `Update`, and `Delete` in `go/usecase/plan.go` to accept
     `Inserter[A]`, `Updater[A]`, and `Deleter[A]` (dropping the unused `I` type parameter).
   - Delete the dummy `Find`, `Update`, `Delete`, and `errNotByPlan` stubs from `starter` in
     `go/longrun/start.go`.
2. **Make `usecase.Committed[E]` safe against `NoChange`** *(done)*
   - Replace `Committed[E].Event() E` (which silently returns a zero-value `E` on `NoChange`) with
     `Event() (E, bool)` (returning `(event, c.Changed())`) so callers cannot silently use a zero
     event if a use case gains a `NoChange` path later. Keep `Changed()` and `NoChangeReason()`.
   - Update all call sites, `skills/`, and the docs site (`../flowcatalyst-docs`).
3. **Rename `httpfw.In[B].Header` to `ResponseHeader`** *(done)*
   - Mutating response headers on a struct named `In` (`in.Header.Add("Location", ...)`) misleads
     human reviewers into reading it as request headers. Rename the field to `ResponseHeader` across
     `go/httpfw`, `go/auth`, `go/longrun`, `go/flowcatalyst`, examples, `skills/`, and docs.
4. **Fix `orders-demo` validation drift and align canonical examples with current rules** *(done)*
   - Fix live drift between `go/examples/orders-demo/orders/api.go` (`Customer` `MaxLength(200)`,
     `SKU` `MaxLength(64)`) and `go/examples/orders-demo/domain/domain.go` (`> 100` and `> 20`),
     sharing `domain.MaxCustomerLength`, `domain.MaxSKULength`, and `domain.MaxReasonLength`.
   - Update `go/flowcatalyst/examples/tickets-trial/tickets/usecases.go`:
     - Replace `serviceOnly` (which returns `usecase.Public()`) with `usecase.RequireService`.
     - Replace `BusinessRule(NotOverdue, ...)` in `flagSLABreach` with
       `usecase.NoChangeBecause[TicketBreached]("not overdue")` (and update `Sweeper.sweepClient`
       and tests) so the trial service follows the `NoChange` rule.
5. **Add SSE heartbeat (`: ping`) to Go `fwui.Live`** *(done)*
   - Add `Ping()` to `go/ui/ds` and `go/ui/views` and wire a default 25s heartbeat
     (`DefaultLiveHeartbeat`, `WithHeartbeat`) into `go/ui/fwui/live.go` so AWS ALB's 60s idle
     timeout keeps quiet live Datastar streams open without triggering reconnect storms.

### Java *(built 2026-12-05)*

5. **Add `Context.requirePrincipal()`** *(done)* (friction F2)
   - Returns non-null `PrincipalId` or throws `IllegalStateException`, removing the repeated
     `requester(Context)` helper across use cases (`TicketUseCases.java`, etc.).
6. **Add `Definitions.eventType(EventType, String name, String description)`** *(done)* (friction F24)
   - Mirrors Go's `EventTypeOf`, eliminating manual `.type()` string plumbing and drift between
     emitted events and synced platform definitions.
7. **Add a `UseCaseResult` -> `Outcome` bridge** *(done)*
   - Added `UseCaseResult.fold(...)` (2-arg and 3-arg) in `framework-usecase`, eliminating the
     hand-written `then(...)` helpers in `TicketsApiModule` and `OrdersApiModule` while keeping
     `framework-http` independent of `framework-usecase`.
8. **Align `TicketUseCases.flagSlaBreach` with `Decision.noChange(...)`** *(done)*
   - Updated `TicketUseCases.java`, `SlaSweep.java`, and `TicketUseCasesTest.java` to match Go.
9. **Add `PermissionMapper.fromRoles(ApplicationCode, Collection<? extends RoleDefinition>)`** *(done)* (and Go
   `auth.ByRoleDefinitions`) (friction F9)
   - Share one role-to-permission table between platform sync definitions and request auth mapping.

---

## Phase 2: Mechanical guardrails & Tracing hardening

Turn the highest-risk prose rules in `AGENTS.md` into compile/vet checks, and fold in the tracing
safety and signal improvements from Laravel for Go.

### A. Go static analysis (`go/cmd/fwvet`) *(built 2026-12-04)*

Expand `fwvet` (already wired into `make -C go go-check`):

1. **`mustliteral` completeness** *(done)*: Added `secrets.MustParseRef` (friction G76-7) plus
   two-string-arg support for `money.MustParse` and `units.MustParseQuantity`.
2. **`logctx` on HTTP handlers** *(done)*: Extended `logctx` to recognize `*http.Request` parameters
   and suggest `*Context(r.Context(), ...)`, catching and fixing 25 real missing-context log lines
   across `httpfw`, `ratelimit`, `auth`, `push`, and `flowcatalyst`.
3. **Secret / PII reveal sink analyzer (`nosink`)** *(done)*: Flags passing `config.Secret.Reveal()`,
   `protect.Value.Reveal()`, or `objectstore.SignedURL.URL` (directly or via local string variables)
   into `slog.*`, `fmt.Errorf`/print, `errors.New`, `trace.*`, `usecase.*`, or `httpfw.*` errors.
4. **Write-boundary guard (`writeboundary`)** *(done)*: Flags direct `pgxpool.Pool` / `pgx.Conn` /
   `pgx.Tx` writes and transactions (`Exec`, `Begin`, `BeginTx`, `CopyFrom`, `SendBatch`) inside
   HTTP handlers, `usecase.Load`, and `usecase.Execute`.
5. **Typed param declaration check (`opparams`)** *(done)*: Flags `param.Value(in.Params)` when
   `param` is not declared via `.Path(...)` / `.Query(...)` on the `Operation` passed to
   `httpfw.Handle`.
6. **Goroutine panic-recovery check (`gorecover`)** *(done)*: Flags `go ...` and `errgroup.Group.Go`
   in application packages that lack a `defer recover()`.

### B. Java compile-time validation check (Error Prone) *(built 2026-12-05)*

- Added `framework-errorprone` (`ValidatorFieldName` Error Prone `BugChecker`) verifying at compile
  time that the string literal in `Validator.field("foo", Bar::foo, ...)` matches the method
  reference's name. Gives Java the exact same LLM copy-paste protection as Go's field-pointer
  validation with zero runtime reflection.

### C. Tracing hardening (learned from Laravel for Go) *(Go built 2026-12-04; Java built 2026-12-05)*

Keep FlowCatalyst's superior core model (zero-dep `go/trace`, tail-based local keep rules,
per-client `tracing-capture`, untrusted `sampled=1` rejection, late-delivery links) and add:

1. **Skip recorded tracing on `httpfw` bypass routes** *(Go & Java done)*: Skip root spans on bypass
   routes (`/health/live`, `/health/ready`, `/metrics`, `/debug/pprof/*`) in `go/httpfw/dispatcher.go`
   and Java `framework-http` `Dispatcher.java`.
2. **SQL literal scrubbing on `db.query.text`** *(Go & Java done)*: Added `scrubSQL` in
   `go/database/scrub.go` and `SqlScrubber` in `framework-database` replacing inline SQL string,
   dollar-quoted, hex/bit, and numeric literals with `?` while preserving `$1` placeholders,
   double-quoted identifiers, and comments.
3. **Auto-scrub unsafe wrapped errors in `span.Fail(err)`** *(Go & Java done)*: Unwrap and replace
   known data-leaking error types (SQL, JSON/Jackson, URL/URI, DNS/socket, filesystem) with short
   safe descriptions while preserving `error.type` in both Go `go/trace/span.go` and Java
   `framework-core` `Span.java`.
4. **Safe `WARN`/`ERROR` log events on spans** *(Go & Java done)*: Attach `WARN` and `ERROR` log
   records written with an active traced context as `span.Event("log", ...)` carrying only
   `log.severity`, `log.message`, and safe `errlog` codes/types/origins — in Go `go/fw/logging.go`,
   Java `ErrorLog.add(...)` (`framework-core`), and optional `framework-logging-logback`
   (`SpanLogEventAppender`).
5. **Additional instrumentation** *(Go & Java done)*:
   - Attached OTel semconv `http.request.resend_count` on retried `httpclient` attempt spans
     (`go/httpclient` and Java `framework-httpclient-module` `AttemptSpans`).
   - Added `trace.Client` spans and Prometheus metrics (`fw_redis_command_*`,
     `fw_objectstore_operation_*`) for `redisfw`/`framework-redis` and `objectstore`/`framework-objectstore`.
6. **Optional `OTEL_EXPORTER_OTLP_*` env fallback** *(Go & Java done)*: Recognizes
   `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `OTEL_EXPORTER_OTLP_ENDPOINT` as fallbacks when
   `tracing.otlp.endpoint` is unset while keeping `tracing.otlp.headers` as a `config.Secret`.

---

## Phase 3: Ergonomic API polish & Developer / Agent Experience *(Go & Java built 2026-12-05)*

Intended before porting N1–N10 (`longrun`, `protect`, `mcp`, `objectstore` capabilities, durable
timers) to Java and before scaffolding N9 (`fw new`).

### A. Detached `validate.For` in Go (borrowing Laravel for Go's pointer ergonomics)

Keep validators **detached** (not a `b.Rules()` method on the struct) because:
- FlowCatalyst's `httpfw.Post[B, R]("/path", validator)` already takes the validator explicitly at
  declaration time for OpenAPI emission (unlike Laravel's runtime `r.Validate[T]()`).
- A method `func (b *Body) Rules()` invites LLMs to write runtime `if b.Action == ...` branches that
  either break when probed on a zero value or silently diverge from OpenAPI.
- Go generics cannot enforce pointer-receiver `Rules()` on value type `B` in `httpfw.Post[B, R]`
  without losing compile-time checking or making bodies pointers.
- Wire structs stay pure data, matching Java's detached `Validator<T>` model.

Replace per-field closures and `**string` + `validate.Ptr(...)` with a single-scope `validate.For`:

```go
var transitionRules = validate.For(func(b *TransitionBody) []validate.FieldRule {
    return []validate.FieldRule{
        validate.Bind(&b.Action, ...),
        validate.BindOptional(&b.Note, validate.MaxLength(TextMax)),
    }
})
```

- Runs **once** at declaration time on a single `new(T)` probe: resolves JSON field names and struct
  field indices once, compiles `Pattern` regexes once, feeds OpenAPI directly.
- Zero string field names; compiler catches typos and refactors.
- `BindOptional` takes `**V` implicitly from `&b.PtrField` and accepts plain `Rule[V]` without
  repeating `validate.Ptr(...)`.
- Keep `validate.Field(name, get, ...)` for computed/converted values.

### B. Go use-case & wiring ergonomics

1. **Declarative `usecase.Spec` / `LoadedSpec`** (*removed 2026-12-17: the struct form was built and then deleted, because a nil `Authorize` compiled and was refused only at run time, which the interface exists to prevent; see design decision 12*)**:** Add a struct-based constructor beside the
   interface (`usecase.DefineLoadedSpec(runner, usecase.LoadedSpec[C, E, L]{...})`) so a use case
   reads top-to-bottom in ~20 lines instead of 7 disjoint methods and `NoRecordCheck` embedding,
   while still refusing a missing `Authorize` or `AuthorizeLoaded` (`usecase.NoRecordAuth` for
   explicit opt-out).
2. **Allow `usecase.Validate` to reuse a `*validate.Validator[C]`** (Go & Java, friction F25):
   eliminate writing length/format rules separately in HTTP validation and use-case validation.
3. **Unify `Declare` / `Build` across Go packages:** Standardize on one shape across every
   capability package (`d := pkg.Declare(app, ...)` and `svc, err := d.Build(ctx, b, ...)`), and let
   `httpfw.Declared` collect route tables so `BuildWeb` cannot silently forget to append a slice
   element to `httpfw.NewServer`.
4. **Typed error specs shared between `usecase` and `httpfw.Operation`:** Define an error spec once
   (`Status`, `ErrorCode`, `Summary`) and pass it to both `Operation.Error(spec)` and use-case error
   constructors so OpenAPI docs and runtime error codes cannot drift.
5. **Non-panicking `fw.Context` optional setters & paired re-scoping:** Avoid panicking on blank
   runtime strings in `WithSubjectName` / `WithTier` / `WithActor`, and consider a
   `fw.ForClient(ctx, cx, client) (context.Context, fw.Context)` helper so `ctx` log/capture fields
   and `cx` cannot drift when re-scoping outside `fw.EachClient`.

### C. Java ergonomics & HTTP server

1. **Vert.x 5 + virtual threads HTTP server (`framework-http-vertx` replacing Jetty):**
   - Consolidate the JVM HTTP stack onto `io.vertx:vertx-core` (already shipped in
     `framework-httpclient`). Use plain `vertx.createHttpServer()` on Netty event loops +
     `Thread.ofVirtual()` executor (not Vert.x virtual-thread verticles) so `ScopedValue` tracing
     and HikariCP blocking calls stay clean.
   - Bridge request bodies via `request.pause()`/`resume()` bounded `InputStream`, response streams
     via `writeQueueFull()`/`drainHandler()` + `closeHandler()`, and keep the exact `beforeDrain` +
     `503` drain sequence.
2. **`PushLive.stream` idle-wakeup & ALB heartbeat fixes (`framework-ui`):**
   - Replace `dirty.poll(1, TimeUnit.SECONDS)` with `dirty.take()` (eliminating 1-second idle
     virtual-thread wakeups), add 25s `: ping` SSE heartbeats, exempt SSE streams from the 30s
     request idle timeout, and register with `beforeDrain`.
3. **Readable `CheckResult`:** Add static factories (`CheckResult.allow()` / `CheckResult.deny(err)`)
   so `authorize` / `validate` lambdas don't read inverted via `Optional.empty()` = valid.
4. **Lighter module composition:** Support lightweight functional/composite domain modules (e.g.
   `Module.of("tickets", registerFn, bootFn)`) so small bounded contexts don't require 6 separate
   `Module` classes (`TicketsWeb.java`'s 14-module list).

### D. Testing ergonomics (Go & Java)

1. **Go in-memory HTTP test client (`fwtest.Client`)** (closing friction G76-11): wrap
   `httpfw.Dispatcher` over `httptest.ResponseRecorder` with cookie jar, `As(cx)` / `AsSession`,
   and fluent status/JSON/validation assertions — matching Java's `TestClient` and Laravel for Go's
   `laraveltest.Client` without binding TCP ports.
2. **Outbox assertion helpers (`OutboxTesting` in Java, `usecasetest.Outbox` in Go)** (closing
   friction F7): typed assertions (`AssertEmitted[OrderPlaced]`) that decode the double-encoded
   outbox payload once instead of repeating `(payload::jsonb ->> 'data')::jsonb` SQL in every test.

### E. Operational & AI-agent tooling wins (from Laravel for Go)

1. **Version-matched offline framework docs in the module + skill script:**
   - Bundle the framework Markdown guides (synced from `flowcatalyst-docs` on release/build) inside
     the Go module (and Java docs artifact) and ship a small `scripts/docs-path.sh` inside the
     entrypoint skill (`go list -m -f '{{.Dir}}' github.com/flowcatalyst/framework/go`).
   - Coding agents in offline or version-pinned application repos then read exact version-matched
     documentation instead of fetching `latest` or relying on stale training data.
   - Deduplicate `CLAUDE.md` to `@AGENTS.md` (single source of truth instead of two 28 KB copies).
2. **Built-in declaration-phase introspection CLI commands on every app binary:**
   - `list` (every declared/boot command and description),
   - `routes` (every typed operation & raw route: method, path, operation ID, permission,
     operators-only flag, MCP tool exposure),
   - `config-schema` (every declared setting, type, default, required, secret flag).
   - Gives humans auditing security and coding agents exploring a repo an instant, authoritative map
     without grepping across packages.
3. **Opt-in server-level TCP connection limit (`http.max-connections`):**
   - Default `0` (unlimited — do not artificially cap quiet SSE tabs on large Fargate push tasks);
     when non-zero, wrap the listener with `netutil.LimitListener` (Go) / Vert.x connection cap
     (Java) and fail startup if `0 < http.max-connections < push.max-streams`.

---

## Explicitly NOT adopted from Laravel for Go

Recorded here so future design reviews do not re-propose them:

- **Services, DB, cache, and config hidden inside `context.Context` (`services.From(ctx)`,
  `db.Table(...).Get(ctx)`):** Conflicts with FlowCatalyst's explicit dependency injection,
  mandatory explicit `fw.Context` with `ClientID`, and human-auditable signatures.
- **Query builder / Active-Record-like models (`model.Query[T]()`):** Conflicts with checked SQL
  (`sqlc` / Java SQL generator) and explicit tenant + optimistic-locking repositories.
- **Replay-from-top workflow engine (`workflows`):** FlowCatalyst's explicit typed checkpoints
  (`longrun.Kind[P, C, R]`) + durable timers avoid replay non-determinism hazards when code evolves.
- **Pulling `go.opentelemetry.io/otel` SDK into the core module:** Would break the zero-dependency
  core and sacrifice FlowCatalyst's tail-based per-client capture rules and Go/Java contract parity.
- **Method-based `b.Rules()` on wire structs:** Rejected in favour of detached `validate.For` for
  the reasons in Phase 3A.
