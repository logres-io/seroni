package outbox_test

import (
	"context"
	"encoding/json/v2"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/outbox"
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/workflow"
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
			{Module: longrun.ModuleID, Files: longrun.Migrations()},
			{Module: workflow.ModuleID, Files: workflow.Migrations()},
		}, slog.New(slog.DiscardHandler))
	}))
}

type noopEvent struct {
	Meta  event.Metadata `json:"-"`
	Value string         `json:"value"`
}

func (e noopEvent) Metadata() event.Metadata { return e.Meta }

type runPlanCmd struct {
	steps []usecase.Step
	jobs  []usecase.DispatchJob
}

type runPlanUC struct {
	events *event.Factory
}

func (runPlanUC) Name() usecase.Name { return usecase.MustName("test-outbox-step") }

func (runPlanUC) Validate(context.Context, fw.Context, runPlanCmd) error { return nil }

func (runPlanUC) Authorize(context.Context, fw.Context, usecase.Valid[runPlanCmd]) (usecase.Grant, error) {
	return usecase.Public(), nil
}

func (u runPlanUC) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[runPlanCmd], _ *database.DB) (*usecase.Plan[noopEvent], error) {
	ev := noopEvent{
		Meta:  u.events.Metadata(cx, event.MustType("orders:sales:order:created"), "orders.order.ord_1"),
		Value: "ok",
	}
	plan := usecase.NewPlan(ev, cmd.Command().steps...)
	for _, j := range cmd.Command().jobs {
		plan.Dispatch(j)
	}
	return plan, nil
}

type testRig struct {
	t      *testing.T
	db     *database.DB
	clock  *fwtest.Clock
	runner *usecase.Runner
	worker *outbox.Worker
	runs   *longrun.Runs
	wf     *workflow.Workflows
	events *event.Factory
}

type wfInput struct {
	OrderID string `json:"orderId"`
}
type wfData struct {
	OrderID string `json:"orderId"`
	Steps   int    `json:"steps"`
}
type wfOutput struct {
	Done bool `json:"done"`
}

var testWFKind = workflow.NewKind[wfInput, wfData, wfOutput]("standalone-order", workflow.InitialState("prepare"))

type lrParams struct {
	Total int `json:"total"`
}
type lrCheck struct {
	Done int `json:"done"`
}
type lrResult struct {
	Sum int `json:"sum"`
}

var testLRKind = longrun.NewKind[lrParams, lrCheck, lrResult]("standalone-batch")

func newRig(t *testing.T, envName string, workerOpts ...outbox.Option) *testRig {
	t.Helper()
	ctx := t.Context()
	dbURL := fwtest.NewDatabase(t).URL
	now := time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)
	clock := fwtest.NewClock(now)

	dir := t.TempDir()
	yaml := "database:\n  instances:\n    main:\n      url: set-by-the-test\n"
	if err := os.WriteFile(filepath.Join(dir, "application.yaml"), []byte(yaml), 0o600); err != nil {
		t.Fatal(err)
	}

	app := fw.New("orders",
		fw.WithEnvironment(map[string]string{
			"APP_ENV":                     envName,
			"DATABASE_INSTANCES_MAIN_URL": dbURL,
			"LONGRUN_REPAIR_INTERVAL":     "0s",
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
	lrDecl := longrun.Declare(app, webDecl)
	wfDecl := workflow.Declare(app)

	r := &testRig{t: t, clock: clock}
	opts := append([]outbox.Option{outbox.WithoutLoops()}, workerOpts...)
	handle, err := app.Start(ctx, func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		dbs, derr := database.Connect(ctx, b, dbDecl)
		if derr != nil {
			return nil, derr
		}
		db, _ := dbs.Default()
		partOpts := append([]partitions.Option{partitions.WithTable(longrun.Table(partitions.DropAfter(30 * 24 * time.Hour)))},
			workflow.WithTables(partitions.DropAfter(30*24*time.Hour))...)
		parts, perr := partitions.Build(ctx, b, partDecl, dbs, partOpts...)
		if perr != nil {
			return nil, perr
		}
		runner, rerr := usecase.NewRunner(b, outboxDecl, db)
		if rerr != nil {
			return nil, rerr
		}
		runs, lerr := lrDecl.Build(ctx, b, db, parts)
		if lerr != nil {
			return nil, lerr
		}
		wf, werr := wfDecl.Build(ctx, b, db, parts)
		if werr != nil {
			return nil, werr
		}
		worker, oerr := outbox.Build(b, outboxDecl, db, opts...)
		if oerr != nil {
			return nil, oerr
		}
		if err := worker.ServeLongRuns(runs); err != nil {
			return nil, err
		}
		if err := worker.ServeWorkflows(wf); err != nil {
			return nil, err
		}
		r.db = db
		r.runner = runner
		r.worker = worker
		r.runs = runs
		r.wf = wf
		r.events = event.NewFactory(b.Clock(), b.Ids())
		return nil, nil
	})
	if err != nil {
		t.Fatalf("start rig: %v", err)
	}
	t.Cleanup(func() { _ = handle.Shutdown() })
	return r
}

func (r *testRig) runPlan(cx fw.Context, cmd runPlanCmd) {
	r.t.Helper()
	def, err := usecase.Define(r.runner, runPlanUC{events: r.events})
	if err != nil {
		r.t.Fatal(err)
	}
	if _, err := def.Run(r.t.Context(), cx, cmd); err != nil {
		r.t.Fatalf("usecase run failed: %v", err)
	}
}

func TestDispatchTimerDeferRetryAndExpiry(t *testing.T) {
	t.Parallel()
	r := newRig(t, "production",
		outbox.Backoff(10*time.Second, time.Minute),
		outbox.MaxRetries(3),
	)

	var seen atomic.Int32
	if err := r.worker.OnDispatch("reminders", func(_ context.Context, _ fw.Context, _ outbox.DispatchDelivery) (outbox.DispatchResult, error) {
		n := seen.Add(1)
		if n == 1 {
			return outbox.Defer{Delay: 30 * time.Second, Reason: "not ready"}, nil
		}
		return outbox.Ack{}, nil
	}); err != nil {
		t.Fatal(err)
	}

	cx, err := fw.NewContext(fw.MustClientID("acme"), fw.MustCorrelationID("corr-timer"))
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()

	futureAt := r.clock.Now().Add(2 * time.Minute)
	expiredAt := r.clock.Now().Add(-time.Second)

	j1, err := usecase.NewDispatchJob("orders:sales:order:remind", r.worker.DispatchTarget("reminders"),
		usecase.JSONPayload(map[string]string{"orderId": "1"}),
		usecase.ScheduledFor(futureAt))
	if err != nil {
		t.Fatal(err)
	}
	j2, err := usecase.NewDispatchJob("orders:sales:order:expired", r.worker.DispatchTarget("reminders"),
		usecase.JSONPayload(map[string]string{"orderId": "2"}),
		usecase.ExpiresAt(expiredAt))
	if err != nil {
		t.Fatal(err)
	}

	r.runPlan(cx, runPlanCmd{jobs: []usecase.DispatchJob{j1, j2}})

	// Poll immediately: event + audit handled, expired job dead-lettered, future timer NOT claimed.
	n, err := r.worker.PollOnce(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if n != 3 { // EVENT + AUDIT_LOG + expired DISPATCH_JOB
		t.Fatalf("claimed = %d, want 3", n)
	}
	if seen.Load() != 0 {
		t.Fatalf("handler called %d times before scheduledFor", seen.Load())
	}

	// Advance +2m: future timer fires and returns Defer(+30s).
	r.clock.Advance(2 * time.Minute)
	n, err = r.worker.PollOnce(ctx)
	if err != nil || n != 1 {
		t.Fatalf("poll at +2m: n=%d err=%v", n, err)
	}
	if seen.Load() != 1 {
		t.Fatalf("seen = %d, want 1", seen.Load())
	}

	// +15s: still deferred.
	r.clock.Advance(15 * time.Second)
	n, err = r.worker.PollOnce(ctx)
	if err != nil || n != 0 {
		t.Fatalf("poll at +2m15s: n=%d err=%v, want 0", n, err)
	}

	// +20s (total +35s): fires and acks.
	r.clock.Advance(20 * time.Second)
	n, err = r.worker.PollOnce(ctx)
	if err != nil || n != 1 {
		t.Fatalf("poll at +2m35s: n=%d err=%v", n, err)
	}
	if seen.Load() != 2 {
		t.Fatalf("seen = %d, want 2", seen.Load())
	}

	// Verify expired job is status=2 with EXPIRED, timer + event + audit are status=1.
	var deadCount, handledCount int
	if err := r.db.Pool().QueryRow(ctx, `SELECT count(*) FROM outbox_messages WHERE status = 2 AND error_message = 'EXPIRED'`).Scan(&deadCount); err != nil {
		t.Fatal(err)
	}
	if err := r.db.Pool().QueryRow(ctx, `SELECT count(*) FROM outbox_messages WHERE status = 1`).Scan(&handledCount); err != nil {
		t.Fatal(err)
	}
	if deadCount != 1 || handledCount != 3 {
		t.Fatalf("dead=%d handled=%d, want 1 and 3", deadCount, handledCount)
	}
}

func TestProductionStandaloneLongRunAndWorkflow(t *testing.T) {
	t.Parallel()
	// Runs explicitly under APP_ENV=production with zero FlowCatalyst platform!
	r := newRig(t, "production")
	ctx := t.Context()

	// Register a 2-step long-running operation.
	if err := longrun.Handle(r.runs, testLRKind, func(_ context.Context, _ fw.Context, s *longrun.Step[lrParams, lrCheck, lrResult]) (longrun.Outcome[lrCheck, lrResult], error) {
		if s.Checkpoint.Done == 0 {
			return s.Continue(lrCheck{Done: 1}, longrun.Progress{Done: 1, Total: int64(s.Params.Total)}), nil
		}
		return s.Done(lrResult{Sum: s.Params.Total * 10}), nil
	}); err != nil {
		t.Fatal(err)
	}

	// Register a 2-state workflow with a 5-minute sleep.
	spec := workflow.Define(testWFKind, func(in wfInput) wfData {
		return wfData{OrderID: in.OrderID}
	}).
		TxState("prepare", func(s *workflow.TxContext[wfData]) (workflow.Transition[wfData], error) {
			s.Data.Steps = 1
			return workflow.Sleep(5*time.Minute, "finish", s.Data), nil
		}, workflow.TransitionsTo("finish")).
		TxState("finish", func(s *workflow.TxContext[wfData]) (workflow.Transition[wfData], error) {
			s.Data.Steps++
			return workflow.Complete(wfOutput{Done: true}, s.Data), nil
		}, workflow.Terminal())
	if err := workflow.Register(r.wf, spec); err != nil {
		t.Fatal(err)
	}

	var endedEvents []string
	var mu sync.Mutex
	if err := r.worker.OnEvent("orders:*", func(_ context.Context, _ fw.Context, e outbox.EventDelivery) error {
		mu.Lock()
		endedEvents = append(endedEvents, e.Type)
		mu.Unlock()
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	cx, err := fw.NewContext(fw.MustClientID("acme"), fw.MustCorrelationID("corr-prod"))
	if err != nil {
		t.Fatal(err)
	}

	startedLR, err := longrun.Start(r.runs, cx, testLRKind, lrParams{Total: 2})
	if err != nil {
		t.Fatal(err)
	}
	startedWF, err := workflow.Start(r.wf, cx, testWFKind, wfInput{OrderID: "ord_9"})
	if err != nil {
		t.Fatal(err)
	}

	r.runPlan(cx, runPlanCmd{steps: []usecase.Step{startedLR.Step(), startedWF.Step()}})

	// Drain initial due rows (longrun completes; workflow sleeps 5m).
	for range 10 {
		n, perr := r.worker.PollOnce(ctx)
		if perr != nil {
			t.Fatal(perr)
		}
		if n == 0 {
			break
		}
	}

	// Advance clock by 5 minutes so the workflow sleep wakes and finishes.
	r.clock.Advance(5 * time.Minute)
	for range 10 {
		n, perr := r.worker.PollOnce(ctx)
		if perr != nil {
			t.Fatal(perr)
		}
		if n == 0 {
			break
		}
	}

	// Verify long-run succeeded with expected result.
	lrView, ok, err := r.runs.Read(ctx, cx, startedLR.ID())
	if err != nil || !ok {
		t.Fatalf("read longrun: ok=%v err=%v", ok, err)
	}
	if lrView.State != longrun.Succeeded {
		t.Fatalf("longrun state = %s, want SUCCEEDED", lrView.State)
	}
	var gotLR lrResult
	if err := json.Unmarshal(lrView.Result, &gotLR); err != nil || gotLR.Sum != 20 {
		t.Fatalf("longrun result = %s (err=%v), want sum=20", string(lrView.Result), err)
	}

	// Verify workflow completed.
	wfView, ok, err := r.wf.View(ctx, cx, startedWF.ID())
	if err != nil || !ok {
		t.Fatalf("read workflow: ok=%v err=%v", ok, err)
	}
	if wfView.State != workflow.StateCompleted {
		t.Fatalf("workflow state = %s, want COMPLETED", wfView.State)
	}

	// Verify wildcard OnEvent received the ended events.
	mu.Lock()
	gotCount := len(endedEvents)
	mu.Unlock()
	if gotCount < 3 {
		t.Fatalf("expected at least 3 matched orders:* events (order created + longrun ended + workflow ended), got %d: %v", gotCount, endedEvents)
	}
}

func TestRecoverStuckAndPruneAndRetries(t *testing.T) {
	t.Parallel()
	r := newRig(t, "production",
		outbox.Lease(1*time.Minute),
		outbox.Retention(24*time.Hour),
		outbox.Backoff(5*time.Second, 20*time.Second),
		outbox.MaxRetries(2),
	)
	ctx := t.Context()

	var attempts atomic.Int32
	if err := r.worker.OnDispatch("flaky", func(_ context.Context, _ fw.Context, _ outbox.DispatchDelivery) (outbox.DispatchResult, error) {
		attempts.Add(1)
		return nil, errors.New("temporary downstream outage")
	}); err != nil {
		t.Fatal(err)
	}

	cx, err := fw.NewContext(fw.MustClientID("acme"), fw.MustCorrelationID("corr-retry"))
	if err != nil {
		t.Fatal(err)
	}
	j, err := usecase.NewDispatchJob("orders:sales:order:flaky", r.worker.DispatchTarget("flaky"), usecase.JSONPayload(map[string]string{}))
	if err != nil {
		t.Fatal(err)
	}
	r.runPlan(cx, runPlanCmd{jobs: []usecase.DispatchJob{j}})

	// Attempt 1 fails -> deferred by 5s.
	if _, err := r.worker.PollOnce(ctx); err != nil {
		t.Fatal(err)
	}
	r.clock.Advance(6 * time.Second)
	// Attempt 2 fails -> hits MaxRetries(2) -> dead-lettered.
	if _, err := r.worker.PollOnce(ctx); err != nil {
		t.Fatal(err)
	}
	if attempts.Load() != 2 {
		t.Fatalf("attempts = %d, want 2", attempts.Load())
	}
	var status int16
	if err := r.db.Pool().QueryRow(ctx, `SELECT status FROM outbox_messages WHERE type = 'DISPATCH_JOB'`).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != 2 {
		t.Fatalf("status = %d, want 2 (dead-letter)", status)
	}

	// Simulate stuck status=9 row older than lease and verify RecoverStuck resets it.
	if _, err := r.db.Pool().Exec(ctx,
		`UPDATE outbox_messages SET status = 9, updated_at = $1 WHERE type = 'DISPATCH_JOB'`,
		r.clock.Now().Add(-2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	recovered, err := r.worker.RecoverStuck(ctx)
	if err != nil || recovered != 1 {
		t.Fatalf("RecoverStuck = (%d, %v), want (1, nil)", recovered, err)
	}

	// Advance past retention and verify Prune removes handled (status=1) rows.
	r.clock.Advance(25 * time.Hour)
	pruned, err := r.worker.Prune(ctx)
	if err != nil || pruned < 2 {
		t.Fatalf("Prune = (%d, %v), want >=2", pruned, err)
	}
}

func TestPoisonPayloadMessageGroupOrderDeferBudgetAndLeaseFencing(t *testing.T) {
	t.Parallel()
	r := newRig(t, "production",
		outbox.Lease(1*time.Minute),
		outbox.Backoff(5*time.Second, 20*time.Second),
		outbox.MaxRetries(2),
	)
	ctx := t.Context()

	var mu sync.Mutex
	var delivered []string
	var deferCalls atomic.Int32

	if err := r.worker.OnDispatch("safe", func(_ context.Context, _ fw.Context, d outbox.DispatchDelivery) (outbox.DispatchResult, error) {
		mu.Lock()
		delivered = append(delivered, d.Code)
		mu.Unlock()
		return outbox.Ack{}, nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := r.worker.OnDispatch("poll", func(_ context.Context, _ fw.Context, _ outbox.DispatchDelivery) (outbox.DispatchResult, error) {
		if deferCalls.Add(1) <= 4 {
			return outbox.Defer{Delay: 10 * time.Second, Reason: "waiting"}, nil
		}
		return outbox.Ack{}, nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := r.worker.OnEvent("orders:*", func(_ context.Context, _ fw.Context, ev outbox.EventDelivery) error {
		mu.Lock()
		delivered = append(delivered, "ev:"+ev.Subject)
		mu.Unlock()
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	// 1. Poison non-JSON DISPATCH_JOB must NOT crash CLAIM_SQL for other rows
	t0 := r.clock.Now()
	if _, err := r.db.Pool().Exec(ctx,
		`INSERT INTO outbox_messages (id, type, message_group, payload, status, retry_count, created_at, updated_at)
		 VALUES ('01POISON000000000000000001', 'DISPATCH_JOB', NULL, '{bad-json', 0, 0, $1, $1),
		        ('01VALID0000000000000000002', 'DISPATCH_JOB', NULL, '{"code":"good-job","targetUrl":"http://standalone.invalid/dispatch/safe","payload":"{}"}', 0, 0, $2, $2)`,
		t0.Add(-time.Millisecond), t0); err != nil {
		t.Fatal(err)
	}
	n, err := r.worker.PollOnce(ctx)
	if err != nil || n != 2 {
		t.Fatalf("PollOnce with poison row = (%d, %v), want (2, nil)", n, err)
	}
	var poisonStatus int16
	if err := r.db.Pool().QueryRow(ctx, `SELECT status FROM outbox_messages WHERE id = '01POISON000000000000000001'`).Scan(&poisonStatus); err != nil {
		t.Fatal(err)
	}
	if poisonStatus != 2 {
		t.Fatalf("poison status = %d, want 2 (dead-letter)", poisonStatus)
	}

	// 2. Per-message_group FIFO & exclusivity: two rows in same group run one per poll in order
	delivered = nil
	if _, err := r.db.Pool().Exec(ctx,
		`INSERT INTO outbox_messages (id, type, message_group, payload, status, retry_count, created_at, updated_at)
		 VALUES ('01GRP000000000000000000001', 'EVENT', 'order:42', '{"type":"orders:created","subject":"first","source":"s","data":"{}"}', 0, 0, $1, $1),
		        ('01GRP000000000000000000002', 'EVENT', 'order:42', '{"type":"orders:cancelled","subject":"second","source":"s","data":"{}"}', 0, 0, $2, $2)`,
		t0.Add(-time.Millisecond), t0); err != nil {
		t.Fatal(err)
	}
	if n, err := r.worker.PollOnce(ctx); err != nil || n != 1 {
		t.Fatalf("first group poll = (%d, %v), want (1, nil)", n, err)
	}
	if n, err := r.worker.PollOnce(ctx); err != nil || n != 1 {
		t.Fatalf("second group poll = (%d, %v), want (1, nil)", n, err)
	}
	if len(delivered) != 2 || delivered[0] != "ev:first" || delivered[1] != "ev:second" {
		t.Fatalf("delivered order = %v, want [ev:first ev:second]", delivered)
	}

	// 3. Legitimate Defer does NOT burn retry_count (4 defers with MaxRetries=2 still succeeds)
	if _, err := r.db.Pool().Exec(ctx,
		`INSERT INTO outbox_messages (id, type, message_group, payload, status, retry_count, created_at, updated_at)
		 VALUES ('01DEFER0000000000000000001', 'DISPATCH_JOB', NULL, '{"code":"poll","targetUrl":"http://standalone.invalid/dispatch/poll","payload":"{}"}', 0, 0, $1, $1)`,
		r.clock.Now()); err != nil {
		t.Fatal(err)
	}
	for range 4 {
		if n, err := r.worker.PollOnce(ctx); err != nil || n != 1 {
			t.Fatalf("defer poll = (%d, %v), want (1, nil)", n, err)
		}
		r.clock.Advance(10 * time.Second)
	}
	if n, err := r.worker.PollOnce(ctx); err != nil || n != 1 {
		t.Fatalf("final poll = (%d, %v), want (1, nil)", n, err)
	}
	var deferStatus, deferRetries int16
	if err := r.db.Pool().QueryRow(ctx, `SELECT status, retry_count FROM outbox_messages WHERE id = '01DEFER0000000000000000001'`).Scan(&deferStatus, &deferRetries); err != nil {
		t.Fatal(err)
	}
	if deferStatus != 1 || deferRetries != 0 {
		t.Fatalf("defer row (status=%d, retry_count=%d), want (1, 0)", deferStatus, deferRetries)
	}

	// 4. RecoverStuck dead-letters crash loops once retry_count + 1 >= MaxRetries
	if _, err := r.db.Pool().Exec(ctx,
		`INSERT INTO outbox_messages (id, type, message_group, payload, status, retry_count, created_at, updated_at)
		 VALUES ('01CRASH0000000000000000001', 'DISPATCH_JOB', NULL, '{}', 9, 1, $1, $1)`,
		r.clock.Now().Add(-5*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if rec, err := r.worker.RecoverStuck(ctx); err != nil || rec != 1 {
		t.Fatalf("RecoverStuck = (%d, %v), want (1, nil)", rec, err)
	}
	var crashStatus, crashRetries int16
	if err := r.db.Pool().QueryRow(ctx, `SELECT status, retry_count FROM outbox_messages WHERE id = '01CRASH0000000000000000001'`).Scan(&crashStatus, &crashRetries); err != nil {
		t.Fatal(err)
	}
	if crashStatus != 2 || crashRetries != 2 {
		t.Fatalf("crash loop row (status=%d, retry_count=%d), want (2, 2)", crashStatus, crashRetries)
	}

	// 5. Lease fencing: stale Worker A completing after Worker B reclaimed does NOT overwrite status=9
	inHandler := make(chan struct{})
	releaseA := make(chan struct{})
	if err := r.worker.OnDispatch("slow", func(_ context.Context, _ fw.Context, _ outbox.DispatchDelivery) (outbox.DispatchResult, error) {
		close(inHandler)
		<-releaseA
		return outbox.Ack{}, nil
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.db.Pool().Exec(ctx,
		`INSERT INTO outbox_messages (id, type, message_group, payload, status, retry_count, created_at, updated_at)
		 VALUES ('01FENCE0000000000000000001', 'DISPATCH_JOB', NULL, '{"code":"slow","targetUrl":"http://standalone.invalid/dispatch/slow","payload":"{}"}', 0, 0, $1, $1)`,
		r.clock.Now()); err != nil {
		t.Fatal(err)
	}
	doneA := make(chan struct{})
	go func() {
		defer close(doneA)
		_, _ = r.worker.PollOnce(ctx)
	}()
	<-inHandler
	if _, err := r.db.Pool().Exec(ctx,
		`UPDATE outbox_messages SET status = 9, retry_count = 1, updated_at = $1 WHERE id = '01FENCE0000000000000000001'`,
		r.clock.Now().Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	close(releaseA)
	<-doneA
	var fenceStatus, fenceRetries int16
	if err := r.db.Pool().QueryRow(ctx, `SELECT status, retry_count FROM outbox_messages WHERE id = '01FENCE0000000000000000001'`).Scan(&fenceStatus, &fenceRetries); err != nil {
		t.Fatal(err)
	}
	if fenceStatus != 9 || fenceRetries != 1 {
		t.Fatalf("fenced row (status=%d, retry_count=%d), want (9, 1)", fenceStatus, fenceRetries)
	}
}
