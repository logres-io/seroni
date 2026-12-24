# Sample Title

Sample Title (`sample-app`) is a TypeScript service on the Seroni framework, made by
`seroni new --lang ts`; it runs on Bun (the default) and on Node 24 or later. Where code lives:

- `src/main.ts` picks the command (`serve`, `openapi`, `sync`); `src/app.ts` declares the modules,
  the roles and the event types `sync` sends, and builds the service in one linear function.
- `src/sample-items/`, the sample item: `domain.ts` (values, permissions, event types), `repository.ts`,
  `usecases.ts`, `api.ts` (typed operations in route groups), `pages.ts` (its pages), `admin.ts` (its
  admin section: operation and page), `review.ts` (the review timer's receiver), `module.ts` (its
  migrations). A second aggregate is a second folder beside it (skill `flowcatalyst-application-layout`).
- `migrations/`, `i18n/` (the pages' words), `test/`; `.env` holds the settings of a developer's machine and the tests (`.env.example` lists every setting); `web/openapi.json` is generated.

## Commands

- `make check` before every commit: types, the framework's rules (`seroni-lint`), all tests (OpenAPI
  drift and SQL included), `cmp AGENTS.md CLAUDE.md`. `make test RUNTIME=node` tests on Node.
- `make lint` names each finding's rule. Fix the code; accept a finding only for a true reason, with
  `// seroni-lint-ignore <rule>: <why>` on or above its line; an unused ignore is a finding.
- `make openapi` after changing an HTTP operation; `make install` after changing `package.json`
  (commit `bun.lock`); `make run` serves on port `18091` (never 8080 or 15432: they are `logres`'s).

## Rules for every change

- Business data is written only by a `UseCase` (`@seroni/usecase`), so validation, authorization, the
  event, the audit row and the outbox commit together; no write or transaction in an HTTP handler or
  a step (`write-boundary`).
- Time comes from the injected `Clock` (`boot.clock`), ids from `boot.ids`; never read the system clock or call
  `new Date()` (`injected-clock`); a workflow handler takes no random value either (`workflow-determinism`).
- The client comes from the `Context`, never from a request; every query on an aggregate table filters on `client_id`.
- A folder under `src/` is a module of `modules.yaml` and reaches another only through what that one exports, never its
  repository or tables. `make lint` checks it: fix a finding rather than add it to `modules.baseline`.
- A permission is declared on the operation or its group and checked again in `authorize`. A role is
  written once, in `ownRoles` in `src/app.ts`; the role `admin` is made from the admin sections. An
  event type a use case writes is declared in `definitions` there, or the platform refuses it.
- A deadline or reminder is a dispatch job with `scheduledFor` (`andDispatch`), never a timer in
  memory; its handler, on a named dispatch endpoint of its own, claims it with `delivery.once` and
  runs a use case with `runJoined`.
- An expected outcome is a `Result`, never an exception; a no-op returns `noChange`. A `Result` or
  promise a call returns is used: log, count or return its failure (`handled-outcome`).
- A value from outside becomes an id with `parse`; `ClientId.of` and the like are for literals
  (`literal-of`). A log line where a `Context` is at hand passes it (`log-context`).
- A changeable aggregate has a `version` column; `update` and `delete` check it (`version-check`).
- SQL is `defineQueries` with named parameters, every write included, checked by `test/sql.test.ts`.
  Kysely is only for a read whose filters, sorting or paging vary, or a batch insert of a variable
  number of rows; a test runs each form. Never build SQL from text; never edit a released migration.
- No secret in the repository, a log or an error: values come from the environment or the git-ignored `.env.local` (`.env` and `.env.local` are read only when `APP_ENV` is `local`
  or `test`). A revealed secret, protected value or signed URL never reaches a log, an error, a span or audit data (`secret-sink`).
- Pages are built with `h()` and the kit (`@seroni/views`, escaped); raw HTML only through `raw()` (`raw-html`).
- Types are stripped, not compiled: no `enum`, namespace or parameter property; relative imports end
  in `.ts`; no `any`. Database tests run on a real PostgreSQL (`@seroni/testing`), never a mock.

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
