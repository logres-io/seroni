# Sample Title

Sample Title (`sample-app`) is a service in Blood 0.0.22 on the Seroni framework, made by `seroni new --lang blood`. Blood is a
pre-alpha and Seroni's port to it an experiment: do not run this in production. Where code lives:

- `main.blood`: the settings, the start-up and what the service is made of; the commands `serve`, `openapi` and `sync`.
- `sample_items.blood`: the sample item, its commands and rules, its statements and its migration. Nothing in it touches a database.
- `api.blood`: the routes and their handler, and the handler of the review that the platform delivers.
- `definitions.blood`: the event types, roles and connection that `sync` sends to the platform.
- `sample_items_tests.blood`: the rules without a database. `service_tests.blood`: the API and the review on PostgreSQL.
- `web/openapi.json` is generated and committed. `package.blood` names the packages, `package.lock` what they were.

## Commands

- `make check` before every commit: `blood check --all-errors`, `blood test` with PostgreSQL 18 in Docker, and `cmp AGENTS.md CLAUDE.md`.
- `make openapi` after a change of a route; commit `web/openapi.json`.
- `make lock` after a change of `package.blood`; commit `package.lock`.
- `make sync` after a change of `definitions.blood`. `make relay`, in another terminal, takes events and reviews to the platform on your machine.
- `make run` starts the service with `APP_ENV=local` on port 18091 (never use 8080 or 15432: they belong to `logres`).

## Rules for every change

- Business data is written only by a `seroni.data.UseCase`, so that the rules, the event, the audit row and the change commit together or not
  at all. A use case returns a `Plan`; it does not write, and it reads no clock: the caller hands it the id and the time.
- The client comes from `seroni.Context`, never from a body, a path or a query. Every statement on an own table names `client_id`.
- A permission is on the route, and checked again in the command's `authorize`. A role is written once, in `grants()`.
- An event type that a use case writes is in `definitions()`, or the platform refuses the event.
- A reminder or a deadline is a dispatch job with `scheduled_for`, never a timer in memory. Its handler decides from what it finds, and runs
  its use case with `seroni.logres.run_once`.
- Write a statement as one text in `Statement.new(..)`. A test has PostgreSQL read each of them against the migrated tables.
- An update names the version that it read. A use case that has nothing to do returns `.NoChange`, not an error.
- Never change a migration that ran somewhere. Add the next one.
- The service does not follow the life of a client yet (suspended, returned, leaving). Add it as the skill says before a client can leave.
- A panic ends the process: check what a caller sent before a function with `requires`, an index or a sum can fail on it.
- No secret in the repository: they are in `.env.local` or the environment. `.env` is read only when `APP_ENV` is `local` or `test`.
- Every package of Seroni in `package.blood` is of the same commit. Read a grant before you add it: it says what a package may do.

## Skills

`.agents/skills/seroni-blood` and `.claude/skills/seroni-blood` describe how to write a command, a route, a receiver, a page and the rest.
`seroni skills update` replaces them; never edit them. Keep `CLAUDE.md` identical to `AGENTS.md`. A rule of this application goes below.

## This application's rules
