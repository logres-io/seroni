---
name: flowcatalyst-document-link
description: Use when a mail (or another message) of an application built on the FlowCatalyst framework must give its reader a document without a sign-in, such as an invoice sent to a customer who has no account (Go `doclinks`, Java `seroni-data` `DocumentLinks`, Rust `seroni-doclinks` `Links`, TypeScript `@seroni/doclinks` `Links`). Covers making the link in the use case that sends the mail, the one route and its rate limit, expiry, use limits and revocation, the client prefix and the client gate, tests with doclinkstest or DocumentLinksTesting, and what never to do (a token table of your own, a signed URL in a body, the link in a log or an event).
---

# Giving a document by a link

A **document link** is `{public-base-url}{path}/dl_<TSID>?k=<secret>`: a public id and a 256-bit
secret, stored only as its SHA-256. One route, `GET {path}/{id}`, rate limited, answers a valid
link with a `303` to an object-store read URL made for that request and valid one minute, and every
other link with one and the same `404` page. The contract is `docs/contracts/document-links.md`.

All four languages: Go `doclinks` (`doclinks/doclinkstest`), Java `seroni-data`
(`io.logres.seroni.doclinks`, `DocumentLinksTesting`), Rust `seroni-doclinks` (`Links`,
`seroni_doclinks::testing`), TypeScript `@seroni/doclinks` (`Links`, `doclinkstest`). There is no docs page, as for mail: nothing is sent until the platform
sends mail.

## Before you start

1. **Choose the shape.** A reader who has an account, or a document for one person only (a medical
   record, an identity document), gets a route behind sign-in: no link. A link is a bearer
   credential: whoever holds the mail holds the document until it expires, is used up or is revoked.
   Use it for documents the recipient may pass on (an invoice, a delivery note).
2. **Write the document to a key of its own, under the client's prefix** (`clients/{client}/` by
   default, `doclinks.ClientPrefix`, Java `clientPrefix(fn)`, Rust `DocumentLinksModule::with_client_prefix`)
   and never overwrite it: the link serves whatever is at the key when opened. The client's purge
   prefix then deletes it too.
3. **Wire the module once.** After the database, the partitions and the object stores:

```go
dl := doclinks.Declare(app)
parts, err := partitions.Build(ctx, b, pd, dbs, partitions.WithTable(doclinks.Table()))
limit, err := ratelimit.Middleware(limiter, ratelimit.ClientAddress())
links, err := dl.Build(ctx, b, db, parts, stores, doclinks.Options{Limit: limit, Clients: registry})
handler, err := httpfw.Compile([]*httpfw.Routes{api, objectroutes.New(stores), links.Routes()})
```

```java
DocumentLinks.declare(app); // during declare
Partitions parts = Partitions.builder(boot, dbs).table(DocumentLinks.table()).build();
DocumentLinks links = DocumentLinks.builder(boot, db, parts, stores)
    .limit(RateLimit.by(limiter, KeyResolvers.clientAddress()).build())
    .clientGate(registry::onlyActive).mount(routes);
```

Rust: declare `app.module(DocumentLinksModule::new())`, include `seroni_doclinks::table()` in
`PartitionManager`, build with `Links::builder(&declared).db(db).stores(stores).limit(limit).clients(gate)`
and mount with `links.mount(&mut router)`. TypeScript: `app.module(DocumentLinksModule)`, `table()` given
to the partitions, `declared.build(boot, { db, partitions, stores, limit, clients })` and
`links.routes()` among the server's routes.

| Setting or code | Meaning |
|---|---|
| `document-links.public-base-url` | where readers reach the application, `https` (default `auth.public-base-url`) |
| `document-links.path` | the route's base path, default `/document-links` |
| `Options.Limit`, Java `limit`, Rust `LinksBuilder::limit` | required; the Redis limiter with more than one replica |
| `Options.Clients`, Java `clientGate`, Rust `LinksBuilder::clients` | the client-lifecycle registry: a held client's links get the one answer |
| `Options.RefusalPage`, Java `refusalPage`, Rust `LinksBuilder::refusal_page` | your page of the one answer, by language only |

## Making the link with the mail

In `Execute`, beside the mail that carries it, so the row and the `MAIL` row commit together:

```go
link, err := links.New(cx, doclinks.Document{Store: "invoices", Key: key, DownloadAs: "invoice-2026-11.pdf"},
	"invoice:"+invoice.ID, doclinks.Expires(30*24*time.Hour))
html := render(invoice, link.URL()) // the URL goes into the bodies, nowhere else
m, err := mail.New(InvoiceIssued, mail.To(mail.Addr(addr)), mail.HTML(html), mail.Reference("invoice:"+invoice.ID))
mailed, err := mails.Mail(cx, m)
return usecase.NewPlan(issued, usecase.Update(loaded, repo), link.Step(), mailed), nil
```

```java
DocumentLink link = links.create(cx, Document.of("invoices", key).downloadAs("invoice-2026-11.pdf"),
    "invoice:" + invoice.id(), LinkOptions.expiresIn(Duration.ofDays(30)));
Mail mail = Mail.builder(INVOICE_ISSUED).to(Address.of(addr)).subject("Your invoice")
    .html(render(invoice, link.url())).reference("invoice:" + invoice.id()).build();
return link.addTo(Plan.save(invoice, repo, issued)).andStep(mails.mail(cx, mail));
```

```rust
let link = links.new_link(cx, Document::new("invoices", &key).with_download_as("invoice-2026-11.pdf"),
    format!("invoice:{}", invoice.id), LinkOptions::expires_in(Duration::from_secs(30 * 86_400)))?;
let mail = Mail::builder(invoice_issued).to(Address::new(&addr)).html(render(&invoice, link.url())).reference(format!("invoice:{}", invoice.id)).build()?;
Ok(Plan::save(loaded, &self.repo, issued).and_step(link.step()).and_step(self.mails.mail(cx, mail)?))
```

TypeScript: `links.newLink(ctx, { store: "invoices", key, downloadAs }, reference, { expiresMs })`
answers a `Result`; `link.addTo(plan)` adds the row's step, beside the mail's step.

- `links.New` (Java `create`, Rust `Links::new_link`, TypeScript `newLink`) writes nothing; `link.Step()` (Java
  `link.addTo(plan)`, Rust `Link::step` / `Link::add_to`) writes the row in the run's transaction.
  A retried attempt makes a new link and renders the mail again: never keep a link between attempts.
- Outside a use case (a receiver that only notifies): `links.Write` / `mails.Send` (Java
  `links.write` / `mails.send`, Rust `Links::write` / `Mails::send`) in one transaction. There is no
  way to write a link alone.
- Refusals are `*doclinks.InvalidLinkError` (Java `InvalidDocumentLinkException`, Rust
  `InvalidLinkError`) naming the reason (`KEY_OUTSIDE_CLIENT`, `CANNOT_SIGN`, `INVALID_EXPIRY`, ...),
  never the value. The platform's `Context` has no client and is refused.

| Option | Rule |
|---|---|
| `doclinks.Expires(d)`, `LinkOptions.expiresIn(d)`, `LinkOptions::expires_in(d)`, TypeScript `expiresMs` | 1 hour to 90 days, default 30 days, from the injected clock |
| `doclinks.MaxUses(n)`, `maxUses(n)`, `with_max_uses(n)`, TypeScript `maxUses` | 1 to 1,000, none by default; mail scanners pre-open links so leave room (5+) |
| `DownloadAs` / `with_download_as` | the file name of the download; stored in plain text, so never a person's name |
| the reference | required, ids only (`invoice:inv_7`), normally the mail's reference: revocation finds links by it |

## Revoking

When the document is withdrawn, in that use case's plan:

```go
revoke, err := links.Revoke(cx, doclinks.ByReference("invoice:"+invoice.ID)) // or doclinks.ByID(id)
return usecase.NewPlan(cancelled, usecase.Update(loaded, repo), revoke), nil
```

Java: `links.revoke(cx, Revocation.byReference(...)).addTo(Plan.save(...))` (`Revocation.byId(id)`).
Rust: `plan.and_step(links.revoke(cx, Revocation::by_reference(...))?)` (`Revocation::by_id(id)`).
TypeScript: `links.revoke(ctx, Revocation.byReference(...))`, then the step's `addTo(plan)`.
It reaches only the `Context`'s client's links that exist when the step runs: "revoke old, send new"
is one plan with `revoke` before the new `link.Step()` / `link.step()`. Revoking nothing is not an
error. A revoked link gets the one answer at once.

## Rules

- **Never build a token table, a token route or a redirect of your own**: the mistakes are security
  mistakes (a guessable token, one that never expires, a different answer for "unknown" and
  "expired"), and this module has none of them.
- **The URL goes into the message and nowhere else**: not a log line, a span, an event, an audit
  row, a view, a response or an error text. A link prints `[document link dl_...]` and refuses
  JSON for that reason; its id may go anywhere.
- **Never put a signed URL in a body**: it dies with the credentials that signed it. The route makes
  a fresh one per request.
- **Do not add a sweep, a timer or a `DELETE` for expired links**, and do not register the table
  with another retention: the partition manager drops the weeks after 105 days.
- **Do not change the route's answers**: one `404` for every refusal, `GET` only, no sign-in.
- **One link per mail.** To revoke one recipient's access, send each recipient a mail of its own.

## When you are done

- A use-case test reads the row (`doclinkstest.Records`, `DocumentLinksTesting.records`,
  `seroni_doclinks::testing::records`, TypeScript `doclinkstest.records(db)`), extracts the link from the mail (`Find`, `find`) and visits it
  (`Visit`, `visit`): a `303` whose `Location` the object routes serve.
- A test moves the injected clock past the expiry (never waits) and shows refusal
  (`doclinkstest.Refused`, `DocumentLinksTesting.isRefused`, `seroni_doclinks::testing::refused`).
- A revoking use case is tested: the old link is refused, a link made after it in the plan works.
- `doclinks.Table()` / `DocumentLinks.table()` / `seroni_doclinks::table()` / TypeScript `table()` is registered with
  partitions, or start-up refuses.
- The mail's bodies carry the link URL; nothing else in the change does.
