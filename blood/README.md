# Seroni on Blood

Experimental. Built on Blood 0.0.25, which is a pre-alpha: do not run it in production.

For coding agents: [`skills/seroni-blood`](skills/seroni-blood/SKILL.md). `seroni new --lang blood`
writes it into the project, and `seroni skills update` replaces it with the one of a newer `fwcli`.

| Package | What it holds |
|---|---|
| `core` (`seroni`) | ids, errors, the request context |
| `config` (`seroni.config`) | declared settings, `.env` files, every problem at once |
| `data` (`seroni.data`) | use cases, the runner, the outbox, migrations; PostgreSQL |
| `data-settings` (`seroni.data.settings`) | the `database.instances.main.*` settings, as `logres init --framework` writes them, and the pool they ask for. A password goes out as it is only over TLS, with `sslmode=disable` in the URL, or to the developer's own machine when `APP_ENV` is `local` or `test` |
| `http` (`seroni.http`) | routes with their access rule, checked parameters and bodies, the error envelope, OpenAPI, rate limits, CORS, idempotency keys, the server |
| `background` (`seroni.background`) | how the loops beside the server are doing: a health check and metrics |
| `http-settings` (`seroni.http.settings`) | the `http.cors.*`, `http.metrics.*`, `app.metrics.*` and `app.health.*` settings |
| `auth` (`seroni.auth`) | the platform's tokens (RS256), browser sign-in, sessions, the rules against other sites, field workers |
| `auth-database` (`seroni.auth.database`) | sessions, and the used proofs of field workers, in PostgreSQL |
| `idempotency-database` (`seroni.idempotency.database`) | `Idempotency-Key`s in PostgreSQL |
| `locks`, `locks-database` | one holder at a time, with fencing tokens: in memory, or in the PostgreSQL table every language shares |
| `partitions` (`seroni.partitions`) | tables that only grow, cut into days, weeks, months or years, and dropped whole when they are old, or archived first |
| `doclinks` (`seroni.doclinks`) | a link in a mail that gives its holder one document, without a sign-in |
| `filesign` (`seroni.filesign`) | signed exports, as a file with a manifest or as one ZIP, and the check of signed files of others |
| `filesign-cms` (`seroni.filesign.cms`) | the check of files that a partner signed with CMS (PKCS#7), as SAP and OpenSSL do |
| `filesign-pgp` (`seroni.filesign.pgp`) | the check of files that a partner signed with OpenPGP, as GnuPG and SAP Integration Suite do |
| `protect` (`seroni.protect`) | fields about people that only their client's key opens, and erasure by destroying that key |
| `settings` (`seroni.settings`) | settings that differ from client to client |
| `flags` (`seroni.flags`), `flags-database` | feature flags: what the code declares, the rules by which an operator changes it, the PostgreSQL tables every language shares, and the API to change them |
| `redis` (`seroni.redis`) | rate limits, locks and feature flags that replicas share, in Redis or Valkey |
| `logres` (`seroni.logres`) | what the platform sends: signed deliveries of events and jobs, work done once for each job, scheduled jobs, the definitions that `sync` sends, the service's own account; topics and tickets for push |
| `logres-settings` (`seroni.logres.settings`) | the `push.*`, `workflow.*` and `metering.*` settings |
| `workflow` (`seroni.workflow`) | durable workflows in PostgreSQL: the states, their diagram, the engine, the repair |
| `logres-workflows` (`seroni.logres.workflows`) | the routes of the platform's wake-ups and of signed webhook links, the operators' API, and the repair beside the server |
| `process` (`seroni.process`) | process managers: flows that events of many systems move on; the graph, its diagram and the decisions |
| `metering` (`seroni.metering`) | what each client uses: records written with the change, and quota checks before the work |
| `clients` (`seroni.clients`) | which clients are served now: the registry, the gate in front of requests and deliveries, and the comparison with the platform |
| `clients-workflows` (`seroni.clients.workflows`) | the workflow runs of a client that leaves: in its export, and deleted by its purge |
| `logres-clients` (`seroni.logres.clients`) | the platform's answers about clients, and its announcements |
| `measure` (`seroni.measure`) | exact decimals, money in a currency, quantities in units, packaging, prices per unit |
| `longrun` (`seroni.longrun`) | long-running operations: work that a request starts and a person waits for, in steps, with progress, a cancel and a result |
| `logres-longruns` (`seroni.logres.longruns`) | the route of the platform's jobs for them, and a run on a page |
| `mcp` (`seroni.mcp`) | chosen routes as tools for AI agents, over the Model Context Protocol |
| `objectstore` (`seroni.objectstore`) | named values by key: in memory, in a folder, and the links with which a browser reads or writes one |
| `objectstore-s3` (`seroni.objectstore.s3`) | the same store in Amazon S3, on [blood-aws](https://github.com/adonm/blood-aws) (Apache-2.0) |
| `secrets` (`seroni.secrets`) | the credentials that a service holds for each client, by reference: from variables, files or memory, with a cache |
| `logres-secrets` (`seroni.logres.secrets`) | the same from the platform's encrypted configuration, with the operators' API and page for it |
| `aws` (`seroni.aws`) | the keys for AWS: from the environment, a profile, or a role (web identity, ECS, EKS, EC2) |
| `pages` (`seroni.pages`) | pages that the service renders, and `<fc-push>`, which updates an open one |
| `i18n` (`seroni.i18n`) | the texts of the pages in more than one language |
| `kit` (`seroni.kit`) | the components of `ui-kit/`, their style sheet and their icons |
| `metrics` (`seroni.metrics`) | counters, gauges and timers, in the text that Prometheus reads |
| `mail` (`seroni.mail`) | messages, and what is checked before one is sent |
| `mail-senders` (`seroni.mail.senders`) | the platform, SMTP or printing as the way out, and the `mail.*` settings |
| `examples/orders` | a small service with all of it |

## Run it

```sh
blood check
blood test                # the data tests need PostgreSQL: SERONI_TEST_DATABASE_URL
blood build orders.main -o ./orders-service
```

`logres init --framework` writes the database's and the platform's settings to `.env.local`. The URL may be `jdbc:postgresql://…`, with
`DATABASE_INSTANCES_MAIN_USERNAME` and `DATABASE_INSTANCES_MAIN_PASSWORD` beside it. A service in Blood does not run with `LOGRES_ENABLED=false`.

The example needs `DATABASE_INSTANCES_MAIN_URL`, `AUTH_ISSUER`, `AUTH_CLIENT_ID`, `AUTH_PUBLIC_BASE_URL` and
`AUTH_COOKIE_KEYS`, `PUSH_TICKET_KEY`, `LOGRES_CLIENT_ID`, `LOGRES_CLIENT_SECRET`, `LOGRES_RECEIVERS_SIGNING_SECRET` and
`LOGRES_SUBSCRIPTION_TARGET_BASE_URL`, `FILE_SIGNING_KID` and `FILE_SIGNING_KEY` (`openssl genpkey -algorithm ed25519`), in
`.env.local` or the environment, and `AUTH_CLIENT_SECRET` for a confidential client.

```sh
./orders-service openapi --out openapi.json    # needs no settings and no database
./orders-service sync --dry-run                # what the platform would be told
python3 examples/orders/e2e.py ./orders-service "$EMPTY_DATABASE_URL"
```

The second runs the service against a stand-in platform that signs real tokens: a whole sign-in, sign-out, and
the answers that must be refused.

## Use it in a project of your own

`seroni new` writes a service that works: sample items with three use cases, a review that the platform delivers later, sign-in, roles, `sync`,
OpenAPI, tests and CI. Its `package.blood` has every package and grant.

```sh
go run seroni.logres.io/go/fwcli/cmd/seroni@latest new shop --lang blood --app shop --title "Shop" --aggregate order --plural orders
```

This needs `fwcli` v0.22.0 or later. The template is `go/fwcli/_template/blood-service`, and `make -C go blood-template-check` makes three services from
it with the packages of the commit that is checked out. When a package that it uses changes, or the skill names something new, put the new commit in the template's
`package.blood` and `package.lock` before the next release of `fwcli`: a project gets the skill and that commit together.

On a developer's machine `make relay` (from v0.22.1) runs `logres outbox`, which takes events and jobs from the service's database to the platform.
Without it no review arrives. In an older project copy the target from a new one's `Makefile`.

To add the packages to a project that you have: there is no release yet, so name a commit of `main`. `path` is the package's folder, and `caps` what it may do:

```blood
Package {
    name: "shop"
    version: "0.1.0"
    entry: "shop.main"
    toolchain: "0.0.25"
    caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]
    deps: [
        Dep { name: "seroni.http", source: .Git { url: "https://github.com/logres-io/seroni.git", rev: "<commit>", path: "blood/http" }, caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio] }
    ]
    grants: [
        Grant { via: ["seroni.http", "http"], caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }
        Grant { via: ["seroni.http", "http", "schedule"], caps: [.Clock] }
        Grant { via: ["seroni.http", "http", "tls"], caps: [.Fs] }
        Grant { via: ["seroni.http", "http", "tls.io"], caps: [.Fs, .Net] }
        Grant { via: ["seroni.http", "seroni"], caps: [.Clock, .Random] }
        Grant { via: ["seroni.http", "seroni.trace"], caps: [.Clock, .Random] }
    ]
}
```

Use the same commit for every package of Seroni, and give each the `caps` of its own `package.blood`. `blood pkg lock` says which grants are missing, a few at a time: what a package that yours
uses may do is yours to approve. Read them before you copy them. `python3 blood/tools/outside.py` makes such a project and runs it.

Blood finds the packages by the `workspace.blood` at the top of this repository. After a change of `blood/workspace.blood`, run
`python3 blood/tools/outside.py --write`.

## SQL that is checked

Call `seroni.data.check_sql(mut db, ".")?` in a test, with a connection whose tables are those of your migrations. It has PostgreSQL read every
statement in the project's `.blood` files, tests left out, and runs none of them. `problems` names each table, column and type that is not
there, and each statement that binds another number of values than it asks for, with file and line:

```blood
let read = seroni.data.check_sql(mut db, ".")?
for p in read.problems { std.sys.Stdio.eprintln(p) }    // an assert does not show them
assert read.problems == []
```

It reads the text in `Statement.new(..)`, in a constant of the same package, and in the package's own
`fn sql(text: str) -> seroni.data.Statement`. A statement that only a run puts together is in `unread`: test it by running it. What type the
code reads a column as is not checked: `row.i64(1)?` of a text fails when it runs. `examples/orders/sql_tests.blood` checks all of this port's
own SQL.

## Sessions

Pick a store: `seroni.auth.database.Store(pool)`, `seroni.auth.Store.Memory` (one instance, or tests), or
`seroni.auth.Store.Cookie(keys)`, which keeps nothing on the server and so cannot revoke a copied cookie.
A session has roles and no permissions of its own: `seroni.auth.Permissions.ByRole(table)` says what each role
may do. It also counts for bearer tokens, which name permissions only when their caller asked for them, by name or
all with `scope=*` (Logres v0.57.0 and later). A token whose roles give nothing is named in the log once.

## Field workers

`seroni.auth.WithFieldWorkers(rules, base_url)` around the other callers accepts the platform's field tokens
(`Authorization: DPoP`), each with a proof made by the device's key. The application issues the nonces, from
`auth.cookie-keys`. `seroni.auth.FieldPermissions` says what a worker may do, by device mode or in a layer of your own;
the platform gives them nothing. Used proofs are remembered by `seroni.auth.database.FieldReplay(pool)`, or by
`FieldReplay.Memory` in a service that runs once.

`seroni.auth.field_worker(call)` gives the worker, the device and the session, and refuses anyone else.
`seroni.logres.require_live_field(issuer, call)` also asks the platform whether the sign-in still holds, for an action
that cannot wait ten minutes; it asks each time and keeps no answer. `delivery.field_revocation()` reads the platform's
events about suspended workers and revoked devices and sessions.

## Rate limits and CORS

`route.rate(seroni.http.Limit { name: "place-order", policy: seroni.http.per_minute(300), by: .Client })` limits a
route. `Limiters.Memory` keeps the budgets in one process: with several instances each has its own. `seroni.redis.Limits`
(below) keeps one for all of them. For a policy
that is looked up for each request, the handler calls `seroni.http.check_limit` itself.

CORS is off until `http.cors.allowed-origins` names an origin. Credentials are never allowed.

## Requests at once

`http.workers` handlers run at the same time, and what comes above that waits for a worker. So that slow work leaves workers for
the rest, limit how many of its requests run at once, with a layer after the one that has the routes:

```blood
seroni.http.WithAtOnce([seroni.http.AtOnce { name: "exports", most: 2, routes: ["exportOrders"], each: .Some(seroni.http.Each { by: .Client, most: 1 }) }])
```

What is too much is answered at once: `503 OVERLOADED`, or `429 CONCURRENCY_LIMITED` for the caller who has their share already,
both with `Retry-After: 1`. `most` must be less than `http.workers` to have any effect. The limit is for one process. For one that all
instances share, see [locks](#locks). A tool for agents is limited only when `WithAtOnce` comes before `WithTools`.

## Calls to other services

`seroni.http.send_out(cx, "billing", "/invoices/{id}", request)` calls a service, with the trace of `cx`. Provide
`seroni.http.Circuits.Memory(seroni.http.CircuitRules.default())` and it has a circuit breaker for each name: when half of the last calls failed
(at least 10 in a minute), the service is not called for 10 s, then tried with one call, and called again after three good
ones. Each new failure doubles the pause, up to 2 min. A failure is no answer, a time-out, or a 500, 502, 503 or 504.
`rules.with("billing", CircuitPolicy { .. })?` gives one service its own numbers, and `Circuits.Off` makes every call.

```blood
let answer = seroni.http.send_out(cx, "billing", "/invoices/{id}", move request) catch { e => fail e.refused() }
```

While the breaker is open the call fails with `CallError.CircuitOpen`, and `refused()` makes that a `503` with `Retry-After`. `send_out` sends
once. `CircuitsCheck(["billing"])` shows the breaker in `/health/ready` and never makes the service unready. The framework's own
calls do not go through a breaker, except the question about a quota.

`seroni.httpclient` adds services with a name: an address, times, a login and more attempts. Say what they are at the start, and call them by name:

```blood
let called = seroni.httpclient.checked([seroni.httpclient.Service {
    name: "billing", at: "https://billing.example.com/api", within_ms: 5000,
    login: .Credentials(seroni.httpclient.Grant { token_url: "https://login.example.com/token", client_id: "orders", secret }),
}])?
// provide { seroni.httpclient.Tokens.None } and in it { seroni.httpclient.Services.Of(called) }, both inside http.Client

let invoice = seroni.httpclient.receive<Invoice>(cx, "billing", seroni.httpclient.get("/invoices/{id}").param("id", id)) catch { e => fail e.refused() }
let answer = seroni.httpclient.send(cx, "billing", seroni.httpclient.post("/invoices").json(new).idempotency_key(key))?
```

- **Paths** are below the service's address and cannot leave it. A value of `param` is one segment, whatever is in it.
- **More attempts**: `GET`, `HEAD`, `OPTIONS`, `PUT` and `DELETE` are sent up to 3 times after no answer or a 429, 502, 503 or 504. A `POST` or `PATCH` only
  with an `idempotency_key` or `repeatable(true)`. It waits a random time that grows to 5 s, or what `Retry-After` says; when that is over 30 s the
  answer is given back at once. `Retry { .. }` changes this and `Retry.never()` ends it. The wait keeps the worker, so think of `within_ms` and `attempts` together.
- **Logins**: `Bearer`, `Basic`, `Key` (a header) and `Credentials` (OAuth client credentials). A token is kept until shortly before it ends, one task asks for a
  new one, and a `401` gets one more try with a new token. `Issued` asks `Tokens`: provide `seroni.logres.tokens.OwnToken` instead of `Tokens.None` to
  call the platform as this service. Use that login for the platform only, because whoever gets the token can act as the service.
- **Answers**: `send` gives any status. `receive` gives the JSON of a 2xx, ignores what the type does not have, and fails with `Why.Status` for the rest.
  A `Failure` never has a value, a header or the body, so it can be logged. `refused()` gives the caller a plain `500` and
  puts the reason in the log (`Refused.because` does that for a refusal of your own). A redirect is an answer like any other and is not followed.
- `Services.None` is for tests of a service that calls nobody. The example asks a courier where a parcel is: `examples/orders/courier.blood`.

Each attempt, also one of `send_out`, is a span and is counted: `fw_http_client_requests_total` and `fw_http_client_request_duration_seconds`.
`send_out` therefore needs `Metrics` and `std.sys.Clock`.

## Locks

`seroni.locks.Locks.take(service_key("nightly"), 60000)` gives a lease to one holder at a time, or `.None`. Refresh it in time, release it, and
let what the work writes to refuse a lower `fence` than it has seen. `seroni.locks.take_slot(key, 3, 60000)` does the same for at most three holders
across all instances, as for a partner who allows three calls at once; `wait_for_slot` tries for a while. Everybody must use the same number of slots.

## Idempotency keys

`route.once()` runs a request with an `Idempotency-Key` once; a repeat gets the first answer. The keys are kept by
`seroni.idempotency.database.Store(pool, KeyTimes {})`, in the table that the other languages use too. A repeat that
arrives while the first request runs waits up to 10 s for it and holds one of `http.workers` meanwhile, so a service
with few workers may want a shorter `wait_ms`.

## Groups of routes

`seroni.http.group("/orders", .Permission(READ))` holds what the routes of a domain share: the path, tags, typed path
parameters, errors, a body limit and a rate limit. `group("/{id}")` on it makes a group below it. A read takes the group's
access. A write must name its own: `post`, `put`, `patch` and `delete` have a parameter for it, so one without does not
compile. The document is the same as without groups.

## Redis

```blood
let server = seroni.redis.Server.open(url)?          // connects, so a wrong URL stops the start
defer seroni.redis.Server.close(move server)
provide { seroni.redis.Limits(server, seroni.redis.LIMITS), seroni.redis.Locks(server, seroni.redis.LOCKS) } { .. }
```

One standalone server, `redis://` or `rediss://`. Both layers take a key prefix; with the two constants the keys and
scripts are those of Go, Java, Rust and TypeScript, so copies in different languages share a budget and exclude each
other. When the server cannot be asked, a limited route lets the request through, or answers `503` when its limit says
`deny`; a lock fails with `Unavailable`. The example keeps its limits in memory and its locks in PostgreSQL. A server that
loses its data forgets who holds a lock: use `seroni.locks.database` where that matters.

Name the setting for the URL `redis.instances.default.url`, a secret, as in the other languages.

## Forms of your own pages

`.forms()` on a route, or on a group, lets a signed-in browser post a form there
(`application/x-www-form-urlencoded` or `multipart/form-data`); every other route takes only JSON from a session. The
rules against other sites are the same and come first. The handler reads it with `call.form()?`: `value(name)`,
`all(name)` and `files`. A form that cannot be read is a `400 INVALID_FORM`. A file's name and type are what the browser
said, and nothing has checked them. The whole body is in memory, so set `.limit(bytes)` on a route that takes files.

A form's fields are not in the OpenAPI document, and `.takes(..)` still describes JSON. The message after a redirect is not built.

## Deliveries from the platform

The service provides `seroni.logres.Handlers`: the event types it takes, and one function that receives them.
`WithReceivers` adds `POST /fc/dispatch`. It checks the signature, reads the envelope and calls the handler as the
service's own account, with no permissions: a use case for deliveries asks for `cx.require_service()`. The answer is
`.Done`, `.Later`, or the failure `Reject`, after which the platform stops trying; any other failure is tried again.
A job may arrive twice, so `run_once` records the job in the transaction of its work.

Scheduled jobs work alike: provide `seroni.logres.JobHandlers`, add `WithJobs`, and start with `serve_with_jobs`. A
firing is answered at once and then run by one of a few workers under a lock, so that two copies of the service do
not run it at the same time. Its result, or why it failed, is reported to the platform.

What the service is to the platform (roles, event types, connections, pools, subscriptions, processes, scheduled jobs,
pages) is one `seroni.logres.Definitions` literal. `orders-service sync` sends it when the service is deployed, and
`sync --dry-run` only says what it would send. With `logres.sync.on-boot=true` it is sent at every start as well, and a
service that the platform refuses then still serves. Nothing is deleted there. Logres reads its subscriptions every
5 seconds, so an event published right after the first sync can still miss a new one.

`seroni.logres.settings.logres()` has the settings, and `.rules()` makes a misspelt `LOGRES_` name in a file a mistake.
Each is still read under its older name (`FLOWCATALYST_CLIENT_ID`), with one warning at the start that names the new one.
Declare another `logres.*` setting with `seroni.logres.settings.renamed(..)`.

## Push to open pages

A plan may carry pushes: `Plan.new(event).push(seroni.data.Push.new("orders:order:$id", "order.updated", data))`. They are
rows of the outbox, written with the change, and the platform's push gateway brings them to browsers and devices. A
service holds no stream itself, and `push.driver` other than `platform` stops the start. Pushes of one topic arrive in
order; `.in_group(name)` and `.unordered()` change that. `seroni.data.publish` writes them outside a use case, in the
transaction of its caller. A push that the gateway would refuse stops the use case with `INVALID_PUSH`.

Who may listen is a list of rules, `seroni.logres.topic("orders:order:{id}").with_permission(READ)`; `{principal}` and
`{client}` stand for the caller's own. `sync` sends the rules and the public ticket keys. `WithTickets(topics, "/api")`
adds `POST /api/push/ticket`, which gives a page's reader a ticket for the topics that the rules let its user listen to.
`Topics.ticket` mints one without any check, for what the rules cannot say. A rule looks nothing up: `{id}` admits any id,
and the gateway keeps clients apart. So push what changed (an id, a version) and let the page read the rest through the
API.

`push.ticket.key` is `{kid}:{base64url of a 32-byte Ed25519 seed}`. To change it, put the new key first and the old one after a
comma, and run `sync`.

## Tools for AI agents

`seroni.mcp` lets an agent call chosen routes over the Model Context Protocol. An `Offer` names them:
`seroni.mcp.tool("placeOrder", "place_order", "Place an order for a customer. Returns ..").writes()`, with the id of a route that
describes itself and names a permission. The arguments and the answer come from what the route says of itself. A tool only
reads, unless it is marked `.writes()` or `.destructive()`; one that is marked wrongly stops the start. Write the description
for a model, and never put into it what a user stored. `mcp-tools --out FILE` writes the list: commit it, and review its changes.

A call runs the route itself: its permission, limit, checks and use case, with the events and the audit row in the agent's
name. What the route refuses is an answer that the model can read. `WithTools(tools, endpoint)` goes above the layers
whose routes are tools.

The endpoint is off until `mcp.enabled=true`, and is then at `POST /mcp`. Only a token that the platform issued for this
address opens it, and such a token opens nothing else. So an agent asks the platform for its token with `resource` set to
the address (`mcp.public-url`), which `sync` declares when `Definitions.resources` has it. Its role needs
`{application}:admin:mcp:call` beside the permissions of the tools, and
`sync` must send that role with its permissions, because the platform writes them into the token; it warns when none has it.
`endpoint_of` wants a limit, usually by `.Principal`.

## Object stores

`seroni.objectstore.Objects` keeps whole values by key: `put`, `get`, `delete`, `list`. Provide one store:

```blood
provide { seroni.aws.Credentials.Of(seroni.aws.source()?) } {
    provide { seroni.objectstore.s3.Objects(seroni.objectstore.s3.Bucket { name: "acme-files", zone: "eu-west-1", prefix: "orders" }) } { .. }
}
```

or `Objects.Memory(links)` in tests, or `Objects.Folder(folder, links)`, which is refused unless `APP_ENV` is `local` or `test`.
Check `bucket.problems()` at the start, and `bucket.reach()` where the role has `s3:ListBucket`.

`seroni.aws.source()` looks where the SDKs of AWS look, in their order: `AWS_ACCESS_KEY_ID` and its secret; the web identity of
Kubernetes (`AWS_WEB_IDENTITY_TOKEN_FILE`); the profile of `AWS_PROFILE`, else `default`; the agent of ECS, or of EKS with a pod identity;
the role of the EC2 instance. The keys of a role are renewed five minutes before they end. Those of a profile are read once, at the start.
`seroni.aws.zone()` is the region of the environment or the profile. On a machine that is none of these, the first use fails, not the start:
set `AWS_EC2_METADATA_DISABLED=true` to have the start fail.

A service with more than one store gives each a name, from the outside in:

```blood
provide { Stores.None } { provide { s3.Objects(files) } { provide { Stores.With("files") } {
    provide { s3.Objects(archive) } { provide { Stores.With("archive") } { .. } }
} } }
```

`provide { Objects.Of("archive") } { .. }` makes one of them the store that the code inside uses, with `Reading`, `Writing` and
links; `Stores.get("archive", key)` asks one directly. An unknown name is refused. Check `store_problems()` at the start. Use
`WithStores([links, ..])` instead of `WithObjects`, and `keep_cleaning_all` instead of `keep_cleaning`.

`read_url` and `write_url` sign a link, with which a browser fetches or sends one value itself. An upload is for exactly one
size and type. **A link is a credential:** check the caller first, keep it short, and never log or store it; it shows as
`[signed url]`. With the keys of a role a link to S3 ends when those keys do, and `until` says when. S3 checks its own links;
those of the other two stores are routes of the service, `WithObjects(links)`, with the settings `object-stores.signed-urls.*`.
A browser may call S3 only when the bucket's CORS rules allow the page. The example does this with the photo of a parcel.

A value that does not fit in memory is read and written a piece at a time. Readers see a written value only after `finish`:

```blood
let w = seroni.objectstore.Writing.begin("exports/2026-12.csv", "text/csv", .None)?
w.push(bytes)?                       // as often as needed; 8 MiB are held
let size = w.finish()?               // after a failure of your own: w.give_up()

let .Some(r) = seroni.objectstore.Reading.open(key)? else { .. }
while r.next()? is .Some(bytes) { .. }
```

`Reading` fails when the value is replaced or deleted meanwhile. A client sends a large value in parts: `start_upload`, a
`part_url` for each part, and `complete` with the numbers and the tags, which are the `ETag` headers of its answers. Every part
but the last has 5 MiB or more. Until then the earlier value stays. Fork `keep_cleaning(cleaning_of(values)?, stop)` beside the
server: it aborts uploads that nobody finished, with the settings `object-stores.uploads.*`. On S3 the role needs
`s3:ListBucketMultipartUploads` and `s3:AbortMultipartUpload` for it; a lifecycle rule of the bucket does the same while the
service is down.

The tests of `objectstore-s3` need a server that checks signatures, with a bucket `seroni-test` (`SERONI_TEST_S3_ENDPOINT`):

```sh
docker run --rm -p 54567:9000 -e RUSTFS_ACCESS_KEY=test -e RUSTFS_SECRET_KEY=test-secret rustfs/rustfs
curl -X PUT --aws-sigv4 aws:amz:us-east-1:s3 --user test:test-secret http://127.0.0.1:54567/seroni-test
```

## Secrets of clients

A service keeps a reference to a client's credential, such as `files:sftp-password`, and asks for the value for the client
that it acts for:

```blood
provide { seroni.secrets.Driver.File(directory), seroni.secrets.Secrets.Of("files", seroni.secrets.Policy {}) } {
    let password = seroni.secrets.need(cx.client, seroni.secrets.Ref.parse(partner.password_ref)?)?
}
```

A reference cannot name a client, so one that a client wrote itself never reaches another client's secret. The stores are
`Driver.Env(Variables.under("CLIENT_SECRET_")?)`, `Driver.File(Directory.open(path)?)`, `seroni.logres.secrets.Platform(section)`
and, only where `APP_ENV` is `local` or `test`, `Driver.Memory(Memory.allowed(environment)?)`. `Secrets.And(name, policy)` adds a
second store. The platform's and the one in memory can also be written.

Values are kept for five minutes, and for five more while the store fails. "Not found" is never kept. `Secrets.evict` forgets one.
Variables are read once, when `Variables.under` is called, from the process and not from `.env` files.

Operators see and change what the platform keeps for the application, secrets and plain values, with the API and the page of the other
languages ([contract](../docs/contracts/platform-config.md)):

```blood
provide { seroni.logres.secrets.PlatformConfig.Of(section) } {
    provide { seroni.logres.secrets.WithAdmin("orders"), seroni.logres.secrets.WithAdminPages("orders", site) } { .. }
}
```

- The API is `/api/admin/platform-config`; put `admin_routes("orders")` into the OpenAPI document too. The page is `/admin/platform-config`,
  and goes inside the layers of your other pages. Use either without the other if you like.
- The permissions are `{application}:admin:platform-config:view`, `manage`, `reveal` and `all-clients` (`config_permission`,
  `CONFIG_ACTIONS`). `manage` does not include `reveal`. Without `all-clients` a caller sees the values for everybody and those of their own
  client, and changes only the latter or the former.
- A secret is `***` everywhere but in the answer to `reveal`, which no cache keeps. The log says who changed or read what, without the value,
  and the platform is told who it was (`X-On-Behalf-Of`).
- After a change this process asks the platform for that secret again at once. Other instances do when their five minutes are over.

## Pages that show a change at once

`seroni.pages` is for pages that the service renders itself. `site.answer(call, title, content)` answers with a whole
document or, to a request from a page that is open, with only its content; Datastar puts that in place. `content` is made
with `html.Buffer` (Blood's package `html`), which escapes texts. `site.listener("order-live", path, [topic], "/api/push/ticket")` in it is an
`<fc-push>` element: a push on the topic makes the page ask for `path` again, through the usual checks of that route. It is
only a signal, and shows nothing of the push. While the gateway cannot be used the page asks every 15 seconds instead.

`gateway_of(url, local)` takes the platform's address as a browser reaches it, with `/api` behind it, and `Site` puts it in the
page's policy. Without a gateway `listener` is empty and the page does not update by itself. An operator adds the service's
origin to the platform's allowed origins. `WithPages(site)` serves the scripts. The policy allows no `<style>`, so name your
own style sheets in `Site.styles`. With `sign_in: "/auth/login"` a page that is open when its session ends goes to the sign-in at its next
fetch, and comes back. The page of an order in the example is `/orders/{id}/page`.

### Answers that go on

For a page that nothing pushes to, a `GET` can answer again and again on the same connection:

```blood
let answer = seroni.pages.patch(call, piece)
if going { seroni.http.go_on(answer, 15000) } else { answer }
```

After the time, between a second and 30, the route is asked again as if the request had come again, so the caller, their session and their
permissions are looked up each time, and each time is a request in the log and the metrics. `call.later` says that it is not the first. The
first answer without `go_on` is the last, and a refusal ends the stream. In between it takes no worker, only a connection. When the process
stops, the streams end; the kit's `live` opens them again elsewhere.

### Components

`seroni.kit` has the components of the other languages, with the same markup: they are tested against `ui-kit/fixtures`.
Give the site their style sheet, `Site { styles: [seroni.kit.STYLE] }`, and add `WithKit`, which serves it and the icons. A page is then written into a `seroni.kit.Html`:

```blood
let rows = seroni.kit.Html.new()
for o in orders {
    let cells = seroni.kit.Html.new()
    cells.cell(seroni.kit.text(o.customer))
    rows.row(seroni.kit.Row {}, cells)
}
let h = seroni.kit.Html.new()
h.page_header("Orders")
h.data_table(seroni.kit.DataTable { columns: seroni.kit.columns(["Customer"]) }, rows)
site.answer(call, "Orders", h.finish()?)
```

- A component is a function of `Html` with its props and, where something goes inside it, another `Html`.
- `text` and all props are escaped. `raw` is not: only for markup of your own.
- An address like `javascript:..` becomes `about:invalid#blocked`. An attribute like `onclick`, or an id that is none, makes
  `finish` fail, so no half page is sent.
- A `data-on:..` attribute is code. Put a value that somebody typed in a `data-..` attribute, and read it with `el.dataset`.
- Icons are Lucide's, by name, and only those in `go/ui/assets/files/lucide-sprite.svg`.
- Classes work only when they are in `kit.css`, which has what the components and the pages of the other languages use. Put
  others in a style sheet of your own.

All 102 kinds of fixture are there: the shell, buttons, forms with a field for every kind of value, tables, notices, cards,
steps, dialogs, sheets, drawers, menus, tabs, timelines, charts, a calendar, a tree, a search over all pages and what a list or a
detail page needs. `push-listener` is `site.listener`.

A question before something is done is a `confirm`, and a button opens it:

```blood
h.button(seroni.kit.Button { attrs: seroni.kit.opens("cancel-order") }, seroni.kit.text("Cancel order"))
h.confirm(seroni.kit.Confirm { id: "cancel-order", action: "/orders/${o.id}/page/cancel", title: "Cancel this order?", message: "This cannot be undone.", confirm: "Cancel the order", tone: .Danger })
```

The route that it posts to has `.forms()`. A dialog, a menu and an unfolded part stay open when a push makes the page fetch
itself again: they have `data-preserve-attr`. For menus and unfolded parts the other languages do not write it yet, nor the attributes that `only_here` in the tests names. `tab_list` writes the selected tab
to the address: give it `selected` from `seroni.pages.signal(call, "orderTab") ?? call.query("tab")`, so that neither a reload nor a
push changes it.

#### Charts, calendars, trees and long work

```blood
h.bars(seroni.kit.Chart { title: "Orders a day", categories: days, series: [seroni.kit.Series { label: "Placed", values: placed }] }, true)
```

- `bars` (side by side, or stacked with `true`), `lines` and the small `spark` are drawn on the server, without a script. A chart
  has its numbers in a table below it. Values keep three decimals and are at most 10 thousand million; anything else is refused.
- `calendar` knows no clock and no month from a request: check it with `is_month`, and give it `shift_month(month, 1)` for the next
  page. With `name` in place of `href` its days are the choices of a form.
- A `Node` of a `tree` with `branch: true` asks for its children when it is opened. Answer with `Changes.inside(id, ..)` and
  `tree_items`. A refresh of the page keeps what was fetched, so it does not update those either.
- `long_run` shows how far work is, with a cancel and a result. `push` is a `Listener` whose `refresh` answers with the same
  `long_run`; `live` is a stream in its place, which you write yourself. When the work is over neither is in the page any more. A
  stream must stay open: Datastar asks again only ten times in the life of an element, however well it went. For a run of
  `seroni.longrun` take `Views.panel`.
- `pick_list` sends every picked value under one name: `form.all(name)`. Check the locked ones again; a browser can send anything.

#### Markdown, code and diagrams

`h.markdown(source)` takes text from anybody. HTML in it is not copied: each tag and attribute is written anew from a list, and what
the text opens is closed in it, so it cannot get out of its place. Its ids begin with `user-content-`.

The code editor and the diagrams are scripts that write a `<style>`, which the policy of the pages forbids. Without it a diagram
is black shapes, and the editor has no form. So give the pages that have one, and only those, a `Site` of their own:

```blood
let editing = seroni.pages.Site { scripts: [seroni.kit.CODE_EDITOR, seroni.kit.DIAGRAM], inline_styles: true, ..site.clone() }
```

`WithKit` serves both scripts. A diagram also needs Mermaid, which is 5.5 MB and so not in the program: ship
`go/ui/assets/files/mermaid.min.js` with its `LICENSE-mermaid.md`, and add `WithMermaid(seroni.kit.Mermaid.open(path)?)`. Another
version of it is refused at the start. Without a script there is a `textarea`, and the diagram's source.

#### Lists

A list has a `toolbar`, a `data_table` and a `pager` (or `numbered`, when its length is known). The address of the page says
what it shows, so it can be reloaded and sent to somebody else:

```blood
h.toolbar(seroni.kit.Toolbar {
    id: "orders", action: "/desk/orders", search: "Search customers", query: w.name.clone(),
    clear_href: if filtered { "/desk/orders" } else { "" }, active: if w.status.is_empty() { 0 } else { 1 },
    clear_attrs: seroni.kit.clears_list(), search_attrs: seroni.kit.searches(), form_attrs: seroni.kit.live_list(),
}, filters, seroni.kit.nothing())
h.safe(site.listener("desk-live", "", ["orders:desk"], "/api/push/ticket")?)
```

- The route answers with `site.answer`, always the whole content. The open page keeps what somebody is typing in the search box.
- With `live_list` a search, a filter or a page changes the list without loading the page. Give the pager and the headings
  `link_attrs: stays_on_list()`, and the fields of the filters `submits()`. Without a script all of it are plain links and a form.
- A `listener` without a path only says that there was a push: the list then fetches the address that it is at, with its filters.
- After a change, `seroni.kit.refetch(mut c)?` in the answer does the same. The answer does not know the reader's filters.
- `seroni.pages.address(path, query)` writes such an address, without the empty values.
- `row_actions` is the last cell of a row, with a menu. An action that is not possible now has `refused` with the reason. The same
  `Act`s can be a `context_menu`, which a row opens with `attrs: seroni.kit.opens_menu(id)`. A question that the server sends
  is a `Confirm` with `open: true, live: true`.

`local_number`, `local_money` and `local_quantity` take a decimal as text. The browser writes it in the page's language.

#### Forms

A form in a dialog that the server sends is a `form_dialog`. `examples/orders/desk.blood` has one, for a new order:

```blood
// A link that works without a script too: then the same address is a page with the dialog open.
h.button(seroni.kit.Button { href: "/desk/orders/new", attrs: seroni.kit.fetches() }, seroni.kit.text("New order"))
// Its answer to an open page (`seroni.pages.from_open_page(call.head)`).
let c = seroni.pages.Changes.new()
seroni.kit.show(mut c, dialog)?
c.answer(call)
```

- `Changes` are several changes in one answer: `content(..)` for the page, `replace(..)` for elements by their id, and
  `seroni.kit.say`, `show`, `close` and `focus`. An order that was placed closes the dialog, says so, and shows the new list.
- Datastar reads only an answer with the status 200. So answer a mistake with 200 and `Changes`: the fields again, each with
  an id of its own, `form_error`, and `focus` on the first that is wrong. Without a script answer the whole page with the real status.
- The dialog asks before it throws away what somebody typed. A `dirty_form` is the same for a form in a page: Save works once
  something changed, and Discard puts it back.
- `dress` puts the messages (`MESSAGES`) and the dialogs that the server sends (`DIALOGS`) beside the content, so no push touches
  them. After a redirect give `dress` the message: choose it by a word in the address, and never show the address's own text.
- `messages` also says when a request of the page is refused, fails or gets no answer. You write nothing for that.

What somebody typed, chose or added in a form of the page itself is kept too when a push makes it fetch itself, unless
the server has another value by then. Read several choices with `form.all(name)`, and tags with `tag_values(form.all(name))`.
The checks of a field in the browser are only for the reader: check all of it again.

### What is around a page

Every page needs a `seroni.pages.Frame`. `Frame.Bare` is only a `<main>`. For the sidebar, the user menu and the light and
dark themes write a layer that calls `seroni.kit.dress` with a `Shell`; `around.blood` in the example is one. It is asked for
every whole document, with the request: show only the pages that the caller may open. It marks the page that is shown by its
address, and reads from the browser's cookies which theme, section and width the reader left. `sign_out_attrs()` lets the menu
sign out by `/auth/logout`. With `.None` in place of the shell a page has the theme and no sidebar.

### Colours and fonts

The colours, sizes and fonts are tokens with fixed names (`ui-kit/theme/tokens.json`), as in the other languages. A business
theme is one file with a `:root { .. }` and a `.dark { .. }` that set them:

```blood
let theme = seroni.kit.AppTheme.of(css)?          // fails, with the line, when it is anything else
Site { styles: [seroni.kit.STYLE, theme.path()] } // and seroni.kit.WithTheme(theme) serves it
```

A client can have its own colours and logo too, kept as a setting of the client (see "Settings of clients"). Provide a `seroni.kit.ClientThemes`, which gives the theme of a context's client,
and `seroni.kit.WithClientThemes`, and give `dress` the theme, `seroni.kit.client_theme(call)`; `examples/orders/around.blood` does.

- `ClientTheme.read(json)` reads the JSON that every language stores, by a strict grammar without `var()` or `url()`. Read one
  before you store it.
- A token of a colour or a shadow needs a value for the dark mode too.
- A page links only the style sheet of its reader's client, and its address does not say which client. A theme that is wrong or
  cannot be read is logged, and the page has the application's.
- `ClientThemes` is asked for every document, so keep what it reads for a while.
- The logo shows when the shell has no `brand`. When it is on another host, name that in `Site.images`.

### Languages

A page is in the language of its reader when its texts are words instead of English:

```blood
h.page_header(seroni.i18n.word("app.orders"))
h.text(seroni.i18n.word("app.shown", [("count", "$n")]))
```

The catalogs are JSON, `{"app.orders": "Orders", "app.shown": {"one": "{count} order", "other": "{count} orders"}}`, one for each
language, by the shared contract (`docs/contracts/i18n.md`). `Bundle.kit()` has the texts of the kit and of the framework's own pages in
English and Afrikaans, and `add(tag, json)` puts yours on top. The example's are in `examples/orders/words.blood`.

```blood
provide { seroni.i18n.Reader.Unknown } { provide { seroni.i18n.Words.Of(bundle, ["af"]) } { .. } }
```

- A `word` is a `str`, so it can be a label, a title or an attribute, and an argument of another word. It becomes a text only when
  `site.answer` or `Changes.answer(call)` answers, so do not measure, cut or compare it, and never send it in JSON or a mail.
- A service with only English provides `Words.English`. Every service with pages provides one of the two.
- The browser's `Accept-Language` decides, unless the service provides a `Reader` of its own: what the reader set for themselves,
  then what their client has.
- What a language does not have is in English. `Bundle.problems()` finds a key or a `{name}` that English does not have, and
  `untranslated(tag)` what is missing: assert both in a test.
- In an expression of Datastar use `js_word`, which is a quoted string whatever is in it.
- For what is wrong with a field use `problem(code, message)`: the text `validation.{code}`, or the message when there is none.
- Answers in JSON stay in English, with their codes.

### Compression

`seroni.http.WithCompression`, last in the list of layers, sends pages, their changes, style sheets, scripts and SVG with gzip to
every browser that takes it. It is off unless you provide it. Answers in JSON are left as they are, and so is a part of a file.

A style sheet, script or drawing with status 200 that caches may share is compressed once, as small as gzip can, and kept: 16 MiB of them
in all. It needs a strong `ETag`, or `Cache-Control` with `immutable`; so give a file another tag, or another address, when it changes. Pages
are compressed anew each time.

## Dispatch jobs

A plan may carry dispatch jobs: `.dispatch(DispatchJob.new(code, target, payload))`. `scheduled_for` delays one,
`expires_at` lets it lapse, and a pool or a connection is named by its id or by its code, not by both.

## Workflows

A workflow is a set of states that a run goes through, for minutes or for months. Its rows are in the service's own
PostgreSQL, the same tables as in the other languages, and the platform's dispatch jobs move it on. So a restart loses
nothing. `examples/orders/chase.blood` waits two days for an order's parcel and reports a late one.

`Flow` is the graph as data: `Tx` states decide and write in one transaction with the step to the next state, `External`
ones call another service with no transaction open, and `Wait` ones wait for a signal or a time. A layer of
`seroni.workflow.States` says what they do. `Workflows.problems` finds a state that nobody reaches or that leads
nowhere before the service starts, and `Flow.mermaid` draws it; `sync` sends that diagram.

A use case starts, signals and cancels runs with `.step(..)` on its plan, in its own transaction:

```blood
plan.step(seroni.workflow.start("chase-parcel", cmd.run, input, data).claim("parcel:${cmd.id}").step())
plan.step(seroni.workflow.resume("parcel:${cmd.id}", news))
```

- Make the run's id (`seroni.workflow.new_run()`) before the use case, as with a record's.
- `claim` gives the run its token from the start. Without it, a signal that comes before the run waits is dropped.
- A state may run more than once. In a `Tx` state a failed attempt leaves nothing behind. In an `External` one, send
  `step.key()` along, so that the other service can tell a repeated call.
- `once_for(key)` allows one active run for that key; `max_active` (100) limits the runs of a client.

To set it up: `seroni.workflow.migrations()`, and `seroni.workflow.tables(…)` among the tables of `seroni.partitions`; provide `seroni.workflow.Steps`, your
`States` and `seroni.logres.workflows.Logged`; add `WithWorkflows`; and serve with `seroni.logres.workflows.serve`, which
looks every 5 minutes for runs whose wake-up was lost. The settings are the `workflow.*` ones of the other languages.

When clients can leave, put `seroni.clients.workflows.hooks()` first in `Hooks.all`, and give the steps with the name `seroni.clients.workflows.NAME` to
`seroni.clients.workflows.step`. Their export then has their runs with the ledger, never the input, the data or the output, and their purge
deletes them, also those that still go on.

A system that has no account here can answer a wait by a signed address: `Webhooks.url(cx, token, seconds)` makes it, for 90
days at most, and `WithWebhooks` serves it, with a rate limit that you choose. The other side posts JSON, which becomes the
signal's payload: treat it as input from outside. Whoever has the address can use it, so keep it out of logs and events. Never
use it for the approval of a person; that is a route with a permission. `workflow.webhook-public-base-url` and
`workflow.webhook-signing-key` are needed outside `local` and `test`. The example's `courierLink` shows it.

`WithAdmin` adds the operators' API of the other languages, `/api/admin/workflows`: list and read runs with their ledger and
diagram, read their payloads, retry, cancel, wake, and answer a wait whose `Flow` has `operators_signal`. Put
`admin_routes(application)` into the OpenAPI document as well, and give the permissions of `ADMIN_ACTIONS` to a role; the
example has `support`. A platform operator sees every client. Each act writes an audit row except a wake, and so does
reading a payload: when that row cannot be written, the payload is not shown.

`WithAdminPages` adds pages for the same, `/admin/workflows`, with the same permissions. They need the kit, `WithKit` and
its style sheet. A run opens beside the list, and without a script on a page of its own. An open run follows its pushes when a topic
rule (`seroni.workflow.topic_pattern`) lets the reader listen to it. Its diagram is drawn, with the run's state in colour, when the `Site` you
give is one for drawings (see "the code editor and the diagrams") and the service has `WithMermaid`; otherwise its source is there to read.

To show people how far a run is, give the `Flow` its `stages`, find the run with `latest_run` (by an attribute, on the page's
own connection) and put `progress_html(run, title)` into your page; let the page listen to `run.topic` too. Your route decides
who may see it. The order page of the example does this.

## Process managers

A process manager follows one thing, such as an order, through the events of many systems. The platform keeps the instances,
finds the one that an event is about, waits, and sends the jobs. This service says what the flow looks like, and answers one
question for each event: what now? Work that a use case of this service starts, and that writes to its own database, is a
workflow instead. `examples/orders/delivery.blood` follows an order to its parcel.

`seroni.process.Manager` is the graph as data: states, the events that count in each of them, what happens to an event that
fits no instance (`Start`, `Defer`, `Ignore`), timeouts, barriers that wait for several events, and the jobs it may send.
`seroni.process.problems` finds what is wrong before the service starts. A layer of `seroni.process.Managers` decides:

```blood
fn decide(c: seroni.process.Case) -> seroni.process.Decision fails { seroni.process.Unreadable, seroni.Error } {
    let picked: Picked = c.event()?
    seroni.process.go("qa_hold", Held { items: picked.items }).bind("qa_ticket", picked.ticket).send("acme:request-qa", picked.orderId, picked)
}
```

- The other answers are `stay()`, `later(ms, why)` and `give_up(code, message)`.
- Change nothing in `decide`: the platform may ask twice. What must happen goes out as a job, with the decision or not at all.
- A decision names one of the trigger's `to` states, and its jobs are among the trigger's `sends` or the manager's `targets`. The
  platform refuses any other.
- A timeout asks nothing here: the platform moves the instance to the state that the graph names.

`seroni.logres.WithProcesses(receivers)` adds `POST /fc/process/{code}/decide`, with the signature check of the deliveries. Put
`seroni.logres.managers(..)` among the `processes` of the definitions, and `sync` sends the diagrams. It does not register the
manager: somebody who may write process definitions posts `Manager.graph_json()` to the platform's `/api/process-managers`, with that path
as `endpointPath` and `REMOTE_HTTP` as `executorKind`.

A scenario is a place where each client may have a flow of its own. Declare it in `Definitions.scenarios`. For a settings page
`seroni.logres.candidates` lists the flows a client may choose, `choose_flow` takes one and `default_flow` goes back. Check first
that the person may change this client's settings: these calls act as the service. Instances under way end on the flow they have.

## Metering and quotas

A meter counts what a client uses, such as orders placed or bytes stored. The platform adds it up for each client and month, and may
hold a quota (`docs/contracts/metering.md`). Declare a `seroni.metering.Meter` in a function, and give it to the definitions'
`meters` and to `seroni.logres.settings.metering_of`. Its code starts with the application; code and unit never change once
something is recorded. `examples/orders` counts every order.

```blood
// In execute: counted when the change is committed, and not at all when it is not.
plan.step(seroni.metering.record(orders_placed(), 1, cmd.id))
// In the route, before the work: 429 QUOTA_EXCEEDED with Retry-After, or 503.
seroni.metering.check(cx, orders_placed(), 1, .Allow)?.or_refuse()?
```

- The last argument of `record` says what it was for, by an id. Never put a person there: the platform keeps it as written.
- `.Allow` and `.Refuse` say what happens when the platform cannot be asked. There is no default: it is a decision of the business.
- A check is advice. Two at one moment may both be allowed, and an answer is used again for `metering.check.cache-ttl` (10 s). A
  limit that must hold exactly belongs in your own data. An allowed check is no permission either.
- A use case never fails because of a quota, but a meter that is not declared, a quantity under 1 or over 10^12 and a context without a
  client are mistakes, and undo it.

Provide `seroni.metering.Steps(meters)` after the other layers of steps, `seroni.logres.Quotas(platform)` and
`seroni.metering.Checks.Live(meters)`; fork `seroni.metering.keep_counting(meters, pool, stop)` beside the server, and give
`meters.loops()` to `LoopsCheck`. The loop finds records that the platform refused, and logs and counts each once in
`fw_usage_refused_total`. With `metering.driver` `log`, for your own machine only, it logs what is recorded instead of sending it, and
every check is allowed.

## Money, units and packaging

`seroni.measure` has numbers that are exact, and nothing is rounded unless the code says how (`docs/contracts/measure.md`). Never use
an `f64` for money or a weight.

```blood
let rate = UnitPrice.new(Money.of("0.40", "ZAR")?, KGM)?
rate.times(Quantity.of("7.8312", TNE)?, 2, .HalfEven)?                       // 3132.48 ZAR
let packed = Packaging.of(C62)?.level(XCT, 24)?.level(XPX, 40)?              // 24 in a carton, 40 cartons on a pallet
packed.breakdown(Quantity.of("1000", C62)?)?                                 // 1 XPX, 1 XCT, 16 C62
Money.of("100", "ZAR")?.allocate(ratios, .HalfEven)?                         // parts that add up to the amount
```

- `round`, `divide` and `to` take the digits and a `Rounding`; `to_exact`, `times_exact` and `divide_exact` never round, and fail with
  `CONVERSION_INEXACT` when the result has no end. Keep the unrounded amount while computing, and round once at the end. The digits
  must be 0 to 1000: a number of digits that a caller sent has to be checked first, because a failed `requires` ends the process.
- `==` compares a value and its unit; `compare` says that 1 `TNE` is as much as 1000 `KGM`. Different currencies never add up.
- What a carton or a pallet holds is known only to a product's `Packaging`, and temperatures cannot be added.
- Units are constants with their UN/ECE codes (`KGM`, `MTR`, `C62`, `XPX`); `Unit.parse` also reads `kg` and `m3`, and `UnitNames` holds a
  partner's own names.
- `Money`, `Quantity`, `UnitPrice`, `Decimal`, `Currency` and `Unit` can be fields of a request or an answer. Amounts travel as texts
  (`{"amount": "3132.48", "currency": "ZAR"}`), and a wrong one is a `400` with the contract's code at its path, such as `weight.unit`.
- In the database keep two columns, `<field>_amount NUMERIC` and `<field>_currency CHAR(3)`, or `<field>_value NUMERIC` and `<field>_unit VARCHAR(8)`.
  Bind the parts (`.bind(m.amount).bind(m.currency)`), and read them with `Money.of(row.text(0)?, row.text(1)?)`.

A value type of your own can do the same: in its `std.Json`, fail with `seroni.http.bad_value(at, code, message)`.

## Long-running operations

An export or an import takes longer than a request may, and somebody waits for it. A route starts it, answers `202` with where to
read how far it is, and the platform's dispatch jobs do the work in steps (`docs/contracts/long-running-operations.md`). A run
survives a restart, and goes on from its last step. `examples/orders/archive.blood` puts every order of a client in one file.

Work that waits for people or other services, or that branches, is a workflow. This is for one job with an end.

```blood
let run = seroni.longrun.new_run()                                                   // before the use case
plan.step(seroni.longrun.start("orders-archive", cmd.run, params))                   // in it
seroni.longrun.accepted(runs, mut lease.conn, cx, run)?                              // after it: 202, Location and the run
```

Your layer of `seroni.longrun.Work` does one step at a time, in a transaction:

```blood
fn step(mut tx: pg.Conn, cx: seroni.Context, s: seroni.longrun.Step) -> seroni.longrun.Next fails { seroni.longrun.Failed, seroni.Error } {
    let at = s.checkpoint<Reached>()? ?? Reached { after: "", done: 0 }
    ..
    seroni.longrun.go_on(Reached { after: last, done }, done, total)                 // or done(result), or stop(code, message)
}
```

- Keep a step short: about a second. A delivery takes steps for `longrun.delivery-budget` (10 s) and then hands over to the next job.
- **A step may run twice.** What it wrote in `tx` is undone when it fails; what it did elsewhere is not. `keep` writes a value to an
  object store under the run's own name, so a step that is tried again replaces it.
- A step that fails is tried again after 5 s, 10 s and so on, `step_attempts` times (5). The reader is never told why; the log is.
  With `stop(code, message)` the step ends the run itself, and that message is shown: write it for them.
- A `Kind` says how many runs a client may have at once (`max_active`, 2; more are refused with `409 LONG_RUN_LIMIT`) and how long one
  may take (`time_limit_ms`, an hour).
- A small result is JSON, `done(..)`. A file goes to an object store: `.with_object(keep(..)?)`. The store must be one that all
  instances share. Seroni does not delete these files; give their prefix, `long-runs/`, a lifecycle rule.

To set it up: `seroni.longrun.settings()`, `configured(..)` and its `problems`; `migrations()`, and `table(..)` among the tables of
`seroni.partitions`; `seroni.longrun.Steps` where the use cases run; your `Work` and `Journal.Logged`; `WithLongRuns` for
`/api/long-runs` (read, list, cancel, download) with `routes()` in the OpenAPI document; `seroni.logres.longruns.WithDeliveries` for the
platform's jobs. Fork `keep_repairing` beside the server, which ends the runs whose jobs were lost, and name `LOOP` in `LoopsCheck`. It
takes two connections. The example's `main.blood` has all of it.

Whoever started a run may read and cancel it, and nobody else, unless `read_all` and `cancel_all` name a permission for it. To anyone else it
is a `404`. With `signed_results` a download is a link to the store, good for a minute.

**On a page**, `Views.panel(v)` is the kit's `long_run` with the run's title, count, cancel and file; `WithViews` adds the routes it
uses. With a push gateway each push renders it again, if `seroni.logres.longruns.topics(..)` is among the topic rules. Without one the
page holds a stream, `GET {prefix}/long-runs/{id}/live`, which brings the run every `every_ms` (15 s) and ends with it.

**Without a platform**, for a developer: use `seroni.longrun.LOCAL_TARGET` as the target and fork `keep_delivering` too. It does nothing
unless `APP_ENV` is `local` or `test`, and `problems` refuses the target elsewhere.

The end of a run is the event `{application}:long-run:run:ended` (`seroni.logres.longruns.ended` declares it), without its parameters
or result.

## Mail

A plan may carry mails: `Plan.new(event).mail(seroni.mail.Message { kind: CONFIRMATION, to: [..], subject: .., text: .. })`.
The type of a mail is declared twice: in the definitions (`mail_types`), which `sync` sends, and in the list given to
`seroni.mail.senders.Mail(way, types)`, which refuses any other. A mail that may not be sent (no recipient, more than 50,
a bad address, a signed URL in its text) stops the use case with `INVALID_MAIL`. So check an address that a caller gives
in `validate`, with `seroni.mail.is_address`.

| `mail.driver` | What happens |
|---|---|
| `platform` | a row of the outbox, written with the change. The platform sends it, and no mail is lost. The default outside `local` and `test` |
| `smtp` | the service sends it itself, right after the commit. When that fails, or the process stops in between, the mail is lost and the change stands; the log names the mail, not its recipient |
| `custom` | as `smtp`, through a layer for `seroni.mail.Sender` of your own |
| `log` | printed with its recipients and text, never sent. Only in `local` and `test`, and the default there |

`smtp` needs `mail.smtp.host` and `mail.smtp.from`; the server must speak TLS 1.3, unless `mail.smtp.tls` is `none`, which
only `local` and `test` allow. With `platform` an administrator must first give the application a sender there. Without
one the platform refuses the mail with `SENDER_NOT_FOUND`, which shows on its row of the outbox and not in the service.

What became of a mail comes back as an event: add `MAIL_OUTCOMES_ENDPOINT` to `Receivers.endpoints`, `MAIL_OUTCOMES` to the
patterns of your `Handlers`, and `mail_outcomes()` to the subscriptions. `delivery.mail_outcome()` then says which: sent,
delivered, bounced, complained, or dropped and why. It holds the address in clear, so log its `reference`.

`seroni.data.send_mail` sends one without a use case, such as from a delivery's handler, and its caller hears of a failure.

## Health

Every service answers `/health/live`, and `/health/ready` with its checks: `UP`, `DEGRADED` when only informational checks are
not up, and `503` with `DOWN` when a critical one is not, or when the service stops. Use `ready` for a load balancer, `live` for
what restarts the process. Provide the checks from the inside out:

```blood
provide { seroni.Health.Unchecked, seroni.data.DatabaseCheck(pool), seroni.redis.RedisCheck(server),
          seroni.logres.PlatformCheck, seroni.logres.OutboxCheck(pool, seroni.logres.settings.stale_ms_of(values)) } { .. }
```

Provide `seroni.background.Loops.Watched` around them for the work beside the server: `seroni.trace.export.TracingCheck` says when
three exports of spans in a row failed, and `seroni.background.LoopsCheck([seroni.objectstore.LOOP, seroni.longrun.LOOP])`
the same of those loops, as `background:{name}`. A loop of your own calls `began()` before each run and
`finished(name, ok, began)` after it, and is then in the metrics `fw_background_*` too. A run that hangs is not noticed.

The platform's two are informational: an outage of it does not take the service out of rotation. `app.health.critical` and
`app.health.informational` change that by name, and `seroni.http.settings.health_of(values)` reads them for `Listen.health`. A
check of your own is a layer that adds its name to `seroni.other_checks()` and gives other names to `seroni.other_look`. Anybody
can read its reason.

The checks run beside the server, every 5 seconds, and `ready` gives the latest results. So it answers at once when something
hangs, and a change shows up to 5 seconds later than in the other languages. A check that never returns keeps the process from
stopping by itself.

## Tables that only grow

Readings, logs and histories cannot be cleaned with `DELETE`: that costs as much as writing them did. Cut such a table into partitions
from the start, and an old one is dropped at once (`docs/contracts/partitions.md`):

```blood
priv fn cut() -> Vec<seroni.partitions.Table> {
    let all = seroni.workflow.tables(.DropAfterDays(182))
    all.push(seroni.partitions.Table { name: "readings", by: seroni.partitions.by_id("rdg"), interval: .Week, ahead: 4, retention: .DropAfterDays(400) })
    all
}
```

- The table is `PARTITION BY RANGE (id)` with `id text COLLATE "C" PRIMARY KEY`, because ids begin with their time. So the id stays unique and
  finding one reads one partition. `By.Column` cuts by a `timestamptz` and `By.DateColumn` by a `date`.
- After the migrations (yours and `seroni.partitions.migrations()`) call `prepare(conn, cut())`. It says everything that is wrong with the tables and makes the
  partitions of now and the time ahead. Fork `keep(pool, cut(), EVERY_MS, stop)` beside the server, which makes the later ones and
  drops the old ones, on one instance at a time. It takes two connections. Provide `PartitionsCheck(pool, cut())` and add `metrics()`.
- **`DropAfterDays` deletes rows for good.** A run of a workflow goes with its week, also when it still runs: keep those for longer than your
  longest run.
- `ArchiveThenDropAfterDays(400, "cold")` first writes the rows to the object store `cold` of `seroni.objectstore.Stores`: a line of JSON for
  each, compressed with gzip into objects of about 16 MiB, under `partitions/{schema}.{table}/{partition}.ndjson.gz` (`archive_key`). The partition is detached, written,
  read back and compared, listed in `fw_partition_archives`, and only then dropped. When the store fails, the table stays there detached and
  the next pass goes on with it; `fw_partition_failures_total{step="archive"}` counts that. Nothing reads an archive back into a table.
  Without archives provide `Stores.None`.
- `WithAdmin("orders", pool, cut())` adds the operators' API under `/api/admin/partitions`: the tables with their partitions, sizes and last
  pass, their archives, a pass now, and partitions for a time in the past, for an import. It needs the tier `ANCHOR` and
  `{application}:admin:partitions:view` or `manage` (`ADMIN_ACTIONS`): never give those to a role that administrators of a client hand out. For
  the OpenAPI document there is `admin_routes("orders")`. In code of your own use `status`, `archives`, `run_pass` and `ensure`.
- Ask for a time with `id >= lo AND id < hi` from `id_range("rdg", from, to)`. A condition on another column reads every partition.
- What is right only because of a unique key without a time in it, such as idempotency keys, cannot be cut like this.

## Links to documents in mails

A customer without an account gets a receipt or an invoice as a link (`docs/contracts/document-links.md`). A signed link of an object store
cannot be in the mail, because it ends within hours. `examples/orders/receipt.blood` is the whole of it:

```blood
let link = links.make(cx, Document { store: "photos", key, download_as: .Some("receipt.txt") }, "receipt:$id", Terms {})  // before the use case
seroni.data.Plan.new(mailed).step(cmd.link.step()).mail(…)        // the link and its mail are stored together, or neither
seroni.data.Plan.new(cancelled)….step(revoke_about("receipt:$id"))  // later: takes back all links about it
```

- **Whoever has the mail has the document.** What only one person may see is behind the sign-in instead.
- `link.reveal()` is the address with its secret. It goes into the message and nowhere else: no event, log, view or answer. `link.id()` may be
  anywhere. The table has only a hash of the secret.
- The key must begin with `clients/{client}/` (or your own `prefix`), and every document gets a key of its own.
- A link lasts 30 days, or an hour to 90 days, and has no limit of uses unless `max_uses` says so. Programs that check mails open links too.
- To set it up: `migrations()`, `table()` among the tables of `seroni.partitions`, `settings()`, `metrics()`, the layer `Steps` within the other
  `Modules`, stores with names (`Stores.With`), and the layer `WithDocumentLinks(links, pool)`. Check `links.problems(…)` at the start.
- A link that does not work gets one answer, whatever the reason: a `404` page, which the service `Page` can replace. Why is in
  `fw_document_links_requests_total` and in the span.
- Provide a `Served` layer of your own when some clients are not to be served for a time.
- Other than in Go: the link is made before the use case and not in it, because a use case here has no randomness. When it runs again after
  a conflict the same link is used, and nothing of the first try was kept. The links are counted and logged when the row is written.

## Signed files

Whoever gets an export can check, also years later, that it is from here, unchanged, and for them (`docs/contracts/file-signing.md`).
`examples/orders/export.blood` signs a download:

```blood
let file = seroni.filesign.digest("orders.csv", std.bytes.of_str(text), "text/csv; charset=utf-8")?
let signed = seroni.filesign.sign([file], About { issuer: base, client_id: client, purpose: "export.orders" })?
seroni.filesign.with_signature(http.Response.text(200, text), signed)?   // the headers Content-Digest and X-FC-Signature-Manifest
```

- Or keep `signed.manifest` next to the file as `<name>.fcsig.json`, or make one ZIP of all files and their manifest with `signed_zip(files, about)`.
  That one is in memory. For a large file `push` its pieces into a `Hashing` while you write it.
- **The key** is an Ed25519 key for this and nothing else, never the one of tokens: `openssl genpkey -algorithm ed25519`, as `file-signing.key`
  (the PEM, or the one line in the middle of it), with a name in `file-signing.kid`. Provide `Signer.With(keys, older)` from `keys_of(values)`, and
  the layer `WithFileKeys`, which publishes the public half at `/.well-known/file-signing-keys.json`.
- **When the key changes**, put the public half of the old one into `file-signing.older-keys` (a JWKS), for as long as its files are around.

To check a file of somebody else, say who they are and what you expect:

```blood
provide { TrustedKeys.Of([.Published { name: "billing", url: "https://billing.example.com/.well-known/file-signing-keys.json" }]) } { … }

let got = seroni.filesign.open_zip(bytes, Want { party: "billing", issuer: "https://billing.example.com", client_id: client, purpose: "export.invoices" })?
for f in got.files { … }   // each of them was signed and is unchanged, and none is missing
```

- **Name the issuer, the client and the purpose.** Without them a genuine file of another client passes.
- `verify_file(manifest, bytes, want)` is for one file and its manifest. After `verify` alone only the manifest is proven: `check` each file.
- Keep the keys of files that must be checked for years yourself, as `.Pinned { name, keys }`. Check `party_problems(…)` at the start.
- `Refusal.reason` is one of the words that all languages use. `.KeyUnavailable` says nothing about the file: try again later.
- Keys with RS256 are read too. Of a file that also has a signature with ML-DSA-65 the other one is checked, and `unchecked` names that key.
- An answer with `Content-Digest` is not compressed, because the digest is of the bytes that are sent.

**Files that a partner's SAP signed** (CMS, also called PKCS#7) are checked by `seroni.filesign.cms`. Ask the partner for the certificate that
STRUST exports, or for that of their own authority, and compare its fingerprint by telephone:

```blood
let trust = seroni.filesign.cms.Trust { pinned: seroni.filesign.cms.certificates(pem)? }        // or roots: the partner's authority
let who = seroni.filesign.cms.verify_detached(signature, file, trust)?          // the signature came beside the file, as .p7s or .sig
let (who, file) = seroni.filesign.cms.verify_attached(envelope, trust)?         // the file is inside, a .p7m: use nothing but `file`
```

- Nobody is believed who is not in `Trust`; the certificates of the operating system never are. DER, BER, PEM and base64 are all read.
- `Refusal.reason` is one of the words that all languages use, and `detail` is for the log. `who.fingerprint` says which certificate it was.
- For a file that is too large to hold, `push` its pieces into a `seroni.filesign.cms.Hashing` and give the result to `verify_digests`.
- The certificates must be valid now, or `at` the time you say. With `at_signing` it is the time that the signer claims, which proves nothing.
- `sha1: true` is for an old SAP ECC that can do nothing else.
- Keys are RSA from 2048 bits, P-256 or P-384. P-521, and RSA keys with a public exponent below 65537, are refused with `unsupported_alg`:
  Blood's TLS package has neither.

**Files that a partner signed with OpenPGP** (GnuPG, SAP Integration Suite) are checked by `seroni.filesign.pgp`. The partner sends their public
key, and you compare its fingerprint by telephone:

```blood
let trust = seroni.filesign.pgp.Trust { keys: seroni.filesign.pgp.key_ring(public_key)?, fingerprints: [partner_fingerprint] }
let who = seroni.filesign.pgp.verify_detached(signature, file, trust)?   // the signature came beside the file, as .asc or .sig
let (who, file) = seroni.filesign.pgp.verify_inline(message, trust)?     // the file is inside, readable or not: use nothing but `file`
```

- Only the keys in `Trust` are believed. There is no web of trust, and no key server is asked, so a partner who revokes a key must send it again.
- A key counts only for what it says itself: it must be for signing, neither expired nor revoked, and every name and subkey in it must be signed by it.
  A key to which somebody added something is left out as a whole.
- `Refusal.reason` has the same words as for CMS. `who.fingerprint` is that of the main key, also when a subkey signed.
- For a file that is too large to hold, `push` its pieces into `seroni.filesign.pgp.Checking.of(signature, trust)`, and believe nothing before `done`.
- Of a readable text (`--clearsign`), spaces at the end of a line and the last line end are not signed, and so they are not in `file`.
- Keys are RSA from 2048 bits, P-256, P-384 and Ed25519, of version 4 or 6. A self-signature with SHA-224 or SHA-3 is passed over: Blood does not have them.

## Data protection

Names, numbers and addresses of people can be stored so that a copy of the database says nothing, that a log never shows them, and
that they are gone everywhere, backups included, when their client leaves (`docs/contracts/data-protection.md`). The stored form is the
same in every language.

```blood
pub struct Phone {}
impl seroni.protect.Field for Phone {
    fn label(_f: Self) -> str { "order.phone" }                 // never changes once something is stored
    fn normal(_f: Self, value: str) -> str { value.replace(" ", "") }   // how two values are compared
}
provide { seroni.logres.secrets.Platform(section), seroni.secrets.Secrets.Of("platform", seroni.secrets.Policy {}), seroni.protect.Protection.Of([(Phone {}).label()], key) } { … }

let phone = seroni.protect.Protected.of(body.phone)             // printing it gives Protected[****]
let sealed = seroni.protect.seal(cx, Phone {}, phone)?          // for a text column
let index = seroni.protect.index(cx, Phone {}, phone)?          // for an indexed column beside it, to find the row by
match seroni.protect.open(cx, Phone {}, sealed)? { .Opened(p) => p.reveal(), .Erased => … }
```

- Each client has a key of its own: its secret `data-key` in the service's store of secrets. The first write makes it, under a lock
  that all instances share (`seroni.locks.database.Store`). A store that is only read (variables, files) is filled by hand.
- When the key cannot be read, nothing is stored and the error answers 503. There is never a plain value instead.
- **Seal and open while you hold no database connection.** The key may have to come from the platform, and the lock takes a connection
  itself. `examples/orders/phone.blood` shows it, with a command that has only the sealed text in it.
- Rows are found with `search`: `phone_index = ANY(…)`. Whoever reads that column sees which rows of a client are equal, so index only what is
  nearly unique. There is no search by a part, no order and no range.
- To replace a key, put the new one first in the secret and keep the old. `needs_reseal` says which rows still have the old one.
- `destroy(cx)` replaces the key with a mark. **It cannot be undone.** Every sealed value of the client then opens as `Erased`, also in
  events that carry a sealed text, and nothing can be written for the client. The answer has the day after which no backup has the
  key either. Audit it in your own use case.
- An event, an audit row, a log line or an address never has the plain value. Give the service `seroni.protect.metrics()` and check
  `seroni.protect.problems(labels, key)`.

## Clients that arrive, are suspended and leave

Logres decides which clients a service serves. `seroni.clients` keeps its answers in the table `fw_clients`, which every language
uses, and refuses whatever comes in for a client that is not served now:

```blood
let clients = seroni.clients.configured(values, "orders")?
provide { seroni.logres.clients.Clients(platform, "orders"), seroni.clients.Registry.Live(clients, pool), seroni.logres.clients.Served(pool) } {
    // Around the server: after the callers, before the routes.
    provide { seroni.clients.Gated(pool), seroni.logres.clients.WithAnnouncements(receivers, pool) } { .. }
}
```

- `begin(pool)` takes the table as it is before the server opens. `keep_current(pool, stop)` in a `fork` compares it with the platform at
  the start and then every hour, under a lock. An announcement of the platform (`POST /fc/dispatch/client-lifecycle`) is acted on at once: it only says which
  client to ask about, and what counts is the platform's answer.
- A request for a client that is not served gets `CLIENT_NOT_READY` (503), `CLIENT_SUSPENDED`, `CLIENT_CLOSED` or `CLIENT_NOT_SERVED` (403). An operator
  may still act for a suspended client. `.open_to_held()` on a route lets its people in as well, for an export or a bill.
- A delivery for a suspended client is put off, and one for a client that is gone is refused for good.
- For a client without a row the platform is asked, at most once a minute. If it cannot answer, the client is refused.
- A new service needs the platform once: it is not ready until it has read its clients. After that it starts and serves without the
  platform, from the table.
- A client that disappears from the platform is suspended, never closed, and an `ERROR` in the log says so. When the platform
  finds it again, it is served again.
- Put `event_types(application)` and `subscription(receivers)` of `seroni.logres.clients` in the definitions, `ClientsCheck` in the health
  checks and `LOOP` in the loops, and add `settings()`, `metrics()` and `migrations()`. Allow the pool two more connections.
- `only_active(pool, codes)` is for work that goes through clients, like a nightly job.
- Without Logres, `Source.Named(["acme"])` names the clients. In tests, `Registry.Fixed` gives their states.

### What a service does itself

`seroni.clients.Hooks` is what your service does when a client arrives, is suspended or returns, like making its first records or
closing its links. `Hooks.None` when there is nothing.

```blood
pub layer LinksClosed: seroni.clients.Hooks needs { std.sys.Net, std.sys.Poll } {
    fn all() -> Vec<seroni.clients.Hook> { [seroni.clients.Hook { at: .Suspension, name: "close-links" }] }
    fn step(mut tx: pg.Conn, cx: seroni.Context, s: seroni.clients.HookStep) -> seroni.clients.Did fails { seroni.longrun.Failed, seroni.Error } {
        // .. one second of work in `tx`, then:
        if more { seroni.clients.not_yet(Closed { links }) } else { seroni.clients.finished(links) }
    }
}
```

- A client is not served before the hooks of its `.Arrival` are done. Those of a `.Suspension` and a `.Return` run after the change.
- They run one after the other in a long run of the kind `client-lifecycle`: put `seroni.clients.kind()` among the kinds, provide
  `seroni.clients.Transitions` over your own `Work`, and add the lines of `hook_problems` to the start.
- A step may run twice, and a transition that failed begins again with its first hook. What is done already must be harmless.
- The comparison with the platform finds a transition that failed, so another attempt can be an hour away. After
  `client-lifecycle.transition-attempts` (5) it waits for an operator: `fw_client_lifecycle_stuck` counts these, and `restart(pool, cx, client)`
  begins again.

### The export of a client

A client that leaves gets everything that your service has of it as files, and its administrator can ask for them at any time.
A hook of `.Export` makes them, some in each step:

```blood
let did = if more { seroni.clients.not_yet(at) } else { seroni.clients.finished(at.orders) }
did.with_file("orders-${at.files}.csv", "text/csv; charset=utf-8", bytes)
```

- Set `export_store` (the name of an object store), `export_permission` and `target_url` (`seroni.logres.clients.target(base, receivers)`) of the
  `Lifecycle`, put `seroni.clients.export_kind()` among the kinds of long runs, and provide `seroni.clients.WithExports(runs, pool)`.
- That adds `POST` and `GET /api/client-export` and `GET /api/client-export/files/{hook}/{name}`, for who has the permission. They
  still work when the client is suspended or leaving. The address of a file works for `client-lifecycle.export-link-expiry` (5m).
- A file is `clients/{client}/exports/{run}/{hook}/{name}`, and `manifest.json` beside them lists each with its size and SHA-256.
- One file is in memory at a time, so begin another before it gets large. What is protected is only in it when the hook reveals it.
- The export of an offboarding starts by itself. When the offboarding is cancelled, its run ends and all exports of the client are deleted.
- The proof that a client may leave needs the export. A service without a hook of `.Export` counts as having nothing to hand over.

### The purge of a client

Before the date that the platform announced, the client's data is destroyed. **This cannot be undone.** Hooks of `.Purge` delete your
rows, in batches and by `cx.client` only:

```blood
let gone = seroni.data.query(mut tx, seroni.data.Statement.new("DELETE FROM orders WHERE id IN (SELECT id FROM orders WHERE client_id = $$1 LIMIT 500) RETURNING id").bind(cx.client))?
if gone.len() == 500 { seroni.clients.not_yet(Deleted { orders }) } else { seroni.clients.finished(orders) }
```

- It begins `client-lifecycle.purge-lead` (72h) before the date, and never earlier than `client-lifecycle.min-wait` (30 days) after the
  announcement. A nearer date waits for `confirm_purge_date(pool, cx, client)` by an operator.
- It waits for the export. An operator can go on without one with `purge_without_export(pool, cx, client, typed)`.
- The platform is asked first, and does not let anybody cancel the offboarding after it said yes. Without its answer nothing begins.
- The order: hooks of `.BeforeErase`, which can still read what is protected; the client's key; hooks of `.Purge`, the last one declared
  first; the results of long runs; the rows in Seroni's own tables; what `purge_prefixes` names in object stores; the exports.
- Rows that the law says must be kept: `finished(n).kept(count, "invoices-7y", until)`. `.remaining(count)` says how many of the
  client's rows you still counted. When that is more than you kept, the purge fails.
- `proofs(pool, client)` gives what shows it: each unit with its count, and after when no backup has a copy
  (`client-lifecycle.backup-retention`). The platform gets the moments of it, and is told again until it has them.
- A purge that fails begins again with its first hook, as every transition does. `fw_client_lifecycle_purge_overdue` counts those that
  are late.
- A service without protected fields provides `seroni.protect.Protection.None`. One that cannot purge does not start: `hook_problems`
  wants `seroni.clients.kind()` and `target_url` also when there are no hooks.

### What operators do

`seroni.clients.WithAdmin(runs, pool)` adds the routes under `/api/admin/clients` that the other languages have, for operators of the
platform with `admin_permission(application, "view")` or `"manage"`:

| Route | |
|---|---|
| `GET /` and `GET /{client}` | every client with its state, its last failure and its dates; one client with the proofs of its purges |
| `POST /reconcile` | compare with the platform now |
| `POST /{client}/retry` | begin a transition again that failed too often |
| `POST /{client}/confirm-date` | with the client's code in `confirm`: let the purge keep a date that is nearer than `client-lifecycle.min-wait` |
| `POST /{client}/export`, `GET /{client}/export` and its files | an export for the client. Not there without `export_store` |
| `POST /{client}/purge-without-export` | with the client's code in `confirm` |

None of them suspends or offboards a client, which is done on the platform. Put `admin_routes(application)` into the OpenAPI document as well,
and give the permissions of `ADMIN_ACTIONS` to a role. No language has pages for it yet.

## Settings of clients

What differs from one client to the next and changes while the service runs, like the minutes in which a ticket must be answered,
is a setting. It is defined in code, as a type of its own with a key, a default and a rule, and the values are in the table that
every language uses (`docs/contracts/client-settings.md`):

```blood
pub struct SlaMinutes {}
impl seroni.settings.Setting<Sla> for SlaMinutes {
    fn key(s: Self) -> str { "tickets.sla" }
    fn standard(s: Self) -> Sla { Sla { normal: 1440, urgent: 60 } }
    fn problem(s: Self, v: Sla) -> Option<str> { if v.urgent > v.normal { .Some("An urgent ticket cannot take longer.") } else { .None } }
}
let sla = seroni.settings.read(pool, cx.client, SlaMinutes {})?
```

- Writing one is a use case of your own, because only you know who may do it: `load` it with `seroni.settings.find(cx.client)`, read
  that with `of_rows`, change it with `with` or `without`, and add `saved(plan, settings)`. `examples/orders/colours.blood` does.
- All settings of a client are one row with one version. Of two people who change some at once, one gets `STALE_AGGREGATE`; a retry
  policy tries again.
- A stored value that the type cannot read is an error, never the default. Give new fields of a struct a default.
- `read` asks the database every time. `migrations()` has the table.

## Feature flags

A flag is on or off, or one of a few words, and operators change it while the service runs: for everybody, for a client, for a
share of the clients or by a rule. Declare it in a function, and ask it with the context:

```blood
pub fn photos_wanted() -> seroni.flags.Flag {
    seroni.flags.toggle("orders.parcel-photos", true).about("Photos of parcels can be added to orders.").for_clients_to_manage().expose()
}
if !seroni.flags.on(cx, photos_wanted()) { .. }        // `choice(key, words, default)` and `chosen(cx, flag)` for a word
```

A flag never says who may do something: that is a permission. Work of several steps asks once, at its start, and keeps the answer
with its data. `Who.of(cx).with("site", "jhb")` and `on_for` ask for more than the context knows. `exposed(who)` gives a browser
or an app the flags that were declared with `expose()`, without their rules.

`main` checks `seroni.flags.problems(seroni.flags.all_of([..]))` and provides `seroni.flags.database.Source(pool)`,
`seroni.flags.Flags.Live(flags)` and `seroni.flags.FlagsCheck`. After the migrations it calls `seroni.flags.database.sync`, which
never changes what operators set, and `Flags.refresh()`; it forks `keep_fresh(every_ms, stop)` beside the server, and
`seroni.flags.database.keep_listening(pg_config, stop)` or `seroni.redis.keep_listening(server, prefix, stop)`, which reads the flags again within about a second
of a change. Each listener has a connection of its own; the one to PostgreSQL must not go through a pooler that shares sessions. Flags are
answered from memory. While the database is down they stay as they were; before the first read they are what the code says. A test
provides `Flags.Pinned([("orders.parcel-photos", .On(false))])`.

The flags can also be kept elsewhere: provide another source, and call its `sync_flags` in place of `database.sync`.

- `seroni.redis.FlagSource(server, seroni.redis.flags_prefix("orders"))` reads the records of the other languages in Redis. Give each service on
  one Redis a prefix of its own, because `sync_flags` marks every flag that this service does not have as gone.
- `seroni.logres.FlagSource(issuer, application)` reads them from Logres, where operators change them in its console. The service's
  account needs the permissions there to read the snapshot and to sync the flags.

`seroni.flags.WithAdmin(application)` adds the routes under `/api/admin/flags` that show and change flags. Provide where they are kept:
`seroni.flags.database.Changes(pool)` or `seroni.redis.FlagChanges(server, prefix)`, with the prefix of its `FlagSource`. The routes have the
permissions of `admin_permission(application, action)`. Whoever has `manage` and is an operator of the platform changes everything.
Whoever has `manage-client` changes the flags declared with `for_clients_to_manage()`, for their own client and until an operator
locks it. A role that clients manage must not have `manage`; `sync` refuses it. Each change is a line in the log, and in
PostgreSQL an audit row too. It holds at once in the copy that made it, and in the others when they hear of it or read again. Whoever changes the tables by SQL must raise
`fw_feature_flag_revisions.revision` too, or nobody reads it, and `NOTIFY fw_flags_changed`, or nobody hears of it.

## Metrics

A service names its metrics when it starts and records by name:

```blood
seroni.metrics.counter("orders_pieces_total", "Pieces ordered.", [])      // in the list given to Metrics.Memory
seroni.metrics.Metrics.count("orders_pieces_total", [], 3)
```

`seroni.http.metrics()`, `seroni.data.metrics()`, `seroni.mail.metrics()`, `seroni.workflow.metrics()`, `seroni.longrun.metrics()`,
`seroni.flags.metrics()` and `seroni.trace.metrics()` are Seroni's own: requests, refusals of the limiter, runs of use cases, statements and connections,
mails, workflows, long runs, flags, spans; `seroni.redis.metrics()` for a service that uses Redis. The names and labels are those of the
other languages, so one dashboard serves all. `seroni.metrics.problems` checks the ones you add. Recording never fails: what names no metric, has the wrong labels
or is over `app.metrics.max-series` is dropped, counted in `fw_metrics_dropped_series_total`, and said once in the log at the next request.

Statements are measured by `query_in`, `exec_in` and `ask`, and connections by `seroni.data.take(pool)` and
`give(pool, move lease)`, which take the place of `pool.acquire()` and `Pool.release`.

`http.metrics.enabled` shows them at `/metrics`. Set `http.metrics.bearer-token` too, or keep that path away from the outside.

## Traces

Every answer has a `traceparent`, and so has every row of the outbox: a request joins the trace that its caller names, or
begins one. `trace=` on the line of a request in the log is its id. The context of a handler or a job holds it
(`cx.trace`). A delivery more than an hour after its event begins a trace of its own. The Logres outbox poller does not
pass a row's trace on yet, so a delivery begins a new one until it does; until then the correlation id joins the two.

**Spans.** With `tracing.exporter=otlp` and `tracing.otlp.endpoint` the service sends spans to an OpenTelemetry collector,
as JSON. Without that address it takes the one of `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, else `OTEL_EXPORTER_OTLP_ENDPOINT`. `log` prints them instead, for `local` and `test`. These are spans already: a request, a delivery, a firing, a
use case and its repeats, a state of a workflow, a pass of a repair, and each statement of a use case. Yours
are one line each, and a step's `cx` goes to what happens in it:

```
let pricing = seroni.trace.step(cx, "price order")
defer seroni.trace.end_step(pricing)
let rows = seroni.data.query_in(mut db, pricing, statement)               // `query` and `exec` make no span
let answer = seroni.http.send_out(pricing, "billing", "/invoices/{id}", request)   // carries the trace on
```

A request, delivery or run is kept or dropped whole, when it ends. It is kept when it failed (an answer of 5xx, an
`Internal` error), took `tracing.slow-threshold` (2 s), or is in the share `tracing.sample-ratio` (a tenth). It is also
kept when the caller sent `X-Trace-Keep: 1` and has the permission `{application}:admin:tracing:capture`, or when a
signed delivery or a service account's token says that its trace is kept. `sampled` from anyone else is ignored.
The flag `tracing-capture`, which every service with flags has, keeps everything that is done for the clients it is on for. Provide
`seroni.flags.Capturing` for it, or `seroni.trace.Capture.Off`. It does not run out: `fw_tracing_capture_clients` says for how many
clients it is on.

No value goes into a span: a statement's text has `?` for each one, an error is its code or `SQLSTATE`, never its
message. Keep it so with `seroni.trace.Spans.set`: ids are fine, names, addresses and amounts are not.

`main` provides `Outbound.Memory(tracing.room)` and `Spans.Recorded(tracing.rules)` from `seroni.trace.export.configured`,
and forks `keep_sending(tracing.target, stop)` beside the server. `tracing.rules.database = seroni.data.about(config.pg)` before that puts the
database's name and host on the spans of statements. It opens a `std.sys.Signals` watcher for `.Term` and `.Int`
before that, as you must before any `fork` of your own: otherwise SIGTERM ends the process at once on Linux. See [`examples/orders/main.blood`](examples/orders/main.blood).
Sending never holds a request up. A batch gets three tries; what is lost is counted in `fw_tracing_spans_total`.
A test provides `seroni.trace.Spans.None`.

## How it differs from the other languages

- **A use case is pure.** A Blood trait cannot reach the outside world, so `load` returns statements and
  `execute` returns a plan. Only the runner touches the database, and a rule is tested without one.
- **Reads belong to the load step.** `execute` cannot read anything more.
- **The trace is in `seroni.Context`.** Blood has no hidden context that follows a request, so it is passed like the rest.
- **Dependencies are in the signature.** Code that makes an id says `needs { seroni.Ids }`, and a test provides
  a known sequence.
- **A body's rules are its schema.** `@derive(std.Json, seroni.http.Described)` gives a type its schema, with the
  rules as attributes on its fields. The document shows that schema and the server checks against it, so there
  is no validator to keep in step. `Checks` is for rules that a schema cannot say.
- **Give a required field a default** (`customer: str = ""`). A member that was left out is then refused by its
  rule; without a default the answer is `INVALID_JSON`.
- **A handler waits on its own reactor.** `http.workers` is how many requests are handled at once.

## Conformance

| Vector | Runs | Differs |
|---|---|---|
| `tsid/tsid.json` | the decode cases | |
| `config/config.json`, `config/dotenv.json` | every case | |
| `migrations/outbox.json`, `outbox/outbox.json`, `outbox/outbox-push.json`, `outbox/outbox-timers.json` | every case | |
| `push/topics.json`, `push/mint.json` | every case | |
| `flags/evaluation.json` | every case | |
| `settings/client-settings.json` | every script | the text `"12"` for a whole number is refused, as in Go; `find` cannot name another client |
| `i18n/cases.json` | every case | |
| `httpclient/requests.json` | every case | |
| `ui-theme/theme-files.json`, `ui-theme/values.json`, `ui-theme/client-themes.json` | every case | |
| `objectstore/keys.json` | every case | |
| `secrets/env.json` | every case | |
| `protect/seal.json`, `protect/index.json`, `protect/keyrings.json` | every case | |
| `mail/messages.json` | 57 of 58 cases | the zero instant as an expiry: Blood has an `Option` |
| `mail/smtp.json` | every case, byte for byte | |
| `push/tickets.json` | the key set; the rest is for the gateway | |
| `usecase/scenarios.json` | 55 of 56 | no thread can be interrupted while it waits |
| `config/logres-keys.json` | 22 of 23 cases | whether a duration may be 0 is for the package that uses it |
| `http/errors.json` | 74 of 76 | see the first two gaps |
| `auth/spelling.json` | every case | |
| `auth/issued-before.json` | every case | |
| `field/cases.json` | every case | |
| `auth/login-failure.json` | every case | |
| `ratelimit/gcra.json` | every step, policy and name | |
| `lua/locks/*.lua` | byte for byte; `gcra.lua` against Go's copy | |
| `ratelimit/http.json` | 99 requests | four odd spellings of an address (`1.2.3`, `2130706433`, leading zeros, a numeric zone) are refused; Java reads them |
| `receivers/signature.json` | every signature and delivery | |
| `receivers/dispatch.json` | 71 of 75 cases | a handler that hangs or returns nothing, and a service that is not ready: Blood has none of these. No handlers: there is no route |
| `receivers/context.json` | every case | |
| `receivers/scheduled-jobs.json` | 63 of 64 cases | a handler that returns nothing: Blood has none |
| `flowcatalyst/sync-bodies.json`, `job-targets.json` | every case | |
| `workflows/ledger.json`, `workflows/tokens.json`, `workflows/mermaid.json` | every run and case | |
| `workflows/failures.json` | all 11 runs | where another language's handler panics, this one fails |
| `process/*` | the four diagrams and graphs byte for byte, and the list of problems | |
| `outbox/outbox-usage.json` | the three payloads, and the refused meters, quantities and clients | a record's id and instant are never the caller's, a context always has a correlation id, and no record has a message group |
| `measure/*.json` | every case, and the two tables | |
| `httpclient/circuit-breaker.json` | every policy, outcome and case | |
| `partitions/bounds.json` | every case | |
| `admin/partitions.json` | the gate, the documents, the refusals, and the durations that are whole days | the navigation: there is no console here |
| `document-links/links.json` | every case | |
| `filesign/fcsig-v1.json`, `zip-v1.json` | all 21 cases, 8 with another result | the policies `hybrid` and `pq` accept nothing without ML-DSA-65, so four genuine and four wrong files are refused with `policy_not_met`. The wrong ones are refused for the right reason under `classical` |
| `filesign/cms-*.json` | every case | |
| `filesign/pgp*.json` | every case | |
| `openapi/fixture.json`, `openapi/auth.json` | byte for byte, the fixture also with groups | |
| `auth/mldsa-token.json` | RS256 as written | ML-DSA-65 tokens are refused with `alg` |

## Known gaps

- **A request over a limit never waits** for its turn, as it may in the other languages: it would keep a worker busy. Requests above
  `http.workers` wait without an answer of ours.
- **Calls to named services** have no setting for the connections to each host: a worker makes one call at a time, so there are never
  more than `http.workers` and the background work make.
- **A panic ends the process.** An overflow, an index out of bounds or a failed `requires` is a trap, and nothing
  can catch it. The other languages answer `500` and go on. Run more than one instance.
- **A malformed `%` escape in a path** is refused by Blood's own parser, with a plain `400` and no envelope. So is
  a body over 1 MiB (`413`).
- **A handler cannot see the caller's address.** Blood does not pass it on. A limit by address, the sign-in's
  included, reads `X-Forwarded-For`, so say how many proxies are in front (`auth.proxies` for the sign-in). Without
  one, all callers share one budget, and one caller can use it up for everyone.
- **JSON names are said twice.** A field or variant renamed with `std.Json(rename: ..)` still has its own name in
  the document; `Described(name: ..)` exists for variants only. Do not rename fields.
- **No ML-DSA-65.** Blood does not have it. The platform must sign this application's tokens with RS256.
- **Files are signed with Ed25519 only.** Blood's TLS package can check the signatures of RS256 and not make them. The policies `hybrid` and `pq`
  accept nothing. Of the files that others signed, those with a key on the curve P-521 cannot be checked.
- **Blood's cryptography and TLS are unaudited**, TLS is 1.3 only, and it dials IPv4 only.
- **Only a wait can be cut short.** When the time of a delivery (`logres.receivers.dispatch-timeout`, 25 s), a scheduled job or an
  external state is up, its handler is cancelled: a wait for the database or for another service fails at once, and so does
  every later one. One that calculates on is waited for, and a job keeps its lock until then: ask
  `std.tasks.scope_cancelled()` in a long loop. Work that must still happen after that belongs in a `defer`.
- **PostgreSQL finishes a statement that nobody waits for any more**, and holds its locks until then. Workflows and long runs end such a
  session of theirs. For the rest set `client_connection_check_interval` (`ALTER ROLE app SET client_connection_check_interval = '1s'`)
  or a `statement_timeout`.
- **A workflow's handler must not trap.** A trap ends the process; the platform then sends the wake-up again, so a state that
  always traps does so at every delivery.
- **Signed questions for process managers need Logres 0.57.3 or later.** Earlier versions sign them unlike their other deliveries,
  and every service refuses them with a 401.
- **`fw_usage_recorded_total` counts a joined use case when it ends**, though its caller may still roll back. The rows are right.
- **A step of a long run must not trap** either, for the same reason.
- **Firings wait in memory.** One that was answered and still waits when the process is killed does not run.
- **A push holds 16384 bytes of data at most.** `push.max-data-bytes` is ignored, with a warning.
- **A use case that joins a transaction cannot send mail directly.** With `smtp` or `custom` it is refused with
  `MAIL_IN_JOINED_RUN`, and `send_mail` in a transaction with `MAIL_IN_TRANSACTION`: the runner cannot see that commit. The
  other languages wait for it. With `platform` both work.
- **A collector of spans** must speak plain HTTP or TLS 1.3.
- **Flags that the platform keeps** are changed in its console only, and a change holds at the next reading.
- **A plain `query` or `exec` is not measured**, and the database and the Redis are always called `main` in the metrics. A
  script on Redis is one `EVALSHA`, with the wait for a connection.
- **Of pages, Brotli is not built**, because Blood has only a decoder. An answer that goes on (`go_on`) asks its route again after a time; a
  handler that writes to an open stream itself is not built. The page policy allows `'unsafe-eval'`, which Datastar needs.
- **Of object stores:** the routes behind the
  links of a store in memory or in a folder hold the whole body, so a value or a part has 64 MiB at most there unless the store
  says otherwise; links to S3 do not have this limit. Reading a value that is replaced meanwhile fails, where the other
  languages go on with the old one. It was tested with RustFS and LocalStack, not with Amazon S3.
- **A secret that is changed in the platform's own console** is noticed when its five minutes are over, as in the other languages. No language
  has a store for AWS Secrets Manager or Parameter Store yet.
- **AWS profiles** with keys of their own are read. One that uses SSO, another role or a command is refused with a hint: put its keys in the
  environment with `aws configure export-credentials`. An EC2 instance is asked with a session (IMDSv2) only.
- **A body over a route's limit** is refused by Blood itself, with a plain `413` and no envelope, when the limit is 1 MiB or more.
- **Of MCP, these are not built:** `mcp.accept-issuer-audience`, which the other languages have for one release only, and
  keeping the spans of a call because its caller asks for it.
