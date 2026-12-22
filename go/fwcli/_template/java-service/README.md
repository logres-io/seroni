# Sample Title

Sample Title is the application `sample-app` on the Logres platform: a Java 25 service on
the Seroni framework (`seroni-app-parent`), made by `seroni new --lang java`. How the
framework works is on the docs site, <https://docs.logres.io/framework/>; this file says
only what is particular to this service. The rules for working in it, for people and coding
agents, are in `AGENTS.md`.

## Prerequisites

- JDK 25 (`./mvnw` uses `.mvn/jvm.config` for Error Prone and NullAway).
- Maven credentials for GitHub Packages (`https://maven.pkg.github.com/logres-io/seroni`) in
  `~/.m2/settings.xml` under server id `github`.
- `logres` for running against a local Logres platform.

## Verify and generate

`./mvnw verify` runs everything CI runs, with no platform and no Docker: tests and checked-SQL
verification start an embedded PostgreSQL 18 automatically.

```sh
./mvnw verify                                # compile (Error Prone + NullAway), test, check-sql
./mvnw -Pgenerate-sql -DskipTests package    # regenerate src/main/java-generated/ after SQL changes
make generate                                # regenerate checked SQL and web/openapi.json
```

Declaration commands run without a database or platform:

```sh
make list            # declared CLI commands (serve, sync, openapi, list, config-schema)
make config-schema   # all configuration settings, types, defaults and env vars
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
on (`LOGRES_ENABLED=true`). The settings that are not secrets are in `.env`, and `.env.example` lists
every setting as a line (`make env-example` writes it). Both files are read only when `APP_ENV` is
`local` or `test`. Run `make sync` once the platform is up to register event types and roles
(`sample-app:viewer`, `sample-app:editor`, `sample-app:admin`).

To use a PostgreSQL of your own instead, pass `--no-app-db` and set `DATABASE_INSTANCES_MAIN_URL`,
`DATABASE_INSTANCES_MAIN_USERNAME` and `DATABASE_INSTANCES_MAIN_PASSWORD` in `.env.local`.

## On a platform environment

`seroni new` registered nothing with the platform. Before the first deploy an anchor administrator
creates the application `sample-app`, its service account and its login client (a public client
with `{public base URL}/auth/callback`), and the deployment sets the values they give as
environment variables with `LOGRES_ENABLED=true`, `LOGRES_BASE_URL` and
`LOGRES_SUBSCRIPTION_TARGET_BASE_URL` (the older `FLOWCATALYST_*` names are still read, with a
warning at start-up). Every deploy runs `sync`. What to ask for:
[what the platform needs before the first sync](https://docs.logres.io/framework/logres/module/#what-the-platform-needs-before-the-first-sync).

More on the docs site: [configuration](https://docs.logres.io/framework/core/config/),
[sessions and login](https://docs.logres.io/framework/web/sessions-and-login/),
[testing](https://docs.logres.io/framework/testing/testing/),
[coding agents and the skills](https://docs.logres.io/framework/coding-agents/).
