---
name: seroni-blood
description: Use when writing or changing a service on the experimental Blood port of Seroni (`.blood` files, `seroni.data`, `seroni.http`, `seroni.logres`), such as a new command, a route, an event handler, a scheduled job, a field-worker route or a test, or when the Blood compiler refuses code and the message is unclear.
---

# A Seroni service in Blood

The port is an experiment on Blood 0.0.25, a pre-alpha. Do not start a production service on it. What it has, what it
lacks and how it differs from Go, Java, Rust and TypeScript is in `blood/README.md`; read "Known gaps" first.

For the language itself read Blood's own skill, which comes with the compiler and fits its version: `share/skill/SKILL.md` in
`~/.blood/toolchains/v<version>/`, with `references/traps.md`, and every signature in `std.sig` and `pkg.sig`. Search those before you guess a name.

Start a service with `seroni new <directory> --lang blood --app .. --title .. --aggregate .. --plural ..`. For anything that it does not have,
copy the orders example, which has one of each thing below. Paths here are those of <https://github.com/logres-io/seroni>, under `blood/`.

| Task | Look at |
|---|---|
| A command and its rules | `order.blood`, tested without a database in `order_tests.blood` |
| Routes and their handler | `api.blood` |
| Handling an event of the platform | `parcels.blood` |
| A scheduled job | `summary.blood` |
| A workflow: states, a wait, a timeout | `chase.blood` |
| A process manager: a flow over events of several systems | `delivery.blood` |
| Counting what a client uses, and a quota | `order.blood` (`orders_placed`), `api.blood` (`placeOrder`) |
| Work that takes longer than a request: steps, progress, a file at the end | `archive.blood`, `api.blood` (`archiveOrders`) |
| Tools for AI agents | `tools.blood` |
| Files, and links to them | `api.blood` (`addPhoto`, `photo`), `main.blood` |
| A page that shows a change at once | `order_page.blood` |
| A mail with a change | `order.blood` (`confirmation`) |
| Roles, event types, mail types, subscriptions, jobs, push topics sent by `sync` | `definitions.blood` |
| A feature flag | `main.blood` (`photos_wanted`), `api.blood` (`addPhoto`) |
| Settings, start-up, metrics, which layers go where | `main.blood` |


A project outside the Seroni repository names each package with `source: .Git { url, rev, path: "blood/<folder>" }`: one commit for all, the `caps` of the
package's own `package.blood`, and the grants that `blood pkg lock` asks for. The README has a whole `package.blood`.

This skill can be newer than the commit that the project names. When a name in it does not exist, put a newer commit in every line of `package.blood`, then
`make lock` and `make check`. Show the user each new grant: it says what a package may do.

To run a service on your machine: `logres start`, `logres init --framework ..`, `make run`, `make sync` once, and `make relay` in another terminal. Without the
relay no event, review or job reaches the platform, so look there first when a delivery does not come.

## Writing data

- Write a statement as one text in `Statement.new(..)`, so that `seroni.data.check_sql(mut db, ".")?` can have PostgreSQL read it. Every service
  has a test that prints `problems` and asserts that there are none, as `examples/orders/sql_tests.blood`. A statement in `unread` needs a test that runs it.

Every write is a use case: a type with `seroni.data.Command` and `seroni.data.UseCase<Loaded>`.

- `load` returns statements and `execute` returns a `Decision`; neither can reach the database. The runner does that,
  in one transaction, with the events and the audit row.
- Every statement filters on `client_id`, and every `UPDATE` or `DELETE` also on `version`, so that one client cannot
  reach another's rows and two edits cannot overwrite each other.
- `authorize` is `cx.require(PERMISSION)?`. A use case that only the platform's deliveries run asks
  `cx.require_service()?`: such a caller has no permissions.
- When there is nothing to do, return `.NoChange`. An error would make the platform send the event again.
- The caller makes the id of a new record, so that a retry cannot make a second one.

## Routes

- Group the routes of a domain: `seroni.http.group("/orders", .Permission(READ))`. A read takes the group's access. A
  write names its own, or it does not compile.
- `.takes(..)`, `.answers(..)` and `.error(..)` are the OpenAPI document and the check of the request at once. Put the
  rules on the fields of the body with `@seroni.http.Described(..)`, and give a required field a default, so that a
  missing one is refused by its rule.
- A route that a page's own form posts to needs `.forms()`; read it with `call.form()?`. Other routes take only JSON from
  a browser's session, because any site can send a form.
- `.once()` makes a write safe to repeat with an `Idempotency-Key`; `.rate(..)` limits it. With several
  replicas provide `seroni.redis.Limits`, else each counts for itself.
- A bearer token names permissions only when its caller asked for them (`scope=*` for all, from Logres v0.57.0; a
  large set can pass a proxy's header limit). For other callers, map roles with
  `seroni.auth.Permissions.ByRole`, which adds to what a token names.
- For a route that only field workers use, call `seroni.auth.field_worker(call)?`. Before something that cannot be
  undone, call `seroni.logres.require_live_field(issuer, call)?`, which asks the platform whether the device still counts.

- Slow work that a person starts (an export, a report) gets `WithAtOnce`, with `most` below `http.workers`, or it takes every worker.
- Call another service by name with `seroni.httpclient.receive<T>(cx, "billing", get("/invoices/{id}").param("id", id))`, or `send` for the whole answer. List the
  services with `checked([Service { .. }])?` at the start and provide `Services.Of(..)` and `Circuits.Memory`. Never put a value into the path yourself. Give a `POST` that may be
  sent again an `idempotency_key`. For the platform use `login: .Issued` with `seroni.logres.tokens.OwnToken`. Do not write your own retries, token requests or `Authorization`. Handle the failure: `catch { e => fail e.refused() }` when the
  request cannot do without the service. Never call it while you hold a database connection.
- "At most N at once, over all instances" is `seroni.locks.take_slot`, not a counter in a table.

## Events and jobs from the platform

- Wrap the work of an event in `seroni.logres.run_once`: the platform may send it more than once.
- `fail seroni.logres.reject(..)` when it can never succeed. Any other failure is tried again.
- A handler is cancelled when its time is up (`logres.receivers.dispatch-timeout`, 25 s; a job's own limit): every wait for the
  database or another service fails from then on. A long loop asks `std.tasks.scope_cancelled()`. What must
  still happen belongs in a `defer`.

## Workflows

Use one for work that waits for people, for other services or for days. For one step after an event, a receiver is enough.

- Start, signal and cancel with `.step(..)` on a use case's plan, never beside it. Make the id with
  `seroni.workflow.new_run()` before the use case.
- `.claim(token)` at the start when the signal can come early. A token is unique among the client's runs: put the
  record's id in it.
- Every state needs its targets in `to`, `timeout_to` or `error_to`, or `terminal: true`. Going elsewhere fails the run.
- `decide` and `signalled` get the transaction: use it for every write, run use cases with `seroni.data.run_joined`, and
  never commit it or hide a failed statement.
- `call` may run twice, at the same time too. Send `s.key()` with every call. It is cancelled at the state's `timeout_ms`.
- `wait` is asked again at every visit: its tokens must follow from the run's data.
- Use `s.now`, not the clock. Keep personal data out of attributes, error codes and messages: people see them.
- A system without an account answers a wait by `Webhooks.url(..)` (`courierLink` in `api.blood`). Never log the address, and never
  use it for a person's approval.
- Operators use `WithAdmin` (`/api/admin/workflows`) and `WithAdminPages` (`/admin/workflows`). `operators_signal: true` on a `Flow` lets them answer its waits by hand; leave it
  off where a person's approval counts. For drawn diagrams give `WithAdminPages` a `Site` with `seroni.kit.DIAGRAM` and `inline_styles`, and add `WithMermaid` (`drawings` in `main.blood`).
- To show a run's progress on a page: `stages` on the `Flow`, `latest_run`, `progress_html` (`order_page.blood`).
- `fail seroni.workflow.failed(..)` tries again, `fatal(..)` does not.
- A run in flight continues with new code after a deploy. Keep the states it may be in, and what their data decodes into.
- Test the rules as pure functions, and the graph with `flow.problems() == []`.

## Process managers

Use one to follow a thing through the events of several systems. The platform keeps the instances and asks this service for each
decision. For work on this service's own database, started by its own use case, use a workflow.

- The graph is a `seroni.process.Manager`; report `seroni.process.problems(..)` at the start. A layer of `seroni.process.Managers` decides.
- Change nothing in `decide`, and call nobody: it may be asked twice. What must happen is a job, `.send(code, group, payload)`.
- Name only a state in the trigger's `to`, and a job in its `sends` or the manager's `targets`: the platform refuses others.
- Events come out of order. Use `.Defer` with `wait_ms` for one that may overtake the event that starts the instance.
- `c.data<T>()` is `.None` until a decision kept something. Instances outlive a deploy, so give a new field a default.
- A timeout is not asked here: name its state in the graph.
- Add `seroni.logres.WithProcesses(receivers)`, and `seroni.logres.managers(..)` to the definitions' `processes`. `sync` sends diagrams only;
  the graph is registered at the platform once (`Manager.graph_json()`).
- Test `decide` through `Manager.answer(Case { .. })`, and the graph with `m.problems() == []`.

## Metering and quotas

- Record in `execute`: `plan.step(seroni.metering.record(meter(), n, id))`. Never call the platform to count, and never record in a route.
- Check in the route, before the work: `seroni.metering.check(cx, meter(), n, .Allow or .Refuse)?.or_refuse()?`. Ask the person which of
  the two when the task does not say: it decides whether work is given away while the platform is down.
- The reference is an id, never a name or an address. A quota is no permission: still check that.
- Every meter goes in one place, the definitions' `meters`, and from there into `metering_of`. Never change the code or the unit of one in
  use: declare another. Run `sync` before the first record, or the platform refuses it and it is lost to the bill.

## Money, units and packaging

- Money, weights and quantities are `seroni.measure` values, never an `f64`, an `i64` of cents or a text that is added up by hand.
- Compute unrounded and round once, at the end, with a `Rounding` that the task names; ask when it does not. Split an amount with
  `allocate`, never by dividing.
- `requires scale <= 1000`: never pass a number of digits from a request without checking it.
- What a pallet holds comes from the product's `Packaging`. Two columns per value in the database, bound as `.bind(m.amount).bind(m.currency)`.

## Long-running operations

Use one when a request starts work that takes longer than it may, and somebody waits for the result. When it waits for people or
branches, use a workflow.

- Make the id with `seroni.longrun.new_run()` before the use case, `.step(seroni.longrun.start(kind, run, params))` on its plan, and
  answer with `seroni.longrun.accepted(..)`.
- `Work.step` does about a second of work and says `go_on(checkpoint, done, total)`, `done(result)` or `stop(code, message)`. The
  checkpoint says where to go on, never what was found: it holds 64 KiB.
- **A step may run twice.** Write to the database only through its `tx`, and give anything outside it a name that follows from
  `s.run` and `s.number`.
- `fail seroni.longrun.failed(why)` tries again, and `why` is only logged. `stop` ends the run, and people read its message.
- A file is `.with_object(seroni.longrun.keep(..)?)`, in a store that all instances share. Its name is part of the address: put
  nothing about people in it.
- On a page use `Views.panel(seroni.longrun.view(..)?)` (`archive_html`), and put `seroni.logres.longruns.topics(..)` in the topic
  rules. Without a push gateway the panel holds a stream by itself.
- Every kind of a run that is still going must stay in the code after a deploy, and its checkpoint must still decode.

## Push

- Tell open pages of a change with `.push(seroni.data.Push.new(topic, kind, data))` on the plan, never by a call of your
  own: it must not be sent when the transaction fails.
- Send what changed (an id, a version), not the record: whoever may listen to the topic sees it.
- Every topic needs a rule in `definitions.blood`; without `{principal}` or a permission it does not start.
- Give pages tickets with `WithTickets`. `Topics.ticket` checks no access, so call it only after a check of your own, and
  never log a ticket.

## Mail

- Send one with `.mail(seroni.mail.Message { .. })` on the plan, never from a route or by an SMTP call of your own.
- Name its type in `definitions.blood` and in the list given to `seroni.mail.senders.Mail`; without either it is refused.
- Check a caller's address in `validate` with `seroni.mail.is_address`. One that reaches the plan unchecked is an
  `INVALID_MAIL`, a `500`.
- Use `platform` in production; only it loses no mail. An administrator must give the application a sender there first.
- Set `reference` to find a mail again. Never log an address, and never put a signed URL in a text.
- For a delivered event, put the mail on the plan of the use case that `run_once` runs. That needs the driver `platform`.
- To act on a bounce, read `delivery.mail_outcome()` on the endpoint `mail-outcomes`, in a `run_once`. An outcome is `Done`
  for those that do not matter, `Unknown` too.
- Without a use case call `seroni.data.send_mail`, and give the message an `idempotency_key` when it may run twice.

## Tools for agents

- To let agents use a route, add `seroni.mcp.tool(route_id, name, description)` to the offer, marked `.writes()` or
  `.destructive()` when it is. Choose few, and only those that a role should give an agent. The description says what it does,
  when to use it and what it returns; no stored text goes into it. Then write the list again: `mcp-tools --out FILE`.

## Files

- With several stores, name each with `Stores.With(name)` and choose one with `provide { Objects.Of(name) } { .. }`.
- Files go into `seroni.objectstore.Objects`, never into the database. Build a key from what was read (the order's id), never
  from the request, and put the client's id in it when you list by client. Check the caller, then sign a link; say the size and
  the type of an upload, and refuse types that you do not want. Do not log a link or keep it.
- A value that may be large (an export, a client's file): `Writing` and `Reading`, not `put` and `get`; `finish` it, or
  `give_up`. A client's large file: `start_upload`, `part_url`, `complete`, and `keep_cleaning` beside the server.

## Health and work beside the server

- Do not write a health route: the server has `/health/live` and `/health/ready`. Something that the service cannot work without
  gets a check, a layer over `seroni.Health` as `data/health.blood`; what it can do without is `informational`.
- A loop beside the server says how each run went with `seroni.background.finished`, and is named in `LoopsCheck([..])`.
- `fork` nothing before the server runs, unless a `std.sys.Signals` watcher for `.Term` and `.Int` is open first. Otherwise Linux
  kills the service on SIGTERM, although it stops well on macOS.

## Secrets and AWS

- A client's password or key goes into `seroni.secrets`, never into a table or a setting: store the reference, and call
  `seroni.secrets.need(cx.client, at)` at the moment of use. Take the client from the context. Do not keep, log or show the value.
- Operators change them with `seroni.logres.secrets.WithAdmin(application)` (API) and `WithAdminPages(application, site)` (`/admin/platform-config`), over
  `PlatformConfig.Of(section)`. Give `reveal` and `all-clients` to few roles; `manage` includes neither.
- Something of AWS is signed with `aws.sign_v4` of blood-aws and the keys of `seroni.aws.Credentials`, provided from `seroni.aws.source()`, which
  finds them as the SDKs of AWS do. Never read or log a key yourself. Give it a query that is not
  encoded yet. The dependency is pinned to a commit: read what changed before you move it.

## Pages

- Make pages with `seroni.kit.Html` and its components (`page_header`, `data_table`, `field`, `button`, ..): see `kit/*.blood` for the
  props, and `logres-workflows/admin_pages.blood` for whole pages. `finish()?` fails when something refused was put in. Add `WithKit`,
  `seroni.kit.STYLE` to `Site.styles`, and a layer of `seroni.pages.Frame` (`around.blood`) that calls `seroni.kit.dress`. Use only classes that are in `kit.css`, and icons that are in the sprite.
- Ask before something that cannot be undone: `h.confirm(..)`, and a button with `attrs: seroni.kit.opens(id)`. Its route has `.forms()` and answers 303.
- For a form in a dialog follow `examples/orders/desk.blood`: a link with `seroni.kit.fetches()`, `form_dialog(.. open: true)`, and `seroni.pages.Changes` as the
  answer when `seroni.pages.from_open_page(call.head)`. A mistake is 200 with changes there, and a page with its status without a script; success is `close`,
  `say` and `refetch` for a live list (`content` else), or a 303. Every field has an id in its `attrs`. Test both ways. A message after a redirect is chosen by a word in the address, never its text.
- Use the field of the kind: `number_input`, `date_input`, `time_input`, `radio_group`, `multi_select`, `search_select`, `tag_input`, `file_upload`, `password_input`,
  `autocomplete`. A signal is one name per page. The browser's checks are not the server's: check again.
- A page of your own is `site.answer(call, title, content)`; without the kit `content` is from `html.Buffer`, ended with `finish_strict()?`: `element` and `text` escape,
  so never put a value in `raw_trusted`. To keep it up to date add `b.html(site.listener(id, path, topics, ticket_path)?)`; the
  topics need a rule, or the ticket is refused and the page only asks every 15 seconds.
- A list page: `toolbar` with `form_attrs: live_list()`, `data_table`, `pager` with `link_attrs: stays_on_list()`, and
  `site.listener(id, "", topics, ..)`. Its address holds the search, the filters and the page (`seroni.pages.address`); the route
  answers with the whole content. After a change answer with `seroni.kit.refetch(mut c)?`, never with a list that you wrote: you do
  not know the reader's filters. Read pages of a large table with a key (`id < $4 .. LIMIT size + 1`), not with a number.
- What can be done with a row is an `Act`, in `row_actions` and, if you like, the same in a `context_menu`. Put a `context_menu`
  inside a cell, never straight into a row. One that is not possible now stays, with `refused: "why"`.
- Numbers in a page: `bars`, `lines` or `spark`, never a script. A `calendar` is told what today is, and its month from a request is
  checked with `is_month`. Children of a `tree` that are fetched later: `branch: true`, an `id`, and `Changes.inside(id, ..)`.
- Work that takes longer than a request is a long run, shown with `Views.panel`. `pick_list` is for several of many: read
  `form.all(name)`, and check the locked ones again.
- Text with formatting from anybody is `h.markdown(source)`, never `raw`. `code_editor` and `diagram` need a `Site` of their own with
  `scripts` and `inline_styles: true`, and a diagram `WithMermaid` too; do not set `inline_styles` for all pages.

### Colours

- Change how pages look only with the tokens in `ui-kit/theme/tokens.json`: `AppTheme` for the application, `ClientThemes` for its
  clients. A colour always gets a dark value too. Do not write a style sheet that overrides classes of the kit.
- Never put a client's id or colours in an address or a `style` attribute.

### Answers that go on

- Never wait or loop in a handler to keep a page current: it holds a worker. Use a push, or mark the answer with
  `seroni.http.go_on(answer, every_ms)`; the route is then asked again, with the caller checked anew. End it by an answer without the mark.

### Compression

- `seroni.http.WithCompression` goes last in the inner `provide`, around every other layer. Do not compress in a handler. It keeps the compressed
  bytes of shared style sheets, scripts and drawings by their strong `ETag` or `immutable`: a file that changes needs another tag or address.

### Texts

- Write every text of a page as `seroni.i18n.word("app.key", [("name", value)])`, and add the key to both catalogs in
  `examples/orders/words.blood`. The kit's own labels are words already.
- A word is not its text yet: never cut, measure or compare one, and never put one in JSON, a mail, a log or a header.
- In a `data-on:..` expression use `js_word`. For a field's error use `problem(e.code, e.message)`.
- `Changes.answer(call)` and `site.answer(call, ..)` choose the language. Use nothing else to answer with a page.

## Metrics

- Name a metric in `main.blood` (`families`) and record it with `seroni.metrics.Metrics.count`, `.set` or `.time`. A name
  that is not in the list is dropped without an error, so look for it at `/metrics` once.
- Never give a label an id, a path or anything a caller typed: each new value is a new series, and they are limited.
- Requests, use cases, mails and the limiter are measured already. Record after the change is committed.

## Tables that only grow

- Cut one from its first migration: `PARTITION BY RANGE (id)`, `id text COLLATE "C" PRIMARY KEY`, and a `seroni.partitions.Table` in the list that
  `prepare`, `keep` and `PartitionsCheck` get. It cannot be done later. Never write a loop with `DELETE`.
- How long rows are kept, and whether they are archived first (`.ArchiveThenDropAfterDays(days, store)`), is the user's decision: ask, and do not
  choose a number yourself. Use `.KeepForever` until you know. An archive has everything of the rows, also of a client that left.
- `seroni.partitions.WithAdmin(application, pool, tables)` is the API for operators. Its permissions are for the platform's operators only, never for a client's roles.

## A document for somebody without an account

- Never put a signed link of an object store into a mail: it ends within hours. Use `seroni.doclinks`: `links.make(…)` before the use case,
  `.step(cmd.link.step())` beside the mail, `revoke_about(…)` in the use case that withdraws the document.
- `link.reveal()` goes into the message only. Whoever has the mail has the document, so ask the user when it is about one person.

## Signed files

- An export for another company, for bookkeeping or for an archive is signed: follow `examples/orders/export.blood`. Give `client_id` and `purpose` always.
- To accept a signed file use `open_zip` or `verify_file` with a `Want` that names the party, the issuer, the client and the purpose. After `verify`
  alone the files are not checked yet. Never read a file first and check it afterwards.
- The key is for files only. Never sign with a key of tokens, and never write one into the repository.
- A customer chooses their own name: pass every text of a CSV file through a function like `csv_field` there.
- For a file that a partner signed with SAP or OpenSSL (`.p7s`, `.p7m`) use `seroni.filesign.cms`: `verify_detached` or `verify_attached` with a `Trust` that has the
  partner's certificate in `pinned` or their authority in `roots`. After `verify_attached` use only the file that it returns. Do not set `sha1` or `at_signing` to make a
  refused file pass.
- For one that was signed with OpenPGP (`.asc`, `.sig`, `.pgp`, `.gpg`) use `seroni.filesign.pgp`: `key_ring` reads the partner's public key, then `verify_detached` or
  `verify_inline`. Put the fingerprint that the partner confirmed into `fingerprints`. After `verify_inline` use only the file that it returns.

## Data about people

- Store names, addresses, phone and identity numbers sealed: a `seroni.protect.Field`, `seal` for the column, and `index` beside it when
  rows must be found by the value. Follow `examples/orders/phone.blood`.
- Seal and open before you take a database connection, never while you hold one.
- Put the sealed text in the command, not the value. Never put a value in an event, an audit row, a log line or a URL; a search by one is a `POST`.
- Reading a value has a permission of its own. `.Erased` is an answer to show, not an error.
- Do not protect what the service sorts, sums or searches by a part.

## Clients that arrive, are suspended and leave

- Every service with Logres provides `Gated(pool)` and `Served(pool)`, as `examples/orders/main.blood` does. Never check a client's state in
  a handler, and never keep a list of clients in the configuration.
- Give `.open_to_held()` only to a route that a suspended client must still reach.
- Work that goes through clients uses `seroni.clients.only_active(pool, codes)`.
- What the service does when a client arrives, is suspended or returns is a `seroni.clients.Hook`, as in `examples/orders/clients.blood`. Read
  and write by `cx.client` only, in batches with `not_yet`, and so that a second run is harmless. Without hooks provide `Hooks.None`.
- Data of a client in a new table goes into a hook of `.Export` too (`finished(n).with_file(..)`), by `cx.client` only. Never a secret, a token or a hash of one.
- With workflows, the hooks of `seroni.clients.workflows` come first in `Hooks.all`.
- And into a hook of `.Purge`: delete by `cx.client` only, in batches with `not_yet`, and what belongs to a row in an object store with it.
  Never call a purge from a route of a client's own users, and never write one beside it. What the law says must stay is `.kept(..)`.
- Operators use `seroni.clients.WithAdmin` (`/api/admin/clients`). Do not write routes of your own that restart, export or purge a client.
- In tests provide `seroni.logres.Admission.Everyone`, and `seroni.clients.Registry.Fixed([("acme", .Active)])` where states matter.

## Settings of clients

- The database is `seroni.data.settings.database()` with `pool_of(values, needed)`, and the platform `seroni.logres.settings.logres()` with
  `receivers_of`, `platform_of` and `problems_of`: those are what `logres init --framework` writes. Do not declare such a setting yourself.
- A value that a client changes is a `seroni.settings.Setting`, a type without fields with `key`, `standard` and `problem`. Never make a
  table for it, and never put it in the configuration.
- Change it in a use case: `find` in `load`, `of_rows`, `with(Look {}, value)?`, `saved(plan, settings)`. Follow
  `examples/orders/colours.blood`.

## Feature flags

- Declare one with `seroni.flags.toggle` or `choice` in a function, add it to the list in `main.blood`, and ask `seroni.flags.on(cx, flag())`.
- The default is what holds when nothing can be read: make it the safe one.
- A flag is no permission and no setting. Check the permission as well, and put a client's own data in a table.
- Ask once at the start of a workflow or of work on a device, and keep the answer with the record.
- Operators change it at `/api/admin/flags` (`seroni.flags.WithAdmin`, with `seroni.flags.database.Changes(pool)` or `seroni.redis.FlagChanges(server, prefix)`). Use `for_clients_to_manage()` only where a client may decide for itself, and give
  `manage` to no role that clients manage.
- They are kept in the database unless the service provides `seroni.redis.FlagSource` or `seroni.logres.FlagSource`, each with its own
  `sync_flags`. Use one source, not two. Fork `keep_fresh` and the `keep_listening` of the same store.
- Test both ways with `seroni.flags.Flags.Pinned([("key", .On(true))])`.

## Traces

- Pass the `cx` you were given to `run` and `send_mail`; one you build yourself has no trace, so its rows have none.
- Read with `query_in(mut db, cx, ..)` in a handler or job, and call another service with `seroni.httpclient.send` (or `seroni.http.send_out` for a request of your own that is sent once).
  `query`, `exec` and a bare `http.Client` make no span, are not measured and send no trace.
- Take a connection with `seroni.data.take(pool)` and `defer seroni.data.give(pool, move lease)`, not from the pool itself.
- For a step worth seeing: `let inner = seroni.trace.step(cx, "price order")`, `defer seroni.trace.end_step(inner)`, and
  give `inner` to what happens in it. The name is fixed text: no id in it.
- Never put a name, an address, an amount or an error's message in a span. Ids and codes are fine.
- `Spans` missing: add `seroni.trace.Spans` to `needs`; in a test provide `seroni.trace.Spans.None`.
- Never decide anything by a trace: anyone can send one.
- To send spans to a collector, which a new project does not do yet, follow the README under "Traces" and `examples/orders/main.blood`: the settings of
  `seroni.trace.export.settings()`, `configured(..)`, `Outbound.Memory`, `Spans.Recorded(tracing.rules)`, and `keep_sending` forked beside the server. The address is
  `tracing.otlp.endpoint`, else `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT`. `tracing.rules.database = seroni.data.about(config.pg)`
  says on each statement which database it asked.

## When the compiler refuses

| Message or symptom | Do |
|---|---|
| `view_escapes` | `.clone()` the value where it is kept or returned |
| `unsupported construct: layer_step` | a layer's `let` cannot build a struct or own a channel: pass the value in as a `move` parameter, or keep a `std.sync.Shared` mutex of a `Vec` |
| `ambiguous` providers | the same service is twice in one `provide` list: nest a second `provide` |
| `catch` does not parse | it goes on the line of its expression, and an arm of several statements needs braces |
| a `const` is refused as a pattern | `x if x == CONST =>` |
| `.contains` is missing on an array literal | bind it first: `let list: Vec<str> = [..]` |
| `try` gives the wrong type | it works for one failure type only; with several, use `try { .. } catch { A { .. } => .., B { .. } => .. }` |
| `blood check` passes and the build fails | `all { }` is one cause: use `scope` with `fork` |
| a trap ends the process | an overflow or an index out of bounds: check before you index, nothing can catch it |

`blood show --docs NAME` and `blood map --sig 'std.x*'` say what a function takes. Quote the pattern in zsh.

## When you are done

- `blood check` and `blood test` pass. The data tests need PostgreSQL
  (`SERONI_TEST_DATABASE_URL`), those of `redis` a Redis (`SERONI_TEST_REDIS_URL`).
- `python3 examples/orders/e2e.py ./orders-service "$EMPTY_DATABASE_URL"` passes after a change to the packages.
- A new event type, role, subscription or job is in the definitions: the platform refuses what it does not know.
