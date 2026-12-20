package mail_test

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"maps"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/mail"
	"seroni.logres.io/go/usecase"
)

func TestMain(m *testing.M) {
	fwtest.Main(m, fwtest.Template(func(ctx context.Context, url string) error {
		db, err := database.Open(ctx, "main", url)
		if err != nil {
			return err
		}
		defer db.Close()
		return database.ApplyMigrations(ctx, db, []fw.MigrationSet{{Module: usecase.OutboxModuleID, Files: usecase.OutboxMigrations()}},
			slog.New(slog.DiscardHandler))
	}))
}

// The message types of the tests' application ("test"): package-level values, given to Declare.
var (
	InvoiceIssued = mail.NewType("test:billing:invoice:issued", "Invoice issued",
		"Sent to the customer when an invoice is issued.", mail.RepeatWindow(time.Hour))
	SignInCode = mail.NewType("test:auth:session:sign-in-code", "Sign-in code",
		"A one-time code to sign in with.", mail.RepeatWindow(0))
)

var (
	acme  = fw.MustClientID("acme")
	begin = time.Date(2026, 12, 4, 9, 0, 0, 0, time.UTC)
)

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

// rig is an application with the outbox, the mail module and a runner.
type rig struct {
	t      *testing.T
	mails  *mail.Mails
	runner *usecase.Runner
	db     *database.DB
	logs   *syncBuffer
	boot   *fw.Boot
	events *event.Factory
}

type rigConfig struct {
	env       map[string]string
	types     []mail.Type
	buildOpts []mail.BuildOption
	noOutbox  bool
}

func newRig(t *testing.T, c rigConfig) *rig {
	t.Helper()
	r, err := tryRig(t, c)
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	return r
}

func tryRig(t *testing.T, c rigConfig) (*rig, error) {
	t.Helper()
	db, err := database.Open(t.Context(), "main", fwtest.NewDatabase(t).URL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	env := map[string]string{"APP_ENV": "test", "MAIL_DRIVER": "platform"}
	maps.Copy(env, c.env)
	maps.DeleteFunc(env, func(_, v string) bool { return v == "" })
	logs := &syncBuffer{}
	app := fw.New("test", fw.WithEnvironment(env), fw.WithConfigDir(t.TempDir()), fw.WithClock(fwtest.NewClock(begin)),
		fw.WithLogger(slog.New(slog.NewTextHandler(logs, nil))), fw.WithOutput(io.Discard, io.Discard))
	outbox := usecase.Declare(app)
	types := c.types
	if types == nil {
		types = []mail.Type{InvoiceIssued, SignInCode}
	}
	md := mail.Declare(app, types...)
	rg := &rig{t: t, db: db, logs: logs}
	running, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		ob := outbox
		if c.noOutbox {
			ob = nil
		}
		mails, err := md.Build(ctx, b, ob, db, c.buildOpts...)
		if err != nil {
			return nil, err
		}
		runner, err := usecase.NewRunner(b, outbox, db)
		rg.mails, rg.runner, rg.boot, rg.events = mails, runner, b, event.NewFactory(b.Clock(), b.Ids())
		return nil, err
	})
	if err != nil {
		return nil, err
	}
	t.Cleanup(func() { _ = running.Shutdown() })
	return rg, nil
}

// count returns fw_mail_messages_total{type}.
func (r *rig) count(typ mail.Type) float64 { return r.counter("fw_mail_messages_total", typ) }

// failures returns fw_mail_send_failures_total{type}.
func (r *rig) failures(typ mail.Type) float64 { return r.counter("fw_mail_send_failures_total", typ) }

func (r *rig) counter(name string, typ mail.Type) float64 {
	for _, fam := range r.boot.Metrics().Snapshot().Families {
		if fam.Name != name {
			continue
		}
		for _, s := range fam.Samples {
			if len(s.LabelValues) == 1 && s.LabelValues[0] == typ.Code() {
				return s.Value
			}
		}
	}
	return 0
}

// rowTypes returns the type column of every outbox row, in the order written.
func (r *rig) rowTypes() []string {
	r.t.Helper()
	rows, err := r.db.Pool().Query(r.t.Context(), "SELECT type FROM outbox_messages ORDER BY ctid")
	if err != nil {
		r.t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			r.t.Fatal(err)
		}
		out = append(out, s)
	}
	return out
}

// ---- a use case that issues an invoice and mails it ----------------------------------------------

var invoiceIssuedEvent = event.MustType("test:billing:invoice:issued")

type issued struct {
	Meta event.Metadata `json:"-"`
	ID   string         `json:"id"`
}

func (e issued) Metadata() event.Metadata { return e.Meta }

type issue struct {
	ID string
	// badAudit makes the audit row fail, after the mails were written
	badAudit bool
}

func (c issue) AuditData() []usecase.AuditField {
	if c.badAudit {
		return []usecase.AuditField{usecase.Field("broken", make(chan int))}
	}
	return []usecase.AuditField{usecase.Field("invoice", c.ID)}
}

// planOf returns the use case's plan: the event, then steps.
type planOf func(steps ...usecase.Step) *usecase.Plan[issued]

type issueCase struct {
	usecase.NoValidation[issue]
	r       *rig
	execute func(cx fw.Context, c issue, plan planOf) (*usecase.Plan[issued], error)
}

func (issueCase) Authorize(context.Context, fw.Context, issue) (usecase.Grant, error) {
	return usecase.Public(), nil
}

func (u issueCase) Execute(_ context.Context, cx fw.Context, a usecase.Authorized[issue], _ database.Conn) (*usecase.Plan[issued], error) {
	c := a.Command()
	ev := issued{Meta: u.r.events.Metadata(cx, invoiceIssuedEvent, c.ID), ID: c.ID}
	return u.execute(cx, c, func(steps ...usecase.Step) *usecase.Plan[issued] { return usecase.NewPlan(ev, steps...) })
}

func (r *rig) define(execute func(cx fw.Context, c issue, plan planOf) (*usecase.Plan[issued], error), opts ...usecase.DefineOption) *usecase.Defined[issue, issued] {
	r.t.Helper()
	d, err := usecase.Define(r.runner, usecase.MustName("issue-invoice"), issueCase{r: r, execute: execute}, opts...)
	if err != nil {
		r.t.Fatal(err)
	}
	return d
}

// mailStep is the step of a use case's mail.
func (r *rig) mailStep(cx fw.Context, m mail.Message) usecase.Step {
	r.t.Helper()
	step, err := r.mails.Mail(cx, m)
	if err != nil {
		r.t.Fatal(err)
	}
	return step
}

func invoiceMail(t *testing.T, opts ...mail.Option) mail.Message {
	t.Helper()
	base := []mail.Option{
		mail.To(mail.Named("zoe@example.com", "Zoe")), mail.Subject("Invoice INV-7"),
		mail.Text("Your invoice is ready."), mail.HTML("<p>Your invoice is ready.</p>"), mail.Reference("invoice:inv_7"),
	}
	m, err := mail.New(InvoiceIssued, append(base, opts...)...)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func mustContain(t *testing.T, text string, parts ...string) {
	t.Helper()
	for _, p := range parts {
		if !strings.Contains(text, p) {
			t.Errorf("missing %q in\n%s", p, text)
		}
	}
}
