package workflowadmin_test

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/workflow"
	"seroni.logres.io/go/workflow/workflowadmin"
	"seroni.logres.io/go/workflow/workflowtest"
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
			{Module: workflow.ModuleID, Files: workflow.Migrations()},
		}, slog.New(slog.DiscardHandler))
	}))
}

type testResolver struct{}

func (testResolver) Resolve(r *http.Request) (fw.Context, error) {
	client := r.Header.Get("X-Client")
	if client == "" {
		return fw.Context{}, httpfw.Unauthenticated("sign in")
	}
	cx := fw.ContextFor(fw.MustClientID(client)).WithPrincipal(fw.MustPrincipalID("usr_admin"))
	if r.Header.Get("X-Tier") == "ANCHOR" {
		cx = cx.WithTier(fw.TierAnchor)
	}
	var perms []fw.Permission
	for p := range strings.FieldsSeq(r.Header.Get("X-Permissions")) {
		perms = append(perms, fw.MustPermission(p))
	}
	return cx.WithPermissions(perms...), nil
}

type startEvt struct {
	Meta event.Metadata `json:"-"`
	ID   string         `json:"id"`
}

func (e startEvt) Metadata() event.Metadata { return e.Meta }

type startUC struct {
	wf     *workflow.Workflows
	kind   workflow.Kind[map[string]string, map[string]string, string]
	events *event.Factory
}

func (startUC) Name() usecase.Name                                            { return usecase.MustName("start-admin-test") }
func (startUC) Validate(context.Context, fw.Context, map[string]string) error { return nil }
func (startUC) Authorize(context.Context, fw.Context, usecase.Valid[map[string]string]) (usecase.Grant, error) {
	return usecase.Public(), nil
}

func (u startUC) Execute(_ context.Context, cx fw.Context, a usecase.Authorized[map[string]string], _ *database.DB) (*usecase.Plan[startEvt], error) {
	started, err := workflow.Start(u.wf, cx, u.kind, a.Command(), workflow.Attr("order_id", "ord_123"))
	if err != nil {
		return nil, err
	}
	return usecase.NewPlan(startEvt{Meta: u.events.Metadata(cx, event.MustType("orders:wf:test:started"), started.ID()), ID: started.ID()}, started.Step()), nil
}

func TestWorkflowAdminOperationsAndRBAC(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dbURL := fwtest.NewDatabase(t).URL
	clock := fwtest.NewClock(time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC))

	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "application.yaml"), []byte("database:\n  instances:\n    main:\n      url: set-by-test\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	app := fw.New("orders",
		fw.WithEnvironment(map[string]string{
			"APP_ENV":                     "test",
			"HTTP_PORT":                   "0",
			"DATABASE_INSTANCES_MAIN_URL": dbURL,
			"WORKFLOW_REPAIR_INTERVAL":    "0s",
		}),
		fw.WithConfigDir(dir),
		fw.WithClock(clock),
		fw.WithLogger(slog.New(slog.DiscardHandler)),
		fw.WithOutput(io.Discard, io.Discard),
	)
	dbDecl := database.Declare(app)
	webDecl := httpfw.Declare(app)
	outboxDecl := usecase.Declare(app)
	partDecl := partitions.Declare(app)
	wfDecl := workflow.Declare(app)
	admDecl := admin.Declare(webDecl, fw.MustApplicationCode("orders"))
	wfAdmDecl := workflowadmin.Declare(webDecl, admDecl, fw.MustApplicationCode("orders"))

	kind := workflow.NewKind[map[string]string, map[string]string, string](
		"order-review",
		workflow.InitialState("wait"),
		workflow.AllowOperatorSignal(),
	)
	sigTok := workflow.NewToken[map[string]string]("review-done")
	spec := workflow.Define(kind, func(in map[string]string) map[string]string { return in }).
		WaitState("wait", func(m workflow.RunMeta, _ map[string]string) workflow.WaitSpec[map[string]string] {
			w := workflow.NewWait[map[string]string]()
			return workflow.OnSignal(w, sigTok.For(m.ID()), func(*workflow.SignalContext[map[string]string], map[string]string) (workflow.Transition[map[string]string], error) {
				return workflow.Complete[map[string]string]("ok", nil), nil
			})
		}, workflow.Label("Awaiting review"), workflow.Terminal())

	var handler http.Handler
	var start *usecase.Defined[map[string]string, startEvt]
	var plat *workflowtest.Platform

	run, err := app.Start(ctx, func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		dbs, err := database.Connect(ctx, b, dbDecl)
		if err != nil {
			return nil, err
		}
		db, _ := dbs.Default()
		parts, err := partitions.Build(ctx, b, partDecl, dbs, workflow.WithTables(partitions.DropAfter(90*24*time.Hour))...)
		if err != nil {
			return nil, err
		}
		wf, err := wfDecl.Build(ctx, b, db, parts)
		if err != nil {
			return nil, err
		}
		if err := wf.DeliverTo("orders", "https://orders.example.com/fc/dispatch/workflows"); err != nil {
			return nil, err
		}
		if err := workflow.Register(wf, spec); err != nil {
			return nil, err
		}
		admRoutes, err := admDecl.Build(b)
		if err != nil {
			return nil, err
		}
		srv, err := httpfw.NewServer(b, webDecl, []*httpfw.Routes{admRoutes, wfAdmDecl.Build(wf)}, httpfw.WithResolver(testResolver{}))
		if err != nil {
			return nil, err
		}
		handler = srv.Handler()
		runner, err := usecase.NewRunner(b, outboxDecl, db)
		if err != nil {
			return nil, err
		}
		start, err = usecase.Define(runner, startUC{wf: wf, kind: kind, events: event.NewFactory(b.Clock(), b.Ids())})
		if err != nil {
			return nil, err
		}
		plat = workflowtest.New(wf, db, clock)
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	if start == nil || plat == nil || handler == nil {
		t.Fatal("test rig did not initialize")
	}

	// Start a run for acme and advance to WAITING.
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_1"))
	committed, err := start.Run(ctx, cx, map[string]string{"secretNote": "internal"})
	if err != nil {
		t.Fatal(err)
	}
	ev, _ := committed.Event()
	if _, err := plat.Run(ctx); err != nil {
		t.Fatal(err)
	}

	call := func(method, path, client, tier, perms, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, bytes.NewBufferString(body))
		req.Header.Set("X-Client", client)
		if tier != "" {
			req.Header.Set("X-Tier", tier)
		}
		req.Header.Set("X-Permissions", perms)
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}

	appCode := fw.MustApplicationCode("orders")
	// List by attribute filter.
	rec := call(http.MethodGet, "/api/admin/workflows?attr=order_id=ord_123", "acme", "", workflowadmin.View(appCode), "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), ev.ID) {
		t.Fatalf("list by attr: %d %s", rec.Code, rec.Body.String())
	}
	// Detail includes run-highlighted Mermaid, NOT payload!
	rec = call(http.MethodGet, "/api/admin/workflows/"+ev.ID, "acme", "", workflowadmin.View(appCode), "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "stateDiagram-v2") || strings.Contains(rec.Body.String(), "secretNote") {
		t.Fatalf("detail response unexpected: %d %s", rec.Code, rec.Body.String())
	}
	// Payload denied without inspect-payload permission.
	rec = call(http.MethodGet, "/api/admin/workflows/"+ev.ID+"/payload", "acme", "", workflowadmin.View(appCode), "")
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 without inspect-payload, got %d", rec.Code)
	}
	// Payload succeeds with inspect-payload and carries Cache-Control: no-store!
	rec = call(http.MethodGet, "/api/admin/workflows/"+ev.ID+"/payload", "acme", "", workflowadmin.InspectPayload(appCode), "")
	if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" || !strings.Contains(rec.Body.String(), "secretNote") {
		t.Fatalf("payload reveal unexpected: %d cc=%q body=%s", rec.Code, rec.Header().Get("Cache-Control"), rec.Body.String())
	}
	// Cross-client denied for client-tier viewer, allowed for ANCHOR operator!
	rec = call(http.MethodGet, "/api/admin/workflows/"+ev.ID, "globex", "", workflowadmin.View(appCode), "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for other client, got %d", rec.Code)
	}
	rec = call(http.MethodGet, "/api/admin/workflows/"+ev.ID, "globex", "ANCHOR", workflowadmin.View(appCode), "")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for ANCHOR operator across clients, got %d", rec.Code)
	}
	// Cancel via admin operation.
	rec = call(http.MethodPost, "/api/admin/workflows/"+ev.ID+"/cancel", "acme", "", workflowadmin.Cancel(appCode), `{"reason":"support cancel"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("cancel: %d %s", rec.Code, rec.Body.String())
	}
	var view workflow.RunView
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil || !view.CancelRequested {
		t.Fatalf("expected cancelRequested=true, got %+v (%v)", view, err)
	}
}
