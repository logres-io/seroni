package metering_test

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"maps"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/metering"
	"seroni.logres.io/go/metering/meteringtest"
	"seroni.logres.io/go/usecase"
)

const shipmentsSQL = `CREATE TABLE shipments (id text PRIMARY KEY, client_id text NOT NULL, version bigint NOT NULL)`

func TestMain(m *testing.M) {
	fwtest.Main(m, fwtest.Template(func(ctx context.Context, url string) error {
		db, err := database.Open(ctx, "main", url)
		if err != nil {
			return err
		}
		defer db.Close()
		if err := database.ApplyMigrations(ctx, db, []fw.MigrationSet{{Module: usecase.OutboxModuleID, Files: usecase.OutboxMigrations()}},
			slog.New(slog.DiscardHandler)); err != nil {
			return err
		}
		_, err = db.Pool().Exec(ctx, shipmentsSQL)
		return err
	}))
}

// The meters of the tests: an application "orders".
var (
	dispatched = metering.NewMeter("orders:fulfilment:shipment:dispatched", "count", "Shipments dispatched", "One per shipment handed to a carrier.")
	rendered   = metering.NewMeter("orders:documents:document:pages-rendered", "pages", "Pages rendered", "")
)

var testNow = time.Date(2026, 12, 4, 10, 15, 30, 120_000_000, time.UTC)

// ---- the aggregate, its event and repository ------------------------------------------------

type shipment struct{ id string }

func (s shipment) AuditEntity() usecase.Entity { return usecase.Entity{Type: "Shipment", ID: s.id} }

type shipmentEvent struct {
	Meta event.Metadata `json:"-"`
	ID   string         `json:"id"`
}

func (e shipmentEvent) Metadata() event.Metadata { return e.Meta }

var shipmentDispatched = event.MustType("orders:fulfilment:shipment:dispatched")

type shipmentRepo struct{ insertErr error }

func (shipmentRepo) Find(ctx context.Context, db *database.DB, client fw.ClientID, id string) (usecase.Loaded[shipment], bool, error) {
	var version int64
	err := db.Pool().QueryRow(ctx, "SELECT version FROM shipments WHERE id = $1 AND client_id = $2", id, client.String()).Scan(&version)
	if errors.Is(err, pgx.ErrNoRows) {
		return usecase.Loaded[shipment]{}, false, nil
	}
	if err != nil {
		return usecase.Loaded[shipment]{}, false, err
	}
	return usecase.LoadedFrom(client, version, shipment{id: id}), true, nil
}

func (r shipmentRepo) Insert(ctx context.Context, tx *database.Tx, client fw.ClientID, s shipment) error {
	if r.insertErr != nil {
		return r.insertErr
	}
	_, err := tx.Conn().Exec(ctx, "INSERT INTO shipments (id, client_id, version) VALUES ($1, $2, 1)", s.id, client.String())
	return err
}

func (shipmentRepo) Update(ctx context.Context, tx *database.Tx, client fw.ClientID, s shipment, v usecase.VersionCheck) (int64, error) {
	tag, err := tx.Conn().Exec(ctx, "UPDATE shipments SET version = $1 WHERE id = $2 AND client_id = $3 AND version = $4",
		v.Next, s.id, client.String(), v.Expected)
	return tag.RowsAffected(), err
}

func (shipmentRepo) Delete(context.Context, *database.Tx, fw.ClientID, shipment, usecase.VersionCheck) (int64, error) {
	return 0, errors.New("not used")
}

// dispatch is a use case whose Execute the test sets.
type dispatch struct {
	execute func(ctx context.Context, cx fw.Context, id string) (*usecase.Plan[shipmentEvent], error)
}

func (dispatch) Name() usecase.Name { return usecase.MustName("dispatch-shipment") }

func (dispatch) Validate(context.Context, fw.Context, string) error { return nil }

func (dispatch) Authorize(context.Context, fw.Context, usecase.Valid[string]) (usecase.Grant, error) {
	return usecase.Public(), nil
}

func (u dispatch) Execute(ctx context.Context, cx fw.Context, a usecase.Authorized[string], _ *database.DB) (*usecase.Plan[shipmentEvent], error) {
	return u.execute(ctx, cx, a.Command())
}

// ---- the application around the module --------------------------------------------------------

type env struct {
	meters   *metering.Meters
	runner   *usecase.Runner
	db       *database.DB
	events   *event.Factory
	boot     *fw.Boot
	clock    *fwtest.Clock
	logs     *syncBuffer
	platform *meteringtest.Platform
	cx       fw.Context
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

type envOptions struct {
	env      map[string]string
	meters   []metering.Meter
	platform metering.Platform   // nil: a meteringtest stand-in for "orders"
	noDB     bool                // build without metering.WithDatabase
	locks    []locks.BuildOption // build the locks module with these stores and give it to metering.WithLocks
	db       *database.DB        // the database to use (nil: a new one)
}

// startEnv starts an application "orders" with the outbox, a runner and the metering module.
func startEnv(t *testing.T, o envOptions) (*env, error) {
	t.Helper()
	db := o.db
	if db == nil {
		var err error
		if db, err = database.Open(t.Context(), "main", fwtest.NewDatabase(t).URL); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(db.Close)
	}
	e := &env{db: db, clock: fwtest.NewClock(testNow), logs: &syncBuffer{}, platform: meteringtest.New("orders")}
	vars := map[string]string{"APP_ENV": "test"}
	maps.Copy(vars, o.env)
	app := fw.New("orders", fw.WithEnvironment(vars), fw.WithConfigDir(t.TempDir()), fw.WithClock(e.clock),
		fw.WithLogger(slog.New(slog.NewTextHandler(e.logs, nil))), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
	outbox := usecase.Declare(app)
	meters := o.meters
	if meters == nil {
		meters = []metering.Meter{dispatched, rendered}
	}
	declared := metering.Declare(app, meters...)
	var lockDecl *locks.Declared
	if o.locks != nil {
		lockDecl = locks.Declare(app)
	}
	var platform metering.Platform = e.platform
	if o.platform != nil {
		platform = o.platform
	}
	running, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		e.boot, e.events = b, event.NewFactory(b.Clock(), b.Ids())
		runner, err := usecase.NewRunner(b, outbox, db)
		if err != nil {
			return nil, err
		}
		e.runner = runner
		opts := []metering.BuildOption{metering.WithPlatform(platform)}
		if !o.noDB {
			opts = append(opts, metering.WithDatabase(db))
		}
		if lockDecl != nil {
			all, err := locks.Build(ctx, b, lockDecl, o.locks...)
			if err != nil {
				return nil, err
			}
			opts = append(opts, metering.WithLocks(all))
		}
		e.meters, err = metering.Build(ctx, b, declared, opts...)
		return nil, err
	})
	if err != nil {
		return e, err
	}
	t.Cleanup(func() { _ = running.Shutdown() })
	e.cx = fw.ContextFor(fw.MustClientID("acme")).WithCorrelation(fw.MustCorrelationID("corr-1"))
	return e, nil
}

func newEnv(t *testing.T, o envOptions) *env {
	t.Helper()
	e, err := startEnv(t, o)
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	return e
}

func (e *env) define(t *testing.T, execute func(ctx context.Context, cx fw.Context, id string) (*usecase.Plan[shipmentEvent], error),
	opts ...usecase.DefineOption,
) *usecase.Defined[string, shipmentEvent] {
	t.Helper()
	d, err := usecase.Define(e.runner, dispatch{execute: execute}, opts...)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func (e *env) dispatched(cx fw.Context, id string) shipmentEvent {
	return shipmentEvent{Meta: e.events.Metadata(cx, shipmentDispatched, id), ID: id}
}

func (e *env) recorded(t *testing.T) []meteringtest.Usage {
	t.Helper()
	got, err := meteringtest.Recorded(t.Context(), e.db)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func (e *env) counter(name string, labels ...string) float64 {
	for _, f := range e.boot.Metrics().Snapshot().Families {
		if f.Name != name {
			continue
		}
		for _, s := range f.Samples {
			if strings.Join(s.LabelValues, ",") == strings.Join(labels, ",") {
				return s.Value
			}
		}
	}
	return 0
}

func problems(err error) []string {
	var se *fw.StartupError
	if !errors.As(err, &se) {
		return nil
	}
	out := make([]string, len(se.Problems))
	for i, p := range se.Problems {
		out[i] = p.Key + ": " + p.Message
	}
	return out
}
