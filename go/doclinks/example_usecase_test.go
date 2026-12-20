package doclinks_test

import (
	"context"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/doclinks"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/mail"
	"seroni.logres.io/go/usecase"
)

// Statement is the aggregate: an invoice with the key of its stored PDF.
type Statement struct {
	ID, Email, PDFKey string
	Withdrawn         bool
}

// AuditEntity names the aggregate for the audit row.
func (s Statement) AuditEntity() usecase.Entity { return usecase.Entity{Type: "Statement", ID: s.ID} }

// StatementEvent is the event both use cases emit.
type StatementEvent struct {
	Meta        event.Metadata `json:"-"`
	StatementID string         `json:"statementId"`
}

// Metadata returns the event's metadata.
func (e StatementEvent) Metadata() event.Metadata { return e.Meta }

var (
	statementSent      = event.MustType("acme:billing:statement:sent")
	statementWithdrawn = event.MustType("acme:billing:statement:withdrawn")
	statementMail      = mail.NewType("acme:billing:statement:sent", "Statement sent", "A link to the customer's statement.")
)

// StatementRepository is the application's repository of statements.
type StatementRepository = usecase.Repository[Statement, string]

// SendStatement and WithdrawStatement are the commands.
type (
	SendStatement struct {
		usecase.NoAuditData
		StatementID string
	}
	WithdrawStatement struct {
		usecase.NoAuditData
		StatementID string
	}
)

// SendStatementUseCase mails a link to the statement's PDF.
type SendStatementUseCase struct {
	usecase.NoValidation[SendStatement]
	usecase.NoRecordCheck[SendStatement, usecase.Loaded[Statement]]
	Statements StatementRepository
	Links      *doclinks.Links
	Mails      *mail.Mails
	Events     *event.Factory
}

// Authorize requires the permission to send statements.
func (SendStatementUseCase) Authorize(_ context.Context, cx fw.Context, _ SendStatement) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("billing:statement:send"))
}

// Load finds the statement of the caller's client.
func (u SendStatementUseCase) Load(ctx context.Context, cx fw.Context, cmd usecase.Authorized[SendStatement], db database.Conn) (usecase.Loaded[Statement], bool, error) {
	return u.Statements.Find(ctx, db, cx.Client(), cmd.Command().StatementID)
}

// WhenMissing is the error of a statement that is not there.
func (SendStatementUseCase) WhenMissing() *usecase.Error {
	return usecase.NotFound(usecase.MustErrorCode("STATEMENT_NOT_FOUND"), "There is no such statement.")
}

// Execute makes the link, puts its URL in the message and nowhere else, and plans the link's row
// with Link.Step beside the mail. Execute runs again on a retried attempt and makes a new link
// then; the discarded attempt's row was never committed. The reference "statement:<id>" is what a
// later revocation finds the link by.
func (u SendStatementUseCase) Execute(_ context.Context, cx fw.Context, _ usecase.Authorized[SendStatement], st usecase.Loaded[Statement], _ database.Conn) (*usecase.Plan[StatementEvent], error) {
	s := st.Get()
	link, err := u.Links.New(cx,
		doclinks.Document{Store: "statements", Key: s.PDFKey, DownloadAs: "statement.pdf"},
		"statement:"+s.ID, doclinks.Expires(14*24*time.Hour))
	if err != nil {
		return nil, err
	}
	msg, err := mail.New(statementMail, mail.To(mail.Addr(s.Email)),
		mail.Subject("Your statement"), mail.Text("Download it here: "+link.URL()))
	if err != nil {
		return nil, err
	}
	send, err := u.Mails.Mail(cx, msg)
	if err != nil {
		return nil, err
	}
	ev := StatementEvent{Meta: u.Events.Metadata(cx, statementSent, s.ID), StatementID: s.ID}
	return usecase.NewPlan(ev, usecase.Update(st.With(s), u.Statements), link.Step(), send), nil
}

// Link.Step is the plan step that writes a link's row; a use case that mails a link adds it beside
// the mail, once, so the link exists exactly when the message was committed. The link's URL carries
// its secret: it goes into the message and nowhere else.
func ExampleLink_Step() {
	var (
		r          *usecase.Runner
		statements StatementRepository
		links      *doclinks.Links
		mails      *mail.Mails
		events     *event.Factory
	)
	send, err := usecase.DefineLoaded(r, usecase.MustName("send-statement"),
		SendStatementUseCase{Statements: statements, Links: links, Mails: mails, Events: events})
	if err != nil {
		return
	}
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPermissions(fw.MustPermission("billing:statement:send"))
	_, _ = send.Run(context.Background(), cx, SendStatement{StatementID: "stm_1"})
}

// WithdrawStatementUseCase withdraws a statement and revokes its links.
type WithdrawStatementUseCase struct {
	usecase.NoValidation[WithdrawStatement]
	usecase.NoRecordCheck[WithdrawStatement, usecase.Loaded[Statement]]
	Statements StatementRepository
	Links      *doclinks.Links
	Events     *event.Factory
}

// Authorize requires the permission to send statements.
func (WithdrawStatementUseCase) Authorize(_ context.Context, cx fw.Context, _ WithdrawStatement) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("billing:statement:send"))
}

// Load finds the statement of the caller's client.
func (u WithdrawStatementUseCase) Load(ctx context.Context, cx fw.Context, cmd usecase.Authorized[WithdrawStatement], db database.Conn) (usecase.Loaded[Statement], bool, error) {
	return u.Statements.Find(ctx, db, cx.Client(), cmd.Command().StatementID)
}

// WhenMissing is the error of a statement that is not there.
func (WithdrawStatementUseCase) WhenMissing() *usecase.Error {
	return usecase.NotFound(usecase.MustErrorCode("STATEMENT_NOT_FOUND"), "There is no such statement.")
}

// Execute plans the change and revokes every link made under the statement's reference. The links
// answer the one refusal from the commit on, on every replica.
func (u WithdrawStatementUseCase) Execute(_ context.Context, cx fw.Context, _ usecase.Authorized[WithdrawStatement], st usecase.Loaded[Statement], _ database.Conn) (*usecase.Plan[StatementEvent], error) {
	s := st.Get()
	s.Withdrawn = true
	revoke, err := u.Links.Revoke(cx, doclinks.ByReference("statement:"+s.ID))
	if err != nil {
		return nil, err
	}
	ev := StatementEvent{Meta: u.Events.Metadata(cx, statementWithdrawn, s.ID), StatementID: s.ID}
	return usecase.NewPlan(ev, usecase.Update(st.With(s), u.Statements), revoke), nil
}

// Revoke is a plan step too: the use case that withdraws a document revokes its links in the same
// transaction, by reference or by id. A link made later under the reference is not revoked.
func ExampleLinks_Revoke_usecase() {
	var (
		r          *usecase.Runner
		statements StatementRepository
		links      *doclinks.Links
		events     *event.Factory
	)
	withdraw, err := usecase.DefineLoaded(r, usecase.MustName("withdraw-statement"),
		WithdrawStatementUseCase{Statements: statements, Links: links, Events: events})
	if err != nil {
		return
	}
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPermissions(fw.MustPermission("billing:statement:send"))
	_, _ = withdraw.Run(context.Background(), cx, WithdrawStatement{StatementID: "stm_1"})
}
