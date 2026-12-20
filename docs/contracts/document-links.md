# Contract: document links

Status: **approved 2026-12-04 by the owner, as recommended: all twenty decisions of section 17 as
written.** It specifies the route of [mail](mail.md) ruling 12 (section 13), which section 15 of
that contract left waiting for "a section of its own, approved before it is built, because a token
design is a security decision". Security-sensitive: read section 2 before changing anything here.
Go first: **built in Go 2026-12-04** (package `go/doclinks`, section 19 for what the build
settled), **and in Java 2026-12-04** (module `framework-document-links`, section 20 for what the
Java build settled: a plan carries the row and the revocation as a module's statement step).
Built in TypeScript 2026-12-17 (`@seroni/doclinks`).

A mail sometimes has to give its reader a document without a sign-in: an invoice sent to a customer
who has no account. A signed object-store URL cannot be the link, because an S3 presigned URL stops
working when the credentials that signed it expire, often within hours, and a mail is opened the
next day or the next week ([mail](mail.md) section 11; [object stores](object-stores.md) section
12.1). So the link in the mail points at a route of the application, carries a secret the
application made, and the route answers with a redirect to a signed URL made at that moment.

This contract gives an application that: a **document link**, made in the use case that sends the
mail and committed with it; **one route** that turns a valid link into a short redirect and every
other link into one and the same refusal; **revocation**; and the **retention and purge** of the
links' rows.

**Why a contract of its own, and not section 16 of the mail contract.** The link is a module of its
own: a table, a migration, two settings, a route, a partition declaration, a row in the client
purge, a test kit and conformance vectors, the size of the long-run or data-protection contracts.
It is not tied to mail: the same link serves an SMS when that channel exists (mail section 11), a
code printed on a letter, or a message another system sends. The mail contract is approved and
partly built; a proposal inside it would mix an approved text and an unapproved one under one
status line. Mail ruling 12 and section 15 point here.

**Carried, not for decision** (mail ruling 12 and section 11, owner 2026-12-03): the framework
provides it; a table of tokens, one route, a redirect to `objectstore.ReadURL`; the token is random,
stored hashed with the document, the client and an expiry; the route refuses an unknown or expired
token with one answer; the token is a credential, never logged, never on a span, never in an event.
The platform takes nothing: a link, its table and its route are the application's (owner rule
2026-12-03: the platform takes only what is genuinely shared or needs central control).

## 1. Two shapes, and when to use this one

Mail section 11 names two shapes for a link to a document:

| Shape | Use it when | What it is |
|---|---|---|
| **The reader signs in** | the reader has an account, or the document is for that person only | an ordinary route of the application behind its session and permission check, naming the document by the application's own id. Nothing in this contract |
| **The link alone is enough** | the reader has no account, and anyone the mail reaches may see the document | a document link (this contract) |

A document link is a **bearer credential**: whoever holds the mail holds the document until the link
expires, is used up or is revoked. A forwarded mail forwards the access; a mail sent to three
recipients gives all three the same link. So:

- Use it for documents the recipient may pass on (an invoice, a delivery note, a receipt), not for a
  document that must reach one person only (a medical record, a scan of an identity document): that
  is the sign-in shape.
- One link per mail. To be able to revoke one recipient's access, send each recipient a mail of
  their own with a link of its own.
- A link names one object-store key, and serves whatever value is at that key when it is opened.
  Write each document to a key of its own and never overwrite it with another document.

## 2. Threat model

Assets: the documents a link reaches; the secret in each link.

| Threat | Mitigation |
|---|---|
| A link is guessed | The secret is 256 random bits (section 3); an id alone gives nothing. The route is rate limited (section 5) |
| A copy of the database or its backup | The table holds the SHA-256 of each secret, never the secret: a link cannot be rebuilt from it (section 3) |
| The secret reaches a log line, a span, an event, an audit row or a metric | The secret travels only in the query string, which the framework's access log and request span never carry (HTTP contract section 4, tracing contract section on span attributes); the link value prints redacted and refuses JSON (section 4); the module logs ids only (section 11) |
| A refusal tells a prober which links exist, have expired, are used up or were revoked | One answer for every refusal, identical in status, headers and bytes (section 5.3). The route does the same work whether or not a row was found. Timing differs only once the secret is right, which only its holder can show |
| A link of one client reaches another client's object | The client is the `Context`'s when the link is made; the key must lie under that client's prefix (section 4.2); the route reads the store and the key from the row only, never from the request |
| An open redirect | The `Location` is always a URL the module signed for the row's store and key. Nothing from the request reaches it |
| The signed URL leaks through a cache, a `Referer` or a long life | `Cache-Control: private, no-store`, `Referrer-Policy: no-referrer`, a fresh URL per request valid one minute (section 5.2) |
| A link is used after its document was withdrawn | Revocation (section 7); a use limit when the document warrants it (section 4.3) |
| A client that is suspended or has left still serves documents | With the client-lifecycle registry, a link of a client that is not `ACTIVE` gets the one answer; the purge deletes the client's rows and objects (section 9) |
| A flood of requests | The rate limit is required at build. A request costs one indexed read in one partition, and nothing at all when the link is malformed |

**Exposures stated, not mitigated here:**

- **The mail carries the secret.** The URL is in the rendered bodies, so it is in the `MAIL`
  outbox row until the platform takes it, in the platform's record of the mail for its body
  retention (mail section 8: 7 days by default), and in every mailbox the mail reaches. That is where
  the mail is; expiry and revocation bound it. With `mail.driver=log` the text body, and so the
  link, is printed to the console, which is allowed only when `APP_ENV` is `local` or `test`.
- **Infrastructure in front of the application** (a load balancer, a CDN, a proxy) may write whole
  request lines, query string included, to its own access logs. The operator either leaves query
  strings out of those logs or accepts that they hold live links until they expire.
- **Link scanners.** Mail security products (Safe Links and the like) fetch a link before the
  person does, and follow redirects. A scanner's fetch is a use, and it reaches the document. A use
  limit of 1 is therefore often spent before the person clicks (section 4.3).

Out of scope: a compromised application process, the platform's record of the mail (platform
work), and the security of a mailbox.

## 3. The link and the secret

A document link is a URL:

```
{public-base-url}{path}/{id}?k={secret}
```

- **`id`**: the row's id, `dl_` followed by a TSID as the framework writes it (13 characters):
  time ordered, the primary key and the partition key (section 8). It is **not a secret**: it names
  the row in logs, spans and the audit trail, and a lookup by it reads one partition.
- **`secret`**: **32 bytes** from the system's cryptographic random source (Go `crypto/rand`, Java
  `SecureRandom`), written as base64url without padding: exactly **43 characters**, canonical (the
  unused low bits of the last character are zero). Made once, when the link is made; never stored
  and never derivable from anything stored.
- **Stored:** the SHA-256 of the 32 bytes of the secret (`token_hash`, 32 bytes), never the secret
  and never its text. A secret of 256 random bits needs no salt, no slow hash and no key: a hash
  cannot be turned back into a secret, and nothing is gained by guessing against the table instead
  of the route.
- **Compared** in constant time, after the row is read by its id.
- **In the query string, not the path.** The framework's access log, error log and request span
  carry the method and the path template and never a query string, so they see neither; but a load
  balancer or proxy that can be told to leave query strings out of its logs still logs paths. The id
  stays in the path, where the route's template matches it.
- Parameters the contract does not name are ignored (mail and analytics tools add some to links). A
  `k` given twice is malformed.
- `public-base-url` and `path` are settings (section 12). The URL is absolute and `https` (`http`
  only when `APP_ENV` is `local` or `test`).

The link is the only place the secret exists outside the mail. The application gets it once, from
the value of section 4, when the link is made, and cannot get it again.

## 4. Making a link

### 4.1 Inside the use case that sends the mail

A link is made in `Execute`, beside the mail that carries it, and its row is a **plan step**: the
row and the `MAIL` row commit together or not at all. A mail whose link was never written cannot be
sent, and a link whose mail was never sent cannot exist.

```
Go    link, err := links.New(cx, doclinks.Document{Store: "invoices", Key: key,
              DownloadAs: "invoice-2026-11.pdf"}, "invoice:"+id, doclinks.Expires(30*24*time.Hour))
      html := render(invoice, link.URL())               // the URL goes into the bodies, nowhere else
      m, err := mail.New(InvoiceIssued, mail.To(...), mail.HTML(html), mail.Reference("invoice:"+id), ...)
      step, err := mails.Mail(cx, m)
      return usecase.NewPlan(issued, usecase.Update(invoice, repo), link.Step(), step), nil
Java  DocumentLink link = links.create(context, Document.of("invoices", key).downloadAs("invoice-2026-11.pdf"),
              "invoice:" + id, LinkOptions.expiresIn(Duration.ofDays(30)));
      return link.addTo(Plan.save(invoice, repo, issued)).andStep(mails.mail(context, message));
```

- **`New` writes nothing.** It checks the document and the options, makes the id and the secret,
  and returns the link. The step writes the row in the attempt's transaction, in plan order.
- **A retried attempt** (a version conflict runs `Execute` again) makes a new link with a new id and
  secret and renders the mail again with it; the discarded attempt's row was never committed. Never
  make a link outside `Execute`, keep one between attempts, or reuse one for a second mail.
- **Outside a use case** (a receiver that only notifies, with `Mails.Send` in its own
  transaction): `links.Write(ctx, tx, link)` writes the row in the caller's transaction, beside the
  mail. There is no way to write a link alone in a transaction of its own: a link exists for the
  message that carries it.
- The step is counted and logged after the commit, as a mail is (section 11).

### 4.2 What a link binds

| Bound | Rule |
|---|---|
| **Client** | the `Context`'s client, as the `Context` gives it (one form of the client id, as data protection section 4 asks). A `Context` without a client (the platform client) is refused (`NO_CLIENT`) |
| **Object store** | a store's name; the store must exist (`UNKNOWN_STORE`) and be able to sign read URLs (`CANNOT_SIGN`: a driver without the capability, or `memory` / `folder` without the signed routes) |
| **Key** | a key by object stores section 2 (`INVALID_KEY`), **under the client's prefix** (`KEY_OUTSIDE_CLIENT`): by default `clients/{client}/`, the layout of the client-lifecycle exports and purge prefixes. An application with another layout declares its prefix function (section 12); it must end with `/` (`clients/c1` is also a prefix of `clients/c10/...`). Whether the value exists is not checked here |
| **Download name** | optional, by object stores section 12 rule 4; the redirect then answers `Content-Disposition: attachment; filename="<name>"`. Without one the browser decides (a PDF is usually shown). It must not hold a person's name: it is stored in plain text |
| **Reference** | required: what the link is about, as the mail's reference (mail section 3: 1 to 255 code points, no control character), normally the same text, `invoice:inv_0ABCDEFGH01`. Revocation finds links by it. Ids, not a person's data |
| **Expiry** | section 4.3 |
| **Use limit** | section 4.3 |
| **Who and why** | the `Context`'s principal and correlation id, stored with the row, so the row joins the use case's audit row and the mail |

**The content type is not bound.** The redirect serves the value's content type as stored when the
application wrote it; `objectstore.ReadURL` has no way to override it, and checking it at every
redirect would cost a call to the store.

A refusal is a typed error naming the field, never its value: Go `*doclinks.InvalidLinkError` with
`Reason`, Java `InvalidDocumentLinkException` (an `IllegalArgumentException`) with `reason()`. The
reasons: `NO_CLIENT`, `UNKNOWN_STORE`, `CANNOT_SIGN`, `INVALID_KEY`, `KEY_OUTSIDE_CLIENT`,
`INVALID_DOWNLOAD_NAME`, `INVALID_REFERENCE`, `INVALID_EXPIRY`, `INVALID_MAX_USES`, and, for a
revocation by an id that is not one (section 7), `INVALID_ID` (added by the Go build, section 19).
The zero `Context` is `fw.ErrZeroContext`.

### 4.3 Expiry and use limit

- **Expiry:** from 1 hour to **90 days**, default **30 days**, from the injected clock when the link
  is made. The link stops at that instant whatever its uses. The route compares with the injected
  clock of the replica that answers.
- **Use limit:** optional, 1 to 1,000; without one a link is used as often as its holders like until
  it expires. **A use is a redirect answered** (section 5.1), never a refusal, a failure or a
  rate-limited request. The count is exact across replicas (one conditional statement).
- **Link scanners spend uses.** A limit below about 5 will often be spent by the recipient's mail
  security before the person clicks. Use a limit for a document that should not travel far, and
  give it room.

## 5. The route

`GET {path}/{id}`, mounted by the application from the module (`links.Routes()`), like
`objectroutes`. **No sign-in**: no session, no bearer token, no `Context`; a cookie or
`Authorization` header sent with the request is not read. The id and the secret are the only
credential. The route is not a typed operation and is not in the OpenAPI document.

### 5.1 What it does, in order

1. **The method.** `GET` only. Any other method, `HEAD` included, is `405` with `Allow: GET`, and
   nothing is read: a `HEAD` neither reveals a link's state nor spends a use.
2. **The rate limit**, the route middleware given at build (section 12), before anything is read.
   Limited: `429`, as the rate-limit middleware answers.
3. **Parse.** The id must be `dl_` and a TSID; `k` must be 43 canonical base64url characters. A
   malformed link is refused here, without reading the table.
4. **Read the row** by its id (one partition). Compute the SHA-256 of the secret and compare it in
   constant time with the row's hash, or with a fixed value when there is no row, so that "no row"
   and "wrong secret" cost the same.
5. **Decide.** Refused when: no row; the hash differs; the link is revoked; its expiry is not after
   now; its uses have reached its limit; and, when the module is built with the client gate, its
   client is not `ACTIVE` in the client-lifecycle registry.
6. **Look up the key** in the store (as the long-run result route does), so that a value that is
   gone is refused here and not by the store's own error page.
7. **Sign** `objectstore.ReadURL(ctx, store, key, ReadURLOptions{Expires: RedirectExpiry,
   DownloadAs: name})`: a URL made for this request, valid **one minute**, never cached or reused.
8. **Count the use** with one conditional statement that checks again everything of step 5 (hash,
   not revoked, not expired, under the limit) and adds one, recording the first and the last use.
   No row changed (another request spent the last use, or a revocation committed meanwhile):
   refused.
9. **Answer** `303 See Other` with the signed URL in `Location`.

A failure of the database or of the store at any step is `503` `UNAVAILABLE` with `Retry-After`,
and **no use is spent**: the use is counted only after everything else succeeded.

### 5.2 The headers

| Answer | Headers |
|---|---|
| `303` | `Location` (the signed URL), `Cache-Control: private, no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex, nofollow`, `X-Content-Type-Options: nosniff`; no body |
| the one answer (`404`) | the same four protective headers, `Content-Type: text/html; charset=utf-8`, `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` |
| `405`, `429`, `503` | as the framework answers them, plus `Cache-Control: private, no-store` and `Referrer-Policy: no-referrer` |

`no-store` keeps the redirect, and with it the signed URL, out of every cache. `no-referrer` on the
redirect stops the browser from sending the page the person came from (a webmail page) to the store.
The one-minute expiry needs only to cover the browser following the redirect: S3 checks the expiry
when a request starts, so a long download continues past it.

### 5.3 One answer

Every refusal of steps 3 to 8 (malformed, unknown, wrong secret, expired, used up, revoked, client
not served, value missing, a use lost to a race) gets **the same answer**: status `404`, the headers
of section 5.2, and the same page, byte for byte. Nothing in it names a reason, the link, the
client or the document.

- **The page.** The framework's is a short HTML page with no script and no external resource: the
  link is not valid or has expired, and the sender can send a new one. An application gives its own
  as a function of the request's language only (the `Accept-Language` header), so that it is
  translated and still cannot vary by reason: the function never sees the link.
- **No other difference.** No header, cookie, length or redirect differs between refusals. The
  test kit checks this (section 13).
- **Timing.** A malformed link is answered without reading the table, which tells a prober only
  that the text is malformed, which it already knew. Every well-formed link reads one row and
  compares one hash. Steps 6 to 8 run only for a link whose secret is right.
- **The reason is kept on the server**: in the metrics and the span (section 11), never in the
  answer.

## 6. The table

`fw_document_links`, created by the module's migration set on the default database instance.

| Column | Type | Meaning |
|---|---|---|
| `id` | `text COLLATE "C"`, primary key, **the partition key** | `dl_<TSID>` |
| `client_id` | `varchar(100)`, not null | the client the link belongs to |
| `token_hash` | `bytea`, not null, checked 32 bytes | SHA-256 of the secret |
| `store` | `varchar(63)`, not null | the object store's name |
| `object_key` | `varchar(512)`, not null | the key |
| `download_name` | `varchar(255)`, null | |
| `reference` | `varchar(255)`, not null | at most 255 code points |
| `created_at` | `timestamptz`, not null | from the injected clock |
| `expires_at` | `timestamptz`, not null | |
| `max_uses` | `integer`, null | null: no limit |
| `uses` | `integer`, not null, default 0 | redirects answered |
| `first_used_at`, `last_used_at` | `timestamptz`, null | |
| `revoked_at` | `timestamptz`, null | |
| `revoked_correlation_id` | `text`, null | the use case that revoked it |
| `principal_id` | `text`, null | who made it |
| `correlation_id` | `text`, not null | the use case that made it |

Index: `(client_id, reference)`, for revocation by reference and for the purge's deletes by client.
Nothing about a reader is stored: no address, no user agent, no time beyond the first and the last
use.

## 7. Revocation

A link is revoked by its id or by its reference, for the `Context`'s client only:

```
Go    step, err := links.Revoke(cx, doclinks.ByReference("invoice:"+id))   // or doclinks.ByID(linkID)
      return usecase.NewPlan(cancelled, usecase.Update(invoice, repo), step), nil
Java  links.revoke(context, Revocation.byReference("invoice:" + id)).addTo(plan)
```

- It is a **plan step** of the use case that withdraws the document (an invoice cancelled, a
  document replaced), so it commits with that change and is covered by its audit row. It sets
  `revoked_at` and `revoked_correlation_id` on the client's links with that id or reference that are
  not revoked yet; links of another client are never touched, whatever the reference.
- It affects the links that exist when the step runs. A link made later under the same reference,
  even in the same plan after the revocation step, is not revoked: "revoke the old link, send a new
  one" is one plan with the revocation before the new link's step.
- Revoking nothing (no such link, or all already revoked) is not an error.
- A revoked link gets the one answer at once, on every replica: the route reads the row, it does not
  cache it.
- The write path had no step for an update that is not an aggregate's. Decision 12 adds one for a
  module's own statement, written in plan order (write-path section 7, amendment 2026-12-04: Go
  `usecase.Statement`, Java `ModuleStep.statement`), as the mail build added `usecase.ItemStep`.

## 8. Retention

The table only grows, with the mail the application sends, so it is **partitioned** (partitions
contract; the capability rule for append-only tables). Section 8a of that contract does not apply:
no unique key without time is needed for correctness (the id is the partition key, made when the
row is written, and the secret's randomness, not a key, keeps hashes apart), and the table is not a
queue.

- `doclinks.Table()` (Java `DocumentLinksModule.table()`) is the declaration: `ByID("dl")`, by
  **week**, four weeks ahead, **`DropAfter(105 days)`**: the longest expiry, 90 days, and 15 days in
  which support can still see that a link expired or was used. A partition is dropped only when its
  whole range is past the retention, so no row is dropped before it expires.
- The retention is the module's, not the application's: shorter would drop live links.
- The application registers it, `partitions.WithTable(doclinks.Table())`, and **the module refuses
  to build unless the partition manager has the table**, as long runs do.
- Expired and used-up rows are not deleted one by one: no `DELETE` sweep, no timer. The route
  refuses them; the partition manager drops them by week.

## 9. Clients that leave

- **The gate.** Built with the client-lifecycle registry (section 12), the route refuses with the
  one answer a link whose client is not `ACTIVE` (`ONBOARDING`, `SUSPENDED`, `OFFBOARDING`,
  `PURGING`, `PURGED`, no row). A link of a suspended client works again when the client returns,
  if it has not expired. The client never learns from the answer that it is held: the reason is the
  platform's (client-lifecycle section 8).
- **The purge.** The client's rows are deleted by the client-lifecycle purge among the framework's
  own rows ([client lifecycle](tenant-lifecycle.md) section 9.4, step 6): `fw_document_links` joins
  `clientlifecycle.FrameworkTables()`, deleted in batches of 1,000 by id (the table is partitioned,
  so a `ctid` is not unique across partitions; as `fw_long_runs`). The documents themselves lie
  under the client's prefix (section 4.2), which the application registers for purging (step 7).
- Nothing of a link is exported at offboarding: it is a credential, not the client's data.
- An application without the client-lifecycle module has no gate; its links work until they expire
  or are revoked, and the rows go with their partitions.

## 10. Auditing

- **Making and revoking** a link are steps of use cases, so they are in those use cases' audit
  rows. The row keeps the correlation id and the principal of both.
- **A use is not a use case** and writes no audit row: it is a public request with no principal.
  The row's `uses`, `first_used_at` and `last_used_at`, the log line and the metric are its record.
- **The secret is never in any of these.** Not in an audit row, an event, a log line, a span, a
  metric label, an error text or a push. The application must not put the link's URL in an event,
  an audit row, a view or a response either: it goes into the message that carries it and nowhere
  else. The id may go anywhere.

## 11. Tracing, logs and metrics

- **No span of the module's own.** The route runs in the framework's request span, whose name is
  the route's template; the module adds `fw.document_link.id` (once the id has parsed) and
  `fw.document_link.outcome` (`redirected`, `refused`, `failed`), and on a refusal
  `fw.document_link.reason`. Statements are traced by the database layer, the store call by the
  store's. Never the secret, the URL, the signed URL, the key, the reference or the download name.
- **Logs**, with the context: `INFO` `document link created` after the commit, with `link_id`,
  `client`, `store` and `expires_at`; `INFO` `document link used`, with `link_id`, `client` and
  `uses`; `DEBUG` `document link refused`, with `reason` and `link_id` when the id parsed; `WARN` on a
  failure, with the error, which holds no secret, key or reference.
- **Metrics**, none with a client or a link as a label: `fw_document_links_created_total`,
  `fw_document_links_revoked_total` (rows revoked), and
  `fw_document_links_requests_total{outcome,reason}`, where `reason` is empty unless the outcome is
  `refused`, and then `malformed`, `unknown`, `expired`, `used_up`, `revoked`, `not_served`, `missing`
  or `raced` (a wrong secret counts as `unknown`). Rate-limited requests are the limiter's own metric.

## 12. Configuration and code

Settings, component `document-links`:

| Key | Type | Default | Meaning |
|---|---|---|---|
| `document-links.public-base-url` | string | `auth.public-base-url` when the auth module is declared | where readers reach the application: an absolute `https` URL (`http` only when `APP_ENV` is `local` or `test`), without query or fragment |
| `document-links.path` | string | `/document-links` | the route's base path: literal segments, starting with `/`, not ending with one |

In code, not configuration: the rate limit, the client prefix, the client gate and the refusal
page. The redirect's expiry is fixed (one minute, `doclinks.RedirectExpiry`), as the long-run result
link's is.

**Start-up problems**, reported together: no public base URL; a base URL that is not `https`
outside `local` and `test`; no rate limit; the table not registered with the partition manager; no
object stores given; a client prefix function whose answer for a test client does not end with `/`.
The limiter should be the Redis one when there is more than one replica.

## 13. What a test kit gives

`doclinks/doclinkstest` (Java: `DocumentLinksTesting`, in the module's main jar as every Java test
kit is; section 20):

- `Records(ctx, db)`: the committed rows, as values without any secret (none is stored), to assert
  that a use case wrote its link with the right store, key, reference, expiry and limit, or revoked
  it.
- `Find(text)`: the document-link URLs in a rendered body, to take the link out of a `MAIL` row that
  `mailtest.Written` read.
- `Visit(ctx, routes, url)`: sends the `GET` through the module's routes in process (rate limit
  included) and answers the status, the headers and `Location`. For a `memory` store, `Location` is
  a URL of the signed routes, which a test may then fetch from `objectroutes`.
- `Refused(visit)`: true when the answer is the one answer, byte for byte and header for header, so
  that a test can show that an expired, a revoked, a used-up and an unknown link cannot be told
  apart.
- Expiry is tested by moving the injected clock (`fwtest.Clock`), never by waiting.
- **No back door.** The kit cannot make a link for a chosen row or a chosen secret; a test makes
  links through the use case, as the application does.

The URL format, the hash and the parser's refusals are fixed by vectors in
`conformance/document-links/links.json` (secrets and their hashes, URLs built from a base, a path,
an id and a secret, and texts the parser refuses), written by Go and compared by Java.

## 14. Go

Package `go/doclinks`, beside `go/mail`; it imports `objectstore`, `partitions`, `usecase`,
`database` and `httpfw`, and not `mail` or `clientlifecycle`. A sketch in the shape of `go/longrun`,
for the build to settle:

```go
package doclinks

const (
    TableName      = "fw_document_links"
    RedirectExpiry = time.Minute
    DefaultExpiry  = 30 * 24 * time.Hour
    MaxExpiry      = 90 * 24 * time.Hour
)

func Migrations() fs.FS
func Table() partitions.Table // ByID("dl"), Week, Ahead 4, DropAfter(105 days)

func Declare(app *fw.App, opts ...DeclareOption) *Declared // module and component "document-links"
func ClientPrefix(prefix func(fw.ClientID) string) DeclareOption // default "clients/{client}/"

func (d *Declared) Build(ctx context.Context, b *fw.Boot, db *database.DB, parts *partitions.Partitions,
    stores *objectstore.Stores, opts Options) (*Links, error)

type Options struct {
    Limit       httpfw.Middleware          // required: the route's rate limit (ratelimit.Middleware)
    Clients     ClientGate                 // optional: the client-lifecycle *Registry
    Unavailable func(lang string) []byte   // optional: the one answer's page
}

// ClientGate is what the route asks; *clientlifecycle.Registry has it, so this package does not
// import that one.
type ClientGate interface {
    OnlyActive(ctx context.Context, clients []fw.ClientID) ([]fw.ClientID, error)
}

func (l *Links) Routes() *httpfw.Routes

type Document struct {
    Store      string
    Key        string
    DownloadAs string // optional
}

func (l *Links) New(cx fw.Context, doc Document, reference string, opts ...LinkOption) (Link, error)
func Expires(d time.Duration) LinkOption
func MaxUses(n int) LinkOption

func (k Link) ID() string
func (k Link) URL() string          // the URL with the secret: into the message, nowhere else
func (k Link) Step() usecase.Step   // writes the row in the plan's transaction
// String, GoString, Format and LogValue give "[document link dl_…]"; MarshalJSON and
// MarshalText fail.

func (l *Links) Write(ctx context.Context, tx *database.Tx, k Link) error // outside a use case (a pgx.Tx until 2026-12-20)

func (l *Links) Revoke(cx fw.Context, which Revocation) (usecase.Step, error)
func ByID(id string) Revocation
func ByReference(reference string) Revocation

type InvalidLinkError struct{ Reason, Field string }
```

Wiring:

```go
parts, err := partitions.Build(ctx, b, pd, dbs, partitions.WithTable(doclinks.Table()), ...)
limit, err := ratelimit.Middleware(limiter, ratelimit.ClientAddress())
links, err := dl.Build(ctx, b, db, parts, stores, doclinks.Options{Limit: limit, Clients: registry})
srv, err := httpfw.NewServer(b, web, []*httpfw.Routes{api, objectroutes.New(stores), links.Routes()})
```

## 15. Java

Module `framework-document-links` (package `io.flowcatalyst.framework.doclinks`), after Go, with the
same migration file byte for byte and the same vectors. This is the sketch written before the build;
section 20 has what was built where it differs (the refusal page is `refusalPage`, the gate is
`clientGate(Function<Lookup, ClientGate>)`, the plan step is a statement step, not `andMail`, and
the test kit is in the main jar):

- `DocumentLinksModule.builder()` with `limit(Middleware)` (required), `clientPrefix(Function<ClientId,
  String>)`, `clientGate()` (the client-lifecycle registry, when Java has it), `unavailablePage(
  Function<Locale, byte[]>)`, `build()`; `DocumentLinksModule.table()`; the settings
  `PUBLIC_BASE_URL` and `PATH`.
- `DocumentLinks` from `app.get(DocumentLinks.class)`: `create(Context, Document, String reference,
  LinkOptions)` answering a `DocumentLink` (`id()`, `url()`, `addTo(plan)`, a `toString()` that
  redacts, refused by Jackson as `ProtectedValue` is); `write(transaction, link)`; `revoke(Context,
  Revocation)` with `Revocation.byId` and `Revocation.byReference`, whose result has `addTo(plan)`;
  `DocumentLinks.REDIRECT_EXPIRY`.
- `Document.of(store, key).downloadAs(name)`; `LinkOptions.expiresIn(Duration).maxUses(int)`.
- Refusals: `InvalidDocumentLinkException`, an `IllegalArgumentException` with `reason()`.
- How the Java plan carries the row and the revocation is settled with Java's mail step, which has
  the same need (`plan.andMail`).
- Test kit: `DocumentLinksTesting.records(database)`, `find(text)`, `visit(testClient, url)`,
  `isRefused(answer)`.

## 16. Not in scope

- An admin section to list and revoke a client's links (a later slice; until then revocation is the
  application's use case).
- A link that requires a sign-in, a one-time code or a second factor: the reader who can sign in
  uses the sign-in shape.
- A page in front of the redirect (a button to press), a preview, or serving the bytes through the
  application.
- Links to anything but one object-store value: a listing, a folder, an archive made on the fly.
- Binding a link to a recipient, a device or an address.
- The platform: nothing. Its record of a mail holds the bodies, and so the links, for its body
  retention (mail section 8); whether a mail with a link should keep its bodies for less is the
  platform's question.

## 17. Decisions for the owner

Each with the alternative considered. Recommended: as written. **Confirmed by the owner
2026-12-04**: all twenty as written, among them no use limit by default (decision 6), `GET`
redirecting at once (decision 10) and revocation by an update plan step (decision 12, which amends
write-path section 7).

1. **A contract of its own**, `document-links.md`, a module `document-links`, Go package
   `doclinks`, Java module `framework-document-links`. *Alternative:* section 16 of the mail
   contract and a part of `go/mail`, which ties it to mail and puts a proposal inside an approved
   contract.
2. **A public id in the path and a 256-bit secret in the query**: `{base}{path}/dl_<TSID>?k=<43
   characters>`. *Alternatives:* one opaque token looked up by its hash (nothing that is not secret
   to log or audit, and a lookup across every partition); the secret in the path (infrastructure
   that leaves query strings out of its logs still logs paths).
3. **The stored form is the SHA-256 of the secret**, compared in constant time; never the secret.
   *Alternative:* HMAC-SHA-256 under a secret setting (a pepper): it protects nothing more against a
   256-bit random secret, and adds a key to keep and rotate, whose loss ends every link.
4. **The table is partitioned on the id, by week, kept 105 days, the retention fixed by the module**,
   with no `DELETE` sweep. *Alternatives:* a plain table pruned by a batched `DELETE` of expired rows
   (against the rule for tables that only grow); the retention the application's choice with a
   floor of 90 days.
5. **Expiry from 1 hour to 90 days, default 30 days.** *Alternatives:* up to a year (an invoice
   opened at the year's end); no default, so every caller must choose.
6. **A use limit is optional (1 to 1,000), none by default; a use is a redirect answered**, with the
   warning about link scanners. *Alternatives:* single use by default (spent by scanners before the
   person clicks); a default cap such as 50.
7. **One answer for every refusal: `404`, a fixed HTML page and fixed headers**, identical for
   malformed, unknown, expired, used up, revoked, client not served and value missing; an
   application may replace the page by a function of the language only. *Alternatives:* `410 Gone`
   for all; the framework's JSON error envelope (unhelpful in a browser); a page per reason (an
   oracle).
8. **`303` to a URL signed at that moment, valid one minute, fixed, after a look-up of the key.**
   *Alternatives:* `302`; the expiry as a setting; no look-up (one store call less, and a missing
   value shows the store's own error page).
9. **A use is counted last, by one conditional statement, and a failure is `503` that spends no
   use.** *Alternative:* count first (simpler; a store outage spends uses).
10. **`GET` only, `HEAD` is `405`, no sign-in, a rate limit required at build** (keyed by the
    caller's address). *Alternatives:* answer `HEAD` as `GET` without counting; a page with a button
    (a `POST`) in front of the redirect, so that scanners spend nothing and fetch nothing, at the
    cost of a click and a form on every link.
11. **A link is made only in `Execute` (a plan step) or in the caller's transaction (`Write`), never
    alone, and its URL is given once.** *Alternative:* a `CreateAlone` in a transaction of its own (a
    link could then exist without the mail that carries it, and the reverse).
12. **Revocation by id or by reference, as an update in a plan step**, which needs a step kind the
    write path does not have yet (an amendment to write-path section 7, as for mail).
    *Alternative:* revocations as rows of a second table, appended with `usecase.Append` and
    `plan.andAppend` as they exist today: no write-path change, but a second table to partition and
    purge, a second lookup per request, and a comparison of instants so that a revocation does not
    reach a link made later under the same reference.
13. **The reference is required.** *Alternative:* optional, with revocation by id only for links
    without one (the application must then keep every link's id).
14. **The key must lie under the client's prefix** (default `clients/{client}/`, declared in code),
    so that a link reaches only its own client's objects and the client's purge prefix deletes them.
    *Alternative:* no check, the application's rule as for object stores (section 17.3 there).
15. **A link needs a client**; the platform client's `Context` is refused. *Alternative:* allow it,
    with no gate and nothing to purge.
16. **The content type is not bound**: the value is served with the type it was stored with.
    *Alternatives:* bind it and check it at each redirect (one more store call), or amend the object
    stores contract with a response content type on read URLs.
17. **With the client-lifecycle registry, a link of a client that is not `ACTIVE` gets the one
    answer; the purge deletes the client's rows** (`clientlifecycle.FrameworkTables()`).
    *Alternative:* links work while the client is suspended or offboarding, until the purge (a
    held client's documents still go out).
18. **No audit row per use, and nothing about the reader is stored**; the row's counters, the log
    line and the metric are the record. *Alternatives:* a use case per use (an audit row per click,
    with no principal); storing the reader's address and user agent (personal data about someone
    with no account, kept for the row's retention).
19. **The refusal's reason is a metric label and a span attribute on the server**, never in the
    answer. *Alternative:* one `refused` outcome only (operators could not tell a probe from links
    that expire before they are read).
20. **The link value prints redacted and refuses JSON**, as `SignedURL` and `protect.Value` do, with
    `URL()` the one way to the text. *Alternative:* a plain string (easier to log by mistake).

## 18. When it is built, other contracts change

*Done with the Java build, 2026-12-04*: write-path section 7 (`ModuleStep.statement`); the Java
client lifecycle's `TransitionRuns.FRAMEWORK_TABLES`; `CLAUDE.md` and the skills.

*Done with the Go build, 2026-12-04*: mail section 11, ruling 12 and section 15; client lifecycle
section 9.4, step 6; write-path section 7 (`usecase.Statement`); `CLAUDE.md` and the skills
(`flowcatalyst-document-link`, and `flowcatalyst-mail` points to it). The site's mail page does not
exist yet (mail is not documented on the site until the platform sends it).

- [Mail](mail.md): section 11's second shape and ruling 12 name this contract; section 15's "Not
  built" loses the route.
- [Client lifecycle](tenant-lifecycle.md) section 9.4, step 6: `fw_document_links` joins the
  framework's tables deleted at the purge.
- [Write path](write-path.md) section 7: the step for a module's own statement, if decision 12
  stands.
- The capability guidance in `CLAUDE.md`, the skills and the site's mail page: a mail links to a
  document either behind the sign-in or through `doclinks`, never by a signed URL and never by a
  token table of the application's own.

## 19. What the Go build settled (2026-12-04)

Built in `go/doclinks`, with `usecase.Statement` (write-path section 7, amendment 2026-12-04) and a
row in `clientlifecycle.FrameworkTables()`. Java followed the same day (section 20). Where the sketch of section 14 left
something open, or the text was silent:

**API.**

```
dl := doclinks.Declare(app, doclinks.ClientPrefix(fn))             // module and component "document-links"
links, err := dl.Build(ctx, b, db, parts, stores, doclinks.Options{Limit, Clients, RefusalPage})
link, err := links.New(cx, doclinks.Document{Store, Key, DownloadAs}, reference, doclinks.Expires(d), doclinks.MaxUses(n))
link.ID(); link.URL(); link.Step(); link.IsZero()
links.Write(ctx, tx /* *database.Tx */, link)
step, err := links.Revoke(cx, doclinks.ByID(id) /* or doclinks.ByReference(ref) */)
links.Routes()
doclinks.Table(); doclinks.Migrations(); doclinks.DefaultClientPrefix; doclinks.DefaultRefusalPage();
doclinks.RefusalHeaders(); doclinks.RedirectExpiry; DefaultExpiry; MinExpiry; MaxExpiry; MaxUsesLimit; Retention
```

- `Options.RefusalPage func(lang string) []byte` is the sketch's `Unavailable`. `lang` is the first
  tag of `Accept-Language`, lower case, when it is `[a-z0-9-]{1,35}`; otherwise `""`. A nil or empty
  answer is the framework's page.
- `Link.Step()` is `usecase.Steps(usecase.Statement(...), usecase.AfterCommit(...))`: the row in
  plan order, then the count and the `document link created` line after the commit. The zero `Link`
  has no step (nil, which the runner refuses); `Write` refuses it with `ErrZeroLink`, and refuses a
  link made by another `*Links`. `Write` counts and logs when the row is written (it cannot see the
  caller's commit), as `mail.Mails.Send` does.
- `Revoke` is a `usecase.Statement` that sets `revoked_at` from the injected clock when the step
  runs, and an after-commit step that adds the rows revoked to `fw_document_links_revoked_total` and
  logs `document links revoked` (INFO, client and count; beyond section 11, which lists no line for
  a revocation). A `ByID` id that is not `dl_` and a canonical TSID is refused with the reason
  **`INVALID_ID`**, added to section 4.2's list; the zero `Revocation` is `ErrZeroRevocation`.
- **`CANNOT_SIGN` is decided at `Build`**: the module signs a throw-away read URL for each store
  once and remembers the stores that answer `objectstore.ErrUnsupported`, so `New` needs no context
  and makes no store call. Another error of that probe (an S3 store whose credentials are not
  reachable at start-up) counts as able to sign; the route then answers `503`.
- **The look-up of step 6** is `objectstore.List` with the key as prefix and a limit of 1, as the
  long-run result route does; for a store that cannot list, `objectstore.Open` and an immediate
  close.
- **A row naming a store the application no longer has** is refused with the reason `missing`, and
  logged at WARN with the link's id and the store's name.
- **The `503`** is the framework's `UNAVAILABLE` envelope with `Retry-After: 1`, logged at WARN by
  the framework with the error's text. The text of an object store's error is withheld (it names the
  key); a database error's text is kept (the statements carry the id and the hash, never the
  secret).
- **Every other method** (`HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`) is registered on the
  path and answered `405` with `Allow: GET`, so `OPTIONS` is `405` too, not the router's `204`.
- **The one answer** sets `Content-Length`. The framework sets headers on every response that differ
  for every request whatever the link: `X-Correlation-Id`, `traceparent`, and the rate limit's
  `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` (the caller's budget). Section
  5.3's "no header differs between refusals" holds for every other header; these tell nothing about
  a link.
- **The base URL** loses a trailing `/` before the path is added; it may carry a path of its own.
  The default `auth.public-base-url` is read with `Boot.ConfigValue` when `document-links.public-base-url`
  is unset or blank, as the object stores do; the build's tests set the setting itself.
- The client prefix function is asked about the client `client-prefix-check` at `Build`; an answer
  that does not end with `/`, or is `/` alone, is a start-up problem.
- **The test kit** (section 13): `doclinkstest.Records(ctx, db)`, `Find(text)`,
  `Visit(ctx, handler, url)` and `VisitWith(ctx, handler, method, url, header)` answering an
  `Answer{Status, Header, Body, Location}`, `Refused(answer)` (the framework's page),
  `RefusedWith(answer, page)` (an application's page) and `Alike(a, b)` (two answers that cannot be
  told apart, the per-request headers above left out). `Visit` takes the compiled handler
  (`httpfw.Compile`, or the server's), not the route table: a table is sealed once compiled, and the
  framework's error mapping and middleware belong to the answer.
- **The migration** is `go/doclinks/migrations/V0001__create_document_links.sql`; Java copies it
  byte for byte (section 20). It also checks `max_uses` between 1 and 1,000.
- **The vectors** are `conformance/document-links/links.json`, written by a short script on the
  standard library from this text (not by `go/doclinks`): secrets and their hashes (4), URLs (4),
  query strings with the secret they carry or their refusal (16), and ids (13). Go runs them in
  `go/doclinks/vectors_internal_test.go`, Java in `VectorsTest` (section 20), TypeScript in `ts/packages/doclinks/test/vectors.test.ts`; Rust has no reader.
- **Purge**: `fw_document_links` is deleted in batches of 1,000 by id
  (`clientlifecycle.FrameworkTables()`); `*clientlifecycle.Registry` is a `doclinks.ClientGate`.

## 20. What the Java build settled (2026-12-04)

Built in `framework-document-links` (package `io.flowcatalyst.framework.doclinks`), with
`ModuleStep.statement` in `framework-usecase` (write-path section 7, amendment 2026-12-04, Java) and
a row `fw_document_links` in the Java client lifecycle's `TransitionRuns.FRAMEWORK_TABLES` (so in
`ClientRegistry.frameworkTables()`), between `fw_feature_flag_overrides` and `fw_idempotency_keys`,
deleted in batches of 1,000 by id as in Go. Everything of section 19 holds for Java unless it is
named here.

**API.**

```
DocumentLinksModule.builder()
    .limit(Middleware<Request, Response>)                 // required
    .clientPrefix(Function<ClientId, String>)             // default DocumentLinksModule::defaultClientPrefix
    .clientGate(lookup -> lookup.get(ClientRegistry.class)::onlyActive)
    .refusalPage(Function<Locale, byte[]>)
    .build();
DocumentLinksModule.table(); DocumentLinksModule.PUBLIC_BASE_URL; DocumentLinksModule.PATH; DocumentLinksModule.ID

DocumentLinks links = app.get(DocumentLinks.class);
DocumentLink link = links.create(context, Document.of(store, key).downloadAs(name), reference,
    LinkOptions.expiresIn(Duration.ofDays(30)).maxUses(5));   // or create(context, document, reference)
link.id(); link.url(); link.step(); link.addTo(plan);
links.write(tx, link);                                        // Tx: the caller's transaction
links.revoke(context, Revocation.byId(id) /* or Revocation.byReference(ref) */).addTo(plan);  // a RevokeStep
DocumentLinks.defaultRefusalPage(); DocumentLinks.refusalHeaders();
DocumentLinks.REDIRECT_EXPIRY, DEFAULT_EXPIRY, MIN_EXPIRY, MAX_EXPIRY, MAX_USES_LIMIT, RETENTION, DEFAULT_PATH, TABLE_NAME, ID_PREFIX
InvalidDocumentLinkException: reason() (enum Reason), field()
```

- **The plan step** is `ModuleStep.steps(ModuleStep.statement(context, insert),
  ModuleStep.afterCommit(report))`, Go's `Link.Step()`. `link.addTo(plan)` is
  `plan.andStep(link.step())`. Section 15's `andMail` is not used: the mail is its own step
  (`mails.mail(context, mail)`), added beside the link's. A Java module step always follows a step of
  the plan (write-path section 7), so a plan made with `Plan.emit` alone and a link writes the event
  first; the order does not matter here, since the link and the mail commit together either way.
- **No zero link, no zero revocation.** `DocumentLink` has no public constructor, and `Revocation`
  is a sealed interface of `ById` and `ByReference`, so Go's `ErrZeroLink` and `ErrZeroRevocation`
  have no Java counterpart. `write` refuses a link made by another `DocumentLinks` with an
  `IllegalArgumentException`. The `Context`'s client `_platform` (`ClientId.PLATFORM`) is
  `NO_CLIENT`, as in Go; Java has no `Context` without a client.
- **The refusal page** is `refusalPage(Function<Locale, byte[]>)`, Go's `RefusalPage`; section 15
  called it `unavailablePage`. The `Locale` is `Locale.forLanguageTag` of the tag Go would pass
  (the first tag of `Accept-Language`, lower case, `[a-z0-9-]{1,35}`), and `Locale.ROOT` when there
  is none. A null or empty answer is the framework's page; `defaultRefusalPage()` is Go's page byte
  for byte (`VectorsTest` pins its length and SHA-256).
- **The client gate** is `clientGate(Function<Lookup, ClientGate>)`: the module does not depend on
  the client lifecycle, and `ClientGate.onlyActive(Collection<ClientId>)` is satisfied by
  `ClientRegistry::onlyActive`. The function is called once when the module is built. An exception
  from the gate is a `503`.
- **The `503`** is the framework's envelope (`UNAVAILABLE`, `Retry-After: 1`), but the route builds
  it and logs the `WARN` itself rather than throwing to the framework's error mapping, so that it
  keeps the route's `Cache-Control` and `Referrer-Policy`. The text of an object store's error is
  withheld; a database error's text is kept, as in Go.
- **`405` and `429`** carry `Cache-Control: private, no-store` and `Referrer-Policy: no-referrer`
  as well, as in Go. The rate limit is a `Pipeline` of the given middleware around the `GET`
  handler; the other six methods answer `405` before it.
- **Start-up** reports, beside section 12's problems, a missing default database
  (`DatabaseModule`). The partition registration is read from `Partitions.tables()`, the stores from
  `ObjectStores`; a missing module of either is the problem of section 12. **The base URL's
  fallback** `auth.public-base-url` is read from `Config.statuses()`, as the MCP module reads it, so
  it applies only when a module declares that setting (the auth module does).
- **The test kit is in the main jar** (section 13 said the test-jar), as every Java test kit is
  (`WrittenMail`, `SpaTesting`, `LongRunTestPlatform`): `DocumentLinksTesting.records(DataSource)`
  answering `LinkRecord` values (no secret), `find(text)`, `visit(TestClient, url)` and
  `visit(TestClient, Method, url, Map<String, String> headers)` answering the `TestResponse`
  (only the link's path and query are sent), `isRefused(answer)`, `isRefusedWith(answer, page)` and
  `alike(a, b)`, which leaves out the per-request headers of section 19. There is no back door.
- **Logs** are SLF4J key-value pairs with the same messages and keys as Go's; the refusal line is at
  `DEBUG`, so an application sees it only with `io.flowcatalyst.framework.doclinks` at `DEBUG`.
  **Metrics** and **span attributes** have Go's names and labels.
- **The migration** is `framework-document-links/src/main/resources/db/migration/document-links/V0001__create_document_links.sql`,
  a copy of Go's; `ModuleTest.theMigrationIsGosByteForByte` compares the two files.
- **Tests:** `LinksTest` (Go's `links_test.go`, thirteen), `ModuleTest` (`module_test.go`, with the
  fallback and the migration), `VectorsTest` (every section of `links.json`, the language and the
  base-URL check), `StatementStepTest` in `framework-usecase`, and the purge in
  `framework-client-lifecycle`'s `LifecycleTest`, whose rig wires the module with
  `clientGate(lookup -> lookup.get(ClientRegistry.class)::onlyActive)`.
