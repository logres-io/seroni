package mail_test

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/dbtx"
	"seroni.logres.io/go/mail"
	"seroni.logres.io/go/mail/mailtest"
	"seroni.logres.io/go/usecase"
)

// A mail is part of a plan (mail contract section 4): a MAIL row of the outbox written in the use
// case's transaction, in plan order, for the Context's client, counted and logged after the commit.

func TestAPlansMailsAreWrittenInPlanOrderAndReportedAfterTheCommit(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigConfig{})
	job, err := usecase.NewDispatchJob("test:billing:invoice:remind", "https://hooks.example.com/remind")
	if err != nil {
		t.Fatal(err)
	}
	code, err := mail.New(SignInCode, mail.To(mail.Addr("sam@example.org")), mail.Subject("Your code"), mail.Text("Code: 123456"))
	if err != nil {
		t.Fatal(err)
	}
	cx := fw.ContextFor(acme)
	countedInRun := -1.0
	d := r.define(func(cx fw.Context, _ issue, plan planOf) (*usecase.Plan[issued], error) {
		countedInRun = r.count(InvoiceIssued)
		return plan(r.mailStep(cx, invoiceMail(t)), r.mailStep(cx, code)).Dispatch(job), nil
	})
	if _, err := d.Run(t.Context(), cx, issue{ID: "inv_7"}); err != nil {
		t.Fatal(err)
	}
	if got, want := r.rowTypes(), []string{"MAIL", "MAIL", "EVENT", "DISPATCH_JOB", "AUDIT_LOG"}; !slices.Equal(got, want) {
		t.Fatalf("rows %v, want %v", got, want)
	}
	rows, err := mailtest.Written(t.Context(), r.db)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 {
		t.Fatalf("MAIL rows %+v", rows)
	}
	first := rows[0]
	if !fw.CanonicalTSID(first.ID) || first.Item.ID != first.ID || first.ClientID != "acme" {
		t.Errorf("row %+v: the row id is the message id, a TSID; client_id is the Context's client", first)
	}
	if first.Payload != mail.Item(cx, first.ID, invoiceMail(t)) {
		t.Errorf("payload %s, want the item of the message", first.Payload)
	}
	it := first.Item
	if it.Type != InvoiceIssued.Code() || it.Subject != "Invoice INV-7" || it.Reference != "invoice:inv_7" ||
		it.CorrelationID != cx.Correlation().String() || it.ClientCode != "acme" || len(it.To) != 1 || it.To[0].Name != "Zoe" {
		t.Errorf("item %+v", it)
	}
	if rows[1].Item.Type != SignInCode.Code() || rows[1].Item.HTML != "" {
		t.Errorf("second item %+v", rows[1].Item)
	}
	var group *string
	if err := r.db.Pool().QueryRow(t.Context(), "SELECT message_group FROM outbox_messages WHERE id = $1", first.ID).Scan(&group); err != nil || group != nil {
		t.Errorf("message_group %v (%v), want NULL", group, err)
	}
	if countedInRun != 0 || r.count(InvoiceIssued) != 1 || r.count(SignInCode) != 1 {
		t.Errorf("fw_mail_messages_total %v %v, want 1 each", r.count(InvoiceIssued), r.count(SignInCode))
	}
	logs := r.logs.String()
	mustContain(t, logs, "mail written to the outbox", "mail_id="+first.ID, "mail_type="+InvoiceIssued.Code(), "recipients=1")
	for _, secret := range []string{"zoe@example.com", "sam@example.org", "Invoice INV-7", "Your invoice is ready", "123456"} {
		if strings.Contains(logs, secret) {
			t.Errorf("the log holds %q: with the platform driver only the id, type, client and recipient count are logged", secret)
		}
	}
}

func TestAMailOfARolledBackRunIsNeitherWrittenNorCountedNorLogged(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigConfig{})
	d := r.define(func(cx fw.Context, _ issue, plan planOf) (*usecase.Plan[issued], error) {
		return plan(r.mailStep(cx, invoiceMail(t))), nil
	})
	_, err := d.Run(t.Context(), fw.ContextFor(acme), issue{ID: "inv_8", badAudit: true}) // fails after the MAIL row
	ue, ok := usecase.AsError(err)
	if !ok || ue.Kind() != usecase.KindInternal || ue.Code() != "AUDIT" {
		t.Fatalf("error %v, want INTERNAL / AUDIT", err)
	}
	if got := r.rowTypes(); len(got) != 0 {
		t.Errorf("rows %v after a rolled-back run", got)
	}
	if r.count(InvoiceIssued) != 0 || strings.Contains(r.logs.String(), "mail written") {
		t.Error("a mail that was rolled back was counted or logged")
	}
}

func TestTheLogDriverWritesNothingAndLogsTheMessageOnceItCommits(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigConfig{env: map[string]string{"MAIL_DRIVER": "log"}})
	if r.mails.Driver() != mail.DriverLog {
		t.Fatalf("driver %s", r.mails.Driver())
	}
	m := invoiceMail(t, mail.Cc(mail.Addr("accounts@example.com")), mail.Text("Sign in: https://app.example.com/s/abc"))
	logged := true
	d := r.define(func(cx fw.Context, _ issue, plan planOf) (*usecase.Plan[issued], error) {
		logged = strings.Contains(r.logs.String(), "mail not sent")
		return plan(r.mailStep(cx, m)), nil
	})
	if _, err := d.Run(t.Context(), fw.ContextFor(acme), issue{ID: "inv_9"}); err != nil {
		t.Fatal(err)
	}
	if got := r.rowTypes(); !slices.Equal(got, []string{"EVENT", "AUDIT_LOG"}) {
		t.Errorf("rows %v: the log driver writes no MAIL row", got)
	}
	logs := r.logs.String()
	mustContain(t, logs, "mail not sent (mail.driver=log)", "mail_type="+InvoiceIssued.Code(), "client=acme",
		"to=zoe@example.com", "cc=accounts@example.com", `subject="Invoice INV-7"`, "https://app.example.com/s/abc", "html_bytes=29")
	if logged {
		t.Error("the message was logged before the run")
	}
	if strings.Contains(logs, "<p>") {
		t.Error("the log driver logged the HTML body; only its length")
	}
	if r.count(InvoiceIssued) != 1 {
		t.Errorf("fw_mail_messages_total %v, want 1: the log driver counts too", r.count(InvoiceIssued))
	}
}

func TestMailRefusesTheZeroMessageAndTheZeroContext(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigConfig{})
	if _, err := r.mails.Mail(fw.ContextFor(acme), mail.Message{}); !errors.Is(err, mail.ErrZeroMessage) {
		t.Errorf("error %v, want mail.ErrZeroMessage", err)
	}
	if _, err := r.mails.Mail(fw.Context{}, invoiceMail(t)); !errors.Is(err, fw.ErrZeroContext) {
		t.Errorf("error %v, want fw.ErrZeroContext", err)
	}
}

// invoice is an aggregate whose first insert meets a serialization failure (a conflict).
type invoice struct{ id string }

func (i invoice) AuditEntity() usecase.Entity { return usecase.Entity{Type: "Invoice", ID: i.id} }

type invoiceRepo struct{ inserts *int }

func (invoiceRepo) Find(context.Context, *database.DB, fw.ClientID, string) (usecase.Loaded[invoice], bool, error) {
	return usecase.Loaded[invoice]{}, false, nil
}

func (r invoiceRepo) Insert(context.Context, *database.Tx, fw.ClientID, invoice) error {
	*r.inserts++
	if *r.inserts == 1 {
		return &pgconn.PgError{Code: "40001", Message: "could not serialize access"}
	}
	return nil
}

func (invoiceRepo) Update(context.Context, *database.Tx, fw.ClientID, invoice, usecase.VersionCheck) (int64, error) {
	return 1, nil
}

func (invoiceRepo) Delete(context.Context, *database.Tx, fw.ClientID, invoice, usecase.VersionCheck) (int64, error) {
	return 1, nil
}

func TestAMailOfAConflictRetryIsWrittenAndCountedOnce(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigConfig{})
	inserts := 0
	retry, err := usecase.Retry(2, time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	d := r.define(func(cx fw.Context, c issue, plan planOf) (*usecase.Plan[issued], error) {
		// the MAIL row is written before the insert fails on the first attempt
		return plan(r.mailStep(cx, invoiceMail(t)), usecase.Insert(usecase.NewFresh(cx, invoice{id: c.ID}), invoiceRepo{inserts: &inserts})), nil
	}, usecase.WithConflictPolicy(retry))
	if _, err := d.Run(t.Context(), fw.ContextFor(acme), issue{ID: "inv_r"}); err != nil {
		t.Fatal(err)
	}
	rows, err := mailtest.Written(t.Context(), r.db)
	if err != nil || len(rows) != 1 || inserts != 2 {
		t.Fatalf("%d MAIL rows (%v) after %d attempts, want 1 after 2", len(rows), err, inserts)
	}
	if r.count(InvoiceIssued) != 1 || strings.Count(r.logs.String(), "mail written to the outbox") != 1 {
		t.Errorf("counted %v and logged %d times, want once", r.count(InvoiceIssued), strings.Count(r.logs.String(), "mail written to the outbox"))
	}
	if !strings.Contains(r.logs.String(), "mail_id="+rows[0].ID) {
		t.Error("the line names another attempt's id")
	}
}

func TestAMailOfThePlatformClientNamesNoClient(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigConfig{})
	if err := r.mails.SendAlone(t.Context(), fw.ContextFor(fw.PlatformClient), invoiceMail(t)); err != nil {
		t.Fatal(err)
	}
	rows, err := mailtest.Written(t.Context(), r.db)
	if err != nil || len(rows) != 1 {
		t.Fatalf("rows %+v %v", rows, err)
	}
	if rows[0].Item.ClientCode != "" || rows[0].ClientID != fw.PlatformClient.String() {
		t.Errorf("row %+v: no clientCode, client_id the platform client", rows[0])
	}
}

// Outside a use case (mail contract section 4): Send in the caller's transaction, SendAlone in one of
// its own.

func TestSendIsInTheCallersTransaction(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigConfig{})
	cx := fw.ContextFor(acme)
	rollback := errors.New("rolled back")
	err := pgx.BeginFunc(t.Context(), r.db.Pool(), func(tx pgx.Tx) error {
		if err := r.mails.Send(t.Context(), tx, cx, invoiceMail(t)); err != nil {
			return err
		}
		return rollback
	})
	if !errors.Is(err, rollback) {
		t.Fatal(err)
	}
	if rows, _ := mailtest.Written(t.Context(), r.db); len(rows) != 0 {
		t.Fatalf("a rolled-back transaction left %d MAIL rows", len(rows))
	}
	if err := pgx.BeginFunc(t.Context(), r.db.Pool(), func(tx pgx.Tx) error {
		return r.mails.Send(t.Context(), tx, cx, invoiceMail(t))
	}); err != nil {
		t.Fatal(err)
	}
	if rows, _ := mailtest.Written(t.Context(), r.db); len(rows) != 1 {
		t.Fatalf("a committed transaction wrote %d MAIL rows, want 1", len(rows))
	}
}

func TestSendRefusesTheZeroMessageAndTheZeroContext(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigConfig{})
	if err := r.mails.SendAlone(t.Context(), fw.ContextFor(acme), mail.Message{}); err == nil {
		t.Error("the zero Message was sent")
	}
	if err := r.mails.SendAlone(t.Context(), fw.Context{}, invoiceMail(t)); !errors.Is(err, fw.ErrZeroContext) {
		t.Errorf("error %v, want fw.ErrZeroContext", err)
	}
	if rows, _ := mailtest.Written(t.Context(), r.db); len(rows) != 0 {
		t.Errorf("%d rows", len(rows))
	}
}

func TestSendAloneWithTheLogDriverLogsAndWritesNothing(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigConfig{env: map[string]string{"MAIL_DRIVER": "log"}})
	if err := r.mails.SendAlone(t.Context(), fw.ContextFor(acme), invoiceMail(t)); err != nil {
		t.Fatal(err)
	}
	if got := r.rowTypes(); len(got) != 0 {
		t.Errorf("rows %v", got)
	}
	mustContain(t, r.logs.String(), "mail not sent (mail.driver=log)", "to=zoe@example.com")
}

// Declaration and configuration (mail contract sections 2 and 6).

func TestADeclaredTypeIsSentAndAnUndeclaredOneIsRefused(t *testing.T) {
	t.Parallel()
	never := mail.NewType("test:billing:invoice:never-declared", "Never", "")
	_, err := mail.New(never, mail.To(mail.Addr("zoe@example.com")), mail.Subject("s"), mail.Text("t"))
	var ie *mail.InvalidMessageError
	if !errors.As(err, &ie) || ie.Reason != mail.ReasonTypeNotDeclared {
		t.Fatalf("error %v, want TYPE_NOT_DECLARED", err)
	}
	if _, err := mail.New(mail.Type{}, mail.To(mail.Addr("zoe@example.com")), mail.Subject("s"), mail.Text("t")); !errors.As(err, &ie) || ie.Reason != mail.ReasonTypeNotDeclared {
		t.Fatalf("the zero Type: error %v, want TYPE_NOT_DECLARED", err)
	}
	if strings.Contains(ie.Error(), "zoe@example.com") {
		t.Error("the error names a recipient")
	}
}

func TestTheDriverDefaultsToLogOnlyInLocalAndTest(t *testing.T) {
	t.Parallel()
	for env, want := range map[string]mail.Driver{"local": mail.DriverLog, "test": mail.DriverLog, "production": mail.DriverPlatform, "staging": mail.DriverPlatform} {
		r := newRig(t, rigConfig{env: map[string]string{"APP_ENV": env, "MAIL_DRIVER": ""}})
		if r.mails.Driver() != want {
			t.Errorf("APP_ENV=%s: driver %s, want %s", env, r.mails.Driver(), want)
		}
	}
}

func TestBuildReportsEveryProblem(t *testing.T) {
	t.Parallel()
	for name, c := range map[string]struct {
		cfg  rigConfig
		want []string
	}{
		"the log driver deployed": {
			rigConfig{env: map[string]string{"APP_ENV": "production", "MAIL_DRIVER": "log"}},
			[]string{"mail.driver", "log is allowed only when APP_ENV is local or test (it is 'production')"},
		},
		"the platform driver without the outbox": {
			rigConfig{noOutbox: true},
			[]string{"needs the outbox declaration"},
		},
		"malformed and foreign types": {
			rigConfig{types: []mail.Type{
				mail.NewType("test:billing:invoice", "Three segments", ""),
				mail.NewType("Test:billing:invoice:issued", "Capital", ""),
				mail.NewType("orders:billing:invoice:issued", "Another application", ""),
				mail.NewType("test:billing:invoice:blank", " ", ""),
				mail.NewType("test:billing:invoice:long", "Long window", "", mail.RepeatWindow(25*time.Hour)),
				mail.NewType("test:billing:invoice:negative", "Negative window", "", mail.RepeatWindow(-time.Second)),
				InvoiceIssued, mail.NewType(InvoiceIssued.Code(), "Twice", ""),
				{},
			}},
			[]string{
				"'type test:billing:invoice': the code must be {application}:{subdomain}:{aggregate}:{message}",
				"'type Test:billing:invoice:issued': the code must be",
				"'type orders:billing:invoice:issued': the code must start with the application's code 'test'",
				"'type test:billing:invoice:blank': the name is blank",
				"'type test:billing:invoice:long': the repeat window must be 0 (off) to 24h",
				"'type test:billing:invoice:negative': the repeat window",
				"two message types have the code 'test:billing:invoice:issued'",
				"the zero Type",
			},
		},
		"the application named by option": {
			rigConfig{buildOpts: []mail.BuildOption{mail.Application(fw.MustApplicationCode("billing"))}},
			[]string{"must start with the application's code 'billing'"},
		},
	} {
		_, err := tryRig(t, c.cfg)
		if err == nil {
			t.Errorf("%s: started", name)
			continue
		}
		if _, ok := errors.AsType[*fw.StartupError](err); !ok {
			t.Errorf("%s: error %v, want a *fw.StartupError", name, err)
			continue
		}
		mustContain(t, err.Error(), c.want...)
	}
}

func TestTheTypesAreTheDeclaredOnesInOrder(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigConfig{})
	got := r.mails.Types()
	if len(got) != 2 || got[0].Code() != InvoiceIssued.Code() || got[1].Code() != SignInCode.Code() {
		t.Fatalf("types %v", got)
	}
	if got[0].RepeatWindow() != time.Hour || got[1].RepeatWindow() != 0 ||
		mail.NewType("test:a:b:c", "n", "").RepeatWindow() != mail.DefaultRepeatWindow {
		t.Error("repeat windows: declared, 0 (off), and the 10-minute default")
	}
	if got[0].Name() != "Invoice issued" || got[0].Description() == "" {
		t.Errorf("type %+v", got[0])
	}
}

func TestAJoinedRunWritesItsMailInTheCallersTransaction(t *testing.T) {
	t.Parallel()
	r := newRig(t, rigConfig{})
	d := r.define(func(cx fw.Context, _ issue, plan planOf) (*usecase.Plan[issued], error) {
		return plan(r.mailStep(cx, invoiceMail(t))), nil
	})
	rollback := errors.New("rolled back")
	err := pgx.BeginFunc(t.Context(), r.db.Pool(), func(tx pgx.Tx) error {
		if _, err := d.RunJoined(context.WithoutCancel(t.Context()), fw.ContextFor(acme), issue{ID: "inv_j"}, dbtx.New(tx)); err != nil {
			return err
		}
		return rollback
	})
	if !errors.Is(err, rollback) {
		t.Fatal(err)
	}
	if rows, _ := mailtest.Written(t.Context(), r.db); len(rows) != 0 {
		t.Fatalf("the caller rolled back, yet %d MAIL rows remain", len(rows))
	}
}
