# Contract: outbound mail

Status: **approved 2026-12-03; the framework half built in Go 2026-12-04** (`go/mail`, the plan step
in `go/usecase`, the sync and the outcome events in `go/flowcatalyst`; what the build settled is
section 15), and in Java 2026-12-04 (`framework-mail`, `PlatformMail` and `MailOutcomes` in `framework-flowcatalyst`; section 16), and in TypeScript 2026-12-17 (`@seroni/mail`, the sync
and outcomes in `@seroni/logres`; it runs `conformance/mail/`). The platform's half (section 12) is on the main branch of
Logres; a Logres without it leaves a `MAIL` row waiting in the outbox and fails the mail-type sync. Proposed 2026-12-03; the owner's
rulings, which settle every question the proposal left open, are in section 13. The platform has no mail capability for
applications today: it sends its own security mail through one SMTP relay
(`flowcatalyst-go/internal/platform/shared/email`) and offers no route or SDK call for it. This
contract is the framework's half and states what the platform must provide (section 12); the
platform's own specification is written in the platform repository when this is approved.

An application sends e-mail by writing a row in its outbox, in the transaction of the change that
causes the mail. The platform delivers it through a provider and applies the controls that only work
when there is one count and one place: limits, repeat protection, the suppression list, provider
callbacks. The application decides what a mail says and when it is sent; the platform decides whether
it may go out and through whom.

## 1. Who does what

The owner's rule (2026-12-03): **the platform takes only what is genuinely shared or needs central
control.** Everything else stays in the application.

| Concern | Where | Why |
|---|---|---|
| Which mails exist (the message types) | application, declared in code and synced | they are the application's vocabulary, like its event types |
| Wording, layout, language, the rendered HTML and text | application | not shared: rendered with the application's templates and catalogs ([server-rendered UI](server-rendered-ui.md), [languages](i18n.md)) |
| Who receives a mail, and whether one is due | application | a business decision, taken in a use case |
| A person's own notification choices | application | domain data |
| Provider accounts and credentials (SES, SendGrid, Postmark), failover between them | platform | one set of credentials, one reputation |
| Sender identities (verified domains and addresses) | platform | verified once, per application and client |
| Limits per hour, day and month | platform | one count across every replica of every service |
| Repeat and loop protection | platform | the same |
| Suppression list (bounces, complaints) | platform | protects the senders every application shares |
| Provider callbacks (delivered, bounced, complained) | platform | one public endpoint per provider |
| The record of what was sent, and the operator's switches | platform | one place to look, one place to stop it |
| Redirecting mail outside production | platform | one switch per environment |

The framework holds **no provider driver and no provider credential**, in any environment.

## 2. Message types

A message type is declared in code beside the application's event types and synced by the `sync`
command ([flowcatalyst](flowcatalyst.md) section 2), in a new category `mail-types` after
`event-types`.

- **Code:** `{application}:{subdomain}:{aggregate}:{message}`, four segments, the grammar of an event
  type code, for example `orders:billing:invoice:issued`. The first segment is the application's
  code; a code naming another application is a start-up problem. Application and subdomain are the
  scope the platform keys limits and reports on, the same prefix as event types and platform config.
- **Name** and **description:** for the operator's pages.
- **Repeat window** (section 7.3): a duration from `0` (off) to `24h`, default `10m`. Declared in
  code because the application knows whether a repeat is ever legitimate (a sign-in code is; an
  invoice notice is not). The declared value is the default: an operator may change it on the
  platform in either direction, including to `0` (ruling 8), and a later sync does not undo the
  operator's value.

Sending a type that was not declared fails when the message is built. The platform refuses an item
whose type it does not hold (`TYPE_NOT_FOUND`): sync before the first send, as for event types.

## 3. The message

| Field | Rule |
|---|---|
| `id` | the framework's id (a 13-character TSID), generated when the row is written. The same id reaches every outcome event (section 9) |
| `type` | a declared message type code |
| `to`, `cc`, `bcc` | recipients, each an address and an optional display name. At least one `to`; at most 50 recipients in all |
| `sender` | optional: the **code** of a sender identity the platform holds (`[a-z][a-z0-9-]*`). Absent: the default sender. An application never writes a `From` address. The platform resolves the code for the message's application and client: the client's own verified domain when it has one, otherwise the platform's domain (ruling 7) |
| `replyTo` | optional address |
| `subject` | 1 to 255 characters, no control characters |
| `text`, `html` | the rendered bodies. At least one; together at most 256 KiB of UTF-8 |
| `reference` | optional, 1 to 255 characters: what the mail is about (`order:ord_0ABCDEFGH01`), for the operator's search and the outcome events |
| `idempotencyKey` | optional, not blank, at most 100 bytes of UTF-8 (section 7.2) |
| `expiresAt` | optional instant: not sent after it (a sign-in code that arrives two hours late is worse than none) |
| `correlationId`, `clientCode` | from the `Context`, as for dispatch jobs ([write path](write-path.md) section 7a). A mail written in the platform client's context names no client |

Checked when the message is built, so a row the platform would refuse is never written:

- **An address:** ASCII, at most 254 characters, one `@`, a local part of 1 to 64 characters, a domain
  with at least one dot and no empty label, no white space, no control character, none of
  `<>()[],;:\"`. A display name: at most 100 characters, no control character. This is deliberately
  narrower than RFC 5322; internationalised addresses are not in scope (section 11).
- **Header injection:** a carriage return or line feed in the subject, a display name, an address or
  the reference refuses the message.
- The limits in the table.

There are no custom headers, no attachments and no scheduled send in this contract (section 11).

## 4. Sending

A mail is part of a plan, like a dispatch job or a push:

```
Go    step, err := mails.Mail(cx, message)     message, err := mail.New(mail.Type, opts...)
      usecase.NewPlan(event, ..., step)        (amended 2026-12-04: a plan step, section 15)
Java  plan.andStep(mails.mail(cx, message))     Mail.builder(type)...build()
      (amended 2026-12-04: a module step, section 16; it was plan.andMail(message))
```

- The row is written to `outbox_messages` in the use case's transaction (Go, amended 2026-12-04:
  in plan order with the other steps, as `usecase.ItemStep` writes it, which is before the events;
  the row has no message group, so its place among the run's rows orders nothing), with `type`
  `MAIL`, the message's id, `message_group` null and the batch item (section 5) as its payload. A plan still needs its event; a mail never replaces it. Only the
  runner writes the row.
- **Outside a use case** (a receiver that only notifies): `Mails.Send(tx, context, message)` inside
  the caller's transaction, and `Mails.SendAlone(context, message)` in one of its own, mirroring
  `Pushes.Publish` and `PublishAlone` ([push](push.md) section 2).
- Sending returns when the row is written. Nothing is known about delivery then; outcomes arrive as
  events (section 9). There is no synchronous send.
- **The direct drivers (`smtp`, `custom`; section 6; amended 2026-12-18)** write no row. The three
  ways to send then behave as follows:
  - the plan step: the sender is called once the run has committed, never for an attempt that was
    discarded or a run that failed. The use case has committed, so a sender error cannot fail it: it
    is logged at ERROR (message id, type, reference; never a recipient) and counted in
    `fw_mail_send_failures_total{type}`;
  - `Mails.Send` in the caller's transaction is **refused**, with an error that names the
    alternatives: the module cannot see the caller's commit and must not send a mail for a
    transaction that rolls back;
  - `Mails.SendAlone` calls the sender at once and **returns its error**.
  - The send is awaited: the run returns once the sender has answered or failed, bounded by the
    sender's own timeout. It is never started in the background.
  - **An expired mail is not sent.** Before a sender is called the mail's `expiresAt` is checked
    against the application's clock. From the plan step that is one WARN line (message id, type,
    reference) and neither a failure nor a sent mail; `SendAlone` answers a distinct "expired" outcome,
    so a dispatch job's handler acknowledges the job and does not have it delivered again.
  - `fw_mail_send_failures_total{type}` counts every failed send, from the plan step and from
    `SendAlone`. The ERROR line is the plan step's only: `SendAlone`'s caller has the error.
  - **Joined runs** *(amended 2026-12-20)*. In a joined run the plan step sends after the
    **caller's** commit (write-path contract section 4a, item 7), and not at all when the caller
    rolls back. Until 2026-12-20 it sent when the run's savepoint was released, so a mail could go
    out for a transaction that then rolled back, and the advice was not to send from a joined run
    with a direct driver; that advice is withdrawn.
- **A direct driver is not durable.** A crash between the commit and the send, or an outage of the
  provider, loses the mail. For a mail that must not be lost, use the `platform` driver, or write a
  dispatch job in the use case and call `SendAlone` from its handler: the handler returns the
  sender's error and the job is delivered again.
- **Rendering** happens before the message is built, in the application: a templ component or a JTE
  template with the page language of the recipient, producing the `html`, and a plain function
  producing the `text`. The framework adds nothing to the bodies.

## 5. The outbox row and the batch item

The platform's outbox processor delivers `MAIL` rows to `POST /api/mail/batch` as
`{"items":[...]}`, each row's payload unchanged, results positional, as it does for `PUSH`.

The item, in this order; a field is written only when set, except those marked always:

`id` (always), `type` (always), `to` (always; an array of `{"address","name"}`, `name` only when
set), `cc`, `bcc`, `sender`, `replyTo`, `subject` (always), `text`, `html`, `reference`,
`correlationId` (always), `clientCode`, `idempotencyKey`, `expiresAt` (as `Instant.toString()`).

Results per item: `ACCEPTED`; `DUPLICATE` (the id or the idempotency key was seen: nothing is
created, the first message's id is answered); or a terminal refusal with a code: `TYPE_NOT_FOUND`,
`TYPE_NOT_OWNED`, `SENDER_NOT_FOUND`, `CLIENT_NOT_FOUND`, `CLIENT_FORBIDDEN`, `INVALID_ITEM`. A
whole-batch `429` with `Retry-After` (the application's ingest rate, or the application paused at
ingest) is retried by the processor without spending attempts, as for `PUSH`.

**Accepted is not sent.** Every control of section 7 runs after ingest, so a limit never blocks the
application's outbox and never fails a use case.

## 6. Configuration and the local driver

`mail.driver`, an enum, service configuration ([config and code](config-and-code.md)):

- **`platform`**: the outbox row of section 4. Needs the FlowCatalyst module and the outbox.
- **`log`**: no row is written. One INFO line per message with its id, type, client, recipients,
  subject and text body (the HTML body's length only), so a developer can read a sign-in link from
  the console. **Refused at start-up unless `APP_ENV` is `local` or `test`**, as the `folder` object
  store is: a deployed service must not print mail to its log and send nothing.

- **`smtp`** (amended 2026-12-18): a direct driver (section 4). The built-in sender delivers over
  SMTP, configured under `mail.smtp.*` (`host` and `from` required, `port` default 587, `username`,
  `password` a secret, `tls` one of `starttls` (default), `tls`, or `none`, which is refused outside
  `APP_ENV` `local` and `test`). Header values (`From`, `To`, `Subject`, `Reply-To`) refuse CR and LF;
  recipients and the password are never logged or put on a span. Allowed in every environment.
- **`custom`** (amended 2026-12-18): a direct driver whose sender the application gives in code when
  the module is built. A sender is one operation: send this mail, given the item of section 5 as the
  platform would have received it, and answer nothing or an error. `custom` without a sender, and a
  sender with any other driver, are start-up problems. Allowed in every environment. The shape is
  each language's own (Go `mail.Transport` given with `mail.WithTransport`, Java `MailSender`, Rust
  `trait MailSender`, TypeScript `MailSender`).

Until 2026-12-18 `smtp` wrote a `MAIL` row that an in-process outbox worker sent. The worker is
removed ([standalone](standalone.md) section 2) and nothing in a service reads the outbox.

Default: `log` when `APP_ENV` is `local` or `test`, otherwise `platform`. There is no in-memory
recording driver in this contract (owner ruling 2): a use-case test asserts on the plan it got back.

## 7. The controls (platform)

Applied by the platform to each **delivery** (one message to one recipient; a message to three
recipients is three deliveries and counts three times), in this order. The first that stops a
delivery decides its outcome.

1. **Paused** (7.5): held, not dropped.
2. **Idempotency key:** decided at ingest (`DUPLICATE`). The first message to name a key within its
   application and client is created; the platform keeps keys 7 days, as for dispatch jobs. Set
   explicitly only.
3. **Repeat protection:** a delivery whose fingerprint was sent within the type's repeat window is
   dropped with outcome `REPEAT`. The fingerprint is SHA-256 over the application, the client, the
   type, the recipient address in lower case, the subject and both bodies. This is the guard against
   a loop that sends one mail again and again: the second and every later copy is recorded and not
   sent. It needs nothing from the application.
4. **Suppression list:** an address that hard-bounced or complained is dropped with outcome
   `SUPPRESSED`. Scope: the client (a bounce at one application protects the others sending for that
   client). Operators can remove an entry.
   *Essential types* (ruling 11) skip items 5 and 6 below and nothing else.
5. **Per-recipient cap:** at most N deliveries to one address per hour and per day across the
   application and client (defaults 20 and 100), outcome `RECIPIENT_LIMITED`. This is the guard
   against a loop whose mails differ each time (a counter in the subject).
6. **Limits:** per hour, day and calendar month (UTC), each optional, at four levels: the client;
   the application and client; the application, client and subdomain; the message type. A delivery
   over any of them has outcome `LIMITED` and is dropped. A limit may instead say `HOLD`: the delivery
   waits until the window allows it, or expires (ruling 5). Counted where every instance shares it ([metering](#12-what-the-platform-must-provide)).
7. **Surge pause:** when a type's deliveries for one client in five minutes exceed a threshold
   (absolute, and a multiple of its trailing rate), the platform pauses that type for that client,
   raises an operator warning and emits `platform:mail:type:paused`. Held deliveries go out when an
   operator resumes it, or expire.
8. **Sandbox:** in an environment marked non-production, a delivery to an address outside the
   allow-list is redirected to the environment's catch-all address, or dropped when there is none,
   with outcome `SANDBOXED`.

Then the provider send, with failover across the providers configured for the sender.

**7.5 Pausing.** An operator can pause an application, an application and client, or a type; the
surge rule pauses a type for a client. Paused deliveries are held to their `expiresAt` (default 24
hours after ingest), then `EXPIRED`.

## 8. The record (platform)

One row per message and one per delivery with its outcomes over time, in tables partitioned on their
timestamp and registered for retention. Bodies are kept for a short time (a platform setting,
default 7 days, `0` keeps none) and then removed; the rest of the record is kept as the platform's
audit data is. Operators search by application, client, type, reference, recipient and outcome.

## 9. Outcomes come back as events

The platform emits one event per delivery outcome, which the application receives like any other
event, on a **named dispatch endpoint** of its own ([flowcatalyst](flowcatalyst.md) section 4;
never chained inside another handler):

`platform:mail:delivery:sent`, `:delivered`, `:bounced` (with `permanent`), `:complained`,
`:dropped` (with the reason: `REPEAT`, `SUPPRESSED`, `RECIPIENT_LIMITED`, `LIMITED`, `SANDBOXED`,
`EXPIRED`), and `platform:mail:type:paused` / `:resumed`.

Each carries the message id, the type, the reference, the client and the recipient's **address in
clear** (ruling 9), so an application can act on a bounce directly; the address is then held in the
platform's event store for its retention. The framework's
FlowCatalyst module declares the typed event values and a helper that subscribes an endpoint to
them; a delivery is handled at least once, so the handler uses `once` as every receiver does.

**Where push fits.** The push hub ([push](push.md)) does not carry mail: it holds live streams to
screens and devices that are listening, and keeps nothing for a recipient who is away. It is used
here in two ways. Its ingest path is the model for this one (an outbox row type, a batch endpoint
with positional results and whole-batch `429`, per-application settings with a pause, a console).
And an application that wants a screen to show "delivered" as it happens publishes its own push when
it handles the outcome event; nothing in this contract does that for it.

## 10. Metrics, logs, admin

- `fw_mail_messages_total{type}`: rows written (the `log` driver counts too).
- The framework logs the message id, type, client and recipient **count** at INFO; never an address,
  subject or body, except the `log` driver (section 6).
- The trace context of the request that caused the mail is carried on the item when the tracing
  contract is built.
- **Admin section `mail`** (a later slice): for the application and the caller's client, the usage
  against each limit and the recent messages with their outcomes, read from the platform with the
  application's service account after the user's admin permission is enforced
  (`{app}:admin:mail:view`). Limits, senders, pauses and the suppression list are changed on the
  platform's console, by operators.

## 11. Not in scope

- **Attachments** (ruling 6, amended 2026-12-03 after the object-store build). A mail links to a
  document the application serves. The link in the mail is **never the signed object-store URL
  itself**: an S3 presigned URL stops working when the credentials of the role that signed it expire,
  typically after 1 to 12 hours and whatever expiry was asked for ([object stores](object-stores.md)
  section 12.1), and a mail is opened the next day or the next week. The link is to a route of the
  application, which decides whether the reader may have the document and answers with a redirect
  to a signed read URL made at that moment with a short expiry (`objectstore.ReadURL`). Two shapes:
  - *the reader signs in*: the route is an ordinary route of the application behind its session and
    permission check, and the link names the document by the application's own id;
  - *the link alone is enough* (an invoice sent to a customer with no account): the link carries a
    token the application made, random, stored hashed with the document, the client and an expiry of
    its own, and the route refuses an unknown or expired token with one answer. The token is a
    credential: it is not logged, not put on a span and not in an event.
  The second shape is the [document links](document-links.md) contract (approved 2026-12-04):
  `doclinks` makes the link in the use case that sends the mail and serves the one route; an
  application never builds a token table or a token route of its own.
  The rendered mail therefore never contains a `SignedURL`, which also keeps one out of the outbox
  row and the platform's record of the mail. Signed URLs (plan item N7) are built.
- **Templates held by the platform**, campaigns, bulk and marketing mail, tracking pixels.
- **A synchronous send**, a scheduled send (use a timer job, write-path contract section 7a, whose
  handler sends), custom headers.
- **Internationalised addresses** (SMTPUTF8) and inbound mail.
- **SMS, WhatsApp and device notifications.** They are meant to share this pipeline (one more
  `channel`, the same controls and record) and the drafts for device notifications and chat on the
  platform side should be read against this contract before either is built.

## 12. What the platform must provide

New platform work, in the platform repository, following the `PUSH` row's path (its commit
`2b3db8d7` is the checklist: the outbox item type and its API path, the dispatcher and the `429`
requeue, the batch endpoint, permissions and role seeds, the SDK builder and writers, the other
SDKs' drainers upgraded first because an old drainer posts an unknown type to the bare URL):

1. The `MAIL` outbox item type and `POST /api/mail/batch` (permission
   `platform:messaging:batch:mail-write`, granted to `platform:application-service`).
2. Message types as a synced definition category.
3. Providers behind one interface (SES, SendGrid, Postmark; SMTP as the fallback), credentials as
   platform secrets, failover. **Sender identities at two levels from the first version** (ruling
   7): a client's own verified domain per application (domain verification, the DNS records to
   publish, a sender page per client), and the platform's domain with a local part per application
   as the fallback for a client that has set none up.
3a. **Essential types** (ruling 11): a mark on a message type that only a platform operator sets,
   never the application's sync, audited.
4. The controls of section 7, with **shared counters**: this is the first consumer of the metering
   capability (plan item N4), which mail must not build privately.
5. The record of section 8, provider callback endpoints, the suppression list.
6. The outcome events of section 9.
7. Console pages: applications and types with their limits and pause, senders, suppression list,
   message search.
8. The read endpoints the admin section of section 10 needs.

## 13. Owner rulings (2026-12-03)

1. **Mail is always delegated to the platform.** No provider driver in the framework. This amends
   [`framework-plumbing.md`](../framework-plumbing.md) section 6, which planned SES, SMTP and
   SendGrid drivers in the process behind a `metered` wrapper.
2. **The local driver is a log**, for development and tests; nothing more for now.
3. **Rendering is the application's.** The platform holds no templates.
4. **The platform takes only what is genuinely shared or needs central control** (section 1).
5. **A limit that is reached drops the delivery** (`LIMITED`) by default; `HOLD` is an option per
   limit (section 7, item 6).
6. **No attachments in the first version: links only**, to presigned object-store URLs, which are
   built first (section 11). *Amended 2026-12-03 (owner):* the link in the mail goes to a route of
   the application that redirects to a fresh signed URL, because a presigned URL does not outlive the
   credentials that signed it (section 11).
7. **Sender identities: both from the start.** A client's own verified domain, and the platform's
   domain as the fallback for a client without one (sections 3 and 12).
8. **The repeat window is declared in code and operators may override it** in either direction,
   including turning it off (section 2).
9. **Outcome events carry the recipient's address in clear** (section 9).
10. **Order: Go first, then Java.** Go writes the vector files and Java compares against them, as
    for push and resilience.
11. **Essential mail: yes, and only an operator marks it.** A message type marked essential on the
    platform skips the per-recipient cap and the limits. The idempotency key, repeat protection, the
    suppression list, pausing (the surge pause included) and the sandbox still apply. An application
    cannot mark its own type essential in code.
12. **The framework provides the document-link route** (owner, 2026-12-03) for a link that must
    work without a sign-in (section 11): the token table, the one route, the redirect to
    `objectstore.ReadURL`. Every application that mails a document needs the same thing and the
    mistakes are security mistakes (a guessable token, a token that never expires, a different
    answer for "unknown" and "expired"). It is specified and built with mail, not before. Until
    then an application links only to routes behind its sign-in. *Specified 2026-12-04 as a
    contract of its own, [document links](document-links.md), approved by the owner the same day
    as recommended (its section 17); built in Go in `go/doclinks` and in Java in
    `framework-document-links` (2026-12-04), and in TypeScript in `@seroni/doclinks`.*

## 14. Open questions

None. The seven questions of the proposal were answered on 2026-12-03 (rulings 5 to 11), and the one
the object-store build raised the same day is ruling 12.

## 15. What the Go build settled (2026-12-04)

The framework half, Go first (ruling 10); Java is section 16. Everything here is the framework's side;
the paths and payloads the platform must match are marked **platform**. The coordinator's rulings of
2026-12-04 settled the mechanism: no write path of mail's own in the runner; the row is a
`usecase.ItemStep` and the report a `usecase.AfterCommit` step (write-path contract section 7,
amendments 2026-12-04).

**API.**

```
var InvoiceIssued = mail.NewType("orders:billing:invoice:issued", "Invoice issued", "...",
        mail.RepeatWindow(time.Hour))                     // package-level; default window 10m
md := mail.Declare(app, InvoiceIssued, ...)               // module "mail", the setting mail.driver
mails, err := md.Build(ctx, b, outbox, db)                // outbox: usecase.Declare; db: default instance
m, err := mail.New(InvoiceIssued, mail.To(mail.Named(addr, name)), mail.Subject(s),
        mail.Text(text), mail.HTML(html), mail.Reference("invoice:"+id))
step, err := mails.Mail(cx, m)                            // in Execute
return usecase.NewPlan(issued, usecase.Update(invoice, repo), step), nil
mails.Send(ctx, tx, cx, m) / mails.SendAlone(ctx, cx, m)  // outside a use case
flowcatalyst.Build(ctx, b, d, flowcatalyst.WithMail(md))  // validation and sync of the types
flowcatalyst.OnMailOutcomes(fc, flowcatalyst.MailOutcomesEndpoint, handler)
```

Options of `New`: `To`, `Cc`, `Bcc` (of `mail.Addr(address)` / `mail.Named(address, name)`),
`Sender(code)`, `ReplyTo(address)`, `Subject`, `Text`, `HTML`, `Reference`, `IdempotencyKey`,
`ExpiresAt`. Test kit: `mail/mailtest.Written(ctx, db)` reads the committed `MAIL` rows with their
items decoded (not a recording driver: ruling 2 stands; run the test with `mail.driver=platform`),
`mail.Item(cx, id, m)` is the item for a message, and `fakeplatform.MailOutcomeJob(jobID, client,
outcome)` is the job the platform delivers for an outcome.

**Declaration (section 2).** A type is a value made once (`mail.NewType`) and given to `mail.Declare`;
`mail.New` refuses a type that was not declared (`TYPE_NOT_DECLARED`). `Build` reports at once: a code
that is not four segments `[a-z][a-z0-9-]*` (the event type grammar, `event.ParseType`), a first
segment other than the application's code (the application's name, or `mail.Application(code)`), two
types with one code, a blank name, a repeat window outside 0 to 24 hours. `flowcatalyst.Build` with
`WithMail` also refuses a code that does not start with `flowcatalyst.application`.

**The message (section 3).** Refusals are an `*mail.InvalidMessageError` with a reason:
`TYPE_NOT_DECLARED`, `NO_RECIPIENT`, `TOO_MANY_RECIPIENTS`, `INVALID_ADDRESS`, `INVALID_NAME`,
`HEADER_INJECTION`, `INVALID_SENDER`, `INVALID_SUBJECT`, `NO_BODY`, `BODY_TOO_LARGE`, `INVALID_BODY`,
`SIGNED_URL`, `INVALID_REFERENCE`, `INVALID_IDEMPOTENCY_KEY`, `INVALID_EXPIRES_AT`. The message names
the field, never its value. Decided by the build, where the text was open:
- "Characters" are Unicode code points (the subject's 255, a display name's 100, the reference's
  255); the bodies' 256 KiB and the idempotency key's 100 are bytes of UTF-8. Every text must be
  valid UTF-8.
- A line break in the subject, a display name, an address (also the reply-to) or the reference is
  `HEADER_INJECTION`, checked before the field's other rules; any other control character in the
  subject or a display name is that field's own refusal. Bodies may hold control characters.
- An option given an empty value (`Sender("")`, `ReplyTo("")`, `Reference("")`) is refused rather
  than read as "not set".
- **A body that carries an S3 presigned URL is refused (`SIGNED_URL`)**: the query parameters
  `X-Amz-Signature=`, `X-Amz-Credential=` or `AWSAccessKeyId=`, in any case. It enforces section 11
  (a mail links to a route of the application, never to the signed URL). The application's own
  signed routes (`memory`, `folder`) are not detected: their parameters are too generic.
- The zero `expiresAt` is refused; an instant in the past is not checked (the platform expires it).

**Sending (section 4).** `Mails.Mail(cx, m)` returns one plan step (`usecase.Steps` of two): with the
platform driver the `MAIL` row, a `usecase.ItemStep` of the type `usecase.OutboxMail`, written in plan
order in the run's transaction (a failure is `INTERNAL` / `OUTBOX`), then a `usecase.AfterCommit` that
counts and logs it; with the `log` driver the `AfterCommit` alone, so nothing is written. The message
id (a TSID) is made by `Mail`, so a retried attempt, which runs `Execute` again, writes a row of its
own with a new id; the id is not returned, and an application correlates outcomes by `reference`.
The zero `Context` and the zero `Message` are errors of `Mail` (`fw.ErrZeroContext`,
`mail.ErrZeroMessage`). A `NoChange` plan has no steps, so it cannot carry a mail. A mail is counted
(`fw_mail_messages_total{type}`) and logged (id, type, client, recipient count, at INFO) once, after
the run's transaction commits: never for an attempt a conflict discarded, never for a run that failed.
In a joined run (`RunJoined`) that is after the caller's commit, and never when the caller rolls back
(write-path contract section 4a, item 7, amended 2026-12-20). The line is logged with the run's context, so it carries
`trace_id` and `span_id`. `Mails.Send` writes the row with `OutboxWriter.WriteItem` in the caller's
transaction and reports when it is written, since it cannot see the commit; `SendAlone` reports after
its own commit.

**The row (section 5).** `outbox_messages`: id the message id, `type` `MAIL`, `message_group` null,
`client_id` the Context's client, the item as the payload, the trace context in `headers` as for
every row. The item is escaped as Jackson writes it (upper-case hex for a control character). Unlike a
`PUSH` row it does not `pg_notify` the processor. Vector: `conformance/mail/messages.json` (Go
`go/mail/vectors_test.go`; Java compares in `framework-mail` `MailVectorTest`).

**The driver (section 6).** `mail.driver` has no default value of its own: unset, it is `log` when
`APP_ENV` is `local` or `test`, otherwise `platform`. `log` elsewhere is a start-up problem, and so is
`platform` without the outbox declaration or the database. The `log` driver's line, after the commit,
is `mail not sent (mail.driver=log)` with `mail_id`, `mail_type`, `client`, `to`, `cc`, `bcc` (the
addresses), `subject`, `text` and `html_bytes`.

**The mail-type sync (platform).** Category `MAIL_TYPES`, after `EVENT_TYPES`, with `WithMail`:
`POST /api/applications/{app}/mail-types/sync`, body
`{"mailTypes":[{"code","name","description","repeatWindowSeconds"}]}` (description left out when
empty; the window in whole seconds, `0` for off), never with `removeUnlisted`; the answer is the SDK's
sync result (`created`, `updated`, `deleted`, `syncedCodes`). Until the platform has the route, a sync
of an application that declares mail types fails this category (exit 1) and syncs the others.

**Outcome events (section 9, platform).** `flowcatalyst.OnMailOutcomes(fc, endpoint, h)` registers
`h` on the named dispatch endpoint for `platform:mail:*` and declares the subscription to the seven
event types (`MailOutcomeEvents()`), code `mail-outcomes` for the endpoint of that name and
`mail-outcomes-{endpoint}` otherwise (a dot becomes a dash), target `{receivers.path}/dispatch/{endpoint}`;
enabled, it needs `flowcatalyst.subscription-target-base-url`. The data is decoded into a sealed
`MailOutcome`: `MailSent`, `MailDelivered`, `MailBounced` (`permanent`), `MailComplained`,
`MailDropped` (`reason`), each with `messageId`, `type`, `reference`, `clientCode`, `recipient`;
`MailTypePaused` and `MailTypeResumed` with `type` and `clientCode`. **These member names are the
framework's; the platform's events must carry them.** The platform must deliver an application the
outcomes of its own mails only, for the mail's client. Data that does not decode is rejected; an
outcome event type the framework does not know is acknowledged and logged at WARN (not rejected, so a
new platform event does not fill the dead-letter queue).

**Not built.** The admin section `mail` (a later slice, section 10), a span of its own for a send (the
database statement's span covers the write). The document-link route of ruling 12 is no longer waiting:
its contract, [document links](document-links.md), was approved 2026-12-04 and is built in Go in
`go/doclinks` and in Java in `framework-document-links` (left out of the Java mail port, section 16,
and built after it the same day), and in TypeScript in `@seroni/doclinks`; a mail that gives a document without a sign-in carries a document
link, made in the same use case.

## 16. What the Java build settled (2026-12-04)

The port of section 15 (ruling 10: Go wrote the vector files, Java compares): the module
`framework-mail` (package `io.flowcatalyst.framework.mail`), and in `framework-flowcatalyst` the sync
(`PlatformMail`) and the outcome events (`MailOutcome`, `MailOutcomes`). The rules, the item, the
reasons, the driver and its default, the metric and the log lines are Go's; every case of
`conformance/mail/messages.json` passes (`MailVectorTest`).

**API.**

```
static final MailType INVOICE_ISSUED = MailType.of("orders:billing:invoice:issued", "Invoice issued", "...")
        .withRepeatWindow(Duration.ofHours(1));              // a constant; default window 10m
MailModule.builder().type(INVOICE_ISSUED).sync(PlatformMail.sync()).build()  // module "mail", mail.driver
Mail m = Mail.builder(INVOICE_ISSUED).to(Address.named(addr, name)).subject(s).text(t).html(h)
        .reference("invoice:" + id).build();                 // InvalidMessageException with reason()
return plan.andStep(mails.mail(cx, m));                      // in execute
mails.send(tx, cx, m) / mails.sendAlone(cx, m)               // outside a use case
MailOutcomes.module(MailOutcomes.ENDPOINT, (cx, delivery, outcome) -> ...)   // after FlowCatalystModule
```

Test kit: `WrittenMail.read(dataSource)` (main jar of `framework-mail`) reads the committed `MAIL`
rows with their items; `Mail.item(cx, id)` is the item for a message; `ReceiverTesting.Delivery
.ofMailOutcome(jobId, client, outcome)` (test-jar of `framework-flowcatalyst`) is the job the platform
delivers for an outcome.

**Where Java differs from Go, and what it decided where the text left a choice** (for the owner):

1. *The plan step.* Section 4's `plan.andMail(message)` became `plan.andStep(mails.mail(cx, m))`: the
   write path's one generic module step (write-path contract section 7, Java note), as Go's
   `usecase.ItemStep` and `AfterCommit`. No method of mail's own was added to `Plan`.
2. *A type is a value with identity.* `MailType` is a final class, not a record: like Go's pointer, the
   module's builder marks the value declared (`type(t)`), and `Mail.builder(t).build()` refuses one that
   was not (`TYPE_NOT_DECLARED`). `withRepeatWindow` returns a new type, so it is called where the
   constant is made. The first segment is checked against the application's name
   (`App.builder().name(...)`) at boot when it is set, and against `flowcatalyst.application` by the
   catalog when the platform module is enabled.
3. *A refused message throws* `InvalidMessageException` (an `IllegalArgumentException`) with `reason()`,
   where Go returns `*InvalidMessageError`. Thrown in `execute`, it is `INTERNAL` / `EXECUTE`: validate
   an address taken from a request in the operation first.
4. *expiresAt.* Java has no zero instant: `expiresAt(null)` is refused (`INVALID_EXPIRES_AT`), as the
   vector's note says; the vector case of Go's zero time is given as `null`.
5. *"Valid UTF-8"* in Java is a string without an unpaired surrogate; the byte limits are of its UTF-8
   encoding, as in Go.
6. *The database.* The platform driver writes through `OutboxWriter` on the default database instance
   (`OutboxModule` and `DatabaseModule`, a start-up problem without them); `sendAlone` uses a `READ
   COMMITTED` transaction of its own there.
7. *The sync and the outcomes are separate.* `PlatformMail.sync()` (given to the mail module's builder)
   contributes the types to the category `MAIL_TYPES`, after `EVENT_TYPES`; `MailOutcomes.module(endpoint,
   handler)` is a module of its own that needs nothing of `framework-mail`, so a service can receive
   outcomes without sending. `framework-mail` is an optional dependency of `framework-flowcatalyst`.
   The subscription is added to the catalog with the target `{flowcatalyst.receivers.path}/dispatch/{endpoint}`;
   two modules for one endpoint are refused at start-up (Go's "receive mail outcomes once per endpoint").
8. *Outcome data.* `MailOutcome.Dropped` keeps the reason as text, with `knownReason()` for the six of
   section 7, so a reason a later platform adds is not rejected into the dead-letter queue (Go's
   `MailDropReason` is a string type too). An absent `permanent` is `false`; a member of the wrong JSON
   type rejects the delivery.
9. *Document links are not part of this port.* Ruling 12's route was out of scope for the Java mail
   work (the build's brief, 2026-12-04, written before the document-links contract was approved);
   Java's document links were built after it (document-links contract section 20), and added the
   statement step they needed first: `ModuleStep.statement` (write-path section 7), Go's
   `usecase.Statement`.
