# Sample Title

Sample Title is the application `sample-app` on the Logres platform: a TypeScript service on the
Seroni framework, made by `seroni new --lang ts`. How the framework works is on the docs site,
<https://docs.logres.io/framework/>; this file says only what is particular to this service. The
rules for working in it, for people and coding agents, are in `AGENTS.md`.

## Prerequisites

- Bun 1.4.5 or later. It is the default runtime and installs the packages.
- For running on Node instead: Node 24 or later, which strips the types itself. There is no build
  step on either. Add `RUNTIME=node` to any `make` target, or run `node src/main.ts`.
- `logres` for running against a local Logres platform.
- Docker (or `FW_TEST_DATABASE_URL`) for the tests, which run against a real PostgreSQL 18.

The `@seroni/*` packages are not on the npm registry. `package.json` names the tarballs of one
framework release on GitHub; to upgrade, change the version in all of those URLs at once, then run
`make install` and `make check`.

## Verify and generate

`make install` writes `bun.lock` the first time: commit it, CI installs from it. `make check` runs
what CI runs: the `CLAUDE.md` check, the type check, and every test, including the OpenAPI document
and the SQL, each query of which PostgreSQL prepares against the migrated schema.

```sh
make install     # after a change of package.json
make check       # before every commit
make openapi     # regenerate web/openapi.json after an HTTP operation changes
make sql-check   # only the check of the SQL
```

## Run it locally

```sh
logres start                       # the platform on :8080, its PostgreSQL on :15432
logres init --framework --code sample-app --name "Sample Title" --app-url http://localhost:18091
make run                           # APP_ENV=local, on http://localhost:18091
```

`logres init --framework` creates the application, its service account, its login client (with
`http://localhost:18091/auth/callback`) and a database `sample_app` in logres's PostgreSQL, and
writes the values the service needs to `.env.local` (git-ignored). The one it does not
write is `AUTH_COOKIE_KEYS`, the key that seals a sign-in's cookie: `make run` makes one for this
machine in `.cookie-keys.local` (git-ignored) and switches the platform on (`LOGRES_ENABLED=true`).
The settings that are not secrets are in `.env`; `.env.example` lists every setting as a line.

Run `make sync` once the platform is up: it sends the event types the use cases write and the roles
(`sample-app:viewer`, `sample-app:editor`, `sample-app:admin`), which `make run` does not do.
`bun src/main.ts sync --dry-run` prints what it would send; it needs the same environment.

To use a PostgreSQL of your own instead, pass `--no-app-db` and set `DATABASE_INSTANCES_MAIN_URL`,
`DATABASE_INSTANCES_MAIN_USERNAME` and `DATABASE_INSTANCES_MAIN_PASSWORD` in `.env.local`.

## On a platform environment

`seroni new` registered nothing with the platform. Before the first deploy an anchor administrator
creates the application `sample-app`, its service account and its login client (a public client
with `{public base URL}/auth/callback`). The deployment sets the values they give as environment
variables, with `LOGRES_ENABLED=true`, `LOGRES_BASE_URL`,
`LOGRES_RECEIVERS_SIGNING_SECRET`, `LOGRES_SUBSCRIPTION_TARGET_BASE_URL` (the older spelling `flowcatalyst.*` / `FLOWCATALYST_*` is still read, with a warning at start-up; the service's
own address as the platform reaches it: the review timer is delivered to
`{it}/fc/dispatch/sample-items-review`) and `AUTH_COOKIE_KEYS` (from `make cookie-key`; the same on
every replica, and to change it put the new key first and keep the old one for a day). Every deploy
runs `sync`. What to ask for:
[what the platform needs before the first sync](https://docs.logres.io/framework/logres/module/#what-the-platform-needs-before-the-first-sync).

More on the docs site: [configuration](https://docs.logres.io/framework/core/config/),
[sessions and login](https://docs.logres.io/framework/web/sessions-and-login/),
[testing](https://docs.logres.io/framework/testing/testing/),
[coding agents and the skills](https://docs.logres.io/framework/coding-agents/).
