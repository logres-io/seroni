package mail_test

import (
	"context"
	"errors"
	"fmt"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/mail"
	"seroni.logres.io/go/usecase"
)

// invoiceIssued is a message type, declared once as a package variable: its code starts with
// the application's code, and the repeat window is the default the platform drops duplicates by.
var invoiceIssued = mail.NewType("orders:billing:invoice:issued", "Invoice issued",
	"Sent to the customer when an invoice is issued.", mail.RepeatWindow(time.Hour))

// signInCode may legitimately repeat, so the repeat protection is off.
var signInCode = mail.NewType("orders:identity:user:sign-in-code", "Sign-in code",
	"A one-time code.", mail.RepeatWindow(0))

// Declare belongs in main with every message type of the application; a type that is not given
// here cannot be sent. Types returns them, in order, for the definition sync.
func ExampleDeclare() {
	app := fw.New("orders")
	d := mail.Declare(app, invoiceIssued, signInCode)
	for _, t := range d.Types() {
		fmt.Println(t.Code(), t.Name(), t.RepeatWindow())
	}
	// Output:
	// orders:billing:invoice:issued Invoice issued 1h0m0s
	// orders:identity:user:sign-in-code Sign-in code 0s
}

// Build makes the module in the build function. With the platform driver the MAIL rows go to
// the application's outbox and the platform sends them; the smtp and custom drivers send from the
// service itself and write no row; the log driver (local and test) only logs.
func ExampleDeclared_Build() {
	var (
		d      *mail.Declared
		outbox *usecase.Declared
		db     *database.DB
	)
	build := func(ctx context.Context, b *fw.Boot) (*mail.Mails, error) {
		return d.Build(ctx, b, outbox, db, mail.Application(fw.MustApplicationCode("orders")))
	}
	_ = build
}

// New builds and checks a message from the bodies the application rendered, so that a row the
// platform would refuse is never written.
func ExampleNew() {
	mail.Declare(fw.New("orders"), invoiceIssued)
	m, err := mail.New(invoiceIssued,
		mail.To(mail.Named("sam@example.org", "Sam Mokoena")),
		mail.Cc(mail.Addr("accounts@example.org")),
		mail.Bcc(mail.Addr("archive@example.org")),
		mail.ReplyTo("billing@example.org"),
		mail.Sender("billing"),
		mail.Subject("Invoice INV-2026-11"),
		mail.Text("Your invoice is ready."),
		mail.HTML("<p>Your invoice is ready.</p>"),
		mail.Reference("invoice:inv_0ABC"),
		mail.IdempotencyKey("invoice-issued-inv_0ABC"),
		mail.ExpiresAt(time.Date(2026, 12, 31, 0, 0, 0, 0, time.UTC)))
	if err != nil {
		fmt.Println(err)
		return
	}
	exp, ok := m.ExpiresAt()
	fmt.Println(m.Type().Code(), m.Subject(), m.Recipients(), m.To()[0].Name, m.Reference(), exp.Year(), ok)
	fmt.Println(m.Sender(), m.ReplyTo(), len(m.Cc()), len(m.Bcc()), m.Text() != "", m.HTML() != "", m.IdempotencyKey(), m.IsZero())
	// Output:
	// orders:billing:invoice:issued Invoice INV-2026-11 3 Sam Mokoena invoice:inv_0ABC 2026 true
	// billing billing@example.org 1 1 true true invoice-issued-inv_0ABC false
}

// A refused message is an InvalidMessageError naming the field and a Reason, never the value.
func ExampleInvalidMessageError() {
	mail.Declare(fw.New("orders"), invoiceIssued)
	_, err := mail.New(invoiceIssued, mail.To(mail.Addr("not an address")), mail.Subject("Hi"), mail.Text("x"))
	var bad *mail.InvalidMessageError
	if errors.As(err, &bad) {
		fmt.Println(bad.Reason == mail.ReasonInvalidAddress, bad.Reason)
	}
	_, err = mail.New(invoiceIssued, mail.Subject("Hi"), mail.Text("x"))
	if errors.As(err, &bad) {
		fmt.Println(true, bad.Reason)
	}
	// Output:
	// true INVALID_ADDRESS
	// true NO_RECIPIENT
}

// Mail is the plan step of the use case that causes the message: with the platform driver the MAIL
// row commits with the change, or not at all; with smtp or custom the sender is called once the run
// has committed. The use case itself is not shown here.
func ExampleMails_Mail() {
	step := func(mails *mail.Mails, cx fw.Context, m mail.Message) (usecase.Step, error) {
		return mails.Mail(cx, m) // goes into usecase.NewPlan(event, ..., step)
	}
	_ = step
}

// Send writes a mail in the transaction a framework helper handed the receiver's work
// (logres.Once), for a receiver that only notifies (the smtp and custom drivers refuse it);
// SendAlone does the same in a transaction of its own, or with a direct driver sends at once.
func ExampleMails_Send() {
	notify := func(ctx context.Context, mails *mail.Mails, tx *database.Tx, cx fw.Context, m mail.Message) error {
		if err := mails.Send(ctx, tx, cx, m); err != nil {
			return err
		}
		return mails.SendAlone(ctx, cx, m)
	}
	_ = notify
}

// Item is the batch item a MAIL row carries, for tests that compare what the outbox holds.
func ExampleItem() {
	mail.Declare(fw.New("orders"), signInCode)
	m, _ := mail.New(signInCode, mail.To(mail.Addr("sam@example.org")), mail.Subject("Your code"), mail.Text("123456"))
	fmt.Println(mail.Item(fw.ContextFor(fw.MustClientID("acme")), "msg_1", m)[:38])
	// Output: {"id":"msg_1","type":"orders:identity:
}

// The four drivers: the platform sends (durable), SMTP and a custom sender send from the service
// itself (not durable), the log driver only logs (local and test).
func ExampleDriver() {
	fmt.Println(mail.DriverPlatform, mail.DriverSMTP, mail.DriverCustom, mail.DriverLog)
	fmt.Println(mail.SMTPTLSStartTLS, mail.SMTPTLSImplicit, mail.SMTPTLSNone)
	report := func(mails *mail.Mails) {
		fmt.Println(mails.Driver() == mail.DriverLog, mail.DefaultRepeatWindow, mail.MaxRepeatWindow)
	}
	_ = report
}

// relay is a custom sender: it is given the document the platform would have been sent. It must
// not log the recipients' addresses.
type relay struct{ endpoint string }

func (r relay) Send(_ context.Context, doc mail.Document) error {
	if len(doc.To) == 0 {
		return errors.New("no recipient")
	}
	_ = r.endpoint // post doc.Subject, doc.Text and doc.HTML to the provider here
	return nil
}

// WithTransport gives the module the sender that mail.driver=custom sends through: set the driver to
// custom (MAIL_DRIVER=custom) and pass the sender when the module is built. Nothing is written to the
// outbox; the sender is called once the use case has committed, and a failure is logged and counted,
// never failing the use case. It is not durable.
func ExampleWithTransport() {
	build := func(ctx context.Context, b *fw.Boot, d *mail.Declared, outbox *usecase.Declared, db *database.DB) (*mail.Mails, error) {
		return d.Build(ctx, b, outbox, db, mail.WithTransport(relay{endpoint: "https://mail.example.org/send"}))
	}
	_ = build
}

// A mail that must not be lost, with a direct driver: the use case plans a dispatch job, and the
// job's handler sends the mail with SendAlone. The handler returns the sender's error, so the job
// is delivered again until the mail has gone. The mail may be sent more than once, so give it an
// idempotency key or a repeat window.
func ExampleMails_SendAlone() {
	handler := func(ctx context.Context, mails *mail.Mails, cx fw.Context, m mail.Message) error {
		return mails.SendAlone(ctx, cx, m)
	}
	_ = handler
}
