# Sample Title

Sample Title (`sample-app`) is a TypeScript service on the Seroni framework, made by
`seroni new --lang ts`. It runs on Bun (the default) and on Node 24 or later. Where code lives:

- `src/main.ts` picks the command (`serve`, `openapi`, `sync`). `src/app.ts` declares the modules,
  the roles and the event types `sync` sends, and builds the service in one linear function.
- `src/sample-items/` holds the sample item: `domain.ts` (values, permissions, event types),
  `repository.ts` (its SQL), `usecases.ts`, `api.ts` (typed operations in route groups), `admin.ts`
  (its section of the admin area), `review.ts` (the review timer's receiver) and `module.ts` (its
  migrations). A second aggregate is a second folder beside it, declared and built in `src/app.ts`
  (skill `flowcatalyst-application-layout`).
- `migrations/` holds SQL migrations, `config/` the settings, `test/` the tests. `web/openapi.json` is
  generated and committed. The admin area is JSON operations: TypeScript has no server-rendered page.

## Commands

- `make check` before every commit: the type check, the framework's rules (`seroni-lint`), all tests
  (OpenAPI drift and SQL check included) and `cmp AGENTS.md CLAUDE.md`. `make test RUNTIME=node` runs
  the tests on Node.
- `make lint` names each finding's rule. Fix the code; accept a finding only for a true reason, with
  `// seroni-lint-ignore <rule>: <why>` on its line or the line above. An ignore that matches nothing
  is a finding too.
- `make openapi` after changing an HTTP operation; commit `web/openapi.json`.
- `make install` after changing `package.json`; commit `bun.lock`.
- `make run` starts the service with `APP_ENV=local` on port `18091` (never use 8080 or 15432:
  they belong to `logres`).

## Rules for every change

- Business data is written only by a `UseCase` (`@seroni/usecase`), so validation, authorization, the
  event, the audit row and the outbox commit together or not at all; no write or transaction in an
  HTTP handler or a step, checked by `seroni-lint` `write-boundary`.
- Time comes from the injected `Clock` (`boot.clock`) and ids from `boot.ids`; never call `Date.now()`
  or `new Date()` (`injected-clock`). A workflow handler also takes no random value
  (`workflow-determinism`).
- The client comes from the `Context`, never from a request body, path or query; every query on an
  aggregate table filters on `client_id`.
- A permission is declared on the operation or its group and checked again in the use case's
  `authorize`. A role is written once, in `ownRoles` in `src/app.ts`: `sync` declares it to the platform
  and the sign-in maps it to its permissions. The role `admin` is made from the admin sections.
- An event type a use case writes is declared in `definitions` in `src/app.ts`, or the platform
  refuses the event.
- A deadline or a reminder is a dispatch job with `scheduledFor`, added to the plan with
  `andDispatch`, never a timer in memory. Its handler is on a named dispatch endpoint of its own,
  claims the delivery with `delivery.once` and runs a use case with `runJoined` in one transaction.
- An expected outcome is a `Result`, never an exception. A no-op returns `noChange`, not an error.
  A `Result` or promise a call returns is used, never dropped (`handled-outcome`): log, count or
  return its failure.
- A value from outside (a request, a row, a setting) becomes an id with `parse`, which returns a
  `Result`; `ClientId.of` and the like are for literals (`literal-of`). A log line where a `Context`
  is at hand passes it (`log-context`).
- Every changeable aggregate has a `version` column; its repository's `update` and `delete` put
  `version = expected` in the `WHERE` (`version-check`).
- SQL is written with `defineQueries` and named parameters, every write included, and is checked by
  `test/sql.test.ts`. Kysely is only for a read whose filters, sorting or paging vary: a test runs
  each combination. Never put SQL together from text. A released migration is never edited.
- No secret in the repository, a log or an error message: values come from environment variables or
  `config/secrets.local.yaml` (read only when `APP_ENV` is `local` or `test`). A revealed secret or
  protected value, or a signed URL, never reaches a log, an error, a span or audit data
  (`secret-sink`).
- Types are stripped, not compiled: no `enum`, namespace or parameter property; relative imports end
  in `.ts`. No `any`. Never edit `web/openapi.json` by hand.
- Database tests run on a real PostgreSQL (`@seroni/testing`); do not mock the database.

## Skills

The skills in `.agents/skills/` and `.claude/skills/` describe this framework version. Load the
one the task needs:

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

The `flowcatalyst-*` folders are replaced by `seroni skills update`; never edit them. Keep `CLAUDE.md`
identical to `AGENTS.md`. A rule of this application goes below.

## This application's rules
