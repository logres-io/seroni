---
name: flowcatalyst-application-layout
description: Use when working out where a change goes in a Go, Java, Rust or TypeScript service made by seroni new on the FlowCatalyst framework (wiring, the aggregate's package or module, sql, i18n, config), when adding a second aggregate beside the first, or when wiring a new module or role into the one build function.
---

# Where things go in a service made by `seroni new`

`seroni new` writes a service of one shape across `--lang go`, `--lang java`, `--lang rust` and
`--lang ts`: linear wiring in one place (`app/`, `Application.java`, `src/app.rs` + `src/main.rs`,
or `src/app.ts` + `src/main.ts`), one package, module or folder per aggregate, the schema and
checked queries beside it, and nothing that discovers code by itself. Keep the shape: an agent or person reading the service later finds each
kind of code in one place, and `make check` stays the whole gate. Below the aggregate is called `orders`.

Full page: <https://docs.logres.io/framework/getting-started/>.

## The map

| A change to | Go (`seroni new`) | Java (`--lang java`) | Rust (`--lang rust` / `orders-demo`) | TypeScript (`--lang ts`) |
|---|---|---|---|---|
| Record, fields, status | `orders/orders.go`, then migration | `Order.java` (aggregate package) | `src/orders/domain.rs` (or `src/sample_items.rs`) | `src/orders/domain.ts`, then migration |
| Events and definitions | `orders/events.go`, `definitions.go` | `OrderEvents.java`, `Application.java` | `src/orders/events.rs`, `src/app.rs` | `src/orders/domain.ts` (event types), `definitions` in `src/app.ts` |
| Commands and validation | `orders/commands.go` (`validate.FieldOf`) | command records + `Validator` | command structs + `seroni_http::validate::Validator` | body schema in `src/orders/api.ts` (`Rec`, `Text`), value parsers in `domain.ts` |
| Writes to business data | `orders/usecases.go` (`flowcatalyst-use-case`) | `OrderUseCases.java` | `src/orders/usecases.rs` (`seroni-usecase`) | `src/orders/usecases.ts` (`@seroni/usecase`) |
| Checked queries | `orders/sql/orders.sql` -> `make generate` (code in `orders/internal/dbq`); `orders/repository.go` | `@SqlQueries` interface + `SqlSchemaCheck.verify` (or `src/main/sql/...` -> `java-generated/`); `OrderRepository.java` | `sqlx::query!` in `repository.rs` -> `cargo seroni sql prepare` (`.sqlx/`) | `defineQueries` in `src/orders/repository.ts`, checked by `test/sql.test.ts` |
| Tables and columns | `orders/migrations/` (`flowcatalyst-schema`) | `src/main/resources/db/migration/orders/` | `migrations/orders/`, listed in `fw-sql.toml` | `migrations/`, listed in `src/orders/module.ts` |
| JSON operations | `orders/api.go` (`httpfw.NewGroup`, `DeclareAPI`, `Bind`); `orders/web.go` (`DeclareWeb` and its `Build` method) | `OrdersApi.java` (`OpenApi.declare`, `routes.bind`) | `src/orders/api.rs` (`OperationBuilder`, `Router::operation`) | `src/orders/api.ts` (`group`, `operation`, `bind`) |
| Pages and i18n | `orders/pages.templ`, `pages.go`; `i18n/en.json` | JTE templates; i18n catalogs | `seroni-ui` views and `seroni-i18n` catalogs | `src/orders/pages.ts` (`h()`, `@seroni/views`); `i18n/en.json` |
| Receivers and timers | `orders/receiver.go` (`flowcatalyst-events-and-dispatch`) | receiver wiring in `Application.java` | `Receivers::on_dispatch_named` (`seroni-logres`) | `src/orders/review.ts` (`receivers.onDispatchNamed`) |
| Admin section | `orders/admin.go` (`flowcatalyst-admin-pages`) | `OrdersApi` / `AdminPages` | `AdminSection` on `AdminRegistry` (`seroni-admin`) | `src/orders/admin.ts` (`adminSection`, `@seroni/admin`) |
| Permissions and roles | `orders/permissions.go`; `app/roles.go` | permissions + `Application.java` | permission constants + `RoleDef` in `src/app.rs` | `src/orders/domain.ts`; `ownRoles` in `src/app.ts` |
| Config and secrets | `.env` (committed settings), `.env.example` (every setting), `.env.local` (secrets, git-ignored); `app.Defaults` for values the same everywhere | the same files; `DEFAULTS` in `Application.java` for values the same everywhere | the same files; `defaults()` in `src/app.rs` | the same files; `defaults` in `src/app.ts` |
| Framework modules | `app.Declare`, `app.Build` | `App.create` -> `Boot` in `Application.java` | `declare(&mut AppBuilder)`, `build(&mut Boot, ...)` in `src/app.rs` | `app.module(...)` in `declareService`, then `build(boot)` in `src/app.ts` |

## Adding a second aggregate

1. Create a package/module beside the first (`invoices/` or `src/invoices/`), mirroring its files.
   Copy the shape, not the names: every `orders` word and id prefix becomes the new one.
2. Give it its own migration set (`ModuleID` / `ModuleId::of("invoices")`) embedded and declared
   via `app.Module(id).Migrations(...)` (Go), `MigrationSet.contribute(...)` (Java),
   `d.migrations(migration_set())` in `Module::declare` (Rust), or `d.migrations(...)` in the
   folder's `module.ts` and `app.module(InvoicesModule)` (TypeScript). Never edit released migrations.
3. Register the migration set for checked SQL: Go `tools/fwsql/main.go` + `invoices/sql/invoices.sql` with its own entry in `sqlc.yaml` +
   `make generate`; Java `@SqlQueries` interface verified with `SqlSchemaCheck.verify` (or legacy
   `src/main/sql/...` + `./mvnw -Pgenerate-sql -DskipTests package`); Rust add an entry to
   `fw-sql.toml` + `cargo seroni sql prepare` (committing `.sqlx/`); TypeScript a `defineQueries`
   set beside the repository, added to `test/sql.test.ts`.
4. Wire declarations beside the first aggregate: migrations, typed operations, admin section and
   platform definitions in the one declare function. In Go the web side is one line,
   `d.invoices = invoices.DeclareWeb(d.web, d.adm)`, with the operations in their own
   `httpfw.NewGroup("/api/invoices")`.
5. Wire services beside the first in the one build function: use cases on the same runner,
   repository, receivers registered before routing freezes, routes mounted on the same router. In
   Go the web side is one line, `d.invoices.Build(invoices.WebDeps{...})`, which binds the
   operations and adds the domain's route table. Ask
   for each dispatch target once (`DispatchTarget` / `dispatch_target`) and pass it as a value.
6. Declare the new module in `modules.yaml`: its paths, and only the modules and tables it needs.
7. Grant the new permissions to roles in the one roles list so `sync` declares them to the platform.
8. Copy the tests' shape: use cases, repository, operations, receiver. Run `make check` and update
   the committed OpenAPI document.

From the Go template's `app.Build` (Rust `src/app.rs` follows the same linear `declare` -> `build`
sequence with `Databases::connect`, `dbs.migrate`, `UseCases::build`):

```go
runner, err := usecase.NewRunner(b, d.outbox, db)
reviewTarget, err := fc.DispatchTarget(sampleitem.ReviewEndpoint)
useCases, err := sampleitem.NewUseCases(runner, sampleitem.Deps{
	Store: store, Ids: b.Ids(), Events: event.NewFactory(b.Clock(), b.Ids()), Clock: b.Clock(),
	Review: sampleitem.Review{After: sampleitem.ReviewAfter, Target: reviewTarget},
})
```

## Rules

- One package or module per aggregate, and wiring only in the application root (`app/`,
  `Application.java`, `src/app.rs`, `src/app.ts`): building services inside another aggregate hides start-up order.
- No DI container, no classpath/package scanning, no `init()` registration: wiring is plain calls
  so a missing piece fails at compile time or start-up.
- One aggregate reaches another through what the other exports, never through its queries or its tables.
  `modules.yaml` says which module may use which and which tables of another its SQL may read; `make check`
  fails on anything else, on a circle, and on any write to another module's table. A line added there is a
  design decision: give the reason in the commit. The contract is `docs/contracts/module-boundaries.md`.
- Prefer no dependency at all: when one aggregate must react to another, it subscribes to the other's
  domain event on a named dispatch endpoint of its own.
- Dependencies (clock, ids, repositories, dispatch targets) are explicit values passed in at build
  time. Tests override them through the build options, never through globals.
- Roles are declared once: sign-in permission mapping and `sync` read the same list, so the
  platform and the service cannot disagree.
- A table that only grows is partitioned (skill `flowcatalyst-schema`); the template's aggregate
  table is not, because its rows change and stay.
- Every message a page shows is a key in `i18n/en.json` under the aggregate's prefix.
- The `flowcatalyst-*` skills are replaced by `seroni skills update`; this service's own rules go in
  `AGENTS.md` (kept identical to `CLAUDE.md`, which `make check` compares).

## Done when

- `make check` passes (`./mvnw verify` in Java; `cargo test`, `cargo clippy`, `cargo seroni sql check`
  in Rust; in TypeScript it runs the types, `seroni-lint` and the tests), and code/OpenAPI generation
  changes nothing.
- Built-in declaration commands (`list`, `routes`, `config-schema`, `sync --dry-run`) print
  commands, operations, settings and definitions without starting a database. Run
  `scripts/docs-path.sh` when you need the path to local sibling docs.
- The new aggregate has its own migration set, checked queries, tests, permissions and roles.
