package doclinks_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/doclinks"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/mail"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/objectstore/objectroutes"
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/ratelimit"
	"seroni.logres.io/go/usecase"
)

func TestMain(m *testing.M) {
	fwtest.Main(m, fwtest.Template(func(ctx context.Context, url string) error {
		db, err := database.Open(ctx, "main", url)
		if err != nil {
			return err
		}
		defer db.Close()
		return database.ApplyMigrations(ctx, db, []fw.MigrationSet{
			{Module: usecase.OutboxModuleID, Files: usecase.OutboxMigrations()},
			{Module: partitions.ModuleID, Files: partitions.Migrations()},
			{Module: doclinks.ModuleID, Files: doclinks.Migrations()},
		}, slog.New(slog.DiscardHandler))
	}))
}

var t0 = time.Date(2026, 12, 4, 9, 0, 0, 0, time.UTC)

// InvoiceIssued is the mail of the tests' application ("test").
var InvoiceIssued = mail.NewType("test:billing:invoice:issued", "Invoice issued", "Sent with the invoice's link.")

var issuedType = event.MustType("test:billing:invoice:issued")

// issued is the event of the tests' use case.
type issued struct {
	Meta event.Metadata `json:"-"`
	ID   string         `json:"id"`
}

func (e issued) Metadata() event.Metadata { return e.Meta }

// plan is what a test's use case decides: its steps.
type plan func(cx fw.Context) ([]usecase.Step, error)

// sendInvoice is a use case whose Execute is the test's.
type sendInvoice struct {
	events *event.Factory
	ids    *fw.Ids
}

func (sendInvoice) Name() usecase.Name { return usecase.MustName("send-invoice") }

func (sendInvoice) Validate(context.Context, fw.Context, plan) error { return nil }

func (sendInvoice) Authorize(context.Context, fw.Context, usecase.Valid[plan]) (usecase.Grant, error) {
	return usecase.Public(), nil
}

func (u sendInvoice) Execute(_ context.Context, cx fw.Context, a usecase.Authorized[plan], _ *database.DB) (*usecase.Plan[issued], error) {
	steps, err := a.Command()(cx)
	if err != nil {
		return nil, err
	}
	id := u.ids.Prefixed(fw.MustIDPrefix("inv"))
	return usecase.NewPlan(issued{Meta: u.events.Metadata(cx, issuedType, id), ID: id}, steps...), nil
}

// gate is a stand-in for the client-lifecycle registry.
type gate struct {
	mu     sync.Mutex
	held   map[string]bool
	broken error
}

func (g *gate) hold(c string, held bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.held[c] = held
}

func (g *gate) fail(err error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.broken = err
}

func (g *gate) OnlyActive(_ context.Context, clients []fw.ClientID) ([]fw.ClientID, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.broken != nil {
		return nil, g.broken
	}
	var out []fw.ClientID
	for _, c := range clients {
		if !g.held[c.String()] {
			out = append(out, c)
		}
	}
	return out, nil
}

// plain is a store whose driver cannot sign URLs.
type plain struct{ objectstore.Store }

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

type rigOptions struct {
	env       map[string]string
	declare   []doclinks.DeclareOption
	noTable   bool
	noLimit   bool
	noStores  bool
	gate      doclinks.ClientGate
	page      func(string) []byte
	perHour   int // the rate limit per caller address; 0 means 10,000
	noOutbox  bool
	mailTypes []mail.Type
}

type rig struct {
	t       *testing.T
	db      *database.DB
	clock   *fwtest.Clock
	logs    *syncBuffer
	boot    *fw.Boot
	links   *doclinks.Links
	stores  *objectstore.Stores
	mails   *mail.Mails
	send    *usecase.Defined[plan, issued]
	retried *usecase.Defined[plan, issued] // the same use case, run again on a conflict
	handler http.Handler
}

const baseURL = "https://app.example.test"

func tryRig(t *testing.T, o rigOptions) (*rig, error) {
	t.Helper()
	r := &rig{t: t, clock: fwtest.NewClock(t0), logs: &syncBuffer{}}
	env := map[string]string{
		"APP_ENV": "test", "DATABASE_INSTANCES_MAIN_URL": fwtest.NewDatabase(t).URL, "MAIL_DRIVER": "platform",
		"DOCUMENT_LINKS_PUBLIC_BASE_URL": baseURL, "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL": baseURL,
	}
	maps.Copy(env, o.env)
	maps.DeleteFunc(env, func(_, v string) bool { return v == "" })
	dir := t.TempDir()
	yaml := "database:\n  instances:\n    main:\n      url: set-by-the-test\n"
	if err := os.WriteFile(filepath.Join(dir, "application.yaml"), []byte(yaml), 0o600); err != nil {
		t.Fatal(err)
	}
	app := fw.New("test", fw.WithEnvironment(env), fw.WithConfigDir(dir), fw.WithClock(r.clock),
		fw.WithLogger(slog.New(slog.NewTextHandler(r.logs, &slog.HandlerOptions{Level: slog.LevelDebug}))),
		fw.WithOutput(io.Discard, io.Discard))
	dbDecl := database.Declare(app)
	outbox := usecase.Declare(app)
	pd := partitions.Declare(app)
	od := objectstore.Declare(app)
	dl := doclinks.Declare(app, o.declare...)
	types := o.mailTypes
	if types == nil {
		types = []mail.Type{InvoiceIssued}
	}
	md := mail.Declare(app, types...)
	run, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		r.boot = b
		dbs, err := database.Connect(ctx, b, dbDecl)
		if err != nil {
			return nil, err
		}
		db, _ := dbs.Default()
		r.db = db
		var tables []partitions.Option
		if !o.noTable {
			tables = append(tables, partitions.WithTable(doclinks.Table()))
		}
		parts, err := partitions.Build(ctx, b, pd, dbs, tables...)
		if err != nil {
			return nil, err
		}
		if !o.noStores {
			r.stores, err = objectstore.Build(ctx, b, od,
				objectstore.WithStore("invoices", objectstore.Memory()),
				objectstore.WithStore("plain", func(ctx context.Context, b *fw.Boot, name string) (objectstore.Store, error) {
					s, err := objectstore.Memory()(ctx, b, name)
					return plain{s}, err
				}),
				objectstore.DefaultStore("invoices"))
			if err != nil {
				return nil, err
			}
		}
		var limit httpfw.Middleware
		if !o.noLimit {
			perHour := o.perHour
			if perHour == 0 {
				perHour = 10_000
			}
			limiter, err := ratelimit.NewMemory("document-links", ratelimit.MustPolicy(perHour, time.Hour, perHour), ratelimit.MemoryClock(r.clock))
			if err != nil {
				return nil, err
			}
			if limit, err = ratelimit.Middleware(limiter, ratelimit.ClientAddress(), ratelimit.WithClock(r.clock)); err != nil {
				return nil, err
			}
		}
		links, err := dl.Build(ctx, b, db, parts, r.stores, doclinks.Options{Limit: limit, Clients: o.gate, RefusalPage: o.page})
		if err != nil {
			return nil, err
		}
		r.links = links
		ob := outbox
		if o.noOutbox {
			ob = nil
		}
		if r.mails, err = md.Build(ctx, b, ob, db); err != nil {
			return nil, err
		}
		runner, err := usecase.NewRunner(b, outbox, db)
		if err != nil {
			return nil, err
		}
		uc := sendInvoice{events: event.NewFactory(b.Clock(), b.Ids()), ids: b.Ids()}
		if r.send, err = usecase.Define(runner, uc); err != nil {
			return nil, err
		}
		retry, err := usecase.Retry(3, time.Millisecond)
		if err != nil {
			return nil, err
		}
		if r.retried, err = usecase.Define(runner, uc, usecase.WithConflictPolicy(retry)); err != nil {
			return nil, err
		}
		r.handler, err = httpfw.Compile([]*httpfw.Routes{links.Routes(), objectroutes.New(r.stores)},
			httpfw.WithClock(r.clock), httpfw.WithLogger(b.Logger("http")))
		return nil, err
	})
	if err != nil {
		return r, err
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	return r, nil
}

func newRig(t *testing.T, o rigOptions) *rig {
	t.Helper()
	r, err := tryRig(t, o)
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	return r
}

func problemsOf(err error) string {
	var se *fw.StartupError
	if !errors.As(err, &se) {
		return fmt.Sprint(err)
	}
	var out []string
	for _, p := range se.Problems {
		out = append(out, p.String())
	}
	return strings.Join(out, "\n")
}

var (
	acme = fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_ann"))
	beta = fw.ContextFor(fw.MustClientID("beta")).WithPrincipal(fw.MustPrincipalID("usr_bob"))
)

// put stores a document.
func (r *rig) put(key, content string) {
	r.t.Helper()
	s, err := r.stores.Get("invoices")
	if err != nil {
		r.t.Fatal(err)
	}
	if err := s.PutObject(r.t.Context(), key, objectstore.Object{Content: []byte(content), ContentType: "application/pdf"}); err != nil {
		r.t.Fatal(err)
	}
}

// run runs the use case with the test's plan.
func (r *rig) run(cx fw.Context, p plan) error {
	r.t.Helper()
	_, err := r.send.Run(r.t.Context(), cx, p)
	return err
}

// link makes and commits one link through the use case, and returns it.
func (r *rig) link(cx fw.Context, doc doclinks.Document, reference string, opts ...doclinks.LinkOption) doclinks.Link {
	r.t.Helper()
	var made doclinks.Link
	err := r.run(cx, func(cx fw.Context) ([]usecase.Step, error) {
		k, err := r.links.New(cx, doc, reference, opts...)
		if err != nil {
			return nil, err
		}
		made = k
		return []usecase.Step{k.Step()}, nil
	})
	if err != nil {
		r.t.Fatalf("making a link: %v", err)
	}
	return made
}

// revoke runs the use case with a revocation.
func (r *rig) revoke(cx fw.Context, which doclinks.Revocation) {
	r.t.Helper()
	if err := r.run(cx, func(cx fw.Context) ([]usecase.Step, error) {
		s, err := r.links.Revoke(cx, which)
		return []usecase.Step{s}, err
	}); err != nil {
		r.t.Fatalf("revoking: %v", err)
	}
}

func (r *rig) count(sql string, args ...any) int {
	r.t.Helper()
	var n int
	if err := r.db.Pool().QueryRow(r.t.Context(), sql, args...).Scan(&n); err != nil {
		r.t.Fatal(err)
	}
	return n
}
