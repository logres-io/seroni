# Skills for coding agents

This folder holds **skills** for agents that write Go, Java, Rust or TypeScript applications on the
Seroni framework. A skill is one folder with a `SKILL.md`: two fields of front matter
(`name`, and a `description` that says when to use it) and a short body. An agent reads the
descriptions of all skills and loads a body only when the task matches, so a skill costs nothing
until it is needed.

They are for **application repositories**, not for work on the framework itself. The rules for
changing the framework are in `CLAUDE.md` and `AGENTS.md` at the root of this repository; an agent
working in an application never sees those files.

## Using them in an application

Copy the folders into the application's repository, in both places agents look:

- `.agents/skills/<name>/SKILL.md` (the tool-neutral location)
- `.claude/skills/<name>/SKILL.md` (Claude Code)

A skill describes the framework at the commit it sits in, including what is built and not yet in a
release. `seroni new` writes every skill into both places (a service on the experimental Blood port gets
`blood/skills/seroni-blood` instead), and `seroni skills update` (or
`seroni skills install` in a repository that has none) replaces the `flowcatalyst-*` folders with
those of the `seroni` version run; it refuses when the application's `go.mod` requires another
version of the framework. `seroni` embeds the skills of the commit it is built from:
`go/internal/conformance/shared-files.txt` copies each folder into `go/fwcli/skills/`, so a new
skill gets a line there too.

`go/internal/skillscheck` is a test that fails when a skill names a Go, Java or Rust API the
framework does not have, refers to a skill that does not exist, or links a docs page that does not
exist.

## Writing one

- One skill per **task** a developer does (write a use case, add an HTTP operation), not per package.
- Say when to use it in the description, in the words a developer would use for the task.
- Lead with what to do. Then the choices as a table, the rules as a list, and what "done" means.
- State each rule with its reason in one sentence. A rule without a reason is ignored.
- Snippets come from the examples, the tests or compiled code, as on the docs site. Do not invent an
  API.
- Link to the docs site page for the detail; do not repeat the page. Keep a skill under about 150
  lines.
- No customer names, no secrets.
- Not built means not mentioned. Where a capability exists in one language only, say so once.
- The description is one line of plain YAML: no colon followed by a space in it, and no ` #`.

## The set

| Skill | Task | State |
|---|---|---|
| `flowcatalyst-use-case` | anything that writes business data | written |
| `flowcatalyst-http-operation` | a typed route, its permission, validation, OpenAPI | written |
| `flowcatalyst-events-and-dispatch` | events, the outbox, receivers, named dispatch endpoints, durable timers | written |
| `flowcatalyst-long-run` | work a caller waits minutes for | written |
| `flowcatalyst-object-store` | files, signed URLs, uploads | written |
| `flowcatalyst-protected-field` | field-level encryption with a key per client | written |
| `flowcatalyst-mcp-tool` | exposing an operation to agents as a tool | written |
| `flowcatalyst-metering` | recording a client's usage on a meter, checking a quota | written |
| `flowcatalyst-mail` | outbound mail through the platform, and its outcomes | written |
| `flowcatalyst-document-link` | a link in a mail that gives a document without a sign-in | written |
| `flowcatalyst-schema` | migrations, checked SQL, partitioned tables | written |
| `flowcatalyst-flags-and-settings` | feature flags, client settings, configuration, secrets | written |
| `flowcatalyst-testing` | the test kits and what a test must assert | written |
| `flowcatalyst-ui-theme` | the kit's look: the design tokens, the application's theme, a client's override | written |
| `flowcatalyst-admin-pages` | the admin area of a server-rendered service: the framework's pages and the application's own section | written |
| `flowcatalyst-client-lifecycle` | clients that arrive, are held and leave; the export and the purge | written |
| `flowcatalyst-application-layout` | where a change goes in a service made by `seroni new`; a second aggregate | written |
| `flowcatalyst-ingestion` | data ingestions, standalone Apache Camel Kamelets, Java extensions, per-env config and secrets | written |
| `flowcatalyst-workflow` | a process that waits for a person, a callback or a deadline, then branches | written |
