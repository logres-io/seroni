# Sample Title

Sample Title (`sample-app`) is a Java 25 service on the Seroni framework, made by
`seroni new --lang java`; its parent POM (`seroni-app-parent`) in `pom.xml` pins the framework
version, Error Prone, NullAway (`@NullMarked`), `seroni-errorprone` guardrails and checked SQL.

- `src/main/java/com/example/samplegroup/Application.java` runs linear assembly (`App.create` ->
  declarations -> `Boot` -> `Running`) and `App.launch` (`serve`, `sync`, `openapi`, `list`,
  `config-schema`).
- `SampleItem`, `SampleItemEvents`, `SampleItemRepository`, `SampleItemUseCases` and
  `SampleItemsApi` implement the aggregate, its use cases, typed operations and admin section.
- `src/main/resources/db/migration/sample-items/` holds migrations; `src/main/sql/` holds checked
  queries; `src/main/java-generated/` and `web/openapi.json` are generated and committed.
- `.env` holds the settings of a developer's machine and the tests (`.env.example` lists every setting); secrets live in the git-ignored `.env.local` or env vars. The application's own defaults are `DEFAULTS` in `Application.java`.

## Commands

- `./mvnw verify` (or `make check`) before every commit: Java 25 compilation with Error Prone,
  NullAway and all six `seroni-errorprone` checkers, JUnit tests against embedded PostgreSQL,
  OpenAPI drift check, and `seroni-sql-maven-plugin:check`.
- `./mvnw -Pgenerate-sql -DskipTests package` after changing a migration or `.sql` file; commit
  `src/main/java-generated/`.
- `./mvnw test -Dtest=ApplicationTest#theCommittedOpenApiDocumentIsCurrent -Dopenapi.update=true`
  after changing an HTTP operation; commit `web/openapi.json`.
- `make run` starts the service with `APP_ENV=local` on port `18091` (never use 8080 or 15432:
  they belong to `logres`).

## Rules for every change

- Business data is written only by a use case (`UseCase.named`, prefer method references + `.load(...)`),
  so validation, authorization, the event, audit row and outbox commit together; compose multiple
  use cases with `UseCases.plan` + `Plan.andPlan`.
- Every command implements `AuditData` (with `@AuditOmit` for secrets/omissions) or `NoAuditData`.
- Every mutable aggregate uses optimistic locking (`version` column, `WHERE id = ... AND client_id = ... AND version = ...`,
  `Aggregate.requireVersion`, and `ConflictPolicy.retry` passed to `useCases.run(..., policy)` on receivers/timers).
- Use `SqlFilter` + `SqlBuilder` for dynamic SQL, and `@SqlQueries` + `SqlSchemaCheck.verify` for new checked SQL.
- Time comes from `Boot.clock()` and ids from `Boot.ids()`, so tests with a fixed clock control
  every timestamp written.
- The client comes from `Context`, never from a request body, path or query; every query on an
  aggregate table filters on `client_id`.
- A permission is declared on the `Operation` and checked again in the use case; roles are mapped
  in `Application.java` and declared via `Definitions.in` for `sync`.
- No secret in the repository: values come from environment variables or the git-ignored `.env.local`
  (`.env` and `.env.local` are read only when `APP_ENV` is `local` or `test`).
- Never edit generated files (`src/main/java-generated/`, `web/openapi.json`) by hand. Never pass
  `-Dfw.sql.skip=true` (it skips `add-source` and breaks compilation).
- Tests run against real embedded PostgreSQL (`PostgresFixture` from `seroni-testing`); do not
  mock the database or repository.
- A no-op returns `Decision.noChange`, never a business-rule error.
- A module reaches another only through its public API, never its tables; its query interface stays package-private.
  `ModuleBoundariesTest` checks it by `modules.yaml`: do not widen `uses`, `reads` or `modules.baseline` to get past it.

## Skills

The skills in `.agents/skills/` and `.claude/skills/` describe this framework version. Load the one the task needs:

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
