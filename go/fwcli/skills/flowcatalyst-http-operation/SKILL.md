---
name: flowcatalyst-http-operation
description: Use when adding or changing an HTTP route or JSON endpoint in an application built on the FlowCatalyst framework (Go `httpfw`, Java `seroni-http`, Rust `seroni-http` and `seroni-openapi-derive`, TypeScript `@seroni/http`, `@seroni/schema` and `@seroni/ratelimit`), such as a typed operation, its permission, request validation, error answers, an `Idempotency-Key`, a rate limit, and the committed OpenAPI document with the test that compares it.
---

# Adding an HTTP operation

A JSON endpoint is a **typed operation**: one value that states the method, the path, the
parameters, the body and its validator, the response, the permission and the expected failures. The
framework serves the route from it and writes the OpenAPI document from it, and the browser's client
is generated from that document. A handler reads. To write, it calls a use case (skill
`flowcatalyst-use-case`).

Full page: <https://docs.logres.io/framework/web/typed-operations-and-openapi/>.
Routes, errors, middleware, idempotency keys: <https://docs.logres.io/framework/web/http/>.
Rate limits: <https://docs.logres.io/framework/web/rate-limiting/>.

## Before you start

1. Find an operation of the same kind in the application and copy its shape. The orders example in
   the framework's repository has list, read and write operations (Go
   `go/examples/orders-demo/orders/api.go`, Java `OrdersApi` and `OrdersWeb` in
   `java/examples/orders-demo`, Rust `rust/examples/orders-demo/src/api.rs`, TypeScript
   `ts/examples/orders-demo/src/api/`).
2. Decide the id: `[a-z][A-Za-z0-9]*`, unique. It becomes the function name in the generated
   client. Do not rename an existing one.
3. Decide the permission, and each failure a caller can expect with its status and a stable code.
4. If the route writes, write the use case first.

## Which kind of route

| The endpoint | Write |
|---|---|
| JSON that a page, another service or an integration calls | a typed operation |
| A server-rendered page, or a native form post from one | a plain route (a form route for the post) |
| A file download, a feed, a stream, a redirect | a plain route |
| Health, metrics, the platform's deliveries, the SPA's files | nothing: the framework serves them |

## The operation

```go
var (
	// Orders is the order collection; Order is one order inside it.
	Orders = httpfw.NewGroup("/api/orders").Tag("orders").Permission(Read)
	Order  = Orders.Group("/{orderId}").Path(orderID).
		Error(404, "ORDER_NOT_FOUND", "there is no such order")
)

AddOrderLineOp = httpfw.Post[AddLineBody, OrderView](Order.At("/lines"), addLineRules).
		ID("addOrderLine").Summary("Add a line to an open order").Permission(Manage).
		Error(409, "ORDER_NOT_OPEN", "the order is cancelled and cannot change").
		Error(409, "STALE_AGGREGATE", "the order was changed by someone else; reload it and try again").Build()
```

A **group** (Go `httpfw.NewGroup`; Java, Rust and TypeScript not yet) holds what a domain's
operations share: the prefix, the tag, the read permission, the path parameter of an aggregate and
its `404`. The operation is still one value with its full path, `/api/orders/{orderId}/lines`.

| Step | Go | Java | Rust (`seroni-http`, `seroni-openapi-derive`) | TypeScript (`@seroni/http`, `@seroni/schema`) |
|---|---|---|---|---|
| Describe | `httpfw.Get`, `Post`, `Put`, `Patch`, `Delete`, `PostNoBody`, given a pattern or `group.At(suffix)` | `Operation.get`, `post`, `put`, `patch`, `delete` | `OperationBuilder::new(method, pattern, id)` -> `OperationSpec`; `#[derive(ApiSchema)]` on wire types | `route({ method, path, module, params?, query?, body?, response?, auth?, handler })` |
| Declare and bind | `web.Operations(...)`, then `rt.Bind(httpfw.Handle(op, h))` | `OpenApi.declare(...)`, then `routes.bind(op, h)` | `router.operation(spec, handler, RouteOptions::default())` (`Router::operation`) | `scope(opts, routes)` passed to `compileApp(...)` |
| Read the request | `in.Body`, `param.Value(in.Params)`, `fw.Context` | `r.body()`, `r.path(P)`, `r.query(P)`, `r.context()` | `req.json()`, `req.path_param(k)`, `req.query_param(k)`, `req.context()` | `ctx.body`, `ctx.params`, `ctx.query`, `ctx.context` |
| Answer | response value, or error | `Outcome.ok(v)`, `noContent()`, `failed(...)` | `json_response`, `no_content_response`, or `Err(HttpError)` | `ok(json(status, body))`, `ok(noContent())`, or `err(serviceError(...))` |

A request is checked in a fixed order before the handler runs: the context (`401`), the permission
(`403 FORBIDDEN`), every parameter (one `400 VALIDATION`), then the body (`415`, `400`).

## Choosing the answer to a failure

| The situation | Answer |
|---|---|
| A bad body or parameter | nothing to write: the validator and the typed parameters answer `400 VALIDATION`, naming every field |
| The use case failed | pass its error on: Go return `*usecase.Error`, Java `Outcome.failed(f.error())`, Rust `map_service_error(err)`, TypeScript return `res` (`err(ServiceError)`) |
| The use case changed nothing | not a failure: answer from the stored record. There is no event to read (Go `Changed()` is false, Java `UseCaseResult.Unchanged`, Rust `!committed.is_changed()`, TS `noChange`) |
| The handler itself refuses (no such record) | status and code: Go `httpfw.NewError(status, code, msg)`, Java `Outcome.failed(status, code, msg)`, Rust `HttpError::new(status, code, msg)`, TS `err(serviceError(status, code, msg))` |
| Anything unexpected | return or throw it: the caller gets `500 INTERNAL` and the cause is logged once, with the correlation id |

## What a route may also need

| The need | Add to the route |
|---|---|
| A client retries a `POST` (an offline queue) | `Idempotency-Key` middleware (Go, Java, Rust): Go `httpfw.With(keys.Middleware)`, Java `DatabaseIdempotencyStore` (`seroni-data`), Rust `idempotency_middleware` + `PostgresIdempotencyStore` |
| "How often may this caller do this?" | rate limit: Go `ratelimit.Middleware(..., ratelimit.Principal())`, Java `RateLimit.by(..., KeyResolvers.principal())`, Rust `seroni_ratelimit::rate_limit_middleware` + `principal()`, TS `rateLimitMiddleware` (`@seroni/ratelimit`) |
| One route takes a larger body than `http.max-body-bytes` | the route's own limit: Go `httpfw.MaxBody(n)`, Java `RouteOptions.none().maxBodyBytes(n)`, Rust `RouteOptions { max_body_bytes: Some(n), .. }`, TS `maxBodyBytes` on `route(...)` |

## Rules

- **A handler does not write.** It calls a use case: a row written in a handler has no version
  check, no event and no audit row.
- **Declare and bind in the same change.** An operation declared but not bound, bound but not
  declared, bound twice, or sharing an id stops start-up.
- **One group per collection or aggregate, in the domain's package.** Put what every operation of
  it shares on the group; never repeat the prefix, the tag or the aggregate's `404` on each
  operation. Never prefix routes when they are mounted: the path is fixed where the operation is
  written.
- **A write states its own permission.** A group's permission is the read permission; an
  operation that changes data names the permission it needs. A POST, PUT, PATCH or DELETE in a
  group with a permission that sets none is a start-up problem: the service does not start.
- **Each domain has one declare and one build** (`DeclareWeb` and `Web.Build` in the examples):
  the declare declares its operations and tools, the build binds them and adds its route table
  with `AddRoutes`. The application calls them one line per domain, in order; never register
  routes from `init` or a registry.
- **Every operation names a permission**, unless it is open on purpose. The check runs before the
  request is read, so a caller without it learns nothing. Never open a route with a feature flag
  in place of the permission.
- **The client comes from the `Context`**, never from the path, the query or the body, and every
  query filters on it. Answer another client's record as not found, so that its existence does not
  leak.
- **Name validated fields with the framework validator**: Go `validate.For` / `validate.FieldOf`
  (`validate.Bind`, `validate.BindOptional`), Java `Validator` in `io.logres.seroni.validate`
  (checked by `seroni-errorprone`), Rust `seroni_http::validate::Validator::<Body>::builder()`,
  TypeScript `@seroni/schema` (`Obj`, `Str`, `Int`, `Num`, `Bool`, `Arr`, `Opt`) + `all(...)`.
- **Constraints live in the body's validator and nowhere else.** The document and the browser's form
  read the same rules, so a second copy drifts. Share expected errors across use case and operation
  with Go `usecase.ErrorSpec` + `ErrorSpec(...)` on the operation builder.
- **Give the API its own view types.** Never return an aggregate: the document refuses types it
  cannot describe, and internal fields would reach the wire. In Go use `int32`, `int64`, `float64`
  and pointers with `omitzero`; in Java `@Nullable` means optional; in Rust derive `ApiSchema` and
  `Serialize`/`Deserialize` with `#[serde(rename_all = "camelCase")]` and `Option<T>` +
  `skip_serializing_if = "Option::is_none"`. Ids are strings.
- **Declare every expected failure** on the operation. A status that is not in the document is
  answered but logged at `WARN`, and the generated client does not know it.
- **An expected outcome is an error with a status and a code.** A plain error or exception becomes
  `500 INTERNAL`, which tells the caller nothing.
- **Keep customer data out of error text.** It is logged and recorded on the trace.
- **A `GET` changes nothing.** Clients, caches and agents treat it as safe to repeat.
- **An idempotency key belongs on a route that requires a context**, because it is scoped to the
  caller. It guards a client's retry only: the version check still guards concurrent edits. Use the
  PostgreSQL store in a deployed service: the memory store is one process.
- **Carry `version` on read views and check it on human edit operations.** Expose the aggregate's
  `version` in view DTOs and pass the caller's expected version into edit use cases (checked with
  `RequireVersion` / `requireVersion` / `require_version`), declaring `409 STALE_AGGREGATE` on the
  operation so concurrent screen edits cannot silently overwrite each other.
- **Key a limit by client or principal only on the route.** Global middleware runs before the
  context is resolved, and every request then shares one bucket.
- **Use the Redis limiter where the number matters** (sign-in, a promised limit, more than one
  replica), and deny on a store failure for a security limit. The memory limiter counts per process.
- **Never read a limit's numbers from the request.** The caller would choose its own limit.
- **Never edit the OpenAPI document by hand.** OpenAPI emission is built in Go, Java, and Rust (not
  yet in TypeScript): write it from declarations (`openapi` command, Rust `Router::emit_openapi`) and commit it.
- **Do not wrap the handler in a span or an access log of your own.** The framework makes the
  request's span and its log line. In Go, log with the `ctx` you were given.

## When you are done

- The document is regenerated and committed (`<app> openapi --out web/openapi.json`), and a test
  fails when it is stale: Java `OpenApiTesting.assertCommitted(app, path)` (`-Dopenapi.update=true`),
  Rust comparing `Router::emit_openapi` / `seroni_http::openapi::emit` against the committed JSON
  (as in `rust/examples/orders-demo/src/api.rs`), or Go below (`fwtest.OpenAPI(t, web)`).
- Tests cover the success answer, a `400` that names each bad field, each declared error, `403`
  without the permission and `401` without credentials (skill `flowcatalyst-testing`).
- The browser's generated client is regenerated from the new document.
- If agents should call the operation, see the skill `flowcatalyst-mcp-tool`.

```go
func TestTheCommittedOpenAPIDocumentIsCurrent(t *testing.T) {
	t.Parallel()
	app := NewApp(fw.WithEnvironment(map[string]string{}), fw.WithConfigDir(t.TempDir()))
	d := Declare(app, nil)
	doc, problems := d.web.OpenAPI()
	if len(problems) > 0 {
		t.Fatalf("the document cannot be written: %v", problems)
	}
	if !bytes.Equal(doc, web.OpenAPI()) {
		t.Fatal("web/openapi.json is stale: run `go run ./examples/orders-demo openapi --out examples/orders-demo/web/openapi.json` from go/")
	}
}
```
