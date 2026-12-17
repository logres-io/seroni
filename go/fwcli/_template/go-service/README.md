# Sample Title

Sample Title is the application `sample-app` on the Logres platform: a Go service on the
Seroni framework, made by `seroni new`. How the framework works is on the docs site,
<https://docs.logres.io/framework/>; this file says only what is particular to this service.
The rules for working in it, for people and coding agents, are in `AGENTS.md`.

## Run it locally

You need Go 1.27, `sqlc` 1.31.1 on `PATH` (for `make check`) and `logres`, the platform's local
development tool.

```sh
logres start                       # the platform on :8080, its PostgreSQL on :15432
logres init --framework --code sample-app --name "Sample Title" --app-url http://localhost:18091
make run                           # APP_ENV=local, on http://localhost:18091
```

`logres init --framework` creates the application, its service account and its login client (with
`http://localhost:18091/auth/callback`), a database `sample_app` in logres's PostgreSQL, and writes
every value the service needs to `config/secrets.local.yaml`, which is git-ignored and refuses to be
written otherwise. `config/application-local.yaml` switches the platform on for `make run`. Sign in
with the administrator `logres init` printed, and give yourself a role of this application on the
platform's console (`sample-app:editor` to open and close, `sample-app:admin` for the admin area).
The roles exist on the platform after the first `go run . sync`, which `make run` does not do.

To use a PostgreSQL of your own instead, pass `--no-app-db` and set `database.instances.main.*` in
`config/secrets.local.yaml` (the keys are in `config/secrets.local.example.yaml`).

`make check` runs everything CI runs, with no platform and no Docker: the tests start an embedded
PostgreSQL of their own.

## On a platform environment

`seroni new` registered nothing with the platform. Before the first deploy an anchor administrator
creates the application `sample-app`, its service account and its login client (a public client
with `{public base URL}/auth/callback`), and the deployment sets the values they give as
environment variables, with `LOGRES_ENABLED=true`, `LOGRES_BASE_URL` and
`LOGRES_SUBSCRIPTION_TARGET_BASE_URL` (this service's address as the platform sees it: the
review timer is delivered to `{it}/fc/dispatch/sample-items-review`). The older spelling
`flowcatalyst.*` (and `FLOWCATALYST_*`) of these settings is still read, with a warning at start-up. Every
deploy runs `sample-app sync`. What to ask for, and which setting each answer fills:
[what the platform needs before the first sync](https://docs.logres.io/framework/logres/module/#what-the-platform-needs-before-the-first-sync).

More on the docs site: [configuration](https://docs.logres.io/framework/core/config/),
[sessions and login](https://docs.logres.io/framework/web/sessions-and-login/),
[testing](https://docs.logres.io/framework/testing/testing/),
[coding agents and the skills](https://docs.logres.io/framework/coding-agents/).
