---
name: flowcatalyst-mcp-tool
description: Use when exposing an existing HTTP operation of an application built on the FlowCatalyst framework to AI agents as an MCP tool (Go `mcp`, Java `seroni-http` `Mcp`, Rust `seroni-mcp` `McpServer`, TypeScript `@seroni/mcp` `mcpModule`), which means naming a tool, writing its description for a model, marking it as writing or destructive, the agent's role and permissions, the required rate limit, the `mcp.*` settings and the committed tool list.
---

# Exposing an operation as an MCP tool

A **tool** is a typed operation the application already has, plus a name and a description written
for a model. A tool call runs the operation's own route inside the process: the permission check,
the validation, the route's middleware, the handler, the use case and its audit row. There is no
second handler for agents, and you do not add one.

Full page: <https://docs.logres.io/framework/web/mcp-tools/>.
Typed operations: <https://docs.logres.io/framework/web/typed-operations-and-openapi/>.
The required limit: <https://docs.logres.io/framework/web/rate-limiting/>.

## Before you start

1. The operation exists as a typed operation, is declared with the HTTP module, names a permission
   and is not for operators only. If there is none, write it first (skill `flowcatalyst-http-operation`).
2. Decide that an agent should do this at all. Nothing becomes a tool because it exists.
3. Choose the name: `[a-z][a-z0-9_]{0,63}`, unique, chosen for an agent (`cancel_order`), not
   derived from the operation's id.
4. Find where the application declares its tools. Examples: Go `go/examples/orders-demo/orders/api.go`
   (`DeclareTools`) and `ordersweb/app.go`; Java `OrdersWeb` in `java/examples/orders-demo`; Rust `seroni-mcp`; TypeScript
   `ts/packages/mcp/test/rig.ts`.

## Naming the tools

At declaration time. Go (`d.agents = mcp.Declare(app, d.web)`):

```go
func DeclareTools(agents *mcp.Declared) {
	agents.Instructions("orders-demo holds a client's orders. Amounts are in cents.")
	agents.Tools(
		mcp.ToolFor(GetOrderOp, "get_order", "Read one order with its lines and its total, by the order's id."),
		mcp.ToolFor(PlaceOrderOp, "place_order",
			"Place a new, empty order for a customer. Returns the order; add its lines with add_order_line.").Writes(),
		mcp.ToolFor(CancelOrderOp, "cancel_order",
			"Cancel an open order, with a reason. A cancelled order cannot be opened again.").Destructive(),
	)
}
```

Java: `Mcp.declare(app, APPLICATION, tools)` with `McpTool.of(op, "cancel_order", "...").destructive()`,
mounted via `Mcp.builder(boot, decl).instructions(...).limit(...).mount(routes)`.
Rust (`seroni-mcp`): declare `McpModule` on `AppBuilder`, define tools with
`McpTool::for_operation(spec, "cancel_order", "...").destructive()` (or `.writes()`, `.idempotent()`),
build `McpServer` (`McpServerBuilder` with `.tools(...)`, `.rate_limit(...)` or `.rate_limiter(...)`)
and call `server.mount(&mut router)`.
TypeScript (`@seroni/mcp`): `tool(op, "cancel_order", "...").destructively()` (or `.writing()`,
`.idempotently()`), declared with `app.module(mcpModule({ tools, instructions }))`.

| The operation | Mark the tool |
|---|---|
| `GET` | nothing: it is read-only. Marking it as writing stops start-up |
| Any other method | `.Writes()` (Java and Rust `.writes()`, TypeScript `.writing()`) |
| `DELETE`, or an effect no other tool can undo (a cancellation) | `.Destructive()` (Java and Rust `.destructive()`, TypeScript `.destructively()`), which implies writing |
| A write that changes nothing more when repeated with the same arguments | add `.Idempotent()` (Java and Rust `.idempotent()`, TypeScript `.idempotently()`) |

The agent sends one JSON object: each path and query parameter by its name, and the request body
under `body`. It gets the operation's response JSON. A refusal comes back as a tool error carrying
the HTTP error envelope so the model can correct itself.

## Serving the endpoint

Go, in the build function, with the other route tables:

```go
agentBudget, err := ratelimit.NewMemory("mcp", ratelimit.MustPolicy(120, time.Minute, 30))
agentLimit, err := ratelimit.Middleware(agentBudget, ratelimit.Principal())
agentRoutes, err := d.agents.Build(b, mcp.Options{Limit: agentLimit})
tables := []*httpfw.Routes{mod.Routes(), rt, agentRoutes}
```

Java: `.limit(RateLimit.by(MemoryRateLimiter.create("mcp", new RateLimitPolicy(120, Duration.ofMinutes(1), 30)), KeyResolvers.principal()).build())`
on `Mcp.builder(boot, decl)`. Rust: pass a principal-keyed `seroni_ratelimit` middleware or `RateLimiter`
to `McpServerBuilder::rate_limit` / `rate_limiter`. TypeScript: `declared.build(boot, { operations, limit })`
with a principal-keyed `rateLimitMiddleware`; its `routes` go to the server.

The endpoint is off until `mcp.enabled` is true. `mcp.path` is `/mcp`. `mcp.public-url` (canonicalized
in Rust by `seroni_mcp::canonical_resource`) and `mcp.authorization-server` default from auth settings
and are required without them. `mcp.allowed-origins` lists browser client origins, and
`mcp.max-result-bytes` (262144) caps a result.

Declare the endpoint to the platform, or no agent can get a token for it: Go
`logres.Build(ctx, b, fcd, logres.WithMCP(d.agents))`, Java `.sync(PlatformResources.sync())`
on `Mcp.declare(...)`, Rust `McpServer::resource_definition` included in sync, TypeScript
`declared.protectedResource(boot)` in the definitions' `resources`. The sync sends the
canonical `mcp.public-url` as the application's resource while the endpoint is enabled.

## Who the agent is

| The agent | Signs in as | The audit row names |
|---|---|---|
| Works on its own | a service account on the platform, with roles, through client-credentials | the service account |
| Acts for a person, in that person's chat | the person, through an OAuth client the platform knows | the person |

Either way the agent asks the platform for a token with `resource` set to `mcp.public-url`. The
endpoint accepts only a platform bearer token whose `aud` is that URL in canonical form; a token for
the platform opens every other route and not this one, and a token for the endpoint opens nothing
else. Two permissions decide every call: `{application}:admin:mcp:call` for the endpoint, and the
operation's own permission for each tool. A caller is listed only the tools it holds the permission for.

## Rules

- **Never write a second handler, a private route or a separate data path for an agent.** It would
  skip the permission check, the validation and the audit row the operation has.
- **Name tools one by one. Never generate them from every operation.** Each tool is a decision
  about what an agent may do.
- **Do not validate or authorize again in front of a tool.** The route does both, so the tool and
  the HTTP call can never disagree.
- **A handler never calls another operation through `httpfw.CallOperation`** (Java
  `OperationCalls.call`, Rust `Request::call_operation_spec`). That is the seam for adapters such as
  this module. A handler calls the use case.
- **Write the description for a model**: what the tool does, when to use it, what comes back, what a
  common error means. Required, at most 1,024 characters.
- **Never put stored data in a description or in `Instructions`.** Anyone who can edit that record
  could then instruct every agent.
- **Make a role for agents** granting `{application}:admin:mcp:call` and exactly the tools'
  permissions. Never grant it through a wildcard or administrator role.
- **Never loosen the audience.** Do not serve behind a resolver that skips it (start-up refuses one
  that is not `httpfw.ResourceResolver`, Java/Rust `ResourceResolver`). `mcp.accept-issuer-audience`
  is a temporary transition: off by default, logged, and removed in the release after next.
- **Never add an API key or a credential of the endpoint's own.** The agent is a platform principal.
- **The endpoint needs a limit keyed by principal** when on. An agent in a loop calls far faster
  than a person. With more than one replica use Redis (`ratelimit/redisrl`, `RedisRateLimiter`).
- **A tool call can arrive twice, and there is no idempotency key for it.** Make operations safe to
  repeat via a caller reference in the request and a no-change outcome on repeat.
- **Keep `GET` operations free of effects.** The tool is announced as read-only.
- **Give list operations a page size and a filter**, and explain paging in the description. A result
  over `mcp.max-result-bytes` is refused after the operation ran.
- **Do not add an MCP SDK or an MCP client.** The module serves the protocol itself, tools only.

## When you are done

- The tool list is regenerated and committed (`<app> mcp-tools --out web/mcp-tools.json`), and a
  test compares it: Go `TestTheCommittedToolListIsCurrent`, Java `McpTesting.assertCommitted(app, file)`
  (`-Dmcp.update=true`), Rust `seroni_mcp::assert_committed` (`McpServer::manifest_json`),
  TypeScript `declared.toolsDocument()` compared with the file (the command is `toolsCommand()`).
- A test through the endpoint shows reach: which tools a role sees, and `403` for a tool outside the
  role. Mint tokens with `authtest.Provider.AccessToken` (Java `TestOidcProvider.accessToken`) with
  `aud` set to the endpoint's URL.
- The role for agents is in the application's definitions, and `mcp.enabled` is set where needed.
