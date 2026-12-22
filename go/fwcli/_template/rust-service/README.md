# Sample Title

Sample Title is the application `sample-app` on the Logres platform: a Rust (edition 2024)
service on the Seroni framework, made by `seroni new --lang rust`. How the framework works is on
the docs site, <https://docs.logres.io/framework/>; this file says only what is particular
to this service. The rules for working in it, for people and coding agents, are in `AGENTS.md`.

## Prerequisites

- Rust 1.98.1 (`rust-toolchain.toml` pins the toolchain with `clippy` and `rustfmt`).
- `logres` for running against a local Logres platform.
- Docker (or `FW_TEST_DATABASE_URL`) for running PostgreSQL integration tests via `seroni-test`.
- `cargo-seroni` for `make check` (the module boundaries) and for checked SQL:
  `cargo install --locked --git https://github.com/logres-io/seroni --tag rust-v0.15.0 cargo-seroni`.
- For changing migrations or checked SQL queries also `sqlx-cli` 0.8.6
  (`cargo install sqlx-cli --version 0.8.6 --locked --no-default-features --features rustls,postgres`).
  Ordinary builds need neither: `.cargo/config.toml` sets `SQLX_OFFLINE = "true"` and reads `.sqlx/`.

## Verify and generate

`make check` runs everything CI runs for offline checks: the module boundaries of `modules.yaml`,
formatting, clippy with `-D warnings`,
tests (including the OpenAPI drift check), and the `CLAUDE.md` check. `make sql-check` verifies
`.sqlx/` against PostgreSQL 18 (also run in CI).

```sh
make check       # rules-check, modules check, cargo fmt --check, cargo clippy -D warnings, cargo test
make sql-prepare # regenerate .sqlx/ after a migration or checked query changes
make sql-check   # verify .sqlx/ matches the migrated schema (needs cargo-seroni + sqlx-cli)
make openapi     # regenerate web/openapi.json after an HTTP operation changes
make fmt         # format all Rust sources
```

## Run it locally

```sh
logres start                       # the platform on :8080, its PostgreSQL on :15432
logres init --framework --code sample-app --name "Sample Title" --app-url http://localhost:18091
make run                           # APP_ENV=local, on http://localhost:18091
```

`logres init --framework` creates the application, its service account, its login client (with
`http://localhost:18091/auth/callback`) and a database `sample_app` in logres's PostgreSQL, and
writes every value the service needs to `.env.local` (git-ignored). `make run` switches the platform
on (`LOGRES_ENABLED=true`); `.env` holds the settings that are not secrets, and `.env.example` shows
every setting as a line. Run `make sync` once the
platform is up: it sends the event types the use cases write and the roles (`sample-app:viewer`,
`sample-app:editor`, `sample-app:admin`), which `make run` does not do. `cargo run -- sync --dry-run`
prints what it would send.

To use a PostgreSQL of your own instead, pass `--no-app-db` and set `DATABASE_INSTANCES_MAIN_URL`,
`DATABASE_INSTANCES_MAIN_USERNAME` and `DATABASE_INSTANCES_MAIN_PASSWORD` in `.env.local`.

## On a platform environment

`seroni new` registered nothing with the platform. Before the first deploy an anchor administrator
creates the application `sample-app`, its service account and its login client (a public client
with `{public base URL}/auth/callback`), and the deployment sets the values they give as
environment variables with `LOGRES_ENABLED=true`, `LOGRES_BASE_URL`,
`LOGRES_RECEIVERS_SIGNING_SECRET` and `LOGRES_SUBSCRIPTION_TARGET_BASE_URL` (the
service's own address as the platform reaches it: the review timer is delivered to
`{it}/fc/dispatch/sample-items-review`). The older spelling `flowcatalyst.*` (and `FLOWCATALYST_*`)
of these settings is still read, with a warning at start-up. Every deploy runs `sync`. What to ask for:
[what the platform needs before the first sync](https://docs.logres.io/framework/logres/module/#what-the-platform-needs-before-the-first-sync).

More on the docs site: [configuration](https://docs.logres.io/framework/core/config/),
[sessions and login](https://docs.logres.io/framework/web/sessions-and-login/),
[testing](https://docs.logres.io/framework/testing/testing/),
[coding agents and the skills](https://docs.logres.io/framework/coding-agents/).
