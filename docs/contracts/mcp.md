# Contract: the MCP adapter

Status: **built in Go 2026-12-03** (`go/mcp`, with the in-process call of section 6 in `go/httpfw`),
for plan item N10, which the owner approved the same day, and **in Java 2026-12-04**
(`framework-mcp`, with the in-process call in `framework-http`; section 15). The points this
contract decides beyond that approval are listed in section 13 for the owner to confirm. The Go
endpoint is checked against the official MCP Go SDK's client (v1.8.0) in all four revisions
(`go/mcp/interop`, a module of its own so that the SDK is not a dependency of the framework); the
Java endpoint against the official MCP Java SDK's client (2.2.0) in the three revisions that client
speaks (`framework-mcp-interop`, a test-only module of the reactor, for the same reason). Built in TypeScript
2026-12-17 (`@seroni/mcp`: `mcpModule`, `tool`, `canonicalResource`; the route rule through `@seroni/http`'s
`forResource` and `ResourceResolver`), without a check against an official SDK's client.

*Amended 2026-12-04:* the endpoint accepts only a token issued for it (RFC 8707 resource
indicators), which the platform now issues (its MCP authorization specification,
`flowcatalyst-go/docs/mcp-auth-spec.md`, approved by the owner 2026-12-04, built on the platform's
branch `platform/mcp-auth`). Section 4.4 is the rule; the interim rule it replaces, the scope as the
audience, is retired. Section 4.5 declares the endpoint to the platform. Built in Go, then in Java
the same day (section 15).

An agent (a model with tools) can already call an application's HTTP API if someone writes it a
client. The Model Context Protocol (MCP) removes that step: the agent asks a server which tools it
has and calls them. This contract lets an application serve **some of its typed operations as MCP
tools**, with nothing new to keep true:

1. A tool is a typed operation the application already has (OpenAPI contract). It is named as a tool
   **explicitly, in code**. Nothing is exposed because it exists.
2. A tool call runs the operation's own route: the same context resolution, permission check,
   parameter and body validation, route middleware, handler, use case, event and audit row as the
   HTTP call. The adapter adds no second path to the data.
3. The tool's schema is the operation's schema, taken from the OpenAPI document.
4. The agent signs in through the platform, as a principal with its own roles. The adapter holds no
   credential and gives no tool to a caller without the tool's permission.

The platform's own MCP server serves the platform's data (event types, subscriptions, roles) and is
unrelated: an application's domain is the application's (owner rule: the platform takes only what
is genuinely shared or needs central control).

## 1. Who does what

| | The platform | The framework | The application |
|---|---|---|---|
| Identity | Issues the agent's token; holds its roles | Checks the token as for any bearer call | Declares roles that grant tool permissions |
| Tools | Nothing | Lists and calls them over MCP | Names which operations are tools, and describes them for an agent |
| Limits | Nothing | Requires a limit on the endpoint | Builds the limiter |
| Record | The audit rows and events it already receives | Log line, metrics and spans per call | Nothing |

## 2. A tool

A tool is declared from a typed operation with three things: the operation, a **name** and a
**description**.

- **Name:** `[a-z][a-z0-9_]{0,63}`, unique in the application. It is the name the agent sees and is
  chosen for an agent, so it is not derived from the operation id.
- **Description:** required, not blank, at most 1,024 characters. It is written for a model: what the
  tool does, when to use it, what it returns. The tool's `title` is the operation's summary.
- **Read-only unless marked.** A tool over a `GET` operation is read-only. A tool over any other
  method must be marked as one that **writes**, and a tool over `DELETE`, or one whose effect cannot
  be undone by another tool, as **destructive** (which implies writes). An unmarked tool over a
  method other than `GET`, a `GET` tool marked as writing, and an unmarked `DELETE` are start-up
  problems. A writing tool may also be marked **idempotent** when calling it again with the same
  arguments changes nothing more.
- **The operation must name a permission.** A tool over an operation without one is a start-up
  problem: an agent's reach is decided by roles, never by reaching the endpoint.
- **An operators-only operation cannot be a tool** in this version (start-up problem).
- At most 128 tools.

The annotations a client is shown follow from the marks: `readOnlyHint` (true for a read-only tool),
`destructiveHint` (true only when marked), `idempotentHint` (true for a read-only tool and for one
marked), `openWorldHint` false. They are hints for the client's user interface; the permission check
is what protects the data.

### 2.1 Arguments

A tool takes one JSON object:

- each **path parameter** of the operation, by its name, required;
- each **query parameter**, by its name: required, optional, or with its default as the operation
  declares it; a list parameter is a JSON array;
- **`body`**, the operation's request body, when it has one, required.

A path and a query parameter with one name, or a parameter named `body` on an operation that has a
body, are start-up problems. The object's schema is closed (`additionalProperties: false`).

The schema of each part is copied from the OpenAPI document: a parameter's `schema`, the body's
schema, with every `#/components/schemas/X` it reaches placed under `$defs` and referenced as
`#/$defs/X`. OpenAPI 3.1 schemas are JSON Schema 2020-12, which is MCP's default dialect, so nothing
is translated. Types the document cannot describe are already a start-up problem (OpenAPI contract).

The adapter does not validate arguments against the schema. It turns them into the HTTP request
the operation expects and the route validates them as it always does, so there is one validator:

- a path or query value given as a JSON string, number or boolean is sent as its text; any other
  JSON value there, an unknown argument, a missing `body` or path parameter is refused by the
  adapter as `VALIDATION`, in the form of section 2.3;
- `body` is sent as the request body, as given.

### 2.2 Results

- An operation answered with a body: the tool result's `content` is one text block holding the
  response JSON. When the response schema is an object, the tool also declares it as `outputSchema`
  (with `$defs` as above) and the result carries the same JSON as `structuredContent`.
- An operation answered `204`: one text block, `Done. The operation returned no content.`
- A result larger than `mcp.max-result-bytes` is not returned. The tool result is an error with the
  code `RESULT_TOO_LARGE`, saying that the operation ran and that a narrower request (a filter, a
  smaller page) is needed. For a writing tool the write has happened; the message says so.

### 2.3 Failures

MCP separates protocol errors from tool execution errors, and tells clients to give the second kind
to the model so that it can correct itself. The adapter follows that:

- **Any answer of the operation that is not its success status** is a tool execution error: the
  result has `isError: true` and one text block holding the framework's error envelope as the HTTP
  call would have returned it (`{"error":"ORDER_NOT_OPEN","message":"...","details":{...}}`). This
  covers validation (`VALIDATION` with the field details), business refusals, not found, a conflict,
  a rate limit of the operation's own, and `INTERNAL` (whose message says nothing of the cause, as
  on HTTP). When the answer carried `Retry-After`, a second text block says `Retry after N seconds.`
- **A protocol error** is a JSON-RPC error: an unknown tool or a malformed call (`-32602`), an
  unknown method (`-32601`), malformed JSON (`-32700`), not a request (`-32600`).
- A tool the caller lacks the permission for is answered at the HTTP level (section 4.3), before
  the operation runs.

## 3. The endpoint

One endpoint per application, `POST {mcp.path}` (default `/mcp`), speaking MCP's Streamable HTTP
transport with JSON responses only. The adapter is its own implementation on the standard library;
it does not take an MCP SDK into the framework.

### 3.1 Protocol revisions

The endpoint serves the revision **2026-07-28**, which has no sessions and no handshake, and the
revisions **2025-11-25**, **2025-06-18** and **2025-03-26**, which open with `initialize`. The two
are told apart per request, as the 2026-07-28 revision describes for a server of both eras: a
request whose `params._meta` carries `io.modelcontextprotocol/protocolVersion` is served by the
2026-07-28 rules; any other by the older rules. The endpoint keeps **no state between requests** in
either case: it issues no `Mcp-Session-Id` and ignores one it is sent.

(The facts below were read from the published specification and checked against the official Go
SDK v1.8.0 on 2026-12-03.)

### 3.2 Methods

| Method | Answer |
|---|---|
| `server/discover` | `supportedVersions` (2026-07-28 first), `capabilities: {"tools":{}}`, `instructions` when the application gave any, `ttlMs` 300000, `cacheScope` `public` |
| `initialize` | The requested `protocolVersion` when it is one of the three older revisions, else `2025-11-25`; `capabilities: {"tools":{}}`; `serverInfo`; `instructions` |
| `notifications/initialized`, any other notification | `202`, no body |
| `ping` | `{}` |
| `tools/list` | The tools the caller holds the permission for, in the order declared. No pages: a request with a `cursor` is `-32602` `Invalid cursor`. By the 2026-07-28 rules also `ttlMs` 300000 and `cacheScope` `private`, since the list depends on the caller |
| `tools/call` | Section 2 |
| anything else | `-32601` |

`serverInfo` is `{"name": the application's name, "version": the version given to the adapter}`. By
the 2026-07-28 rules every result carries `resultType: "complete"` and `serverInfo` under
`_meta["io.modelcontextprotocol/serverInfo"]`.

Not served: resources, prompts, sampling, elicitation, tasks, subscriptions, logging, completion.
The adapter never asks the client for input, so a tool result is always complete.

### 3.3 HTTP rules

- `GET` and `DELETE` on the endpoint are `405`. No stream is ever opened; every answer to a request
  is one `application/json` object.
- The body is one JSON-RPC message. An array (a batch) is `-32600`. A message with `result` or
  `error` and no `method` (a client's response) is accepted with `202` by the older rules and
  refused with `400` by the 2026-07-28 rules.
- By the 2026-07-28 rules: the `MCP-Protocol-Version` header must equal the version in `_meta`,
  `Mcp-Method` must equal the method, and for `tools/call` `Mcp-Name` must equal the tool's name
  (plain, or in the specification's Base64 form); a missing or different one is `400` with `-32020`.
  A version the endpoint does not serve is `400` with `-32022` and `data.supported`. A missing
  `io.modelcontextprotocol/clientCapabilities` is `400` with `-32602`. An unknown method is `404`.
- By the older rules: a `MCP-Protocol-Version` header that names a revision the endpoint does not
  serve is `400`; an absent one is accepted. An unknown method is `200` with the JSON-RPC error.
- **Origin.** A request that carries an `Origin` header is refused with `403` unless the origin is
  listed in `mcp.allowed-origins` (default: none). Agents that are not browsers send no `Origin`.
- The request body limit is the server's (`http.max-body-bytes`).

## 4. Signing in

The endpoint is an OAuth resource server; the platform is the authorization server.

### 4.1 The caller

- Every request must carry `Authorization: Bearer <token>`. A request without it is `401`, whatever
  else it carries: a session cookie or a field-worker token never opens this endpoint.
- The token is checked by the application's context resolver as on any other route
  (sessions-and-login contract, section 5.6), except its audience, which must be the endpoint
  (section 4.4). The `Context` it yields (client, principal, permissions) is the one the operation
  runs with. The client the agent acts for is chosen as the
  application's client selector chooses it for any bearer call.
- **Two ways for an agent to hold a token, both existing platform features:**
  1. *An agent of its own* (the plan's "principal of its own"): a platform service account with
     roles, which takes a token with the client-credentials grant and `resource` set to the
     endpoint's URL (`mcp.public-url`). This is MCP's `oauth-client-credentials` extension with a
     client secret. Its calls are audited under the service account's principal.
  2. *An agent acting for a person:* the person signs in at the platform through an OAuth client
     (one an operator registered for the agent application, public, PKCE, with API access to this
     application; or, where the platform's operator switched them on, a Client ID Metadata
     Document), with `resource` set to the endpoint's URL. Calls are audited under the person's
     principal.

### 4.2 Discovery

- `GET /.well-known/oauth-protected-resource{mcp.path}` and `GET /.well-known/oauth-protected-resource`
  answer the protected resource metadata (RFC 9728), without authentication:
  `resource` (the canonical form of `mcp.public-url`, section 4.4), `authorization_servers` (one:
  `mcp.authorization-server`, the platform's issuer, the only authorization server),
  `scopes_supported` (the endpoint's permission and each tool's, without duplicates, in tool order),
  `bearer_methods_supported: ["header"]`, `resource_name` (the application's name).
- Every `401` from the endpoint carries
  `WWW-Authenticate: Bearer resource_metadata="{origin of the canonical mcp.public-url}/.well-known/oauth-protected-resource{mcp.path}"`.

### 4.3 Permissions are the scopes

The platform puts a principal's permissions in the token's `scope`, and an agent may ask the
platform for fewer. So MCP's scopes and the framework's permissions are the same strings.

- **The endpoint's own permission:** `{application}:admin:mcp:call`. A caller without it is `403`
  on every method. A role that should reach tools grants it beside the tools' permissions, so an
  operator can see and remove agent access in one place. It stays required, but it no longer stands
  in for the audience rule (section 4.4): the audience decides which tokens may reach the endpoint,
  the permission which principals.
- **A tool's permission** is its operation's. `tools/list` shows only the tools the caller holds
  the permission for. `tools/call` of a tool the caller lacks the permission for is `403`.
- Every `403` for a missing permission carries
  `WWW-Authenticate: Bearer error="insufficient_scope", scope="<the permission>", resource_metadata="..."`,
  which lets a client that can ask its user for more do so.

### 4.4 The audience rule

MCP requires a server to accept only tokens issued for it. The platform issues such a token when the
agent names the endpoint as the `resource` (RFC 8707) of its authorization or token request: the
token's `aud` is then the endpoint's canonical URI and not the platform's issuer, and its roles and
`scope` are narrowed to this application's (the platform's MCP authorization specification,
section 3).

- **On the endpoint** (`POST {mcp.path}`), a bearer token is accepted only when its `aud`, a string
  or an array, equals or contains the canonical form of `mcp.public-url`. Everything else of
  sessions-and-login 5.6 still applies: `iss`, the signature, `exp` (with `nbf` and `iat`),
  `token_use` `api`, `sub`. A token whose audience is the platform's issuer was not issued for the
  endpoint and is refused there (`401`, with the challenge of section 4.2), as is a token for
  another resource and a resource spelled differently.
- **On every other route** the issuer stays the required audience, so a token issued for the
  endpoint opens nothing else of the application (and nothing of the platform, whose own check
  requires its audience too). A tool call runs the operation's route in process with the `Context`
  already resolved (section 6), so it is not checked a second time.
- **The protected resource metadata** (section 4.2) names the canonical URI as `resource` and the
  platform as the only authorization server. Its routes take no token.
- **The canonical form** is the platform's (its specification, section 2.2): the scheme and the host
  lower-cased, the default port (`:443` for `https`, `:80` for `http`) dropped, a path that is
  exactly `/` dropped, the rest of the path kept as given (no trailing-slash folding, no
  percent-decoding); no user information, no query, no fragment; `https`, or `http` on `localhost`,
  `127.0.0.0/8` or `[::1]`; at most 500 characters. The framework accepts a subset (printable ASCII;
  a host of letters, digits, `-`, `.` and `_`, or a bracketed IPv6 address; a port of digits; a
  path of RFC 3986 path characters with well-formed percent-escapes) and, for every URI it accepts,
  gives the platform's result. The shared vectors are `conformance/mcp/resource-uris.json`, checked
  case by case against the platform's function. `mcp.public-url` must be acceptable (a start-up
  problem otherwise), and `http` stays allowed only when `APP_ENV` is `local` or `test`.
- **The transition** (the platform specification's decision 10): `mcp.accept-issuer-audience`,
  `false` by default. While it is `true` the endpoint also accepts a token whose audience is the
  issuer, as service accounts held before they sent `resource`; the first such token is reported at
  `WARN` once per process, with the resource and the setting's name and no token data. Nothing else
  changes: the issuer is still never accepted for another resource, and no other route is affected.
  The setting exists for one release and **is removed in the release after next**.
- The adapter never sends the caller's token anywhere.

*Retired 2026-12-04:* until the platform had resource indicators, the rule was met by the scope: no
request passed the endpoint without `{application}:admin:mcp:call`. That permission stays required
(section 4.3) but no longer carries the audience rule.

Both languages put the rule on the route, not in the adapter: the endpoint is registered as a route
of its resource (Go `httpfw.ForResource(httpfw.ResourceAudience{...})`, Java
`RouteOptions.forResource(ResourceAudience)`), and the context resolver resolves it by the
resource's audience (Go `httpfw.ResourceResolver`, Java `ResourceResolver.resolveResource`, which
the auth module's resolver implements in both; TypeScript the route's `forResource` and
`ResourceResolver.resolveResource` of `@seroni/http`, implemented by `@seroni/auth`'s `BearerContextResolver`). A server with such a route and a resolver that cannot check the audience does not start, so a
resolver of the application's own never lets every token through by default. A resolver of the
application's own that adds its credentials and delegates the rest to the auth module's delegates
`ResolveResource` (Java `resolveResource`) to it as well.

### 4.5 Declaring the resource

The platform issues a token for a resource only once the resource is registered to the application
(its specification, section 2.1), so the endpoint is declared with the application's other
definitions:

- While `mcp.enabled` is `true` and the flowcatalyst module is enabled, `sync` (and sync on boot)
  sends `POST /api/applications/{application}/resources/sync` with
  `{"resources":[{"uri": the canonical mcp.public-url, "name": "{application} tools"}]}`, as the
  category `RESOURCES`, **after every other category**. The platform answers the shared sync result;
  its `syncedCodes` are the canonical URIs. A dry run reports the URI and sends nothing. Go passes
  the MCP declaration to the module: `flowcatalyst.Build(..., flowcatalyst.WithMCP(agents))`; Java
  gives the MCP module the flowcatalyst module's hook:
  `McpModule.builder(...).sync(PlatformResources.sync())`.
- **Disabled, nothing is sent.** The platform takes the payload as the set and deletes a resource
  that is not listed, so a process that does not serve the endpoint (a worker with `mcp.enabled`
  false) must not withdraw the resource another serves. Without the platform (`flowcatalyst.enabled`
  false) nothing is synced either.
- A refusal fails the category, as any sync failure does (the `sync` command exits `1`; sync on boot
  logs it at `ERROR` and the application continues), with a message that says what to do:
  `RESOURCE_TAKEN` (another application holds the URI: set `mcp.public-url` to the application's own
  address, or an operator resolves it), `RESOURCE_RESERVED` (the URI is on the platform's own
  origin), `RESOURCE_URI_INVALID`. Until the resource is synced, an agent's request for it is
  `invalid_target` at the platform.

## 5. The limit

The endpoint must have a rate limit: the adapter is built with a route middleware (a
`ratelimit` middleware keyed by principal is the usual one) and refuses to build without. A request
over the limit is `429` with `Retry-After` and the envelope, as on any route. Each MCP request
counts once, whatever its method. The limits an operation's own route carries apply to the tool call
as well.

## 6. How a call runs

For `tools/call`, after the checks of sections 3 and 4:

1. The adapter builds the operation's request from the arguments: the method and path with the path
   values, the query, the body.
2. It runs the operation's **compiled route** in process: the route's middleware and its handler,
   with the `Context` already resolved for the MCP request, the same correlation id and the same
   trace. A failure is mapped and logged by the framework's error mapping as for an HTTP request.
3. The response, held in memory up to `mcp.max-result-bytes`, becomes the tool result.

The in-process call is a seam of the HTTP layer for adapters over typed operations. An application's
handler does not call another operation through it; it calls the use case.

Not carried into the operation: global middleware (it ran for the MCP request), CORS, a second
access-log line.

## 7. Configuration and code

Service settings (configuration), component `mcp`:

| Key | Type | Default | Meaning |
|---|---|---|---|
| `mcp.enabled` | bool | `false` | Serve the endpoint. Off, its routes do not exist (`404`) |
| `mcp.path` | string | `/mcp` | Literal segments |
| `mcp.public-url` | string | `{auth.public-base-url}{mcp.path}` when the auth module is declared | The endpoint's public URL, and in canonical form the resource tokens name (section 4.4); required when enabled and there is no default. Acceptable as a resource: `https`, or `http` on a loopback host when `APP_ENV` is `local` or `test` |
| `mcp.authorization-server` | string | `auth.issuer` when the auth module is declared | The platform's base URL; required when enabled and there is no default |
| `mcp.accept-issuer-audience` | bool | `false` | The transition of section 4.4: also accept a token whose audience is the issuer. Removed in the release after next |
| `mcp.allowed-origins` | list | none | Origins a browser-based client may call from |
| `mcp.max-result-bytes` | int | `262144` | 1,024 to 4,194,304 |

Code: the tools, the instructions text, the version, the limit. Declared at declaration time, like
operations, so that the declaration-phase command **`mcp-tools`** can print the tool list (every
tool, as `tools/list` would answer a caller holding every permission) with no configuration or
database. An application commits that output and reviews its changes like its OpenAPI document.

Start-up problems, all reported together: the tool rules of section 2, a tool whose operation is
not declared, two tools with one name or over one operation, no limit, an enabled endpoint without
a public URL or an authorization server, a public URL that is not acceptable as a resource
(section 4.4).

## 8. Tracing, logs and metrics

- The MCP request is a request like any other: its `SERVER` span is `POST {mcp.path}`. The adapter
  adds `fw.mcp.method` and, for a call, `fw.mcp.tool` to it.
- The in-process call is one `INTERNAL` span, `call {METHOD} {pattern}`, with `http.route` and
  `http.response.status_code`; an answer of `500` or more makes it an error. The span is made by the
  HTTP layer's seam, which knows nothing of MCP, so the tool's name is on the request's span above
  it. The use case's span and the statements' spans hang beneath it.
- The `traceparent` MCP allows in `_meta` is not read: the HTTP header already carries the trace.
- One `INFO` line per `tools/call`: `tool call`, with `tool`, `operation`, `status`, `error_code`
  when it failed and `took_ms`. Arguments and results are never logged.
- Metrics: `fw_mcp_requests_total{method,outcome}` (`ok`, `error`, `refused`),
  `fw_mcp_tool_calls_total{tool,outcome}` (`ok`, `error`), `fw_mcp_tool_call_duration_seconds{tool}`.

## 9. The audit row

A writing tool's use case writes its audit row and events exactly as for the HTTP call, under the
principal of section 4.1. The row does not say that the call came through MCP: with an agent of its
own the principal says so, and for an agent acting for a person the log line and the trace do.
Recording the channel on audit rows would change the write-path contract and the platform's audit
record; it is left as an open question (section 14).

## 10. Security rules

1. No tool without a permission, no call without the endpoint's permission, no listing of a tool
   the caller cannot call.
2. Only bearer tokens, and only those issued for the endpoint (section 4.4). The caller's token is
   used to resolve its `Context` and is passed nowhere.
3. Tool descriptions and the instructions text are written by the application in code. Nothing a
   user stored is ever placed in them, so a record's content cannot become an instruction to every
   agent. What a tool returns is data, and an application that returns text written by its users
   returns it as fields of the response, as its HTTP API does.
4. An error result carries what the HTTP envelope carries and no more.
5. The endpoint is off unless configured on.

## 11. Not in scope

- Resources, prompts, sampling, elicitation, tasks, subscriptions and server-sent streams.
- The stdio transport.
- Tools that are not typed operations, and tools generated from every operation.
- An idempotency key for tool calls. A use case that must be safe to repeat takes a reference of the
  caller's in its command, as it would for any client that retries.
- Operators-only operations as tools.
- An MCP client (calling other servers' tools from an application).
- More than one endpoint per application.

## 12. What the platform must provide

Nothing for an agent of its own: service accounts, roles and the client-credentials grant exist.

For agents acting for a person and to follow the MCP authorization rules in full, the platform's MCP
authorization specification (approved by the owner 2026-12-04, built on the platform's branch
`platform/mcp-auth`, not yet on its main) provides all three items this section asked for:

1. ~~A token's audience per resource~~ **Provided** (its sections 2 and 3): protected resources
   declared by the application and synced, `resource` on the authorization and token requests, `aud`
   the resource. The adapter checks the audience (section 4.4) and declares the resource (4.5).
2. ~~Client ID Metadata Documents~~ **Provided** (its section 4), behind an operator switch, off by
   default; no dynamic client registration. Nothing changes in the framework: the client discovers
   the platform from the protected resource metadata.
3. ~~`/.well-known/oauth-authorization-server` and `iss` on the authorization response~~ **Provided**
   (its section 5). Nothing changes in the framework.

## 13. Decisions, confirmed by the owner 2026-12-03

The owner was asked decisions 2 and 4 with their alternatives (the tools' own permissions being
enough; service accounts only) and kept both as built. The rest were confirmed with them.

The plan's N10 row fixed: tools from typed operations, named in code, read-only unless marked, rate
limited, the same path as HTTP, the agent a platform principal. This contract adds:

1. Both protocol eras on one stateless endpoint (section 3.1).
2. The endpoint's own permission `{application}:admin:mcp:call` (section 4.3).
3. Off by default (`mcp.enabled`).
4. A person's token is accepted as well as a service account's (section 4.1).
5. ~~The scope as the audience rule until the platform has resource indicators (section 4.4).~~
   Retired 2026-12-04, when the platform issued tokens per resource: the audience is the endpoint
   (section 4.4), with the one-release transition the owner confirmed as the platform
   specification's decision 10 (2026-12-04).
6. No MCP SDK in the framework; the adapter is about 1,000 lines on the standard library.
7. Arguments nest the body under `body` rather than merging it with the parameters.

## 14. Open questions

1. Should audit rows record the channel a change came through (HTTP, MCP, a dispatch job, a
   scheduled job)? It needs a field in the write path and in the platform's audit record.
2. Should an agent of its own be a principal kind of its own on the platform (today `SERVICE`), so
   that roles and reports can tell agents from integrations?
3. ~~Java: the same contract; the tool declaration follows `Operation` in `framework-http`.~~
   Built 2026-12-04: section 15.
4. Withdrawing the resource: nothing is synced while the endpoint is disabled (section 4.5), so a
   resource stays registered on the platform after an application turns its endpoint off, and the
   platform gives operators no way to delete one. Tokens issued for it reach nothing (the endpoint
   is off), but a sync that withdraws it on purpose (an explicit command, or an empty set when the
   module is configured off everywhere) is not built.

## 15. Java

`framework-mcp` is the same contract over `framework-http`; what Java adds or spells differently:

- **Declaration.** `McpModule.builder(ApplicationCode application)` (module id and configuration
  component `mcp`; the application code names the endpoint's permission
  `{application}:admin:mcp:call`, the server's name and the metadata's `resource_name`), with
  `.tools(McpTool...)`, `.instructions(String)`, `.version(String)` (default `0`) and
  `.limit(Middleware<Request, Response>)` or `.limit(Provider<? extends Middleware<Request,
  Response>>)`, the second for a limiter built from the application's services (the Redis one). A
  tool is `McpTool.of(operation, name, description)`, marked with `.writes()`, `.destructive()` (which
  implies writing) and `.idempotent()`, values like everything else; the rules of section 2 are the
  same, with the markers' Java names in the messages.
- **The tools are checked from the declarations.** The module contributes its tools in `register`;
  the `mcp-tools [--out <file>]` command and the start-up check compile them against the operations
  the modules declared (`OpenApi.declare`) and the OpenAPI document of those operations, so a
  mistake is a start-up problem with the endpoint off as well.
- **The in-process call** (section 6) is `OperationCalls.call(Request outer, Operation<?, ?>
  operation, OperationCall call)` in `framework-http`, answering an `OperationResult` (status,
  headers, body, `tooLarge`). `OperationCall` carries the path values, the query, the JSON body
  (empty for none) and the most response bytes kept. A call that cannot be made (no route bound for
  the operation, a missing path value, a route that needs a `Context` called from a request without
  one) is a defect and throws, where Go returns an error. The inner request carries the outer one's
  attributes, as Go's carries the request context's values; the `Authorization`, `User-Agent` and
  `X-Forwarded-For` headers; and the outer correlation id.
- **The guard** of sections 3.3 and 4.1 (an origin that is not allowed, a `POST` without a bearer
  token, the challenge on every `401`) is a global middleware that acts on the endpoint's path only;
  the endpoint is a route behind the limit, and the metadata two `GET` routes.
- **The committed list.** `McpTesting.assertCommitted(AppBuilder, Path)` compares the list with the
  committed file in a unit test and rewrites it when run with `-Dmcp.update=true`. The file is
  written byte for byte as Go writes it (tab-indented, a final newline), so the Java and Go orders
  demos commit the same bytes and the Java test compares them.
- **The audience rule** (section 4.4). `framework-http` has the record `ResourceAudience(String
  resource, String issuerAllowedBy)` (`ResourceAudience.of(resource)` for no transition), the route
  option `RouteOptions.forResource(audience)` (or `.servingResource(audience)` on other options),
  and the interface `ResourceResolver extends ContextResolver` with `resolveResource(Request,
  ResourceAudience)`; `Routes.compile` reports a resource route under a resolver that is not one.
  `AuthContextResolver` implements it. `PlatformTokens.verifyResource(token, resource, alsoIssuer)`
  is the token check; `AccessToken` gained `resource` (null for a token issued for the platform),
  with the three-argument constructor kept. The canonical form is
  `ResourceUris.canonical(String)` in `framework-mcp`, a sealed `Accepted(uri)` or `Refused(reason)`,
  written without `java.net.URI` (which refuses some URIs Go's parser takes and keeps an upper-case
  scheme), so `mcp.public-url` is checked by the canonical form and the messages of the other checks
  are kept where they apply. The transition setting is `McpModule.ACCEPT_ISSUER_AUDIENCE`.
- **Declaring the resource** (section 4.5). `McpModule.Builder.sync(McpModule.Sync)` is the hook,
  as `MailModule.Builder.sync` is for mail types; `PlatformResources.sync()` in
  `framework-flowcatalyst` (which has `framework-mcp` as an optional dependency) is the one
  implementation and adds the category `DefinitionSync.Category.RESOURCES`, last.
  `McpModule.protectedResource(Config, ApplicationCode)` answers what is declared: a sealed `Off`,
  `Resource(uri, name)` or `Invalid(problem)`. Go's equivalent is `Declared.ProtectedResource`.
- **The official client.** The MCP Java SDK's client (2.2.0) speaks 2024-11-05 to 2025-11-25 and
  not 2026-07-28, so `framework-mcp-interop` checks 2025-11-25, 2025-06-18 and 2025-03-26 with it;
  the stateless revision is checked by the module's own tests, as in Go, and by the Go SDK against
  the Go endpoint, whose answers the Java tests pin to the same bytes.

