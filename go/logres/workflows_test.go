package logres_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/logres/fakeplatform"
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/workflow"
)

type wfStartedEvt struct {
	Meta event.Metadata `json:"-"`
	Run  string         `json:"run"`
}

func (e wfStartedEvt) Metadata() event.Metadata { return e.Meta }

type wfStartUC struct {
	wf     *workflow.Workflows
	kind   workflow.Kind[struct{}, struct{}, string]
	events *event.Factory
}

func (wfStartUC) Name() usecase.Name                                   { return usecase.MustName("start-order-approval") }
func (wfStartUC) Validate(context.Context, fw.Context, struct{}) error { return nil }
func (wfStartUC) Authorize(context.Context, fw.Context, usecase.Valid[struct{}]) (usecase.Grant, error) {
	return usecase.Public(), nil
}

func (u wfStartUC) Execute(_ context.Context, cx fw.Context, _ usecase.Authorized[struct{}], _ *database.DB) (*usecase.Plan[wfStartedEvt], error) {
	started, err := workflow.Start(u.wf, cx, u.kind, struct{}{})
	if err != nil {
		return nil, err
	}
	ev := wfStartedEvt{Meta: u.events.Metadata(cx, event.MustType("orders:sales:approval:started"), started.ID()), Run: started.ID()}
	return usecase.NewPlan(ev, started.Step()), nil
}

func TestServeWorkflowsSyncsProcessDiagramEndedEventAndDeliversSignedJobs(t *testing.T) {
	ctx := t.Context()
	kind := workflow.NewKind[struct{}, struct{}, string](
		"order-approval",
		workflow.Description("Approves high-value orders"),
		workflow.InitialState("review"),
	)
	spec := workflow.Define(kind, func(struct{}) struct{} { return struct{}{} }).
		TxState("review", func(*workflow.TxContext[struct{}]) (workflow.Transition[struct{}], error) {
			return workflow.Complete("approved", struct{}{}), nil
		}, workflow.Label("Review order"), workflow.Terminal())

	var (
		outbox *usecase.Declared
		parts  *partitions.Declared
		wfDecl *workflow.Declared
		boot   *fw.Boot
		dbs    *database.Databases
		wf     *workflow.Workflows
		start  *usecase.Defined[struct{}, wfStartedEvt]
	)
	r, err := tryRig(t, rigOptions{
		dbURL: fwtest.NewDatabase(t).URL, migrate: true,
		env:           map[string]string{"FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL": "https://orders.example.com", "WORKFLOW_REPAIR_INTERVAL": "0s"},
		withDatabases: func(d *database.Databases) { dbs = d },
		declare: func(app *fw.App) {
			outbox = usecase.Declare(app)
			parts = partitions.Declare(app)
			wfDecl = workflow.Declare(app)
		},
		buildOpts: func(b *fw.Boot) []logres.BuildOption { boot = b; return nil },
		register: func(fc *logres.Platform) error {
			db, _ := dbs.Default()
			builtParts, err := partitions.Build(ctx, boot, parts, dbs, workflow.WithTables(partitions.DropAfter(90*24*time.Hour))...)
			if err != nil {
				return err
			}
			wf, err = wfDecl.Build(ctx, boot, db, builtParts)
			if err != nil {
				return err
			}
			if err := workflow.Register(wf, spec); err != nil {
				return err
			}
			if err := logres.ServeWorkflows(fc, wf); err != nil {
				return err
			}
			runner, err := usecase.NewRunner(boot, outbox, db)
			if err != nil {
				return err
			}
			start, err = usecase.Define(runner, wfStartUC{wf: wf, kind: kind, events: event.NewFactory(boot.Clock(), boot.Ids())})
			return err
		},
	})
	if err != nil {
		t.Fatalf("start rig: %v", err)
	}

	// Sync pushes both the workflow ended event type AND the Mermaid Process definition!
	if _, err := r.fc.Sync(ctx, logres.SyncApply); err != nil {
		t.Fatalf("sync: %v", err)
	}
	etSync, ok := r.platform.syncOf("event-types")
	if !ok || !strings.Contains(etSync.body, workflow.EndedType("orders")) {
		t.Errorf("expected synced event type %s, got ok=%v body=%s", workflow.EndedType("orders"), ok, etSync.body)
	}
	procSync, ok := r.platform.syncOf("processes")
	if !ok || !strings.Contains(procSync.body, workflow.ProcessCode("orders", "order-approval")) || !strings.Contains(procSync.body, "stateDiagram-v2") {
		t.Errorf("expected synced Mermaid Process %s, got ok=%v body=%s", workflow.ProcessCode("orders", "order-approval"), ok, procSync.body)
	}

	// Start a workflow and deliver its signed dispatch job to /fc/dispatch/workflows!
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_ann"))
	committed, err := start.Run(ctx, cx, struct{}{})
	if err != nil {
		t.Fatal(err)
	}
	ev, _ := committed.Event()
	var payload string
	if err := r.db().Pool().QueryRow(ctx,
		"SELECT payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND payload::jsonb->>'externalId' = $1", ev.Run,
	).Scan(&payload); err != nil {
		t.Fatal(err)
	}
	job, err := fakeplatform.JobFromOutbox(payload)
	if err != nil {
		t.Fatal(err)
	}
	req, err := fakeplatform.DeliverTo(ctx, "/fc", workflow.EndpointName, fakeplatform.Signing{Secret: testSecret, At: r.clock.Now()}, job)
	if err != nil {
		t.Fatal(err)
	}
	got := r.postRequest(req)
	if got.status != 200 || got.body != `{"ack":true}` {
		t.Fatalf("signed delivery failed: %d %s", got.status, got.body)
	}
	view, ok, err := wf.View(ctx, cx, ev.Run)
	if err != nil || !ok || view.State != workflow.StateCompleted {
		t.Fatalf("expected COMPLETED run, got ok=%v state=%s err=%v", ok, view.State, err)
	}

	// ServeWorkflows refuses WithLocalDelivery when the platform module is enabled.
	_, errLocal := tryRig(t, rigOptions{
		dbURL: fwtest.NewDatabase(t).URL, migrate: true,
		env:           map[string]string{"FLOWCATALYST_SUBSCRIPTION_TARGET_BASE_URL": "https://orders.example.com", "WORKFLOW_REPAIR_INTERVAL": "0s"},
		withDatabases: func(d *database.Databases) { dbs = d },
		declare: func(app *fw.App) {
			_ = usecase.Declare(app)
			parts = partitions.Declare(app)
			wfDecl = workflow.Declare(app)
		},
		buildOpts: func(b *fw.Boot) []logres.BuildOption { boot = b; return nil },
		register: func(fc *logres.Platform) error {
			db, _ := dbs.Default()
			builtParts, err := partitions.Build(ctx, boot, parts, dbs, workflow.WithTables(partitions.DropAfter(90*24*time.Hour))...)
			if err != nil {
				return err
			}
			wLocal, err := wfDecl.Build(ctx, boot, db, builtParts, workflow.WithLocalDelivery())
			if err != nil {
				return err
			}
			return logres.ServeWorkflows(fc, wLocal)
		},
	})
	if errLocal == nil || !strings.Contains(errLocal.Error(), "workflow.WithLocalDelivery") {
		t.Fatalf("expected refusal of WithLocalDelivery beside enabled platform, got %v", errLocal)
	}
}
