# Contract: tracing and logging

Status: **approved 2026-12-03; built in Go and in Java, and in TypeScript (below).** Built in Go: the core package (`go/trace`), the core's
settings, logger and tracer (`go/fw`), the spans of section 6.1, the trace context on outbox rows,
the capture flag, the keep header, the database metrics, the profiling endpoints and the `fwvet`
rule. Built in Java the same day: all of that but the profiling endpoints and the `fwvet` rule
(section 15 says what differs and why). Built in TypeScript 2026-12-17: `@seroni/trace` (the wire, the tracer,
the OTLP exporter, SQL naming, log correlation), the trace context in the outbox rows' `headers` column
(`@seroni/usecase`), the capture flag (`@seroni/flags`), the database metrics (`@seroni/db`), the profiling
endpoints (`@seroni/http`) and the lint rule `log-context` of `@seroni/lint` in place of the `fwvet` rule. The
experimental Blood port has the spans and the exporter ([`blood/README.md`](../../blood/README.md)). Not
built: the platform's part (section 11), without which a delivery starts a new trace. Plan item N3. Proposed the same day; the owner's rulings,
which settle every question the proposal left open, are in section 13. Go first, then Java.

Today a request is followed by its correlation id alone. Neither the framework nor the platform
reads or writes a W3C `traceparent` (checked 2026-12-03: no hit in `go/` or in `flowcatalyst-go`),
there is no span, no database timing, and a log line carries the client and correlation id only
where the call site adds them by hand (`cx.LogAttrs()`). This contract adds:

1. **Trace context** read and written at every edge, including the outbox, so a trace crosses the
   platform (sections 2 to 5).
2. **A fixed set of spans**, made by the framework, and one call for an application's own (section 6).
3. **A rule for what is kept** (failures, slow work, a share of the rest, and everything for a
   client an operator is looking at), and **an exporter** that sends what is kept; nothing is
   recorded when none is configured (sections 7 and 8).
4. **Logging rules**: a level setting, and the trace and `Context` fields on every line without the
   call site adding them (section 9).
5. **Database timing metrics and a guarded profiling endpoint** (section 10).

The correlation id stays. It names a business conversation and is chosen by callers; a trace id names
one technical execution and is random. A log line carries both.

## 1. Model

- **Trace id:** 16 bytes; **span id:** 8 bytes; both random, from a source the application's `Boot`
  owns (seeded in tests, as the id generator is), never all zero.
- **Span:** a name, a kind (`SERVER`, `CLIENT`, `PRODUCER`, `CONSUMER`, `INTERNAL`), its parent's span
  id (none for a root), start and end instants from the injected clock, attributes (section 6.3), a
  status (`UNSET`, `ERROR` with a short message), and events (a name, an instant, attributes).
- **Span context:** trace id, span id, the `sampled` flag and the `tracestate`.
- **Local part:** the spans one process makes for one trace, under one local root (a request, a
  delivery, a firing, a loop run). With an exporter configured every local part is **recorded** in
  memory; whether it is **kept** (exported) is decided when its root ends (section 7). A part that is
  not kept still had ids, was still propagated and still appears in log lines.
- There is **no global tracer** and no global propagator. The tracer is built in the build phase and
  reaches code inside the active span (section 4).

## 2. The wire format

W3C Trace Context, level 1.

- **`traceparent`:** `00-{trace id, 32 lower-case hex}-{span id, 16 lower-case hex}-{flags, 2 hex}`.
  Read: exactly this shape for version `00`; for a higher version the first 55 characters are read
  the same way and whatever follows them must start with `-` and is ignored; version `ff`,
  upper-case hex, an all-zero id or any other shape is **invalid, and an invalid header is treated as absent** (never an error to the caller). Only
  bit 0 of the flags (`sampled`) is read; the framework writes `01` or `00`.
- **`tracestate`:** passed on unchanged when it is at most 512 characters of visible ASCII, dropped
  otherwise. The framework reads and writes one entry of its own, `fw`, and only on outbox rows and
  deliveries (section 5).
- More than one `traceparent` header on a request is invalid.

## 3. Where the context is read and written

| Edge | Read | Write |
|---|---|---|
| HTTP server (`httpfw`) | `traceparent` and `tracestate` of the request, by a fixed middleware placed with the correlation id (outermost) | `traceparent` of the server span on **every** response, errors and 404s included, as the correlation id is |
| HTTP client (`httpclient`) | none | `traceparent` (of the attempt's client span) and `tracestate` on every attempt, by the library itself, not only by the adapter module |
| Outbox rows (events, dispatch jobs, pushes, mail, usage) | none | the row's `headers` column, `{"traceparent","tracestate"}`: the context of the span that wrote the row (section 5); never the payload |
| Dispatch and scheduled-job receivers | the delivery's `traceparent` header (section 5) | as the HTTP server |
| Background loops, commands | none: each run is a root | none |

**An incoming `sampled` flag is not trusted from everyone** (section 7). The trace id is accepted
from anyone, so a caller's own tooling can find the request.

## 4. How the context travels inside the process

The active span travels in the request's `context.Context` in Go, beside its deadline, under a key
only the framework has. This is the one framework use of a context value, and it is plumbing: no
rule, permission or tenant decision is ever read from it. `fw.Context` (client, principal,
correlation) stays an explicit value and gains no trace field (ruling 3).

Consequences, all deliberate:

- `trace.Start(ctx, name)` on a context with no framework span returns a span that does nothing. It
  never fails and never panics, so library code may call it unconditionally.
- A goroutine started with a request's `ctx` continues its trace; one started with a fresh context
  does not.
- Java binds the active span for a body with a `ScopedValue` where Go puts it in `ctx` (settled
  with the Java build, 2026-12-03: section 15). Work started on another thread without the binding
  is outside the trace, as a goroutine started with a fresh context is.

## 5. Across the platform

A use case's outbox rows carry the context of the **use-case span**, with the `tracestate` entry
`fw=t{seconds}`: the instant the row was written, in whole seconds since 1970. For the trace to reach
whatever the platform delivers later, the platform must carry both fields unchanged; it makes no
spans of its own in this version (ruling 6).

**Where on the row** (amended 2026-12-03, from the check this section asked for). The context is
written to the row's `headers` column as the JSON object `{"traceparent": "...", "tracestate":
"..."}`, and **not into the payload**. The payload is the batch item, sent as it is, and the
platform's event batch refuses an item with a key it does not know (`BatchEventItem` is
`additionalProperties: false` in `flowcatalyst-go/api/openapi.lock.json`; only the top level of a
request body is relaxed), which would refuse the whole batch for good. The `headers` column exists
on every outbox table and the platform's processor reads around it today, so writing it changes
nothing until the platform reads it. A row written outside a trace leaves the column `NULL`. The
`fw` entry is the framework's own: an outgoing HTTP call does not pass it on. The column holds one
other key, written after delivery: `fw-usage-refusal-counted` on a `USAGE` row the platform refused
([metering](metering.md) section 4, amendment 2026-12-04). The platform reads only `traceparent` and
`tracestate`.

Platform work (section 11): the outbox processor reads the row's `headers` column and puts
`traceparent` and `tracestate` on the event, dispatch-job, push, mail and usage batch items, which
must accept them; keep them on the event and copy them to each job the fan-out raises;
send them as the `traceparent` and `tracestate` **headers** of a dispatch delivery (data-only
deliveries included) and of a job created directly; send none on a scheduled-job firing, which has
no producer.

The receiver then starts its span as a **child of the producer's span**, so one trace shows the whole
chain (ruling 2). When the `fw` entry says the row was written **more than one hour** before the
delivery (a timer, a long retry), or the entry is missing or malformed on a delivery whose
`traceparent` is valid, the receiver instead starts a **new trace whose root links to the producer's
span**, so a trace does not stay open for days. A firing starts a root.

Until the platform carries the field, a delivery starts a new root and the two halves are joined
only by the correlation id, as today. The late-delivery rule is applied where the request is read
(`httpfw`), so it holds for every request that carries the `fw` entry.

## 6. Spans

### 6.1 What the framework makes

Fixed: an application does not switch these on one by one, and cannot rename them.

| Span | Kind | Name | Made by |
|---|---|---|---|
| A request | `SERVER` | `{METHOD} {route pattern}`, or `{METHOD} <unmatched>` | `httpfw`, around everything inside the fixed middleware |
| A use case | `INTERNAL` | `usecase {name}` | the runner, one per `Run`; each conflict retry is an event `retry` with the attempt number, not a new span |
| A statement | `CLIENT` | `db {query name}` for a named generated query, else `db {first keyword}` | the database pool (section 6.4) |
| An outgoing call | `CLIENT` | `{METHOD} {service name}` | `httpclient`, one per **attempt**; a retried request is several sibling spans |
| A dispatch handler | `CONSUMER` | `dispatch {event type pattern}`, on a named endpoint `dispatch {endpoint} {event type pattern}` | the receiver, inside the request span |
| A scheduled job | `CONSUMER` | `job {code}` | the receiver's runner, a root that outlives the `202` and links to the request that delivered the firing |
| A loop run | `INTERNAL` | `loop {name}` | `background`, a root per run; a skipped run makes none |
| A client's turn | `INTERNAL` | `client turn` | `EachClient`, one per client, with `fw.client` |
| A lock wait | `INTERNAL` | `lock service` or `lock client` | `locks`, only when the acquire waited, from its first refusal; the key's name is `fw.lock.key` |

Not spans in this contract: Redis commands, object-store calls, push publishing, template rendering.
They are added when a measured need shows up, each as a contract amendment.

*Amended 2026-12-03, from the build.* There is no separate transaction span: `BEGIN`, `COMMIT` and
`ROLLBACK` are statements and appear as `db BEGIN`, `db COMMIT`, `db ROLLBACK` beneath the use-case
span, which already says how the run ended. A request that streams (server-sent events) is exempt
from the slow rule of section 7, since it is long by design.

### 6.2 An application's own

```
Go    ctx, span := trace.Start(ctx, "price order", trace.String("orders.channel", channel))
      defer span.End()
      span.Fail(err)          // status ERROR, the error's message cut to 200 characters
```

A span not ended when its parent ends is ended with it and logged at WARN once per span name.

### 6.3 Attributes

Attributes follow the OpenTelemetry semantic conventions where one exists (`http.request.method`,
`http.route`, `http.response.status_code`, `db.system.name`, `db.namespace`, `server.address`,
`error.type`) and otherwise start `fw.` (`fw.client`, `fw.application`, `fw.correlation_id`,
`fw.usecase.outcome`, `fw.usecase.code` (the error code of a run that was refused),
`fw.dispatch.job_id`, `fw.dispatch.event_type`, `fw.dispatch.result` (`ack`, `defer`, `reject`),
`fw.job.code`, `fw.job.instance_id`, `fw.job.outcome`, `fw.loop`, `fw.lock.key`,
`fw.http.service`, `fw.http.path` (the path template), `fw.http.attempt`, `fw.db.instance`).

What a span **never** carries, whoever makes it: the values bound to a query's placeholders, a request or response body, a
query string, an `Authorization` or cookie value, an e-mail address, a `Secret`. These are the HTTP
client contract's rules for failure messages, applied to attributes. The principal's id is carried
(`fw.principal`); a name is not. An attribute value is cut to 200 characters (`db.query.text` to
4000). A span holds at most 32 attributes and 32 events; more are dropped and counted.

**A span is `ERROR`** only for something unexpected: a `5xx` answer or a panic on a request; a
transport failure, a time-out or a `5xx` on an outgoing call; a use case that returned an error
that is not one of its expected outcomes; a statement or commit that failed for a reason other than
a conflict the runner retries; a dispatch handler or a job that returned an error. A `4xx`, a
validation failure, a business rule, `NotFound`, `NoChange` and a nack are outcomes, recorded as
attributes, and are not errors.

**The message of a span the framework makes is never an error's own text** (amended 2026-12-03),
because that text can repeat data a span must not carry: a server's message quotes a bound value, a
transport error names an address. The message is fixed by the framework (`answered 503`,
`SQLSTATE 22P02`, `could not connect`, `the handler failed`, `the run failed`) and the error's Go
type is `error.type`. An application's own `span.Fail(err)` (section 6.2) records the error's text,
and what that text holds is the application's to decide. A statement that failed with a conflict the
runner retries (SQLSTATE class 40) or a constraint (class 23), or because its caller was cancelled,
is not an error; its SQLSTATE is still recorded (`db.response.status_code`).

### 6.4 Database statements

The pool's tracer makes a span and feeds the metrics of section 10 for every statement. The name
comes from the generated query's `-- name:` comment when the statement text starts with one (sqlc
writes it in Go, the checked-SQL generator in Java), so it is a fixed set from code; any other
statement is named by its first keyword (`SELECT`, `INSERT`, ...). The span carries the
**statement text with its placeholders** (`db.query.text`), which is what covers a dynamic query that has no name, and **never the values
bound to them** (ruling 5): the text of a parameterised statement holds no customer data, the values
do. A statement built by joining values into its text is a defect the checked-SQL rules already
refuse. `tracing.database: false` turns the spans off and leaves the metrics.

*Amended 2026-12-03, from the Java build.* **A batch is one statement**: one span and one timing for
the whole batch, with `db.operation.batch.size` (how many statements were sent). Its name is the
name its statements share, else `OTHER`; its text is their distinct texts in the order they were
added, joined with `; `. An empty batch is nothing. A failed batch is failed by its first error. **A
copy** (`CopyFrom` in Go) is one statement named `COPY`, whose text names the table and the columns
and never a row. The Go build of the same morning traced neither, so the outbox insert, which is a
batch, had no span and no timing; both were added the same day.

## 7. What is kept

With an exporter configured, every local part is recorded in memory and the decision is made when
its root ends (ruling 4). The timings of section 10 are metrics and cover everything regardless.

A local part is **kept** when any of these holds:

1. **It failed:** any span in it is `ERROR` (section 6.3).
2. **It was slow:** its root lasted at least `tracing.slow-threshold` (default `2s`; `0` turns the
   rule off).
3. **It is in the share:** the trace id falls inside `tracing.sample-ratio` (0 to 1, default `0.1`).
   The decision is a function of the trace id alone, so every service with the same ratio keeps the
   same traces and a kept successful trace is whole.
4. **An operator is looking:** the flag `tracing-capture` is on for the part's client (below).
5. **The caller asked and may:** the request carried `X-Trace-Keep: 1` and its principal holds
   `{application}:admin:tracing:capture`; without the permission the header is ignored.
6. **A verified caller kept it:** the incoming `sampled` flag is set **and** the caller is one the
   application verified: a dispatch delivery or firing whose signature passed, or a request that
   presented a valid platform service token. From anyone else the flag is ignored, so an outside
   caller cannot turn capturing on for its own requests.

*Amended 2026-12-03, from the build.* A delivery is verified when its signature was checked or it
presented the receivers' configured bearer token; an unsigned delivery accepted because
`flowcatalyst.receivers.require-signature` is false proves nothing, and its flag is ignored. The
default `http.cors.allowed-headers` name `traceparent` and `tracestate`, and the default
`http.cors.exposed-headers` name `traceparent`, in both languages (owner ruling 2026-12-03;
[http](http.md) section 13.4).

Rules 3 to 6 are known while the part runs, and such a part writes `sampled` (`01`) on its outgoing
calls and outbox rows, so the services after it keep theirs. Rules 1 and 2 are known only at the
end: the part that failed or was slow is kept, and so is each caller that saw the failure, but a part
of the same trace that had already ended well in another process (the producer of an event whose
consumer failed) is kept only by rule 3. Its log lines carry the trace id. A deployment that wants
every failed trace whole sets the ratio to 1 and thins in its collector.

**The capture flag.** `tracing-capture` is a boolean flag the tracing module declares when the
application has the flags module: default off, `OPERATORS_ONLY`, never exposed to a client. It is
read through the flags' in-memory snapshot (refreshed every 30 seconds by default) from the part's
explicit `Context`, when the framework places the `Context` beside the span (section 9), so it can
be switched on for one client or for all. Without the flags module there is no such switch. A flag
has no expiry: `fw_tracing_capture_clients` (a gauge) says for how many clients it is on, so that an
alert catches one left on.

*Built in Go 2026-12-03.* The flags module declares the flag itself (`flags.TracingCapture`, added
by `flags.Declare`; an application that declares the key fails to start) and `flags.Build` hands it
to the tracer (`Boot.CaptureWhen`). `fw_tracing_capture_clients` counts the client overrides that
are on, and `fw_tracing_capture_all` is 1 when the flag is on for every client. A turn of
`EachClient` applies the switch for its own client.

**Bounds.** A local part holds at most `tracing.max-spans` spans (default 512); later ones are
dropped and counted and the root carries `fw.trace.truncated`. A root that has not ended after
`tracing.max-part-age` (default `10m`; a long scheduled job) is decided on what it holds then, and
its later spans are decided in groups as they end.

Ratios that differ by route, use case or client are not in this version; the rule is one function of
the part, so they are an addition, not a redesign.

## 8. Exporting

`tracing.exporter`, service configuration:

- **`none`** (default): ids are made, propagated and logged; no span is recorded. Tracing is off
  until a deployment names an exporter.
- **`otlp`**: spans are sent to `tracing.otlp.endpoint` (an absolute `http(s)` URL; `/v1/traces` is
  appended when the path is empty) as OTLP over HTTP, with `tracing.otlp.headers` (a secret; for a
  collector that wants a key) and the resource attributes `service.name` (the application's name),
  `service.version`, `deployment.environment.name` (`APP_ENV`) and `service.instance.id`.
- **`log`**: each finished span is one DEBUG line. Refused unless `APP_ENV` is `local` or `test`.

The `otlp` exporter is the framework's own, OTLP over HTTP with JSON, on the standard library, so
the core gains no dependency (ruling 1). The exporter is an interface (`Export(ctx, spans) error`,
`Shutdown(ctx) error`) that an application may implement and pass in code in place of the setting,
which is how the OpenTelemetry SDK's exporters are used by anyone who wants them. Rules for every
exporter:

- Kept spans go to a bounded queue (`tracing.queue-size`, default 2048). **A full queue drops the
  span** and counts it; ending a span never blocks and never fails the request.
- Batches of at most 512, sent every 5 seconds or when a batch fills; a failed send is retried twice
  with backoff and then the batch is dropped and counted. The exporter's own calls are not traced.
- At shutdown the queue is flushed within the drain, after the server stops accepting requests.
- Metrics: `fw_tracing_spans_total{result}` (`exported`, `not_kept`, `dropped_queue`,
  `dropped_send`, `dropped_part_limit`), `fw_tracing_parts_total{kept}` (`error`, `slow`, `share`,
  `capture`, `asked`, `caller`, `no`), `fw_tracing_export_duration_seconds`. Health `tracing`, informational: down after
  three failed sends in a row.

*Amended 2026-12-03 (found by the build).* The configuration has no fractional number kind, so
`tracing.sample-ratio` is declared as text holding a number from 0 to 1 and checked at start-up.
`tracing.otlp.headers` is one secret of `Name=value` pairs separated by commas. `tracing.otlp.endpoint`
carries no user, query or fragment, and an export error never repeats it. `service.version` is sent
when the application names one in code (`fw.WithVersion`); the framework has no other notion of a
version. `tracing.queue-size` is 1 to 1 000 000, `tracing.max-spans` 1 to 100 000,
`tracing.max-part-age` one second to a day, `tracing.slow-threshold` 0 to a day. An exporter given in
code (`fw.WithTraceExporter`) replaces the setting. The core claims the `tracing` component.

## 9. Logging

1. **Level.** `app.log.level`: `debug`, `info` (default), `warn`, `error`. Read at start-up; changing
   it at run time is not in scope (section 12).
2. **Format.** `app.log.format`: `json` (default) or `text` (allowed only when `APP_ENV` is `local`
   or `test`). One line per record on standard error, as today.
   Items 1 and 2 are Go only: a Java library logs through the SLF4J API, and the level and the
   format of a Java application are its logging backend's (section 15).
3. **Fields every line carries without the call site adding them**, when the call passes the
   request's context (`log.InfoContext(ctx, ...)` in Go):
   - `trace_id` and `span_id` of the active span;
   - the `Context`'s fields as `LogAttrs` writes them today (`client`, `correlation_id`, and when
     present `principal`, `principal_kind`, `application`, causation and execution ids). The
     framework places them beside the active span where it makes the `Context`: context resolution
     on a route, a receiver, a loop run, each turn of `EachClient` (ruling 3).
   A line logged without the context carries none of them, as today. `cx.LogAttrs()` stays and a
   line that passes both does not repeat a field.
4. **`module`** on every line from `Boot.Logger(module)`, as today.
5. **What is never logged** is unchanged: a `Secret` prints `Secret[****]`; the rules of each
   contract about addresses, tokens and bodies stand.
6. The static check (`fwvet`) gains a rule: inside a function that has a `ctx`, a log call without
   it is reported. *Built 2026-12-03 (`cmd/fwvet/logctx`):* a `slog` `Debug`, `Info`, `Warn` or
   `Error` call made directly inside a function with a named `context.Context` parameter. A call
   inside a function literal that has no such parameter is not reported, since the literal may run
   after the context it could see has ended. Test files are exempt. The framework's own 73 such
   calls were changed the same day.
7. **An error on a log line** (added 2026-12-03; built in Go, package `errlog`, and in Java,
   `ErrorLog` in `framework-core`, where the fields are SLF4J key-value pairs).
   Wherever the framework logs a failure (the use-case runner, the HTTP error mapping, a dispatch
   or scheduled-job handler, a loop run, a turn of `EachClient`) the line carries the same fields,
   and an application writes them with the same call (`errlog.Attrs(err)`; Java:
   `ErrorLog.add(LOG.atError(), failure)`):
   - `error`: the error's whole text, with the context added while it was returned (Java: the
     messages of the exception and of its causes, outermost first, joined with `": "`; for an error
     value, its message);
   - `error_type`: the type that failed, which is the first error in the chain that is not context
     added around another error (Go: not a `fmt.Errorf("...: %w")` wrapper; Java: not an exception
     that has a cause and whose class is exactly `RuntimeException`, `Exception`,
     `ExecutionException`, `CompletionException` or `UncheckedIOException`), so a database error
     under "loading order 7" is named as the database error;
   - the fields the error itself offers (Go: an error that implements `errlog.Fielder`; Java:
     `ErrorFields`, and the code, origin and cause of any `ServiceError`). The
     framework's errors offer `error_code`, `error_kind` (a use-case error), `error_origin` (the
     function, file and line that made the error; code, never data) and, when the error carries a
     cause that is kept out of its text, `error_cause` and `error_cause_type`.
   The message for the caller and the details are not repeated in these fields. Rule 5 stands: the
   error text was logged before this rule and nothing else about the request is added.
8. **One failure, one `ERROR` line** (added 2026-12-03; Go and Java). A failure is logged
   where the framework first catches it, and the error then says so (Go: a method
   `Reported() bool`; Java: `ServiceError.reported()`). The use-case runner logs every `INTERNAL` it returns; the HTTP error mapping
   logs a `5xx` it answers only when nobody did. An expected outcome (a `4xx`, a validation
   failure, a business rule, `NotFound`) is not logged at `ERROR` by anyone, as section 6.3 says of
   spans.

The access log line gains `trace_id` by rule 3 and, for a request that ended with an error,
`error_code` (the envelope's `error` value) and `error_origin` when the error has one, so an
expected outcome can be told apart and found in the code from the one line it has. It is otherwise
unchanged.

*Amended 2026-12-03 (found by the build).* The two settings apply to the framework's own logger. A
logger given in code is used as it is, level and format included; its lines still gain the fields
of rule 3. Fields are de-duplicated against the fields of the record and (amended later the same
day) against the fields a logger was derived with (`With`) outside a group, so a logger made with
`cx.LogAttrs()` and logged with a placed context names its client once.

## 10. Database metrics and profiling

- `fw_db_query_duration_seconds{database,query}` (a timer; `query` is the name of section 6.4, a
  fixed set from code) and `fw_db_query_errors_total{database,query}`. Pool gauges
  `fw_db_pool_connections{database,state}` (`idle`, `in_use`, `max`) and
  `fw_db_pool_wait_duration_seconds{database}`.
- Built in Go and in Java 2026-12-03: every statement is timed whether or not it is traced, and
  `fw_db_query_errors_total` counts what section 6.3 calls an error. (Java: section 15, "Database
  statements".)
- **Profiling** (built in Go 2026-12-03). `http.profiling.enabled` (default false) serves Go's `net/http/pprof` under
  `/debug/pprof/` behind the Prometheus endpoint's rule: `http.profiling.bearer-token` (a secret,
  required when enabled; compared as digests in constant time), `401` without it. Enabling it
  without a token is a start-up problem. Java has no equivalent in this contract.
  *Amended from the build:* the profiles are read from `runtime/pprof` and `runtime/trace`
  directly and `net/http/pprof` is not imported, because importing it registers its handlers on
  `http.DefaultServeMux`, where an application that serves that mux would expose them without the
  token. Served: `heap`, `allocs`, `goroutine`, `block`, `mutex`, `threadcreate`, `profile`
  (`?seconds=` 1 to 60, default 30) and `trace` (`?seconds=` 1 to 30, default 1); no index page,
  `cmdline` or `symbol`. A profiling request is exempt from the slow rule.

## 11. What the platform must provide

1. The `traceparent` and `tracestate` fields on its batch items and deliveries, read by its outbox
   processor from the row's `headers` column (section 5).
2. `traceparent` on the answers of its own API, so a failed platform call can be found.
3. Later, and not in this version (ruling 6): its own spans (ingest, fan-out, the router's delivery
   attempt), which would show where the time a job waited went. Until then that time is the gap
   between the producer's span and the receiver's.

## 12. Not in scope

- **Metrics through OpenTelemetry.** Metrics stay the framework's registry and Prometheus writer.
- **Logs through OpenTelemetry.** Logs stay lines on standard error; the collector ships them.
- **A logging service.** Collecting, storing and searching logs is the deployment's, not the
  framework's and not the platform's (owner rule 2026-12-03: the platform takes only what is
  genuinely shared or needs central control).
- **Changing the log level at run time**, per-module levels, and keep rules per route, use case or
  client (section 7).
- **A table of measurements in the application's database.** Timings are metrics and detail is a
  trace in the deployment's trace store; the framework does not write either to PostgreSQL.
- **Request and response bodies, and the values bound to a statement**, on a span, under any switch.
- **Baggage** (`baggage` header): business data travels in the `Context` and in events.
- **Automatic instrumentation** of third-party libraries.
- **Rust.** (Java's mechanism for the active span was settled with its build: section 15.)

## 13. Owner rulings (2026-12-03)

1. **The exporter is the framework's own, behind a public interface** (section 8).
2. **A delivery continues the producer's trace; after one hour it starts a new trace that links
   back** (section 5).
3. **Log lines take the trace and `Context` fields from the request's context** (sections 4 and 9).
   This is a framework use of a context value for plumbing only; `fw.Context` stays explicit.
4. **What is kept: all three.** Timings for everything as metrics; every local part recorded and
   kept when it failed, was slow, or falls in the share (default 0.1); a capture flag per client read
   through the feature flags; a keep header for a caller with the permission (section 7). The owner's
   first proposal, off until switched on, is the default in effect (`tracing.exporter: none`) and the
   capture flag; on its own it would show nothing that happened before the switch.
5. **A statement's span carries its name, its duration and its text with placeholders, never the
   bound values** (section 6.4).
6. **The platform passes the context through and makes no spans in this version** (sections 5
   and 11).

## 14. Open questions

None. The questions of the proposal were answered on 2026-12-03 (rulings 1 to 6).

## 15. Java (built 2026-12-03)

The Java side is a port of this text and of `go/trace`: package `io.flowcatalyst.framework.trace` in
`framework-core`, on the JDK, SLF4J and JSpecify alone. The wire format (section 2), the keep rule and
its bounds (section 7), the queue and the OTLP body (section 8), the settings with their defaults and
bounds, the metric names, the span names and the attributes of section 6 are the same as Go's. What
follows is what Java does in its own way, and what it does not do.

**The active span.** It travels in a `ScopedValue`, never in a `ThreadLocal`, and the `Context` gains
no trace field. The framework binds it where Go puts the span in `ctx`: around the whole pipeline of
a request, a use case, a dispatch handler, a firing, a loop run, a turn of `PerClient.each`.

- An application's own span is `Trace.call(name, span -> ...)`, or `Trace.run` for a body that
  returns nothing: an `INTERNAL` span beneath the active one, bound for the body and ended when the
  body returns or throws. With no active span the body runs with a span that does nothing; the call
  never fails for a reason of its own.
- `Trace.current()` is the active span (one that does nothing when there is none) and
  `Trace.context()` its context.
- A thread started inside a span does not inherit it. Work handed to another thread is bound there
  with `span.call(...)` or `span.run(...)`; without that it is outside the trace. The framework does
  this for a dispatch handler and a scheduled job, which run on threads of their own.
- The tracer is built by the core and provided through the service graph (`app.get(Tracer.class)`);
  there is no global tracer. A root is `tracer.root(kind, name, origin)`, which the framework's
  entry points call; application code has no need of it.

**Log fields.** `trace_id` and `span_id`, and the `Context`'s fields where the framework places a
`Context` (`ContextPlacement.place`), are written to SLF4J's `MDC` while the span is bound and put
back as they were afterwards. The `MDC` is decoration: nothing is read back from it, and a backend
whose `MDC` does nothing (slf4j-simple) prints none of them. Whether a line shows them is the
backend's layout. The placed fields belong to the span: a child started afterwards has them, and the
request's access line carries them too.

**The application's name.** `App.builder().name(...)` (and `.version(...)`) are new: the name is sent
as `service.name` and makes the keep permission `{name}:admin:tracing:capture`. The `otlp` exporter
without a name is a start-up problem. Without a name there is no such permission and `X-Trace-Keep`
is ignored. `App.builder().traceExporter(...)` is Go's `fw.WithTraceExporter`.

**The capture flag.** `Flags.TRACING_CAPTURE`, added by `FlagsModule` after the application's flags;
`FlagsModule.builder().flag(...)` refuses the key. The module gives the switch to the tracer
(`Tracer.captureWhen`), which asks it with the client's id where the `Context` is placed.

**Database statements** (sections 6.4 and 10; owner ruling 2026-12-03: hand-written wrappers).
Go has one seam, the tracer of the pgx pool. JDBC has none, so `framework-database` wraps what it
hands out: `Database.dataSource()` returns the HikariCP pool behind `TracedDataSource`, whose
connections are `TracedConnection`, whose statements are `TracedStatement`,
`TracedPreparedStatement` and `TracedCallableStatement`. Each is a plain class that implements the
JDBC interface and passes every method on to the pool's own object: no `java.lang.reflect.Proxy`, no
bytecode, no library. Because the wrapping is where the data source is handed out, it sees every
statement run through it: the use-case runner's transaction, the outbox insert, the repositories,
the code generated from checked SQL, the framework's own modules, migrations and an application's
own JDBC.

- *The span* is Go's: `CLIENT`, named `db {query name}`, beneath the active span, with
  `db.system.name` (`postgresql`), `fw.db.instance`, `db.query.text`, `db.namespace` and
  `server.address`; on a failure `db.response.status_code` (the SQLSTATE), the message
  `SQLSTATE {state}` or `statement failed`, and `error.type` (the exception's class). The text is
  what was given to `prepareStatement` or `execute`, with its `?` placeholders. No setter's value is
  kept by a wrapper or given to the code that makes the span, so a bound value cannot reach one; an
  exception's own text, which the driver fills with the values, is never recorded. `db.namespace`
  and `server.address` are read from the instance's JDBC URL (its database and its host, nothing
  else of it); a URL that names several hosts gives no `server.address`.
- *One span for each execution:* `execute`, `executeQuery`, `executeUpdate`, `executeLargeUpdate`.
  The span ends when the call returns; rows are read from the driver's own `ResultSet`, which is
  not wrapped, so reading costs nothing more. (With the driver's default fetch size the rows have
  all arrived by then.)
- *A batch is one span* for each `executeBatch` or `executeLargeBatch`, with
  `db.operation.batch.size` (how many items; section 6.4, which Go follows since the same day). A batch of
  different statements added to a plain `Statement` is named for what they share, else `OTHER`,
  and its text is the statements joined with `; `. An empty batch makes no span.
- *The transaction's calls are statements:* `commit` is `db COMMIT`, `rollback` is `db ROLLBACK`,
  `setSavepoint` is `db SAVEPOINT`, `releaseSavepoint` is `db RELEASE`, each with a fixed text and
  never the savepoint's name. There is **no `db BEGIN`**: the driver sends `BEGIN` with the
  transaction's first statement, inside that statement's span.
- *What is an error* is section 6.3, read from the exception's SQLSTATE: class 40 and class 23 are
  outcomes. Java has no cancelled context; the cancelled caller is a statement on which the
  application called `Statement.cancel()` and which then ended with `57014`. A `57014` nobody asked
  for (the server's `statement_timeout`, the driver's query time-out) is an error.
- *The name* follows section 6.4: the `-- name:` comment, else the first keyword, else `OTHER`; a
  JDBC call escape (`{call ...}`, `{? = call ...}`) is `CALL`. Java's checked-SQL generator writes
  the comment as the first line of the text it generates ([checked SQL](checked-sql.md) section 3),
  so a generated query is named by its name in the span (`db findHeader`) and in the `query` label,
  as a sqlc query is in Go. The name is the one in the query file: lower camel in Java
  (`findHeader`) where sqlc's is upper camel (`FindHeader`). *Closed 2026-12-03 (owner ruling):* as
  first built that morning the generator did not write the comment, and a generated query was
  named by its first keyword (`db SELECT`).
- *The metrics* are Go's, with the same names, labels, help and buckets, recorded whether or not
  there is a span and whether or not `tracing.database` is on. `fw_db_pool_wait_duration_seconds`
  is the time `getConnection` took, a failed attempt included. `fw_db_pool_connections` is read
  from HikariCP's own `HikariPoolMXBean` when a connection is taken and when one goes back, as Go
  reads its pool, so between those moments it does not follow what the pool does on its own (an
  idle connection retired).
- *`unwrap` and `isWrapperFor`* follow the JDBC rule: asked for an interface the wrapper implements
  they answer for the wrapper, and for anything else they ask the pool's object, so
  `connection.unwrap(PGConnection.class)` (the `LISTEN` of the push listener and of the flag store,
  `COPY`) and `dataSource.unwrap(HikariDataSource.class)` work as before.
  `Statement.getConnection()` answers with the wrapped connection. `Database.dataSource()` is no
  longer an instance of `HikariDataSource`; code that cast it unwraps it.
- *Not seen:* what runs on an object reached with `unwrap`; the pool's own work on a connection
  (its check, its rollback of a connection returned with a transaction open); a commit made by
  `setAutoCommit(true)`; anything run from a `DatabaseMetaData`, whose `getConnection()` is the
  pool's, as is `ResultSet.getStatement()`. A data source an application builds itself is not the
  framework's and is not wrapped.
- *With `tracing.exporter: none`* a statement inside a request still makes a span that records
  nothing, as in Go; `tracing.database: false` makes none.

**What differs from Go.**

- *A streamed response.* Java writes a streamed body after the handler has returned, so the request
  span stays open until the body has been written, and the writer runs bound to it. A
  `text/event-stream` response is the stream of section 7 (never "slow"), decided from the content
  type; a writer that throws an unchecked exception is the error `the stream failed`.
- *The HTTP client.* `framework-httpclient` does not depend on the core, so the attempt's span is
  made through a seam (`ClientTracing`) that `framework-httpclient-module` implements. A client
  built without the module makes no spans and sends no `traceparent`.
- *Pushes.* Java's push outbox is its own table, `fw_push_outbox`, with no `headers` column: a push
  written inside a trace does not carry the context. Rows of `outbox_messages` do (section 5).
- *An exporter's time limit* is a `Duration` argument where Go passes a context.
- *The message of a use case's `INTERNAL`* is the error's kind, code and message, as Go's is; when
  the error has no cause, `error.type` is `UseCaseError`'s class name.

**Not built in Java.**

- *The profiling endpoints and the `fwvet` rule* (sections 9 and 10): Go only, by ruling.
- *`app.log.level` and `app.log.format`* (section 9): Go only.

**The CORS defaults** (owner ruling 2026-12-03; section 7 and [http](http.md) section 13.4). The
default `http.cors.allowed-headers` end with `traceparent` and `tracestate`, and the default
`http.cors.exposed-headers` end with `traceparent` (`CorsPolicy.DEFAULT_HEADERS`,
`CorsPolicy.DEFAULT_EXPOSED`), so a browser application that sends its own trace context passes the
preflight and can read the `traceparent` of the answer.
