# Sample Title

Sample Title (`sample-app`) is a Rust (edition 2024, toolchain 1.98.1) service on the Seroni
framework, made by `seroni new --lang rust`. Where code lives:

- `src/main.rs` calls `seroni_core::launch` (`serve`, `openapi`, `sync`); `src/app.rs` declares modules,
  settings, the definitions `sync` sends (event types and roles), the receivers, auth, admin
  sections, UI views and HTTP routes in one linear `build` function.
- `src/sample_items.rs` holds the `SampleItem` aggregate, events, repository, use cases, the review
  timer's receiver, typed HTTP operations, admin overview and server-rendered UI page (`seroni-ui`). A
  second aggregate is a second module beside it, declared and built in `src/app.rs` (skill
  `flowcatalyst-application-layout`).
- `migrations/` holds SQL migrations; `fw-sql.toml` and `.sqlx/` hold the checked-SQL offline cache
  (`.cargo/config.toml` sets `SQLX_OFFLINE = "true"`); `config/` holds settings; `web/openapi.json`
  is generated and committed; `tests/service.rs` holds integration and contract tests.

## Commands

- `make check` before every commit: `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`,
  `cargo test` (including OpenAPI drift), `cargo seroni modules check` (needs `cargo-seroni`), and
  `cmp AGENTS.md CLAUDE.md`.
- `make sql-prepare` after changing a migration or a `sqlx::query!` / `sqlx::query_as!` query;
  commit `.sqlx/`. `make sql-check` verifies `.sqlx/` against PostgreSQL 18 (needs `cargo-seroni` and
  `sqlx-cli` 0.8.6).
- `make openapi` after changing an HTTP operation; commit `web/openapi.json`.
- `make run` starts the service with `APP_ENV=local` on port `18091` (never use 8080 or 15432:
  they belong to `logres`).

## Rules for every change

- A module reaches another only through that module's `pub(crate)` functions; its repository and
  queries stay `pub(super)` or `pub(in crate::<module>)`. `modules.yaml` says which module may use
  which (`uses`) and read whose tables (`reads`); no module writes another's table. Declare a new
  module there, and every new table in the `tables` of its module. `modules.baseline`, if there is one, only shrinks: never add a line to
  get past the check.
- Business data is written only by a `UseCase` (`seroni-usecase`), so validation, authorization, the
  event, the audit row and the outbox commit together or not at all.
- Time comes from the injected `seroni_core::Clock` (`boot.clock()`) and ids from `boot.ids()`; never
  call `jiff::Timestamp::now` or `std::time::SystemTime::now` (`clippy.toml` forbids both).
- The client comes from `seroni_core::Context`, never from a request body, path or query; every query
  on an aggregate table filters on `client_id`.
- A permission is declared on the `OperationBuilder` and checked again in `UseCase::authorize`.
  A role is written once, in `roles()` in `src/app.rs`: `sync` declares it to the platform and the
  sign-in maps it to its permissions. No role grants a wildcard.
- An event type a use case writes is declared in `definitions()` in `src/app.rs`, or the platform
  refuses the event.
- A deadline or a reminder is a dispatch job with `scheduled_for`, added to the plan with
  `and_dispatch`, never a timer in memory. Its handler is on a named dispatch endpoint of its own,
  runs a use case with `run_joined` inside `delivery.once(..)`, which owns the transaction.
- No secret in the repository: values come from environment variables or `config/secrets.local.yaml`
  (read only when `APP_ENV` is `local` or `test`).
- Never edit `web/openapi.json` or `.sqlx/` by hand; regenerate them with `make openapi` and
  `make sql-prepare`. Write fixed-shape queries as checked SQL (`sqlx::query!` / `sqlx::query_as!`,
  with `seroni_db::PgTimestamptz` for `TIMESTAMPTZ` columns).
- Database tests run against real PostgreSQL via `seroni-test`; do not mock the database or repository.
- A no-op returns `Plan::no_change`, never a business-rule error. Every mutable aggregate root uses optimistic locking (`version` column, `VersionCheck` on `UPDATE`/`DELETE`, `run_with` + `ConflictPolicy::retry` on receivers/timers, `require_version` on caller-supplied versions).
- Keep `unsafe` forbidden (`unsafe_code = "deny"`) and avoid `unwrap`/`expect`/`panic` in non-test code.

## Skills

The skills in `.agents/skills/` and `.claude/skills/` describe this framework version; load the one the task needs:

- `flowcatalyst-application-layout`: where a change goes; adding a second aggregate.
- `flowcatalyst-use-case`: anything that writes business data.
- `flowcatalyst-http-operation`: a JSON operation, its permission, validation and OpenAPI.
- `flowcatalyst-events-and-dispatch`: events, receivers, named dispatch endpoints, durable timers.
- `flowcatalyst-schema`: migrations, checked SQL, partitioned tables.
- `flowcatalyst-testing`: the test kits and what a test must assert.
- `flowcatalyst-admin-pages`: the admin area and a section of the application's own.
- `flowcatalyst-ui-theme`: the UI kit's look and the application's theme.
- `flowcatalyst-flags-and-settings`: feature flags, client settings, configuration, secrets.
- `flowcatalyst-long-run`: work a caller waits minutes for.
- `flowcatalyst-object-store`: files, signed URLs, uploads.
- `flowcatalyst-protected-field`: personal data encrypted with a key per client.
- `flowcatalyst-mcp-tool`: an operation offered to AI agents as a tool.
- `flowcatalyst-metering`: counting what a client uses.
- `flowcatalyst-mail`: mail through the platform, and its outcomes.
- `flowcatalyst-document-link`: a link in a mail that gives a document without a sign-in.
- `flowcatalyst-client-lifecycle`: clients that arrive, are held and leave.
- `flowcatalyst-ingestion`: data ingestions, standalone Apache Camel Kamelets, Java extensions, per-environment config and secrets.
- `flowcatalyst-workflow`: a process that waits for a person, a callback or a deadline, then branches.

The `flowcatalyst-*` folders are replaced by `seroni skills update`; never edit them. Keep `CLAUDE.md`
identical to `AGENTS.md`. A rule of this application goes below.

## This application's rules
