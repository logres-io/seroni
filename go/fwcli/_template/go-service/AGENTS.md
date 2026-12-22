# Sample Title

Sample Title (`sample-app`) is a Go service on the Seroni framework, made by `seroni new`; the
framework version it requires is in `go.mod` and `.fw/template.json`. Where code lives:

- `main.go` parses the command (serve, `sync`, `openapi`); `app/` declares the modules and holds the
  one build function, the roles and the tests through HTTP and the platform's deliveries.
- `sampleitem/` is the aggregate: its record, events, commands, use cases, repository, receiver,
  JSON operations, pages, admin section, definitions and permissions. A second aggregate is a second
  package beside it, declared and built in `app/` (skill `flowcatalyst-application-layout`).
- `sampleitem/migrations/` and `sampleitem/sql/` hold the schema and the checked queries; `sampleitem/internal/dbq/` and
  `.fw/schema/` are generated from them.
- `i18n/en.json` holds the messages; `.env` the settings of a developer's machine and the tests (`.env.example` lists every setting); `web/openapi.json` the API document.

## Commands

- `make check` before every commit: formatting, lint, vet with the framework's analyzers, NilAway,
  the tests, the checked SQL, and that every generated file and this file's copy are current.
- `make generate` after a query, a `.templ` file or an operation changed; commit what it writes.
- `make run` starts the service with `APP_ENV=local` (README.md says how to get a local platform).
- Never use port 8080 or 15432 for anything of this service or its tests: they belong to `logres`.

## Rules for every change

- Business data is written only by a use case (`usecase.Define`, `usecase.Run`, or `Plan.Merge`
  to compose multiple use cases in one transaction), so validation, authorization, the event, the
  audit row and the outbox commit together or not at all.
- Every command declares explicit audit data (`usecase.AuditData` / `audit:"omit"`, or
  `usecase.NoAuditData`), checked by `seronivet` `auditdata`.
- Time comes from the injected clock (`fw.Clock`) and ids from the `Boot`, so a test that fixes the
  clock fixes every instant written.
- The client comes from the `fw.Context`, never from a request's body, path or query: input naming a
  client is how one client reads another's data.
- A permission is checked where data is shown and again in the use case; a role grants permissions
  in `app/roles.go`, and the platform learns the roles from `sync`.
- No secret in the repository: values come from the environment or the git-ignored `.env.local`;
  the framework reads `.env` and `.env.local` only when `APP_ENV` is `local` or `test`, and a
  non-empty secret in `.env` fails the start. Values that are the same in every deployment are
  application defaults (`app.Defaults`), not lines of a file in the image.
- An aggregate package reaches another only through its exported functions, never through its tables or
  queries: Go keeps `<package>/internal/dbq` to the package, and `modules.yaml` says which package may
  import which and which tables of another its SQL may read (`make modules`). Adding a line there is a
  design decision: give the reason in the commit. Export a name only when another package needs it.
- Generated files (`*_templ.go`, `<package>/internal/dbq/`, `.fw/schema/`, `web/openapi.json`) are committed
  and regenerated with `make generate`, never edited by hand.
- Tests run against a real PostgreSQL that `fwtest` starts embedded, each on a database of its own;
  do not mock the database or the repository.
- A deadline or a reminder is a dispatch job with `usecase.ScheduledFor`, never a timer in memory.
- A no-op is `usecase.NoChange`, never a business-rule error.
- Every mutable aggregate root uses optimistic locking: a `version` column (`1` on insert), `UPDATE` and `DELETE` matching `id`, `client_id` and `version` (`usecase.VersionCheck`), a retry conflict policy (`usecase.WithConflictPolicy`) on receivers and timers, and `RequireVersion` when a caller submits an expected version.

## Skills

The skills in `.agents/skills/` and `.claude/skills/` describe the framework version in `go.mod`.
Load the one the task needs:

- `flowcatalyst-application-layout`: where a change goes in this service; a second aggregate.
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

The `flowcatalyst-*` folders are replaced by `seroni skills update` when the framework version changes;
never edit them. A rule of this application goes below, or in a skill with another prefix.

## This application's rules
