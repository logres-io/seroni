package workflow_test

import (
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/clientlifecycle"
	"seroni.logres.io/go/clientlifecycle/clientlifecycletest"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/workflow"
	"seroni.logres.io/go/workflow/workflowtest"
)

func TestClientLifecycleExportAndPurge(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dbURL := fwtest.NewDatabase(t).URL
	db, err := database.Open(ctx, "main", dbURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	if err := database.ApplyMigrations(ctx, db, []fw.MigrationSet{
		{Module: longrun.ModuleID, Files: longrun.Migrations()},
		{Module: clientlifecycle.ModuleID, Files: clientlifecycle.Migrations()},
	}, slog.New(slog.DiscardHandler)); err != nil {
		t.Fatal(err)
	}

	clock := fwtest.NewClock(t0)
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
			"LONGRUN_REPAIR_INTERVAL":     "0s",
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
	objDecl := objectstore.Declare(app)
	locksDecl := locks.Declare(app)
	lrDecl := longrun.Declare(app, webDecl)
	clDecl := clientlifecycle.Declare(app, webDecl, clientlifecycle.ExportPermission(fw.MustPermission("orders:client:data:export")))
	wfDecl := workflow.Declare(app)

	kind := workflow.NewKind[map[string]string, map[string]string, string](
		"lifecycle-wf",
		workflow.InitialState("wait"),
	)
	tok := workflow.NewToken[string]("done")
	spec := workflow.Define(kind, func(in map[string]string) map[string]string { return in }).
		WaitState("wait", func(m workflow.RunMeta, _ map[string]string) workflow.WaitSpec[map[string]string] {
			w := workflow.NewWait[map[string]string]()
			return workflow.OnSignal(w, tok.For(m.ID()), func(_ *workflow.SignalContext[map[string]string], v string) (workflow.Transition[map[string]string], error) {
				return workflow.Complete[map[string]string](v, nil), nil
			})
		}, workflow.Terminal())

	var (
		wf     *workflow.Workflows
		reg    *clientlifecycle.Registry
		parts  *partitions.Partitions
		clPlat *clientlifecycletest.Platform
		wfPlat *workflowtest.Platform
		runner *usecase.Runner
		events *event.Factory
		stores *objectstore.Stores
	)
	run, err := app.Start(ctx, func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		dbs, err := database.Connect(ctx, b, dbDecl)
		if err != nil {
			return nil, err
		}
		d, _ := dbs.Default()
		partOpts := append([]partitions.Option{
			partitions.WithTable(longrun.Table(partitions.DropAfter(90 * 24 * time.Hour))),
		}, workflow.WithTables(partitions.DropAfter(90*24*time.Hour))...)
		parts, err = partitions.Build(ctx, b, partDecl, dbs, partOpts...)
		if err != nil {
			return nil, err
		}
		stores, err = objectstore.Build(ctx, b, objDecl, objectstore.WithStore("exports", objectstore.Memory()), objectstore.DefaultStore("exports"))
		if err != nil {
			return nil, err
		}
		if _, err := locks.Build(ctx, b, locksDecl, locks.WithStore("main", locks.Memory())); err != nil {
			return nil, err
		}
		runs, err := lrDecl.Build(ctx, b, d, parts, longrun.WithObjectStores(stores))
		if err != nil {
			return nil, err
		}
		if err := runs.DeliverTo("orders", "https://orders.test/fc/dispatch/long-runs"); err != nil {
			return nil, err
		}
		runner, err = usecase.NewRunner(b, outboxDecl, d)
		if err != nil {
			return nil, err
		}
		events = event.NewFactory(b.Clock(), b.Ids())
		reg, err = clDecl.Build(ctx, b, d, runner, runs, clientlifecycle.ExportStore(stores, "exports"), clientlifecycle.ObjectStores(stores))
		if err != nil {
			return nil, err
		}
		wf, err = wfDecl.Build(ctx, b, d, parts)
		if err != nil {
			return nil, err
		}
		if err := workflow.Register(wf, spec); err != nil {
			return nil, err
		}
		if err := wf.DeliverTo("orders", "https://orders.test/fc/dispatch/workflows"); err != nil {
			return nil, err
		}
		if err := wf.RegisterClientLifecycle(reg); err != nil {
			return nil, err
		}
		clPlat, err = clientlifecycletest.New(reg, runs, d, clock, "orders")
		if err != nil {
			return nil, err
		}
		wfPlat = workflowtest.New(wf, d, clock)
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	if wf == nil || reg == nil || parts == nil || clPlat == nil || wfPlat == nil || runner == nil || events == nil || stores == nil {
		t.Fatal("test rig did not initialize")
	}

	stepDef, err := usecase.Define(runner, usecase.MustName("test-workflow-step"), runStepUC{events: events})
	if err != nil {
		t.Fatal(err)
	}

	acme := fw.MustClientID("acme")
	beta := fw.MustClientID("beta")
	clPlat.Serve(acme)
	clPlat.Serve(beta)
	if _, err := clPlat.Run(ctx); err != nil {
		t.Fatal(err)
	}

	// Start active workflow runs for both acme and beta.
	cxAcme := fw.ContextFor(acme).WithPrincipal(fw.MustPrincipalID("usr_1")).WithPermissions(fw.MustPermission("orders:client:data:export"))
	cxBeta := fw.ContextFor(beta).WithPrincipal(fw.MustPrincipalID("usr_2"))
	startedA, err := workflow.Start(wf, cxAcme, kind, map[string]string{"note": "a"}, workflow.Unique("ord_a"), workflow.Attr("order_id", "ord_a"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := stepDef.Run(ctx, cxAcme, runStepCmd{subject: startedA.ID(), step: startedA.Step()}); err != nil {
		t.Fatal(err)
	}
	startedB, err := workflow.Start(wf, cxBeta, kind, map[string]string{"note": "b"}, workflow.Unique("ord_b"), workflow.Attr("order_id", "ord_b"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := stepDef.Run(ctx, cxBeta, runStepCmd{subject: startedB.ID(), step: startedB.Step()}); err != nil {
		t.Fatal(err)
	}
	if _, err := wfPlat.Run(ctx); err != nil {
		t.Fatal(err)
	}

	// 1. Export acme's workflow runs via clientlifecycle.
	if _, err := reg.StartExport(ctx, cxAcme); err != nil {
		t.Fatal(err)
	}
	if _, err := clPlat.Run(ctx); err != nil {
		t.Fatal(err)
	}
	exp, found, err := reg.LatestExport(ctx, cxAcme)
	if err != nil || !found || exp.Run.State != longrun.Succeeded {
		t.Fatalf("latest export: %+v found=%v err=%v", exp, found, err)
	}
	store, ok := stores.Default()
	if !ok || store == nil {
		t.Fatal("missing exports store")
	}
	var exportedNDJSON string
	for _, f := range exp.Files {
		if f.Hook == "workflows" && strings.HasPrefix(f.Name, "runs-") {
			data, foundObj, err := store.Get(ctx, f.Key)
			if err != nil || !foundObj {
				t.Fatalf("get export %s: found=%v err=%v", f.Key, foundObj, err)
			}
			exportedNDJSON = string(data)
		}
	}
	if !strings.Contains(exportedNDJSON, startedA.ID()) || !strings.Contains(exportedNDJSON, "lifecycle-wf") {
		t.Fatalf("expected exported workflow NDJSON to contain %q, got %q", startedA.ID(), exportedNDJSON)
	}

	// 2. Offboard and purge acme; verify all 6 fw_workflow_* tables are empty for acme while beta is untouched.
	clPlat.Offboard(acme, clock.Now().Add(35*24*time.Hour))
	if _, err := clPlat.Run(ctx); err != nil {
		t.Fatal(err)
	}
	clock.Advance(36 * 24 * time.Hour)
	if err := parts.Pass(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := clPlat.Run(ctx); err != nil {
		t.Fatal(err)
	}

	tables := []string{
		"fw_workflow_runs",
		"fw_workflow_transitions",
		"fw_workflow_resumes",
		"fw_workflow_attributes",
		"fw_workflow_unique_keys",
		"fw_workflow_waits",
	}
	for _, tbl := range tables {
		var acmeCount int
		if err := db.Pool().QueryRow(ctx, "SELECT COUNT(*) FROM "+tbl+" WHERE client_id = 'acme'").Scan(&acmeCount); err != nil {
			t.Fatalf("count acme in %s: %v", tbl, err)
		}
		if acmeCount != 0 {
			t.Fatalf("expected 0 acme rows in %s after purge, got %d", tbl, acmeCount)
		}
	}
	var betaRuns int
	if err := db.Pool().QueryRow(ctx, "SELECT COUNT(*) FROM fw_workflow_runs WHERE client_id = 'beta'").Scan(&betaRuns); err != nil {
		t.Fatal(err)
	}
	if betaRuns != 1 {
		t.Fatalf("expected beta workflow run to remain untouched, got %d", betaRuns)
	}
}
