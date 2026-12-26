# Contract: the application template (`fw new`)

Status: **approved 2026-12-04 for plan item N9 (every decision of section 15 and the three open
questions of section 16 ruled by the owner that day). The Go service is built (2026-12-04,
`go/fwcli`); the phone app type (section 9) is not, because what section 9.5 lists does not exist
yet; Java is later (section 10). The TypeScript service is built too (2026-12-17, `seroni new --lang ts`;
the template is `go/fwcli/_template/ts-service/`, checked by `make -C go ts-template-check`), the service
of section 4 with TypeScript names, as the Rust one of section 10a is with Rust names. One for the
experimental Blood port is in section 10b.** The sections below were rewritten with the build where it
differed from the text; each such place says "As built". The owner's rulings at the top of section 15
(decisions 5 and 11) are in the text now.

A team that starts a service on the framework today copies an example. The examples are honest
but they are not starting points: `go/examples/orders-demo` is a port of a Java demo with a
command-line scenario, a fake platform, a Java database test and an extension mechanism for the
admin area; `tickets-trial` is a parity gate with nine operations, a notifier, a sweep and gauges.
A developer, or a coding agent, has to work out which half of each file is the framework's advice
and which half is the example's history. What they then write drifts from the framework within a
week, and the skills an agent needs are copied by hand, from whichever version was at hand.

This contract specifies one command, `fw new`, that writes a new service the way the framework
already says a service should look, and nothing else:

1. **A Go service wired the direct way**: one aggregate, its use cases, checked SQL, a receiver on
   a named dispatch endpoint, an admin section, server-rendered pages, a small JSON API with its
   committed OpenAPI document, tests, and CI. It builds, passes its own checks and runs on the day
   it is generated.
2. **The instructions for coding agents**: an `AGENTS.md` (and `CLAUDE.md`) for the application,
   and the framework's skills copied into both places agents look, from the framework version the
   service depends on, with a command that copies them again (the "installer and update command"
   that `skills/README.md` and the docs page `/framework/coding-agents/` promise).
3. **What the platform needs** to know about the service, written down for the operator who
   registers it, and the configuration keys it fills.
4. **A React Native app type**: a phone app for field workers beside the service, signing in
   through the platform's field libraries, calling the service through a client generated from its
   OpenAPI document, and updated over the air by the platform's app updates.

The template is **generated once and then belongs to the application**. `fw` never edits an
application's code afterwards; the only thing it replaces later is the framework's own skills.

## 1. Who does what

By the owner's rule (2026-12-03) the platform takes only what is genuinely shared or needs central
control. A template is not: every file it writes is the application's. The platform holds the
registration of the application (its code, its service account, its login client, its signing
secret), because those are credentials and identities held once.

| | The platform | The framework | The application |
|---|---|---|---|
| The generator `fw` and the template | Nothing | Writes, tests on every change, releases | Runs `fw new` once |
| The generated code | Nothing | Nothing after generation | Owns it, changes it, deletes what it does not need |
| The skills | Nothing | Writes them; `fw skills update` replaces them | Commits the copies; never edits them |
| `AGENTS.md` / `CLAUDE.md` | Nothing | Writes the first version | Owns them after generation |
| Registration: application, service account, login client, signing secret | Holds them; an operator creates them | Lists what is needed (section 8) | Puts the values in its environment |
| Definitions (event types, roles, connection, subscriptions) | Holds the synced copy | The `sync` command | Declares them in code |
| Phone app updates and binaries | The update server, signing, rollout, install links (`fcdev updates`) | Nothing | Publishes from its pipeline |

## 2. Names

| Thing | Name | Why |
|---|---|---|
| The command | `fw` (`fw new`, `fw skills update`, `fw version`) | the name `docs/go/design.md` already uses for the framework's tooling (`fw sql`); not `fcdev`, which is the platform's |
| Its Go module | `github.com/flowcatalyst/framework/go/fwcli`, directory `go/fwcli/`, tag `go/fwcli/vX.Y.Z` | its own module so that it can embed the template and the skills, be tagged after the modules it names (section 11), and keep its code out of every application's module graph (recommended; decision 1) |
| The program | `go/fwcli/cmd/fw` | run with `go run github.com/flowcatalyst/framework/go/fwcli/cmd/fw@vX.Y.Z new ...` or installed with `go install` |
| The template's files | `go/fwcli/_template/go-service/` and, for the phone app, `go/fwcli/_template/phone-app/` | As built: the leading `_` keeps the template's packages out of `go build ./...` and every other `./...` pattern in `go/fwcli` (the go command ignores such a directory), so the template is compiled only when it is generated; `//go:embed all:_template/go-service` still reaches it |
| The record of a generation | `.fw/template.json` in the generated repository | read by `fw skills update` (section 7) |
| The CI targets | `make -C go template-check` (part of `go-check`, and the Go workflow's `template` job), `make -C go template-release-check` | section 11 |
| Changing the template | `make -C go template-edit DIR=<dir>` writes the template as a service with its own tokens; change it there (`make generate`, `make check`); `make -C go template-save DIR=<dir>` copies it back | As built: the template is that service, so it is edited as code and never by hand in its token form |

## 3. What exists today

Read 2026-12-04 at `261f3c08`.

- **Examples, not templates.** `go/examples/orders-demo` (core module), `go/flowcatalyst/examples/tickets-trial`
  and `orders-demo` (flowcatalyst module), `go/ui/fwui/examples/orders-demo-templ` (server-rendered,
  no database), `examples/*` in Java. Each shows parts of the shape of section 4; none shows all of
  it, and each carries parity scaffolding a new service must not copy.
- **The wiring shape is fixed** (`docs/go/design.md` section 1.2): `Declare` functions at
  declaration time return typed handles; one build function constructs the services in order and
  returns what to serve; a `Deps` struct carries what tests replace. No container, no reflection.
- **The default UI is server-rendered** (owner ruling 2026-11-17, `docs/STATUS.md`): `go/ui`
  (templ, Datastar) and `go/ui/fwui` (its wiring into `fw` and `httpfw`). The Nuxt UI package is
  the second option. The shared admin pages exist **only** for the Nuxt UI package; a
  server-rendered application has the admin registry and its operations but no admin pages
  (docs page `/framework/ui/overview/`, "Shared admin pages: No").
- **Released Go modules** (when this was written): the core (`go/v0.5.0` the newest tag), `go/ui`
  (`go/ui/v0.6.1`) and `go/flowcatalyst` (`go/flowcatalyst/v0.3.5`); `go/ui/fwui` had never been
  released. **Since 2026-12-04** (section 12, item 1): `go/v0.6.0`, `go/ui/v0.7.0`,
  `go/flowcatalyst/v0.4.0` and the first `go/ui/fwui/v0.1.0`, with `make -C go release-go-fwui`.
- **Checked SQL** in an application is a 20-line `tools/fwsql/main.go` over `sqlfw.Main` naming the
  migration sets, an `sqlc.yaml`, the committed `.fw/schema/` and `internal/dbq/`; `sqlc` v1.31.1
  must be on `PATH`.
- **Skills**: thirteen in `skills/`, checked by `go/internal/skillscheck` (APIs named, pages
  linked, length). There is no install or update command.
- **The platform's local tools**: `fcdev start` (a local platform on port 8080, its embedded
  PostgreSQL on 15432) and `fcdev init`, which creates an application and its service account and
  writes a `.env` with `FLOWCATALYST_BASE_URL`, `FLOWCATALYST_APP_CODE`, `FLOWCATALYST_CLIENT_ID`,
  `FLOWCATALYST_CLIENT_SECRET`, `FLOWCATALYST_SIGNING_SECRET`, `FLOWCATALYST_WEBHOOK_AUTH_TOKEN`
  and `FLOWCATALYST_APP_KEY`. **These are not the framework's keys**: the framework reads
  `FLOWCATALYST_APPLICATION`, `FLOWCATALYST_RECEIVERS_SIGNING_SECRET` and
  `FLOWCATALYST_RECEIVERS_BEARER_TOKEN`, and reads no `.env` file at all (it reads
  `config/*.yaml`, the environment, and `config/secrets.local.yaml` when `APP_ENV` is `local` or
  `test`). `fcdev init` also provisions no login client, so a service with sign-in cannot be run
  against it without a further manual step. Section 8.2 and decision 9.
- **Since the build (2026-12-04)**: `fcdev init --framework` (on the platform's main, not yet in a
  release; `fcdev` 0.37.0 does not have it) closes the two gaps of the previous paragraph: it
  provisions a public login client and writes the framework's keys, the application's own database
  on fcdev's PostgreSQL included, to `config/secrets.local.yaml` (section 8.2). There are seventeen
  skills, `flowcatalyst-application-layout` among them.
- **Phone apps**: the platform's app updates are built (`internal/platform/appupdate`, `fcdev
  updates`); the field libraries are (`@flowcatalyst/field-react-native` 0.7.0, installed from a
  git tag). The Expo config plugins, the release tooling, the offline queue, the JSON client and
  the sign-in screens are copied by hand between applications today; the owner ruled where the
  first four should live (implementation plan, "The React Native app type and the update server"),
  and none of them has moved yet.

## 4. The Go service

### 4.1 What `fw new` is asked

```
fw new <directory> --module <go module path> --app <application code> --title "<display name>"
       --aggregate <singular> --plural <plural> [--subdomain <segment>] [--port <n>]
       [--phone-app <app key>]
```

- `--app` must pass `fw.ParseApplicationCode` (`[a-z][a-z0-9-]*`); `--aggregate`, `--plural` and
  `--subdomain` must be segments of an event type (`[a-z][a-z0-9-]*`), and the aggregate's Go
  names are derived from them by a fixed rule (`work-order` gives `WorkOrder`, `workOrder`,
  `work_order` for SQL). The plural is asked, never guessed. `--subdomain` defaults to the
  aggregate's plural.
- As built, `fw new` refuses more, all problems reported at once: a module path whose first element
  is not a lower-case domain (`example.com/team/service`; without a dot, `goimports` sorts the
  service's own imports as the standard library's), or one inside the framework's; an application
  code longer than 63 characters or naming a database that is PostgreSQL's or the platform's
  (`flowcatalyst`, `postgres`, `template0`, `template1`, a `pg-` prefix), since `fcdev` names the
  database after it; a segment with an empty word (`work--order`) or longer than 40 characters (the
  `<plural>-review` endpoint name and the table's index names must stay within their limits); a
  plural equal to the aggregate; an aggregate whose package would be a Go keyword, a package the
  template imports or a directory of the service; a name the template's own code already declares
  (`Status`, for example); a table the framework owns (`fw_*`, `outbox_messages`); a title with
  other than letters, digits, spaces and `. , ' & ( ) -` (it is written into Go, JSON, YAML,
  Markdown and a shell argument as it is), or longer than 60. A word `id` becomes `ID` in Go names
  (`id-card` gives `IDCard`), as sqlc and Go write it.
- `--port` is the local HTTP port written to the configuration (default 8091). `8080` and `15432`
  are refused: they belong to a running `fcdev`; so is a port outside 1024 to 65535. As built,
  `fcdev`'s ingestor runtime also defaults to 8091 when it runs (`--ingestor-port`,
  `FC_INGESTOR_PORT`); the generated README says so. An open question for the owner (section 16).
- `--phone-app` is refused, naming section 9.5, until the phone app type is built.
- The directory must not exist or must be empty. `fw new` writes nothing outside it, needs no
  network and no database, and runs no `git` command: it does not create a repository, commit or
  push.
- It is not interactive. Every answer is a flag, so an agent can run it and CI can test it.
- On success it prints the next steps: the commands of section 4.6 and the registration list of
  section 8.

### 4.2 How the template is written and filled

- The template is a tree of ordinary files embedded in the `fw` binary. A file holds **literal
  tokens** (the module path, the application code, the title, the subdomain, the aggregate's forms,
  the port) that `fw new` replaces; there is no template language, no condition and no loop in a
  file. A choice that changes what is generated (the phone app) is a **whole overlay** of files
  added, never an edit inside a file. That keeps every file of the template readable as the code
  it will become, and every generated file reviewable in a diff of the template.
- `go.mod` is stored as `go.mod.tmpl` (and `go.sum.tmpl`): `//go:embed` does not reach into a
  directory that holds another module's `go.mod`, which is also why the template is tested by
  generating it (section 11) rather than by compiling it in place.
- Generated files the template commits (templ's `*_templ.go`, sqlc's `internal/dbq/`, the
  `.fw/schema/` directory, `web/openapi.json`) are in the template already generated, with the same
  tokens; `make check` in the generated service fails if any of them is stale, so a token that
  breaks generated code is found in CI, not by a user.
- `go.sum` is part of the template, made at release for the exact module set (section 11), so
  generation is offline and the first build downloads exactly what the framework tested.
- As built, three generated files are not only replaced: their content depends on a name's sort
  order or length, which a token changes. `fw new` sorts `web/openapi.json`'s paths, schemas and
  tags, and the structs of `internal/dbq/models.go`, again after the replacement, and moves the
  columns templ writes into `*_templ.go` to where they are in the replaced `.templ` file. Each is
  then byte for byte what `make generate` writes, which `make check` compares. A test generates the
  template with its own tokens and requires the template back unchanged.
- As built, the Go formatting rules depend on a name's length too (gofumpt splits a long one-line
  function), and `goimports` groups the aggregate's import by its position in the alphabet: the
  template writes such functions on several lines and the aggregate's import in a group of its own,
  so that every answer set formats the same.

### 4.3 The layout

As built (the golden listing of section 11, `go/fwcli/testdata/listing.txt`, has every file):

```
<directory>/
  go.mod                       module <module>; go 1.27; requires the framework's four modules at one tested set;
                               tool directives for templ and fwvet (fwvet at the core version required)
  go.sum                       made for that set (section 4.2)
  main.go                      the commands: serve (the default), sync, openapi
  app/
    app.go                     NewApp, Declare (typed handles), Build (the one build function), Deps, the page shell
    roles.go                   the roles, what each grants, and their declaration for sync
    signout.go                 the sign-out form's Datastar attributes (section 4.5)
    main_test.go               fwtest.Main and the running service the tests call
    web_test.go                operations and pages through the whole pipeline
    receivers_test.go          signed deliveries to the named endpoint; what sync would send
    openapi_test.go            the document equals web/openapi.json
  <aggregate>/                 the domain package (the aggregate's name without hyphens: workorder)
    <aggregate>.go             the aggregate: typed id, client, version, fields, status; the module's migrations
    events.go                  the event types and their data
    commands.go                the commands and their validation (validate.FieldOf)
    usecases.go                three use cases (section 4.4)
    repository.go              the repository over the generated queries
    receiver.go                the handler on the named endpoint
    api.go                     the typed JSON operations
    pages.templ, pages_templ.go, pages.go   the server-rendered pages
    admin.go                   the admin section and its page
    definitions.go             the event types the platform is told about
    permissions.go             the permissions
    migrations/V0001__create_<plural>.sql
    usecases_test.go, repository_test.go, main_test.go (fwtest.Main)
  sql/<plural>.sql             the checked queries
  sqlc.yaml, .fw/schema/, internal/dbq/
  tools/fwsql/main.go          `go run ./tools/fwsql generate|check`
  tools/lint/go.mod, go.sum    the pinned lint tools: gofumpt, golangci-lint, NilAway (the framework's own tools/go.mod)
  i18n/en.json, i18n/i18n.go   the application's messages over the kit's catalog (decision 18)
  config/application.yaml      every non-secret setting, commented
  config/application-local.yaml   the platform on for APP_ENV=local (section 5)
  config/secrets.local.example.yaml   the secret keys with empty values (section 5)
  web/openapi.json             the committed OpenAPI document
  .golangci.yml                the framework's lint profile (decision 19)
  Makefile                     check, fmt, generate, run (section 4.6)
  .github/workflows/ci.yml     section 4.7
  AGENTS.md, CLAUDE.md         section 6
  .agents/skills/flowcatalyst-*/SKILL.md, .claude/skills/flowcatalyst-*/SKILL.md   section 7
  .fw/template.json            the fw version, the module set, the answers given and the skills copied
  README.md                    run locally, register with the platform (links the docs site)
  .gitignore                   config/secrets.local.yaml, bin/
```

One package per aggregate, and the wiring in `app`, because that is where a second aggregate goes:
a second package beside the first, declared and built in `app`. The command-line entry is thin
(`main.go` only parses the command and calls `Launch`), as in `tickets-trial`.

As built, where it differs from the text first written: the lint tools are a module of their own
under `tools/lint/` (the framework's `go/tools/go.mod`, kept equal by the shared-files mechanism),
and templ and `fwvet` are `tool` directives of the service's `go.mod`, because templ's runtime and
fwvet's analyzers must be the versions the service builds with. The roles are in `app/roles.go` (the
admin role grants the admin sections' permissions, which only `app` knows), not in the aggregate's
`definitions.go`. No connection is declared: the timer needs none, and a connection is for
subscriptions, which the template has none of (decision 7). `CLAUDE.md` is not a template file: `fw`
writes it from `AGENTS.md`.

### 4.4 The domain: one aggregate, three use cases

The aggregate is deliberately small: an id (`fw` ids, a TSID with the aggregate's prefix), the
client, a version for optimistic locking, a title, a status (`OPEN`, `CLOSED`), a `flagged` mark,
and the instants it was opened and changed. Its table carries the client and the status as indexed
columns, because the list is filtered by both (CLAUDE.md, "Relational columns vs. JSONB"). It is
not an append-only table, so it is not partitioned.

| Use case | What it shows |
|---|---|
| **Open** | a new aggregate (`Fresh`), validation by field, the event in the plan, and a **durable timer**: a dispatch job to the service's own named endpoint with `usecase.ScheduledFor(t)` and `usecase.IdempotencyKey`, `t` from the injected clock, the target a value handed in from the build function (`fc.DispatchTarget(endpoint)`), added with `Plan.Dispatch` so it commits with the change |
| **Close** | a loaded aggregate (`Loaded`) and the version check; closing a closed record returns `usecase.NoChange`, never a business-rule error, so a repeated request is not counted as a failure |
| **Flag** | the timer's handler calls it: it loads the record, decides from the state it finds, and returns `NoChange` when the record is closed or already flagged |

The receiver is the timer's: `flowcatalyst.OnDispatchNamed` on an endpoint of the aggregate's own
(`<plural>-review`), running the Flag use case joined to the delivery's transaction, answering
`Ack` for done and for nothing-to-do, `Reject` for a delivery it can never process. A timer cannot
be taken back, which is why the handler decides from the state and never assumes. This is the
template's example of a receiver on a named endpoint (decision 7 says why a timer and not a
subscription to its own event); the events are still declared and synced, so another service can
subscribe to them.

### 4.5 The edges: pages, JSON, admin, platform

- **Sessions and login** through the platform: `authdb.Declare` and `auth.Declare`, the database
  session store, `auth.Permissions(auth.ScopesMapper().And(auth.ByRole(roles)))`, the roles in
  `app/roles.go`. A page or operation names its permission; no route is open except health, the
  login routes and the static assets.
- **Server-rendered pages** with `fwui.Declare` and `Build`: the list (filtered by status, paged
  with the kit's list), the open form (post, redirect, get; errors next to their fields), the
  detail page with the close action as a Datastar patch. Handlers call the use cases directly. The
  messages are keys in `i18n/en.json` over the kit's catalog.
- **A small JSON API**: two typed operations, list and open, with their permissions and declared
  errors, so that the OpenAPI document exists from the first day (`openapi` command, committed,
  compared in a test). It is what the phone app's client is generated from (section 9) and what an
  MCP tool would be declared over later (decision 6).
- **The admin area**: `admin.Declare`, the config section (`adm.Config()`), and one section of the
  application's own: an overview of the client's records by status, a typed operation under
  `/api/admin/` with its `{application}:admin:<plural>:view` permission. As built (decision 5 (c)):
  the admin pages are `go/ui/fwui/adminui`'s (the shell, the config section, and the platform's
  sections of `platformadmin`: the catalog, users and activity), and the application's own section is
  a page under `/admin/<plural>` rendered in that shell with `Pages.Page`, guarded by the same
  permission.
- **Signing out**: the framework has no server-rendered sign-out yet (`/auth/logout` is a JSON
  operation answering `endSessionUrl`). As built, the shell's sign-out is a form posting JSON with
  Datastar attributes that then follows `endSessionUrl` (`app/signout.go`); it is not exercised by a
  browser test (decision 17). A sign-out helper in `fwui` would replace it.
- **The platform**: `flowcatalyst.Declare` and `Build` with the databases and a lock store, the
  definitions in `<aggregate>/definitions.go` (the event types; the roles in `app/roles.go`), the
  receivers' routes, and the `sync` command. It is off in `config/application.yaml`
  (`flowcatalyst.enabled: false`) so the service builds, tests and starts without a platform, and on
  in `config/application-local.yaml`, so `make run` (`APP_ENV=local`) uses the `fcdev` that `fcdev
  init --framework` registered it with (fcdev does not write that key). The tests run with
  `APP_ENV=test` and keep it off; the receiver is tested through signed deliveries (section 4.6).
- **Locks**: the database driver (`dblock`), because the receivers' overlap lock and every
  framework loop need one store every replica shares; no Redis in the template.
- **What comes free with `fw`**: health checks, the metrics endpoint, tracing with the core's
  settings (the OTLP exporter off), graceful shutdown. The template adds no span and no logger of
  its own.

Nothing else is in the default template: no push or live pages, no feature flags or client
settings, no long runs, object stores, mail, metering, protected fields, client lifecycle, MCP
tools or partitioned tables. Each has its skill, which the agent loads when the task needs it
(decision 8).

### 4.6 Tests and the local loop

The tests follow the skill `flowcatalyst-testing`, against a real PostgreSQL that `fwtest` starts
embedded (no Docker), each test on its own cloned database:

| Test | It asserts |
|---|---|
| use cases | the result; the committed row; the event row in `outbox_messages`; the timer's dispatch job with its `scheduledFor` and idempotency key; a rejected command writes nothing; closing twice is no change; another client can neither see nor change the record |
| repository | `usecasetest.Repository` passes |
| operations and pages | 2xx and the body; a `400` naming each bad field; each declared error; `403` without the permission; `401` without a session (the session from `auth`'s `Testing()`); a page renders and a bad form shows its errors |
| receiver | a delivery signed with `fakeplatform.DeliverTo`, built from the outbox row the Open use case wrote, is `Ack`ed and flags the record; a second delivery changes nothing; an unusable one is rejected |
| OpenAPI | the document equals `web/openapi.json` |
| definitions | they validate (the check `flowcatalyst.Build` makes at start-up, reported as a `*fw.StartupError`); as built, also a dry-run sync against `fakeplatform` names the event types and the roles |

No browser test is generated while the e2e kit can only be used from a checkout of the framework
(decision 17).

`make check` runs what CI runs: gofumpt, golangci-lint, `go vet` with `fwvet` (built from the core
module at the required version), NilAway, `go test -race ./...`, `go run ./tools/fwsql check`,
`templ generate` with no diff, the OpenAPI comparison, and `cmp AGENTS.md CLAUDE.md`. `make run`
starts the service with `APP_ENV=local`: its database is the one `fcdev init --framework` made on
fcdev's PostgreSQL, and sign-in and dispatch go to that `fcdev` (section 8.2; decision 11).

As built, the tests keep their database explicit: under `APP_ENV=test` the framework also reads
`config/secrets.local.yaml`, so each test starts the service from a temporary directory holding only
the committed `config/application.yaml`, with the database `fwtest` made and the platform off.

### 4.7 CI

`.github/workflows/ci.yml`: Go at the version the framework builds with, `sqlc` at the version the
framework pins, then `make check`. PostgreSQL is `fwtest`'s embedded server, as on a laptop (no
service container); `govulncheck` as a second job. GitHub Actions only (decision 16). Nothing is
deployed, and no secret is needed to run it.

## 5. Configuration and secrets

As built:

- `config/application.yaml` holds every non-secret setting the template uses, commented with the
  environment variable that overrides it: the database (`database.instances.main`, by default
  `jdbc:postgresql://localhost:15432/<application code with - as _>` with the same user name, the
  database `fcdev init --framework` makes; the values it writes to `secrets.local.yaml` win),
  `http.port`, the `auth.*` keys (`auth.issuer`, `auth.client-id`, `auth.public-base-url`; the login
  client is a public client with PKCE, so there is never an `auth.client-secret`),
  `flowcatalyst.application` (the application code), `flowcatalyst.enabled: false`,
  `flowcatalyst.base-url` and `flowcatalyst.subscription-target-base-url: http://localhost:<port>`
  (needed by `DispatchTarget`, which works whether or not the module is enabled).
- `config/application-local.yaml` sets `flowcatalyst.enabled: true` and nothing else.
- Secrets are never in a committed file. `config/secrets.local.example.yaml` lists the secret keys
  with empty values (`database.instances.main.password`, `flowcatalyst.client-secret`,
  `flowcatalyst.receivers.signing-secret`, `flowcatalyst.receivers.bearer-token`). `fcdev init
  --framework` writes the git-ignored `config/secrets.local.yaml` with them and the local
  addresses; without it the developer copies the example there. It is read only when `APP_ENV` is
  `local` or `test`. In any other environment the values come from the environment.
- No example value looks like a real credential.

## 6. `AGENTS.md` and `CLAUDE.md`

A rules file is read in full on every task, so it is short (under about 80 lines) and holds only
what cuts across every task; a skill holds what belongs to one task. The generated `AGENTS.md`
says:

1. What the service is, its language and framework version, and where each kind of code lives
   (the layout of section 4.3, in five lines).
2. The commands: `make check` before a commit, `make generate` after a query, a template or an
   operation changed, `make run`; the ports never to use (8080, 15432).
3. The rules that hold for every change, each with its reason in one sentence: business data is
   written by a use case; time from the injected clock and ids from the `Boot`; the client from the
   `fw.Context`, never from input; no secrets in the repository; generated files are committed and
   regenerated, never edited; tests run against the real database.
4. The skills, one line each, and that the `flowcatalyst-*` folders are replaced by
   `fw skills update` and are never edited; rules of the application's own go in this file or in a
   skill with another prefix.
5. A section headed "This application's rules", empty, for the team.

`CLAUDE.md` is a byte-identical copy (Claude Code reads `CLAUDE.md`; other tools read `AGENTS.md`),
compared by `make check`, as in this repository (decision 12). Both belong to the application
after generation: `fw` never rewrites them.

As built, `go/internal/skillscheck` reads the template's `AGENTS.md` and `README.md` as it reads a
skill (no API that does not exist, no page or anchor the site does not have, no em dash), requires
`AGENTS.md` to list every skill and to stay under about 80 lines, and requires `go/fwcli/skills/` to
hold a byte-equal copy of every skill.

## 7. The skills, and `fw skills update`

- `fw new` copies every skill of `skills/` into `.agents/skills/<name>/` and `.claude/skills/<name>/`
  (the two places `skills/README.md` names). All of them: a skill costs nothing until its
  description matches the task.
- The `fw` binary embeds the skills of the commit it was built from. `skills/` is outside the Go
  module, so the build copies it into `go/fwcli/skills/` with the shared-files mechanism of
  `go/internal/conformance/shared-files.txt` (`make -C go go-sync-shared`, and a test that fails on
  a byte of difference). A skill therefore always matches the framework version the generated
  `go.mod` requires.
- `fw skills update` in an existing repository (generated or not) replaces every `flowcatalyst-*`
  folder in both places with those of the `fw` version run, removes `flowcatalyst-*` folders that
  version no longer has, and leaves every other folder alone. It reads `go.mod` and refuses when
  the core module's required version differs from the `fw` version's set, naming the `fw` version
  to run (`go run ...@vX.Y.Z skills update`), so a skill never describes an API the application's
  framework does not have (decision 13). It updates `.fw/template.json` if present, and never
  touches code, `AGENTS.md` or `CLAUDE.md`.
- `fw skills install` is the same for a repository that has none yet.
- A skill of its own, `flowcatalyst-application-layout`, for "add a second aggregate" or "where
  does this go" in a service of this shape (decision 14; owner rule: a capability comes with its
  skill). Built.
- As built, `fw skills install` refuses a repository that already has a `flowcatalyst-*` skill (use
  `update`), and both commands need no `go.mod` to install into a repository that is not Go; when a
  `go.mod` requires the core module, its version must be the `fw` version's.

## 8. What the platform needs

`fw new` registers nothing and calls no platform API: registration needs an operator's rights, and
the platform shows a secret once, to whoever creates it. The generated `README.md` lists what to ask
for, and which setting each answer fills.

### 8.1 On a platform environment

| What | Who creates it | How | Fills |
|---|---|---|---|
| The application, with the code given to `--app` | an anchor administrator | the console, or the applications API | `flowcatalyst.application` |
| Its service account: role `platform:application-service`, attached to the application, anchor scope with no client ids | an anchor administrator | `POST /api/applications/{id}/provision-service-account` | `flowcatalyst.client-id`, `flowcatalyst.client-secret` |
| The login client, a public client, with `{public base URL}/auth/callback` as redirect URI (and the post-logout URI, only for an application that sets `auth.PostLogoutRedirect`; the template does not) | an anchor administrator | `POST /api/applications/{id}/provision-login-client` | `auth.client-id` (never a client secret); `auth.issuer` and `auth.public-base-url` are addresses |
| The signing secret the platform signs deliveries with | comes with the service account | | `flowcatalyst.receivers.signing-secret` |
| The outbox relay pointed at the service's database | the platform's operator | the outbox processor, or `fcdev outbox` | nothing in the service |
| The definitions: event types, roles, the connection | the service | `<app> sync` at deploy, as the service account | nothing |
| People's roles | an administrator, after the first sync | the console | nothing |

The durable timer needs no subscription: a dispatch job with no subscription is signed by the oldest
active service account of the application named by the job code's first segment, which is why the
job's code starts with the application code. Notes the module page already gives hold here: a new
client's dispatch queue is picked up within 5 minutes; the platform has no default target for a
scheduled job (the template declares none).

For the phone app, section 9.4.

### 8.2 Locally, with `fcdev`

As built (decisions 9 and 11, with the platform's `fcdev init --framework`):

```sh
fcdev start
fcdev init --framework --code <application code> --name "<title>" --app-url http://localhost:<port>
make run
```

`fcdev init --framework` creates the application, its service account and a public login client
with `http://localhost:<port>/auth/callback`, a database and role named after the application code
(`-` as `_`) on fcdev's PostgreSQL (port 15432; `--no-app-db` to skip), and writes every value the
service needs to `config/secrets.local.yaml` under the framework's keys: `flowcatalyst.base-url`,
`flowcatalyst.application`, `flowcatalyst.client-id`, `flowcatalyst.client-secret`,
`flowcatalyst.receivers.signing-secret`, `flowcatalyst.receivers.bearer-token`, `auth.issuer`,
`auth.client-id`, `auth.public-base-url` and `database.instances.main.{url,username,password}`. It
does not write `flowcatalyst.enabled`: `config/application-local.yaml` does (section 5). The roles
exist on the platform after the first `go run . sync`. The framework reads no `.env` file, and the
template ships no translator and no fake sign-in.

Until the platform releases it, `fcdev init --framework` needs an `fcdev` built from the platform's
main (section 12).

## 9. The React Native app type

`fw new ... --phone-app <app key>` adds a phone app for **field workers** beside the service, in
`mobile/` of the same repository. It is the client side of three things that already exist: the
platform's field sign-in, the framework's HTTP contracts, and the platform's app updates. The update
server is the platform's (CLAUDE.md, "Phone apps"): neither the framework nor the application hosts
one.

### 9.1 What the service gains with it

- Field authentication on (`auth`'s field options): the app's requests carry a field access token
  bound to the device key, checked by the service; the template's roles gain one for field workers, declared
  client-managed (a client's administrators assign it; section 16, question 2).
- `httpfw/idempotency` on the JSON write operation, because the app's offline queue repeats a
  request with the same `Idempotency-Key` until it is answered.
- Nothing else: the phone app uses the JSON API of section 4.5.

### 9.2 What `mobile/` holds

- An Expo app used **as a library only**: React Native's New Architecture, strict TypeScript,
  native projects made by `expo prebuild` from `app.config.ts` and config plugins, built with Gradle
  (and Xcode). No hosted Expo service and no Expo Go (the field library needs a prebuilt app). The
  Expo SDK and React Native versions are those the framework tested at the template's release.
- `app.config.ts` with the shared config plugins: the update plugin (the platform's update address
  for the application and the app key, the channel, the fingerprint runtime version, the embedded
  code-signing certificate), the Android version plugin and the vendor Maven plugin.
- Sign-in, unlock and sign-out screens over `@flowcatalyst/field-react-native` (worker code and PIN
  are the platform's; the app never sees a password of the service's).
- A JSON client generated from the service's `web/openapi.json`, sending requests through the field
  client's authenticated request, and the offline queue that sends each write with an
  `Idempotency-Key`.
- Two screens: the list of the aggregate for the worker's client, and the open form through the
  offline queue. Built from React Native's own components: the component kit is each
  organisation's own copy (owner, 2026-12-03), so the template brings none.
- Tests: type check, lint, and unit tests of the queue's use; no device tests.
- `mobile/README.md`: running against a local service and `fcdev`, the release steps of 9.3.

The native directories are not committed; they are made from the configuration on every build
(decision 20).

### 9.3 Release: binaries and updates

A workflow `.github/workflows/mobile.yml`, on a tag:

1. Type check, lint, test.
2. `expo prebuild`, then the Android release build with the upload keystore from the CI's secrets
   (never in the repository).
3. `fcdev updates binaries publish` for the APK to its channel.
4. `expo export`, then `fcdev updates publish --app <code> --app-key <key> --channel <channel>
   --runtime-version <the fingerprint>` (with `--require-binary` for Android).

It publishes as the application's own service account, whose role already grants publishing
updates and binaries for its application (concept page `/concepts/app-updates/`); it needs no other
credential. Install links are an operator's act, not the pipeline's. iOS is generated but not built
in CI until the platform's iOS path is proven (decision 21).

### 9.4 What the platform needs for it

The manifest-signing key configured on the platform (`FC_APP_UPDATES_SIGNING_KEYS`), whose public
certificate is committed in `mobile/` (it is public; the private key never leaves the platform's
secret store); the app key and channel chosen by the application (the platform keeps no registry of
them); an install link made by an operator, if the app is installed outside a store. The
certificate's expiry stops every update to binaries that embed it: the README says so.

### 9.5 What must exist first

The phone app type is built only after these are published, because the template must depend on
them, never copy them (that copying is what it is meant to end):

1. The update config plugin, the Android version and vendor Maven plugins and the release tooling,
   beside the platform's field libraries (owner, 2026-12-03). Platform work.
2. The offline queue and the generated JSON client, in this repository's `ui/` workspace (owner,
   2026-12-03), published as packages an app outside the repository can install.
3. A home for the sign-in screens (decision 22).

## 10. Java

**Later** (recommended; decision 23). Reasons: a new application is advised to be Go (docs page
`/framework/`, "Choosing Go or Java"); Java lacks the durable timer the template's receiver uses
(N1 is built in Go only); the Java group id and package root are still placeholders
(implementation plan, open question 6); and one template should be right before there are two.

When it is built it is the same contract with Java names, from the same `fw` (`fw new --lang
java`), so that one generator, one skills copy and one CI check serve both: a Maven project importing
`framework-bom`, the modules a service uses, JTE pages through `framework-ui`, the checked-SQL Maven
plugin, the receiver on `receivers.onDispatch(endpoint, pattern, handler)` with the target from
`receivers.dispatchTarget(endpoint)`, `Decision.noChange()`, Testcontainers tests (so Docker), and
the same `AGENTS.md` with Maven commands. `fw` is then also released as prebuilt binaries, so a Java
team needs no Go toolchain.

## 10a. Rust

**Built** (2026-12-07, `fw new --lang rust`; the template is `go/fwcli/_template/rust-service/`,
written and filled as section 4.2 says, with the same sample tokens). It was added before this
section was written, and section 13 still listed a Rust template as out of scope; this section is
the contract it is now held to.

It is the service of section 4 with Rust names, in one crate:

- **The domain** (section 4.4): one aggregate and three use cases. Open stores the record and adds
  the review timer to its plan (`DispatchJob::builder(code, target).scheduled_for(..)
  .idempotency_key(..)`, `Plan::and_dispatch`), so the timer commits with the record. Close is
  `Plan::no_change_because` for a record closed already. Flag admits only the service principal
  (`Grant::require_service`), retries a conflict, and is no change for a record closed or flagged.
- **The receiver** (section 4.5): the timer's handler on the named endpoint `<plural>-review`
  (`Receivers::on_dispatch_named`), which runs Flag with
  `UseCases::run_joined` inside `Delivery::once`, in one transaction. The target is `Receivers::dispatch_target(endpoint)`,
  asked for once in the build function and handed to the use case as a value. The routes are
  mounted when `flowcatalyst.enabled` and `flowcatalyst.receivers.enabled` are true, and a
  delivery must be signed with `flowcatalyst.receivers.signing-secret`.
- **The definitions**: the three event types and the roles (`viewer`, `editor`, and `admin` from
  the admin sections, `Definitions::admin_definitions`) are declared in code, validated at
  start-up (`Definitions::catalog`) and sent by the `sync` command (`SyncCommand`). A role is
  written once: the sign-in's permission mapping reads the same catalog. No role grants a wildcard.
- **Configuration and secrets** (section 5): typed settings, the secret ones as `Secret` settings
  (the database password, the platform client secret, the receivers' signing secret and bearer
  token), from the environment or `config/secrets.local.yaml`.
- **Checked SQL**: every repository query uses sqlx's compile-time macros (`sqlx::query!` /
  `sqlx::query_as!`, with `fw_db::PgTimestamptz` for `TIMESTAMPTZ` columns) against the committed
  `.sqlx/` offline cache. `.cargo/config.toml` sets `SQLX_OFFLINE = "true"`, so ordinary builds
  need no database; `fw new` recomputes each `.sqlx/query-<sha256>.json` hash and filename after
  token substitution. `fw-sql.toml` configures `cargo fw sql prepare` (`make sql-prepare`) and
  `cargo fw sql check` (`make sql-check`, run in CI).
- **OpenAPI**: `web/openapi.json` is generated by the `openapi` command, committed, and compared
  by a test.
- **Tests** (section 4.6): against real PostgreSQL through `fw-test` (Docker, or
  `FW_TEST_DATABASE_URL`), none ignored. They cover the use cases' outbox rows (event, audit row,
  the timer), the timer delivered to its endpoint signed as the platform signs it (flagged once, a
  repeat and a closed record changing nothing, a forged signature refused), the definitions with a
  dry-run sync, and the OpenAPI document.

Where it differs from the Go service: it depends on the framework by git
(`{ git = "https://github.com/flowcatalyst/framework", tag = "rust-vX.Y.Z" }`, the same tag on
every line and on the `cargo-fw` install, `rust-v0.1.0` since 2026-12-08;
[Rust build contract](rust-build.md) section 7).

It is checked as section 11 says, by `TestRustTemplateCheck`: `make -C go rust-template-check`
(against this checkout, in the `rust` workflow's `template` job), `rust-template-git-check REV=..`
(against a commit as a git dependency; the release script runs it) and
`rust-template-release-check` (as written, against the released tag).

## 10b. Blood

**Built** (2026-12-25, `seroni new --lang blood`; the template is `go/fwcli/_template/blood-service/`, written and filled as section 4.2 says,
with the same sample tokens). It is for the experimental port in `blood/` and says so where a person looks first: in its README, its `AGENTS.md`
and the command's own output. It is not for production.

It is the service of section 4 with Blood's names, in one package: the aggregate with Open, Close and Flag, the review timer on the endpoint
`<plural>-review`, the definitions and roles with `sync [--dry-run]`, `web/openapi.json` compared by a test, browser sign-in, the settings as
`logres init --framework` writes them, rule tests without a database and a test of the API and the review on PostgreSQL. `make relay` runs
`logres outbox` with the settings of `.env.local` (`fwcli` v0.22.1).

Where it differs from the others:

- It has no pages and no admin area. Its SQL is checked by a test (`seroni.data.check_sql`, [checked SQL](checked-sql.md) section 3), not when it
  is compiled.
- The port has no releases. `package.blood` names one commit of this repository in every line, and `package.lock` is in the template with it. A
  test compares the two. The manifest also has the finished list of grants, which say what each package may do.
- It gets one skill, `seroni-blood`, and not those of section 7, which describe the other four languages. `seroni skills update` does the same
  in every repository with a `package.blood` at its top, and compares no version there.
- The application's code is the namespace of every file, so `--app` may not be a keyword of Blood, a package of Blood, or a variable of the
  template.

It is checked as section 11 says, by `TestBloodTemplateCheck`: `make -C go blood-template-check` (the packages of the commit that is checked out)
and `make -C go blood-template-release-check` (as written, from GitHub). Both run in the `blood` workflow.

## 11. Staying in step with the framework

The template must fail the framework's own build the moment it stops being right.

1. **CI generates and builds it.** `make -C go template-check` (part of `go-check` and the Go CI
   workflow) builds `fw`, generates the service into a temporary directory with two sets of answers
   (a plain name, and a two-word aggregate with an irregular plural), points the generated module at
   this working tree with a generated `go.work` (never a committed `replace`), and runs the generated
   service's own `make check`. As built: the answer sets `order`/`orders` and
   `repair-person`/`repair-people` (subdomain `staff`, port 8092), in
   `go/fwcli/template_check_test.go`, run by `make -C go template-check` and by
   `make -C go template-release-check` (`GOWORK=off`, item 4). With the phone app once it exists: the service again, and `mobile/`'s
   type check, lint and tests (no native build in this repository's CI).
2. **A golden listing.** A test compares the list of generated files and their tokens with a
   committed listing, so a review of a framework change shows what it does to a new service.
3. **One commit.** A framework change that breaks the generated service fixes the template in the
   same commit, as a change to an API fixes its skill and its docs page. CLAUDE.md gains this rule
   when the template is built.
4. **Releases in order.** The core, `go/ui`, `go/ui/fwui` and `go/flowcatalyst` are tagged first;
   `fwcli` is tagged last, with a manifest naming the four versions and the `go.sum` made for them.
   Its release check generates the service with `GOWORK=off` against the released versions from the
   module proxy and builds and tests it, so what `go run .../fw@vX.Y.Z new` writes is what was
   tested. `fw version` prints the set. As built, the manifest is the template's `go.mod.tmpl` (its
   four framework requires) and `go.sum.tmpl`; `make -C go template-release-check` is the release
   check. Not built: a `release-go-fwcli` target that tags `fwcli` (nothing tags it yet), and the
   `go.sum` is refreshed by hand when the set moves (`make -C go template-edit`, `go mod tidy`,
   `template-save`).
5. **No upgrades of generated code.** A newer framework does not rewrite an application. Moving to
   it is an ordinary dependency update; its notes and the skills (`fw skills update`) carry what
   changed.

## 12. What must exist before it is built

1. **A released `go/ui/fwui`** (a tag `go/ui/fwui/vX.Y.Z` and a `release-go-fwui` target like the
   other three). Without it no service outside this repository can render pages. Framework work.
   **Done 2026-12-04:** `go/ui/fwui/v0.1.0`, requiring `go/v0.6.0` and `go/ui/v0.7.0`.
2. **Server-rendered admin pages**, if the owner chooses option (c) of decision 5. Framework work,
   a plan item of its own. **Done 2026-12-04** (`go/ui/fwui/adminui`, `docs/contracts/admin-ui.md`;
   in the release above).
3. **`fcdev init` writing the framework's keys and provisioning a login client** (decision 9).
   Platform work; the template can be built before it, with the manual steps in its README.
   **Done 2026-12-04 on the platform's main** (`fcdev init --framework`, and the application's
   database of decision 11; the platform's `docs/fcdev-apps-spec.md`, its decisions confirmed by the
   owner); not yet in a platform release. The template is built to it.
4. For the phone app: section 9.5.

## 13. Not in scope

- A container, discovery, or code generation for wiring: the template writes ordinary code once.
- Rewriting an existing application, codemods, or a `fw upgrade`.
- More than one aggregate, a choice of aggregates, or a generator for later pieces (`fw add
  usecase`): the second aggregate is the developer's (or the agent's, with the skills).
- Templates of an organisation's own, a registry of templates, or plug-ins to `fw`.
- A Nuxt UI single-page application variant (decision 4). (A TypeScript template was listed here; it is
  built, `seroni new --lang ts`, see the status above.)
- Deployment: container images, manifests, infrastructure (decision 15).
- Registering the application on the platform, or any call to the platform's admin API.
- CI other than GitHub Actions.
- A component kit for the phone app; iOS store publishing; a hosted Expo service; the platform's
  console pages for app updates.
- The optional capabilities of section 4.5's last paragraph as options of `fw new`.

## 14. Security rules

- No secret, token, key or realistic-looking credential in any template file, in the generated
  configuration, the tests or the README. Test secrets are made in the test.
- `config/secrets.local.yaml` is in the generated `.gitignore` before the first commit.
- The generated CI needs no secret; the phone app's release workflow names the secrets it reads
  (the service account, the upload keystore) and never prints them.
- Every route of the generated service except health, login and static assets names a permission,
  and every write goes through a use case that authorizes.
- The template does not weaken a framework default to make the first run easier (no plain-HTTP
  issuer outside `local`, no open route, no disabled signature check).

## 15. Decisions for the owner

Each is a proposal; "recommended" is the one this text is written to.

**Owner rulings so far (2026-12-04):**
- Decisions 1 to 4 confirmed as recommended: `fw` in its own module `go/fwcli` with a manifest of the
  other modules' versions; literal tokens and whole-file overlays; the aggregate's name asked with
  `--aggregate` and `--plural`; server-rendered pages only in the first version.
- Decision 5: **(c), now.** The server-rendered admin pages (the shell and the platform sections) are
  built in `go/ui` and Java's `framework-ui` as their own plan item before the template, and the
  template uses them from its first version. The template is generated once and never updated by
  `fw`, so deferring would leave every service generated in the meantime to wire them by hand; and a
  server-rendered service has no admin pages today, template or not.
- Decisions 6 to 10 confirmed as recommended: the two JSON operations and the committed OpenAPI
  document, no MCP tool in the default; the durable timer as the receiver's example; no optional
  capabilities in the default; the `fcdev init` option for the framework's keys and a login client;
  `fw new` calls no platform API.
- Decision 11: **the database on `fcdev`'s embedded PostgreSQL by default** (owner's proposal), in
  place of the developer's own server. `fcdev` already runs an embedded PostgreSQL 18 for the local
  platform, and a developer runs `fcdev` anyway for sign-in and dispatch. Conditions: the application
  gets a database and role of its own on that server, never the platform's `flowcatalyst` database;
  `fcdev` creates it (with decision 9's `fcdev init` work) and writes its URL into the application's
  `config/secrets.local.yaml`; `fcdev db upgrade` keeps the application databases across a major
  version. A team with its own PostgreSQL sets the URL instead. No compose file. The service's tests
  are unchanged (the framework's own embedded PostgreSQL in `fwtest`).
- Decisions 12 to 24 confirmed as recommended, and open question 1: the default HTTP port is 8091.

1. **Where `fw` lives.** (a) Its own module `go/fwcli`, tagged after the other four with a manifest
   of their versions; (b) a command in the core module (`go/cmd/fw`), which cannot know the versions
   of `go/ui`, `go/ui/fwui` and `go/flowcatalyst` released after it. Recommended: (a).
2. **How the template is written.** Literal tokens and whole-file overlays, no template language,
   stored embedded with `go.mod.tmpl`, tested by generating (section 4.2). The alternative, Go's
   `text/template` in every file, collides with templ's and Datastar's braces and lets conditions
   hide inside files. Recommended: tokens and overlays.
3. **The aggregate's name.** (a) Asked (`--aggregate`, `--plural`), substituted everywhere; (b) a
   fixed example name (`item`) the developer renames. (a) gives code that reads as the domain on day
   one at the cost of an irregular-plural test in CI. Recommended: (a).
4. **UI.** Server-rendered pages only (the default UI, ruling 2026-11-17), with no Nuxt UI variant in
   the first version. Recommended: yes.
5. **The admin area of a server-rendered service.** (a) The admin registry, the config section and
   the application's own section, whose page the application renders itself; the platform's admin
   sections (users, roles, events, dispatch jobs) are absent; (b) also build and embed the shared Nuxt
   UI admin pages under `/admin`, which brings Node and pnpm into the service's build; (c) first build
   server-rendered admin pages (the shell and the platform sections) in `go/ui`, as their own plan
   item, and have the template use them. Recommended: (a) now, (c) as a separate item that the
   template adopts when built.
6. **A JSON API beside the pages.** Two typed operations and the committed OpenAPI document, for the
   phone app, the admin section and later MCP tools; or pages only. Recommended: the two operations.
   No MCP tool in the default (it needs a rate limiter and the `mcp:call` grant, and is off by
   default anyway).
7. **The receiver's example.** (a) A durable timer to the service's own named endpoint (needs no
   second system, shows the target as a value, the idempotency key and no-change); (b) a subscription
   to the service's own event (an odd thing for a service to do to itself); (c) both. Recommended: (a).
8. **Optional capabilities.** None in the default template and no flags for them in the first
   version (push and live pages, flags, client settings, long runs, object stores, mail, metering,
   protected fields, client lifecycle, MCP, partitions); the skills cover adding each. Alternatively
   `--with live` and similar overlays, each multiplying CI. Recommended: none.
9. **Local platform keys and login client.** Ask the platform for an `fcdev init` option that writes
   the framework's keys to `config/secrets.local.yaml` and provisions a login client for a local
   redirect URI; until then the README's manual steps. Not: the framework reading `.env`, or a
   local fake sign-in in the template. Recommended: yes.
10. **No registration by `fw`.** `fw new` calls no platform API (section 8). Recommended: yes.
11. **The local database.** The developer's own PostgreSQL by URL, no compose file; or a
    `compose.yaml` with PostgreSQL 18. Recommended: no compose file (tests need none, and the
    framework does not choose a team's local tooling).
12. **`AGENTS.md` and `CLAUDE.md`.** A byte-identical pair compared by `make check`, owned by the
    application after generation; or `CLAUDE.md` holding only `@AGENTS.md`. Recommended: the
    identical pair, as in this repository.
13. **`fw skills update` and versions.** Refuse when `go.mod`'s framework version differs from the
    `fw` version (and name the right one); or copy whatever version is run. Recommended: refuse.
14. **A skill for the template's shape** (`flowcatalyst-application-layout`: where things go, adding
    a second aggregate). Recommended: yes, written with the build.
15. **Deployment files.** None; or a minimal multi-stage `Dockerfile` without manifests. Recommended:
    none in the first version.
16. **CI.** GitHub Actions only, PostgreSQL embedded by `fwtest` (no service container), `govulncheck`
    as a second job. Recommended: yes.
17. **Browser tests.** None generated until the e2e kit is published for use outside this repository;
    then one journey per page. Recommended: yes.
18. **Languages.** Page strings through `i18n/en.json` from the start (one language), so a second
    language is a catalog and not a rewrite; or literal strings. Recommended: the catalog.
19. **Lint profile.** The generated service gets the framework's `.golangci.yml` (forbidigo: no
    `time.Now`, no `os.Getenv` outside configuration, no `slog.Default`), `fwvet` and NilAway, all
    in `make check`; or a lighter set. Recommended: the framework's, since the rules are the
    framework's rules.
20. **Phone app: native directories.** Not committed, made by `expo prebuild` from the configuration
    and the plugins on every build; or committed after the first prebuild. Recommended: not
    committed.
21. **Phone app: shape and platforms.** Generated only with the service, in `mobile/` of the same
    repository (no `fw add phone-app` later); Android built in CI, iOS generated but not built until
    the platform's iOS path is proven. Recommended: yes.
22. **Phone app: the sign-in screens' home** (not ruled on 2026-12-03). Beside the platform's field
    libraries, as the client of the platform's field sign-in; or in this repository's `ui/`
    workspace. Recommended: beside the field libraries.
23. **Java.** Later, from the same `fw` (`--lang java`), after Java has durable timers and the Go
    template has been used on a real service; `fw` then also released as prebuilt binaries.
    Recommended: yes.
24. **Prerequisites first.** Release `go/ui/fwui` before the template is built (section 12, item 1);
    build the phone app type only after section 9.5. Recommended: yes.

## 16. Open questions

1. ~~The template's default HTTP port.~~ **Ruled (owner, 2026-12-04): 8091**, as proposed.
2. ~~Whether the field-worker role of section 9.1 should be client-managed.~~ **Ruled (owner,
   2026-12-04): client-managed.** A client's own administrators assign it to their own people, because
   field workers are the client's staff and nothing about them is shared or needs central control. The
   generated role grants only the service's field operations: it never grants an operator permission
   (start-up already refuses a client-managed role that does, wildcards included). Ending a worker's
   access stays the platform's field act (suspension, device revocation), which the service receives.
3. ~~Whether the generated README should carry a deployment checklist or only link the docs
   site.~~ **Ruled (owner, 2026-12-04): link the docs site.** The README is generated once and then
   belongs to the application, and `fw` never edits it again, so a checklist copied into it would go
   stale with the next framework release; the site's page is kept current with the framework. The
   README keeps only what is the application's own (its name, its application code, how to run it
   locally) and links the deployment page. The template's CI checks that every link the README makes
   is a page the docs site has, the way `go/internal/skillscheck` checks the skills.
4. **The default port and `fcdev`'s ingestor** (found in the build, 2026-12-04). `fcdev start` runs
   its ingestor runtime by default (when it can get the runtime), and it listens on 8091, the port ruled for the template; the
   runtime skips itself when the port is taken, but if `fcdev` starts first the service cannot bind.
   As built, the template keeps 8091 and its README tells the developer to move the ingestor
   (`--ingestor-port`, `FC_INGESTOR_PORT`). Either the platform moves its default or the template's
   default moves (and `fw new` refuses fcdev's other ports: 8095, 8096, 9090). For the owner.
