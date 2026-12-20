---
name: flowcatalyst-mail
description: Use when an application built on the FlowCatalyst framework must send an e-mail (a notification, an invoice notice, a sign-in code) or react to whether one was delivered, bounced or dropped (Go `mail`, Java `seroni-data` `Mails`, Rust `seroni-mail` `Mails`, TypeScript `@seroni/mail` `Mails`). Covers declaring message types, building a message and sending it from a use case or a receiver, platform delivery vs the direct drivers `smtp` and `custom`, outcomes on a named dispatch endpoint, the log driver, tests with mailtest, and safety rules (no third-party provider SDKs, no attachments, no signed URLs in bodies, no recipient PII in logs).
---

# Sending mail

Applications declare their **message types** in code and render each mail themselves. How it is sent
is `mail.driver`:

- **`mail.driver=platform`** (default outside `local`/`test`): the mail is written as a `MAIL` row of
  `outbox_messages` in the transaction of the change that causes it; the **Logres platform** relays
  it, enforces limits, repeat/loop protection, suppression lists and pausing, and returns delivery
  outcomes (`sent`, `delivered`, `bounced`, `complained`, `dropped`) as events. Durable.
- **`mail.driver=smtp`**: the framework sends over SMTP itself (`mail.smtp.host`, `mail.smtp.port`,
  `mail.smtp.from`, `mail.smtp.tls`, optional `mail.smtp.username`/`mail.smtp.password`). No outbox
  row is written.
- **`mail.driver=custom`**: the same, through a sender given in code when the module is built: a
  one-method interface (Go `mail.Transport` given with `mail.WithTransport(t)`, Java `MailSender`,
  Rust `trait MailSender` given with `MailBuildOptions::sender`, TypeScript `MailSender` given as
  `sender` in the build options). Allowed in every environment.
- **`mail.driver=log`** (default in `local`/`test`, refused elsewhere): writes nothing and logs each
  message after commit.

**A direct driver (`smtp`, `custom`) is not durable.** A crash between commit and send, or a provider
outage, loses the mail. From a use case's plan the sender is called once the run has committed, and a
sender error is logged and counted (`fw_mail_send_failures_total{type}`), never failing the use case.
`mails.Send` in a caller's transaction is refused with them. For a mail that must not be lost, write a dispatch
job in the use case and call `mails.SendAlone` from the job's handler (it returns the sender's error,
so the job is delivered again), or use the platform driver. A mail whose `expiresAt` has passed is not
sent: `SendAlone` answers a distinct expired error (Go `mail.ErrExpired`), which a job handler
acknowledges. In a joined run the sender is called after the caller's commit, never on its rollback.

## Before you start

1. Find where the types are declared (Go `mail.Declare`, Java `Mails.declare`, Rust `MailModule::new`,
   TypeScript `mailModule({ types })`).
   A new type is one more argument there; an undeclared type cannot be sent.
2. Choose the code `{application}:{subdomain}:{aggregate}:{message}`, the first segment the
   application's code on the platform, and a name and description for the operator's pages.
3. Choose the repeat window (0 to 24 hours, default 10 minutes): the platform drops a mail whose
   recipient, subject and bodies were sent within it. `0` for a sign-in code.
4. Render the bodies in the application, in the recipient's language: templ, JTE or `seroni-ui` with
   the i18n catalogs for the HTML, a plain function for the text.

| Part | Go | Java | Rust (`seroni-mail`) | TypeScript (`@seroni/mail`) |
|---|---|---|---|---|
| Type | `mail.NewType(code, name, desc, mail.RepeatWindow(d))` | `MailType.of(code, name, desc).withRepeatWindow(d)` | `MailType::new(code, name, desc)` with repeat window | `defineMailType(code, name, desc, { repeatWindowMs })` |
| Declaration and build | `mail.Declare(app, types...)`; `declared.Build(ctx, b, outbox, db)` | `Mails.declare(app, types, PlatformMail.sync())`; `Mails.build(...)` | `app.module(MailModule::new(types))`; `declared.build(boot, opts)` | `app.module(mailModule({ types }))`; `declared.build(boot, db, opts)` |
| Sync of types | `logres.WithMail(declared)` | `PlatformMail.sync()` passed to `Mails.declare` | `Mails::mail_type_definitions` + `mail_type_sync_path` | `mailTypes` of the definitions, from `mailTypeDefinitions()` |
| Message | `mail.New(type, mail.To(...), ...)` | `Mail.builder(type).to(...)...build()` | `Mail::builder(mail_type).to(...)...build()` | `Mail.builder(type).to(addr(...))...build()` (a `Result`) |
| In a use case | `mails.Mail(cx, m)` in the plan | `plan.andStep(mails.mail(cx, m))` | `plan.and_step(mails.mail(cx, m)?)` | `andMail(plan, ctx, step)`, `step` from `mails.mail(ctx, m)` |
| Outcomes | `logres.OnMailOutcomes(fc, logres.MailOutcomesEndpoint, h)` | `MailOutcomes.declare(...)` and `fc.serveMailOutcomes(...)` | `seroni_logres::on_mail_outcomes(&receivers, MAIL_OUTCOMES_ENDPOINT, h)` | `onMailOutcomes(fc, h)` (`@seroni/logres/mail`) |
| Refused message | `*mail.InvalidMessageError` | `InvalidMessageException`, `reason()` | `InvalidMessageError` (`InvalidMessageReason`) | `InvalidMessageError` (`reason`) |
| Test kit | `mailtest.Written(ctx, db)`; `fakeplatform.MailOutcomeJob` | `WrittenMail.read(ds)`; `ReceiverTesting.Delivery.ofMailOutcome` | `testing::written_mail(db.pool())`; `testing::mail_outcome_delivery` | `writtenMail(db)`; `mailOutcomeJob` (`@seroni/logres/testing`) |

## Sending from a use case

From the Go package's documentation, in `Execute`:

```go
var InvoiceIssued = mail.NewType("orders:billing:invoice:issued", "Invoice issued",
	"Sent to the customer when an invoice is issued.", mail.RepeatWindow(time.Hour))

m, err := mail.New(InvoiceIssued,
	mail.To(mail.Named(customer.Email, customer.Name)),
	mail.Subject(subject), mail.Text(text), mail.HTML(html),
	mail.Reference("invoice:"+invoice.ID))
if err != nil {
	return nil, err
}
mailed, err := mails.Mail(cx, m)
if err != nil {
	return nil, err
}
return usecase.NewPlan(issued, usecase.Update(invoice, repo), mailed), nil
```

Other message fields: `Cc`, `Bcc`, `ReplyTo`, `Sender` (the code of an identity the platform holds;
never a From address), `IdempotencyKey` (platform refuses a second mail with the key for 7 days)
and `ExpiresAt` (taken from the injected clock). Validation returns `InvalidMessageError` /
`InvalidMessageException` naming the reason (`NO_RECIPIENT`, `INVALID_ADDRESS`, `HEADER_INJECTION`,
`SIGNED_URL`, ...) and the field, never its value.

| Where you are | Go | Java | Rust (`Mails`) | TypeScript (`Mails`) |
|---|---|---|---|---|
| A use case's execute | `mails.Mail(cx, m)` in the plan | `plan.andStep(mails.mail(cx, m))` | `plan.and_step(mails.mail(cx, m)?)` | `andMail(plan, ctx, step)` |
| A receiver that only notifies, inside once | `mails.Send(ctx, tx, cx, m)` (`tx` is the `*database.Tx` of `once`) | `mails.send(tx, cx, m)` | `mails.send(&mut tx, cx, m).await?` | `await mails.send(tx, ctx, m)` |
| Neither, and no transaction at hand | `mails.SendAlone(ctx, cx, m)` | `mails.sendAlone(cx, m)` | `mails.send_alone(cx, m).await?` | `await mails.sendAlone(ctx, m)` |

## Outcomes

On a named dispatch endpoint of their own, the work inside `once` (a delivery can come twice). `cx`
is the mail's client:

```go
return logres.OnMailOutcomes(fc, logres.MailOutcomesEndpoint, func(ctx context.Context, cx fw.Context, meta logres.DeliveryMeta, o logres.MailOutcome) (logres.DispatchResult, error) {
	bounced, ok := o.(logres.MailBounced)
	if !ok || !bounced.Permanent {
		return logres.Ack{}, nil // only a hard bounce changes anything here
	}
	_, err := logres.Once(ctx, meta, db, "invoice-mail-bounced", func(ctx context.Context, tx *database.Tx) (struct{}, error) {
		// a use case joined with RunJoined(ctx, cx, cmd, tx) marks the record bounced.Reference names
		return struct{}{}, nil
	})
	if err != nil {
		return nil, err
	}
	return logres.Ack{}, nil
})
```

The outcomes are `MailSent`, `MailDelivered`, `MailBounced` (`Permanent`), `MailComplained`,
`MailDropped` (`Reason`: `REPEAT`, `SUPPRESSED`, `RECIPIENT_LIMITED`, `LIMITED`, `SANDBOXED`,
`EXPIRED`), `MailTypePaused` and `MailTypeResumed`; in Java and Rust the sealed/enum `MailOutcome`
(`Sent`, `Delivered`, `Bounced`, `Complained`, `Dropped`, `TypePaused`, `TypeResumed`); in TypeScript
the union `MailOutcome` by `kind` (`sent`, `delivered`, `bounced`, `complained`, `dropped`,
`type-paused`, `type-resumed`).

## Rules

- **Never add a third-party provider SDK (SES, SendGrid, Postmark) or ad-hoc mail client.** Use
  `mail.driver=platform`, or the framework's built-in `mail.driver=smtp` or a `custom` sender
  (`mail.smtp.tls=none` is refused outside `local`/`test`).
- **Never write a `MAIL` row yourself** (Go `usecase.ItemStep`, Java `ModuleStep.item`, Rust
  `ModuleStep::item`): they are the framework modules' seam, and the builder has already checked
  what the platform would refuse.
- **Make the mail's step in execute, once per mail.** The message id is made there, so a retried
  attempt writes a row of its own; the mail is written only if the change commits. A no-change
  outcome has no steps, so it sends nothing.
- **Correlate outcomes by the reference** (an id such as `invoice:inv_7`), not by the message id,
  which is not returned.
- **Do not log the recipient's address.** An outcome carries it in clear; with the `platform` driver
  the module logs only the id, the type, the client and the recipient count.
- **No attachments, and never a signed URL in a body.** A signed URL dies with the credentials that
  signed it, and the builder refuses an S3 presigned one (`SIGNED_URL`). Link to a route behind
  sign-in that checks the reader and redirects to a fresh read URL; for a reader without an account,
  use a document link (skill `flowcatalyst-document-link`), made in the same use case.
- **Do not rebuild the platform's controls.** No rate limit, repeat check, suppression list or pause
  in the service, and no exemption from the limits in code: only a platform operator marks a type
  essential.
- **The `log` driver is the default only when `APP_ENV` is `local` or `test`**, and refused
  elsewhere. It writes nothing and logs each mail after the commit, with the addresses, the subject
  and the text body, so a developer can read a sign-in link from the console.

## When you are done

- A use-case test runs with `mail.driver=platform` (`MAIL_DRIVER=platform`) and the outbox, and
  reads the rows back with the test kit: one row per mail, with its type, recipients, subject,
  reference and client. Do not add a recording driver: with `log` nothing is written to read.
- A test shows that a rejected command or a failed run writes no `MAIL` row.
- An outcome handler is tested with an outcome job delivered to its endpoint (Go
  `fakeplatform.DeliverTo`, Java `ReceiverTesting.deliver`, Rust `seroni_logres::deliver_to`,
  TypeScript `deliver` of `@seroni/logres/testing`);
  the same job twice has one effect.
- The type is declared, and the sync is wired (`logres.WithMail`, `PlatformMail.sync()`,
  `Mails::mail_type_definitions`, TypeScript the catalog's `mailTypes`).
- No log line, span, event or audit row in the change carries an address or a body.
