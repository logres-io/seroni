package clientlifecycle_test

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/clientlifecycle"
	"seroni.logres.io/go/clientlifecycle/clientlifecycletest"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/doclinks"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/idempotency"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/protect"
	"seroni.logres.io/go/secrets"
	"seroni.logres.io/go/usecase"
)

func TestMain(m *testing.M) {
	fwtest.Main(m, fwtest.Template(func(ctx context.Context, url string) error {
		db, err := database.Open(ctx, "main", url)
		if err != nil {
			return err
		}
		defer db.Close()
		if err := database.ApplyMigrations(ctx, db, []fw.MigrationSet{
			{Module: usecase.OutboxModuleID, Files: usecase.OutboxMigrations()},
			{Module: partitions.ModuleID, Files: partitions.Migrations()},
			{Module: doclinks.ModuleID, Files: doclinks.Migrations()},
			{Module: longrun.ModuleID, Files: longrun.Migrations()},
			{Module: idempotency.ModuleID, Files: idempotency.Migrations()},
			{Module: clientlifecycle.ModuleID, Files: clientlifecycle.Migrations()},
		}, slog.New(slog.DiscardHandler)); err != nil {
			return err
		}
		// the application's own table: tickets, with a protected note
		_, err = db.Pool().Exec(ctx, `CREATE TABLE tickets (client_id text NOT NULL, id int NOT NULL, note text NOT NULL, PRIMARY KEY (client_id, id))`)
		return err
	}))
}

var (
	t0   = time.Date(2026, 12, 4, 9, 0, 0, 0, time.UTC)
	acme = fw.MustClientID("acme")
	beta = fw.MustClientID("beta")
	day  = 24 * time.Hour

	note = protect.NewField("ticket.note")

	exportPerm = fw.MustPermission("orders:client:data:export")
	manage     = fw.MustPermission(clientlifecycle.ManagePermission(fw.MustApplicationCode("orders")))
)

type logBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *logBuf) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *logBuf) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

type rigOptions struct {
	env map[string]string
	// static names the clients in code instead of connecting the stand-in
	static []fw.ClientID
	adopt  bool
	// hooks registers the application's hooks; nil registers the rig's own
	hooks func(r *rig) error
	// noExport leaves the export store and the export hook out
	noExport bool
	// prefix replaces the purge prefix of the store "files"
	prefix func(fw.ClientID) string
	// serving names clients the platform serves before the module starts: its first listing holds them.
	serving []fw.ClientID
	// noProtector builds the module without clientlifecycle.WithProtector, though the rig's
	// application declares a protected field
	noProtector bool
}

type rig struct {
	t        *testing.T
	db       *database.DB
	clock    *fwtest.Clock
	logs     *logBuf
	metrics  *metrics.Registry
	registry *clientlifecycle.Registry
	runs     *longrun.Runs
	stores   *objectstore.Stores
	prot     *protect.Protector
	platform *clientlifecycletest.Platform
	parts    *partitions.Partitions
	handler  http.Handler

	onboarded  atomic.Int32
	suspended  atomic.Int32
	resumed    atomic.Int32
	failOn     atomic.Bool
	failExport atomic.Bool
}

func newRig(t *testing.T, o rigOptions) *rig {
	t.Helper()
	r, err := tryRig(t, o)
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	return r
}

func tryRig(t *testing.T, o rigOptions) (*rig, error) {
	t.Helper()
	dbURL := fwtest.NewDatabase(t).URL
	r := &rig{t: t, clock: fwtest.NewClock(t0), logs: &logBuf{}}
	env := map[string]string{
		"APP_ENV": "test", "DATABASE_INSTANCES_MAIN_URL": dbURL,
		"LONGRUN_REPAIR_INTERVAL": "0s", "HTTP_HOST": "127.0.0.1", "HTTP_PORT": "0",
	}
	maps.Copy(env, o.env)
	dir := t.TempDir()
	app := fw.New("orders", fw.WithEnvironment(env), fw.WithConfigDir(dir), fw.WithClock(r.clock),
		fw.WithLogger(slog.New(slog.NewTextHandler(r.logs, &slog.HandlerOptions{Level: slog.LevelDebug}))),
		fw.WithOutput(io.Discard, io.Discard))
	dbDecl := database.Declare(app)
	web := httpfw.Declare(app)
	outbox := usecase.Declare(app)
	pd := partitions.Declare(app)
	od := objectstore.Declare(app)
	sd := secrets.Declare(app)
	ld := locks.Declare(app)
	prd := protect.Declare(app, note)
	runsDecl := longrun.Declare(app, web)
	adm := admin.Declare(web, fw.MustApplicationCode("orders"))
	cl := clientlifecycle.Declare(app, web, clientlifecycle.ExportPermission(exportPerm), clientlifecycle.WithAdmin(adm))
	run, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		dbs, err := database.Connect(ctx, b, dbDecl)
		if err != nil {
			return nil, err
		}
		db, _ := dbs.Default()
		r.db = db
		parts, err := partitions.Build(ctx, b, pd, dbs, partitions.WithTable(longrun.Table(partitions.DropAfter(90*day))),
			partitions.WithTable(doclinks.Table()))
		if err != nil {
			return nil, err
		}
		r.parts = parts
		if r.stores, err = objectstore.Build(ctx, b, od,
			objectstore.WithStore("exports", objectstore.Memory()), objectstore.WithStore("files", objectstore.Memory()), objectstore.DefaultStore("files")); err != nil {
			return nil, err
		}
		resolver, err := secrets.Build(ctx, b, sd, secrets.WithStore("keys", secrets.Memory(secrets.NewMemoryStore())))
		if err != nil {
			return nil, err
		}
		all, err := locks.Build(ctx, b, ld, locks.WithStore("main", locks.Memory()))
		if err != nil {
			return nil, err
		}
		lock, _ := all.Default()
		if r.prot, err = protect.Build(ctx, b, prd, resolver, protect.WithLock(lock)); err != nil {
			return nil, err
		}
		if r.runs, err = runsDecl.Build(ctx, b, db, parts, longrun.WithObjectStores(r.stores)); err != nil {
			return nil, err
		}
		if err := r.runs.DeliverTo("orders", "https://orders.test/fc/dispatch/long-runs"); err != nil {
			return nil, err
		}
		runner, err := usecase.NewRunner(b, outbox, db)
		if err != nil {
			return nil, err
		}
		opts := []clientlifecycle.Option{clientlifecycle.ObjectStores(r.stores)}
		if !o.noProtector {
			opts = append(opts, clientlifecycle.WithProtector(r.prot))
		}
		prefix := o.prefix
		if prefix == nil {
			prefix = func(c fw.ClientID) string { return "clients/" + c.String() + "/" }
		}
		opts = append(opts, clientlifecycle.PurgePrefix("files", prefix))
		if !o.noExport {
			opts = append(opts, clientlifecycle.ExportStore(r.stores, "exports"))
		}
		if o.static != nil {
			opts = append(opts, clientlifecycle.Static(o.static...))
		}
		if o.adopt {
			opts = append(opts, clientlifecycle.AdoptExisting())
		}
		if r.registry, err = cl.Build(ctx, b, db, runner, r.runs, opts...); err != nil {
			return nil, err
		}
		hooks := o.hooks
		if hooks == nil {
			hooks = func(r *rig) error { return r.ownHooks(!o.noExport) }
		}
		if err := hooks(r); err != nil {
			return nil, err
		}
		skeleton, err := adm.Build(b)
		if err != nil {
			return nil, err
		}
		srv, err := httpfw.NewServer(b, web, []*httpfw.Routes{skeleton, r.runs.Routes(), r.registry.Routes()}, httpfw.WithResolver(asOperator{}))
		if err != nil {
			return nil, err
		}
		r.handler = srv.Handler()
		r.metrics = b.Metrics()
		if o.static == nil {
			if r.platform, err = clientlifecycletest.New(r.registry, r.runs, db, r.clock, "orders"); err != nil {
				return nil, err
			}
			for _, c := range o.serving {
				r.platform.Serve(c)
			}
		}
		return nil, nil
	})
	if err != nil {
		return r, err
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	if r.platform != nil {
		if err := r.awaitFirstFill(); err != nil {
			return r, err
		}
	}
	return r, nil
}

// asOperator makes every request one of the platform operator.
type asOperator struct{}

func (asOperator) Resolve(*http.Request) (fw.Context, error) { return operator(), nil }

// post sends body to a path of the admin section and returns "status code".
func (r *rig) post(path, body string) string {
	r.t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/admin/clients"+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	r.handler.ServeHTTP(rec, req)
	var out struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		r.t.Fatalf("%s: %d %q: %v", path, rec.Code, rec.Body.String(), err)
	}
	return strings.TrimSpace(fmt.Sprintf("%d %s", rec.Code, out.Error))
}

// awaitFirstFill waits for the module's fill loop to finish its first pass, which it starts at
// once. A test then begins with the registry filled from the platform as it was at start (empty,
// or the clients of rigOptions.serving), and the loop does nothing more. Without the wait the loop
// raced the test: it listed a client the test had just served, or filled the registry before the
// test's own first listing. The pass has ended when the reconcile counter has a done or partial
// outcome; the registry is marked filled a little before that.
func (r *rig) awaitFirstFill() error {
	deadline := time.Now().Add(30 * time.Second)
	for !r.registry.Filled() || r.reconcilePasses() < 1 {
		if time.Now().After(deadline) {
			return errors.New("the client lifecycle's fill loop did not list the platform within 30s")
		}
		time.Sleep(5 * time.Millisecond)
	}
	return nil
}

// reconcilePasses counts reconcile passes that ended (outcome done or partial), from the
// application's metrics.
func (r *rig) reconcilePasses() float64 {
	if r.metrics == nil {
		return 0
	}
	var n float64
	for _, f := range r.metrics.Snapshot().Families {
		if !strings.HasPrefix(f.Name, "fw_client_lifecycle_reconcile") {
			continue
		}
		for _, s := range f.Samples {
			if len(s.LabelValues) == 1 && (s.LabelValues[0] == "done" || s.LabelValues[0] == "partial") {
				n += s.Value
			}
		}
	}
	return n
}

type none struct{}

// ownHooks are the application's hooks of the rig: onboarding writes a first ticket with a
// protected note; suspension and return count; the export writes the tickets as CSV; the purge
// deletes them.
func (r *rig) ownHooks(export bool) error {
	if err := clientlifecycle.OnOnboard(r.registry, "welcome-ticket", func(ctx context.Context, cx fw.Context, s *clientlifecycle.Step[none]) (clientlifecycle.Outcome[none], error) {
		if r.failOn.Load() {
			return s.Fail(usecase.MustErrorCode("WELCOME_FAILED"), "The welcome ticket could not be written."), nil
		}
		sealed, err := r.prot.Seal(ctx, cx, note, protect.NewValue("welcome"))
		if err != nil {
			return clientlifecycle.Outcome[none]{}, err
		}
		if _, err := s.Tx.Conn().Exec(ctx, "INSERT INTO tickets (client_id, id, note) VALUES ($1, 1, $2) ON CONFLICT DO NOTHING", cx.Client().String(), sealed); err != nil {
			return clientlifecycle.Outcome[none]{}, err
		}
		r.onboarded.Add(1)
		return s.Done(1), nil
	}); err != nil {
		return err
	}
	if err := clientlifecycle.OnSuspend(r.registry, "count-suspension", func(_ context.Context, _ fw.Context, s *clientlifecycle.Step[none]) (clientlifecycle.Outcome[none], error) {
		r.suspended.Add(1)
		return s.Done(0), nil
	}); err != nil {
		return err
	}
	if err := clientlifecycle.OnResume(r.registry, "count-return", func(_ context.Context, _ fw.Context, s *clientlifecycle.Step[none]) (clientlifecycle.Outcome[none], error) {
		r.resumed.Add(1)
		return s.Done(0), nil
	}); err != nil {
		return err
	}
	if export {
		if err := clientlifecycle.OnExport(r.registry, "tickets", func(ctx context.Context, cx fw.Context, s *clientlifecycle.ExportStep[none]) (clientlifecycle.Outcome[none], error) {
			if r.failExport.Load() {
				return s.Fail(usecase.MustErrorCode("EXPORT_FAILED"), "The tickets could not be exported."), nil
			}
			var n int
			if err := s.Tx.Conn().QueryRow(ctx, "SELECT count(*) FROM tickets WHERE client_id = $1", cx.Client().String()).Scan(&n); err != nil {
				return clientlifecycle.Outcome[none]{}, err
			}
			if err := s.Write(ctx, "tickets.csv", "text/csv", strings.NewReader(fmt.Sprintf("tickets\n%d\n", n))); err != nil {
				return clientlifecycle.Outcome[none]{}, err
			}
			return s.Done(int64(n)), nil
		}); err != nil {
			return err
		}
	}
	return clientlifecycle.OnPurge(r.registry, "tickets", func(ctx context.Context, cx fw.Context, s *clientlifecycle.Step[none]) (clientlifecycle.Outcome[none], error) {
		tag, err := s.Tx.Conn().Exec(ctx, "DELETE FROM tickets WHERE client_id = $1", cx.Client().String())
		if err != nil {
			return clientlifecycle.Outcome[none]{}, err
		}
		return s.Done(tag.RowsAffected()), nil
	})
}

// run delivers everything that is due.
func (r *rig) run() int {
	r.t.Helper()
	n, err := r.platform.Run(r.t.Context())
	if err != nil {
		r.t.Fatalf("deliver: %v\nlogs:\n%s", err, r.logs.String())
	}
	return n
}

// advance moves the clock and makes the partitions a service running then would have.
func (r *rig) advance(d time.Duration) { r.at(r.clock.Now().Add(d)) }

// at sets the clock and makes the partitions a service running then would have.
func (r *rig) at(t time.Time) {
	r.t.Helper()
	r.clock.Set(t)
	if err := r.parts.Pass(r.t.Context()); err != nil {
		r.t.Fatal(err)
	}
}

// state reads a client's row without the cache.
func (r *rig) state(c fw.ClientID) clientlifecycle.Client {
	r.t.Helper()
	row, found, err := r.registry.Fresh(r.t.Context(), c)
	if err != nil {
		r.t.Fatal(err)
	}
	if !found {
		r.t.Fatalf("client %s has no row", c)
	}
	return row
}

func (r *rig) wantState(c fw.ClientID, want clientlifecycle.State) clientlifecycle.Client {
	r.t.Helper()
	row := r.state(c)
	if row.State != want {
		r.t.Fatalf("client %s is %s, want %s (failure %q, run %q)\nlogs:\n%s", c, row.State, want, row.FailureCode, row.RunID, r.logs.String())
	}
	return row
}

// events lists the types of the lifecycle events in the outbox, in order.
func (r *rig) events(c fw.ClientID) []string {
	r.t.Helper()
	rows, err := r.db.Pool().Query(r.t.Context(), `SELECT payload::json->>'type' FROM outbox_messages
		WHERE type = 'EVENT' AND client_id = $1 AND payload::json->>'type' LIKE 'orders:lifecycle:client:%' ORDER BY id`, c.String())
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
		out = append(out, strings.TrimPrefix(s, "orders:lifecycle:client:"))
	}
	return out
}

func (r *rig) count(q string, args ...any) int {
	r.t.Helper()
	var n int
	if err := r.db.Pool().QueryRow(r.t.Context(), q, args...).Scan(&n); err != nil {
		r.t.Fatal(err)
	}
	return n
}

func codeOf(err error) string {
	var se interface{ Code() string }
	if errors.As(err, &se) {
		return se.Code()
	}
	return fmt.Sprint(err)
}

func objectstoreList(ctx context.Context, s objectstore.Store, prefix string) ([]string, error) {
	page, err := objectstore.List(ctx, s, objectstore.ListOptions{Prefix: prefix})
	if err != nil {
		return nil, err
	}
	var out []string
	for _, e := range page.Entries {
		out = append(out, e.Key)
	}
	return out, nil
}

// The registry is the gate of the document-link route (document-links contract section 9).
var _ doclinks.ClientGate = (*clientlifecycle.Registry)(nil)
