# Sample Title

Sample Title is the application `sample-app` on the Logres platform: a service in Blood on the Seroni framework, made by
`seroni new --lang blood`. Blood is a pre-alpha, and Seroni's port to it an experiment. Do not run this in production. What the port has and
lacks is in [its README](https://github.com/logres-io/seroni/blob/main/blood/README.md). The rules for working here are in `AGENTS.md`.

It has sample items, which people open and close. The platform reminds the service of one that is still open after three days, and the service
flags it.

## What you need

- Blood 0.0.22, which `package.blood` names: <https://blood-lang.org>.
- Docker for the tests, or a PostgreSQL in `SERONI_TEST_DATABASE_URL`. Each test makes a schema of its own and drops it.
- `logres` to run it against a platform on your machine.

```sh
make check       # what CI runs
make openapi     # web/openapi.json, after a change of a route
```

## Run it

```sh
logres start                       # the platform on :8080, its PostgreSQL on :15432
logres init --framework --code sample-app --name "Sample Title" --app-url http://localhost:18091
make run                           # http://localhost:18091
make sync                          # once: the event types, the roles and the connection
make relay                         # in another terminal: takes events and reviews from the outbox to the platform
```

`logres init --framework` makes the application, its service account, its login client and the database `sample_app`, and writes their settings
to `.env.local`, which git ignores. Sign in at <http://localhost:18091/auth/login>. A person needs a role of the application there:
`sample-app:viewer` or `sample-app:editor`. Then <http://localhost:18091/api/sample-items> lists the sample items.

Every setting is in `.env.example`. `./bin/sample-app sync --dry-run` prints what `sync` would send. `/health/ready` says how the database, the platform and the outbox are.

## A newer Seroni

`package.blood` names one commit of <https://github.com/logres-io/seroni> in every line. Put the newer commit in each of them, run `make lock`
and then `make check`. When `make lock` asks for a grant, read what it lets the package do, and add it to `grants`.

## On an environment

An anchor administrator makes the application `sample-app`, its service account and its login client with the address
`{public base URL}/auth/callback`. The deployment sets the same names as `.env` and `.env.local` have, `HTTP_PUBLIC=true` in a container, and
runs `sample-app sync` at every deploy. The platform's tokens for this application must be signed with RS256: Blood has no ML-DSA yet.
