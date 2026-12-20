package mail_test

import (
	"context"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/mail"
	"seroni.logres.io/go/usecase"
)

// Invoice is the aggregate the use case creates.
type Invoice struct{ ID, Customer, Email string }

// AuditEntity names the aggregate for the audit row.
func (i Invoice) AuditEntity() usecase.Entity { return usecase.Entity{Type: "Invoice", ID: i.ID} }

// InvoiceRaised is the event the use case emits.
type InvoiceRaised struct {
	Meta      event.Metadata `json:"-"`
	InvoiceID string         `json:"invoiceId"`
}

// Metadata returns the event's metadata.
func (e InvoiceRaised) Metadata() event.Metadata { return e.Meta }

// RaiseInvoice is the command.
type RaiseInvoice struct {
	usecase.NoAuditData
	Customer, Email string
}

// raisedMail is the message type of the use case's mail, declared once; Declare gives it to the module.
var raisedMail = mail.NewType("orders:billing:invoice:raised", "Invoice raised",
	"Sent to the customer when an invoice is issued.", mail.RepeatWindow(time.Hour))

// RaiseInvoiceUseCase raises an invoice and mails the customer.
type RaiseInvoiceUseCase struct {
	usecase.NoValidation[RaiseInvoice]
	Invoices usecase.Repository[Invoice, string]
	Mails    *mail.Mails
	Ids      *fw.Ids
	Events   *event.Factory
}

// Authorize requires the permission to raise invoices.
func (RaiseInvoiceUseCase) Authorize(_ context.Context, cx fw.Context, _ RaiseInvoice) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("orders:invoice:raise"))
}

// Execute builds the message with mail.New, which checks it, and plans it with Mails.Mail. The MAIL
// row goes to the outbox in the plan's transaction, so the customer is mailed if and only if the
// invoice was issued; nothing is sent while the use case runs. A message that mail.New refuses is
// a bug of the use case, so it is returned as it is and the run fails as INTERNAL.
func (u RaiseInvoiceUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[RaiseInvoice], _ database.Conn) (*usecase.Plan[InvoiceRaised], error) {
	c := cmd.Command()
	inv := Invoice{ID: u.Ids.Generate(), Customer: c.Customer, Email: c.Email}
	msg, err := mail.New(raisedMail,
		mail.To(mail.Named(inv.Email, inv.Customer)),
		mail.Subject("Your invoice "+inv.ID),
		mail.Text("Your invoice is ready."),
		mail.Reference("invoice:"+inv.ID))
	if err != nil {
		return nil, err
	}
	send, err := u.Mails.Mail(cx, msg)
	if err != nil {
		return nil, err
	}
	ev := InvoiceRaised{Meta: u.Events.Metadata(cx, event.MustType("acme:billing:invoice:issued"), inv.ID), InvoiceID: inv.ID}
	return usecase.NewPlan(ev, usecase.Insert(usecase.NewFresh(cx, inv), u.Invoices), send), nil
}

// Mails.Mail is a plan step: with the platform driver the message is written to the outbox with the change that causes it, so
// a rolled-back change sends nothing and a committed one sends once.
func ExampleMails_Mail_usecase() {
	var (
		r        *usecase.Runner
		invoices usecase.Repository[Invoice, string]
		mails    *mail.Mails
		ids      *fw.Ids
		events   *event.Factory
	)
	raise, err := usecase.Define(r, usecase.MustName("raise-invoice"),
		RaiseInvoiceUseCase{Invoices: invoices, Mails: mails, Ids: ids, Events: events})
	if err != nil {
		return
	}
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPermissions(fw.MustPermission("orders:invoice:raise"))
	_, _ = raise.Run(context.Background(), cx, RaiseInvoice{Customer: "Sam Mokoena", Email: "sam@example.org"})
}
