package workflow_test

import (
	"bytes"
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/push"
	"seroni.logres.io/go/push/pushtest"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/workflow"
	"seroni.logres.io/go/workflow/workflowtest"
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
			{Module: workflow.ModuleID, Files: workflow.Migrations()},
		}, slog.New(slog.DiscardHandler)); err != nil {
			return err
		}
		_, err = db.Pool().Exec(ctx, `CREATE TABLE wf_test_notes (id text PRIMARY KEY, client_id text NOT NULL, note text NOT NULL)`)
		return err
	}))
}

var t0 = time.Date(2026, 12, 11, 9, 0, 0, 0, time.UTC)

type wfRig struct {
	db       *database.DB
	clock    *fwtest.Clock
	runner   *usecase.Runner
	events   *event.Factory
	wf       *workflow.Workflows
	platform *workflowtest.Platform
	handler  http.Handler
}

type rigOptions struct {
	localDelivery bool
	webhooks      bool
	// pushes builds the push module (a service: its pushes are PUSH rows of the outbox) and gives
	// it to the workflow module
	pushes   bool
	env      map[string]string
	register func(wf *workflow.Workflows) error
}

func newRig(t *testing.T, opts rigOptions) *wfRig {
	t.Helper()
	ctx := t.Context()
	dbURL := fwtest.NewDatabase(t).URL
	clock := fwtest.NewClock(t0)

	env := map[string]string{
		"APP_ENV":                          "test",
		"HTTP_PORT":                        "0",
		"DATABASE_INSTANCES_MAIN_URL":      dbURL,
		"WORKFLOW_REPAIR_INTERVAL":         "0s",
		"WORKFLOW_WEBHOOK_PUBLIC_BASE_URL": "https://orders.example.com",
	}
	if opts.pushes {
		env["PUSH_TICKET_KEY"] = "test-2026-a:5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc" // a test key (conformance/push/tickets.json)
	}
	maps.Copy(env, opts.env)

	dir := t.TempDir()

	app := fw.New("orders",
		fw.WithEnvironment(env),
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
	var pushDecl *push.Declared
	if opts.pushes {
		pushDecl = push.Declare(app)
		pushDecl.Topic(workflow.TopicPattern("orders"), push.Requires("orders:workflow:view"))
	}

	rig := &wfRig{clock: clock}

	run, err := app.Start(ctx, func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		dbs, err := database.Connect(ctx, b, dbDecl)
		if err != nil {
			return nil, err
		}
		db, _ := dbs.Default()
		rig.db = db
		parts, err := partitions.Build(ctx, b, partDecl, dbs, workflow.WithTables(partitions.DropAfter(90*24*time.Hour))...)
		if err != nil {
			return nil, err
		}
		rig.events = event.NewFactory(b.Clock(), b.Ids())
		rig.runner, err = usecase.NewRunner(b, outboxDecl, db)
		if err != nil {
			return nil, err
		}

		var bopts []workflow.BuildOption
		if opts.localDelivery {
			bopts = append(bopts, workflow.WithLocalDelivery())
		}
		if opts.webhooks {
			noopLimit := func(next httpfw.HandlerFunc) httpfw.HandlerFunc { return next }
			bopts = append(bopts, workflow.WithWebhooks(noopLimit))
		}
		if pushDecl != nil {
			pushes, err := pushDecl.Build(ctx, b, db, nil)
			if err != nil {
				return nil, err
			}
			bopts = append(bopts, workflow.WithPushes(pushes))
		}
		wf, err := wfDecl.Build(ctx, b, db, parts, bopts...)
		if err != nil {
			return nil, err
		}
		if !opts.localDelivery {
			if err := wf.DeliverTo("orders", "https://orders.example.com/fc/dispatch/workflows"); err != nil {
				return nil, err
			}
		}
		if opts.register != nil {
			if err := opts.register(wf); err != nil {
				return nil, err
			}
		}
		rig.wf = wf
		rig.platform = workflowtest.New(wf, db, clock)

		var tables []*httpfw.Routes
		if wf.WebhookRoutes() != nil {
			tables = append(tables, wf.WebhookRoutes())
		}
		srv, err := httpfw.NewServer(b, webDecl, tables)
		if err != nil {
			return nil, err
		}
		rig.handler = srv.Handler()
		return nil, nil
	})
	if err != nil {
		t.Fatalf("start rig: %v", err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	return rig
}

// Helper use case to run any single workflow plan step atomically inside a use case.
type stepEvent struct {
	Meta event.Metadata `json:"-"`
	ID   string         `json:"id"`
}

func (e stepEvent) Metadata() event.Metadata { return e.Meta }

type runStepCmd struct {
	subject string
	step    usecase.Step
}

type runStepUC struct {
	usecase.NoValidation[runStepCmd]
	events *event.Factory
}

func (runStepUC) Authorize(context.Context, fw.Context, runStepCmd) (usecase.Grant, error) {
	return usecase.Public(), nil
}

func (u runStepUC) Execute(_ context.Context, cx fw.Context, a usecase.Authorized[runStepCmd], _ database.Conn) (*usecase.Plan[stepEvent], error) {
	cmd := a.Command()
	ev := stepEvent{
		Meta: u.events.Metadata(cx, event.MustType("orders:test:wf:acted"), cmd.subject),
		ID:   cmd.subject,
	}
	return usecase.NewPlan(ev, cmd.step), nil
}

func runPlanStep(t *testing.T, rig *wfRig, cx fw.Context, subject string, step usecase.Step) error {
	t.Helper()
	def, err := usecase.Define(rig.runner, usecase.MustName("test-workflow-step"), runStepUC{events: rig.events})
	if err != nil {
		t.Fatal(err)
	}
	_, err = def.Run(t.Context(), cx, runStepCmd{subject: subject, step: step})
	return err
}

// ---- Test 1: Full Expense Approval lifecycle (TxState, WaitState, multi-event, timeout escalation,
//      ExternalState retries + RetryAfter + Fatal + OnPermanentFailure compensation, pinned flags)

type expenseInput struct {
	ExpenseID   string `json:"expenseId"`
	AmountCents int64  `json:"amountCents"`
}

type expenseData struct {
	ExpenseID    string `json:"expenseId"`
	AmountCents  int64  `json:"amountCents"`
	Escalated    bool   `json:"escalated,omitzero"`
	ApprovedBy   string `json:"approvedBy,omitzero"`
	PayoutStatus string `json:"payoutStatus,omitzero"`
	AutoApproved bool   `json:"autoApproved,omitzero"`
}

type expenseOutput struct {
	Status string `json:"status"`
}

type approvalDecision struct {
	Approved bool `json:"approved"`
}

type cancelSignal struct {
	Reason string `json:"reason"`
}

var (
	decisionTok = workflow.NewToken[approvalDecision]("expense-decision")
	cancelTok   = workflow.NewToken[cancelSignal]("expense-cancel")
	autoFlag    = flags.Bool("auto-approve-small", false)
)

func TestExpenseApprovalEndToEndWithEscalationAndCompensation(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	var payoutCalls atomic.Int32
	var payoutKeysMu sync.Mutex
	var payoutKeys []string
	failBankPermanently := false

	kind := workflow.NewKind[expenseInput, expenseData, expenseOutput](
		"approve-expense",
		workflow.Description("Multi-stage expense approval with escalation and payout compensation"),
		workflow.Version(2),
		workflow.InitialState("notify-manager"),
		workflow.AllowOperatorSignal(),
		workflow.Stages(
			workflow.NewStage("review", "Manager review"),
			workflow.NewStage("escalated", "Director review"),
			workflow.NewStage("payout", "Payout"),
		),
	)

	spec := workflow.Define(kind, func(in expenseInput) expenseData {
		return expenseData{ExpenseID: in.ExpenseID, AmountCents: in.AmountCents}
	}).
		TxState("notify-manager", func(s *workflow.TxContext[expenseData]) (workflow.Transition[expenseData], error) {
			if _, err := s.Tx().Conn().Exec(s.Ctx(),
				`INSERT INTO wf_test_notes (id, client_id, note) VALUES ($1, $2, $3)`,
				s.ID()+":notify", s.AppContext().Client().String(), "notified",
			); err != nil {
				return workflow.Transition[expenseData]{}, err
			}
			if s.PinnedBool(autoFlag, false) && s.Data.AmountCents < 1000 {
				s.Data.AutoApproved = true
				return workflow.Goto("payout", s.Data).WithAttr("phase", "auto_payout"), nil
			}
			return workflow.Goto("await-approval", s.Data).WithAttr("phase", "manager_review"), nil
		}, workflow.Label("Notify manager"), workflow.StageOf("review"), workflow.TransitionsTo("await-approval", "payout")).
		WaitState("await-approval", func(_ workflow.RunMeta, d expenseData) workflow.WaitSpec[expenseData] {
			w := workflow.NewWait[expenseData]()
			w = workflow.OnSignal(w, decisionTok.For(d.ExpenseID), func(s *workflow.SignalContext[expenseData], dec approvalDecision) (workflow.Transition[expenseData], error) {
				s.Data.ApprovedBy = s.ResumedBy()
				if dec.Approved {
					return workflow.Goto("payout", s.Data).WithAttr("phase", "payout"), nil
				}
				return workflow.Goto("mark-rejected", s.Data).WithAttr("phase", "rejected"), nil
			}, workflow.WaitMeta{AssigneeRole: "finance-approver", Label: "Approve expense " + d.ExpenseID})
			w = workflow.OnSignal(w, cancelTok.For(d.ExpenseID), func(s *workflow.SignalContext[expenseData], _ cancelSignal) (workflow.Transition[expenseData], error) {
				return workflow.Goto("mark-rejected", s.Data).WithAttr("phase", "cancelled_by_requester"), nil
			})
			return w.WithTimeout(72*time.Hour, "escalate", func(cur expenseData) expenseData {
				cur.Escalated = true
				return cur
			})
		}, workflow.Label("Awaiting approval"), workflow.StageOf("review"),
			workflow.TransitionsTo("payout", "mark-rejected"), workflow.TimeoutTo("escalate")).
		TxState("escalate", func(s *workflow.TxContext[expenseData]) (workflow.Transition[expenseData], error) {
			return workflow.Goto("await-approval", s.Data).WithAttr("phase", "escalated"), nil
		}, workflow.Label("Escalate to director"), workflow.StageOf("escalated"), workflow.TransitionsTo("await-approval")).
		TxState("mark-rejected", func(s *workflow.TxContext[expenseData]) (workflow.Transition[expenseData], error) {
			return workflow.Complete(expenseOutput{Status: "REJECTED"}, s.Data), nil
		}, workflow.Label("Mark rejected"), workflow.Terminal()).
		ExternalState("payout", func(s *workflow.ExternalContext[expenseData]) (workflow.Transition[expenseData], error) {
			n := payoutCalls.Add(1)
			if s.IdempotencyKey() == "" {
				t.Error("expected non-empty deterministic IdempotencyKey")
			}
			payoutKeysMu.Lock()
			payoutKeys = append(payoutKeys, s.IdempotencyKey())
			payoutKeysMu.Unlock()
			if failBankPermanently {
				return workflow.Transition[expenseData]{}, workflow.Fatal("BANK_ACCOUNT_CLOSED", errors.New("account closed"))
			}
			if n == 1 {
				return workflow.Transition[expenseData]{}, workflow.RetryAfter(45*time.Second, errors.New("429 rate limited"))
			}
			s.Data.PayoutStatus = "PAID"
			return workflow.Complete(expenseOutput{Status: "PAID"}, s.Data), nil
		}, workflow.Label("Transfer payout"), workflow.StageOf("payout"),
			workflow.Retries(3, 10*time.Second, time.Minute),
			workflow.OnPermanentFailure("compensate"),
			workflow.Terminal()).
		TxState("compensate", func(s *workflow.TxContext[expenseData]) (workflow.Transition[expenseData], error) {
			if s.LastError() == nil || s.LastError().Code != "BANK_ACCOUNT_CLOSED" {
				t.Errorf("expected LastError BANK_ACCOUNT_CLOSED, got %+v", s.LastError())
			}
			s.Data.PayoutStatus = "COMPENSATED"
			return workflow.Complete(expenseOutput{Status: "COMPENSATED"}, s.Data), nil
		}, workflow.Label("Compensate failed payout"), workflow.Terminal())

	rig := newRig(t, rigOptions{
		env:      map[string]string{"WORKFLOW_DISPATCH_POOL_CODE": "workflows"},
		register: func(wf *workflow.Workflows) error { return workflow.Register(wf, spec) },
	})

	cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_submitter"))
	started, err := workflow.Start(rig.wf, cx, kind, expenseInput{ExpenseID: "exp_42", AmountCents: 5000},
		workflow.Unique("exp_42"),
		workflow.Attr("expense_id", "exp_42"),
	)
	if err != nil {
		t.Fatal(err)
	}
	if err := runPlanStep(t, rig, cx, started.ID(), started.Step()); err != nil {
		t.Fatal(err)
	}

	// Verify dispatch job has NO messageGroup (hardening against flowcatalyst-go group_hold).
	jobs, err := rig.platform.Jobs(ctx)
	if err != nil || len(jobs) != 1 {
		t.Fatalf("expected 1 start job, got %d (%v)", len(jobs), err)
	}
	if jobs[0].MessageGroup != "" {
		t.Errorf("workflow job must not set messageGroup, got %q", jobs[0].MessageGroup)
	}

	// Deliver: runs notify-manager -> enters await-approval (WAITING).
	if _, err := rig.platform.Run(ctx); err != nil {
		t.Fatal(err)
	}
	v, ok, err := rig.wf.View(ctx, cx, started.ID())
	if err != nil || !ok {
		t.Fatalf("view: ok=%v err=%v", ok, err)
	}
	if v.State != workflow.StateWaiting || v.CurrentState != "await-approval" {
		t.Fatalf("want WAITING at await-approval, got %s at %s", v.State, v.CurrentState)
	}
	if v.Attributes["phase"] != "manager_review" {
		t.Errorf("want phase=manager_review, got %v", v.Attributes)
	}

	// Verify PendingWaits returns the business inbox item for finance-approver!
	waits, err := rig.wf.PendingWaits(ctx, cx, workflow.PendingWaitsFilter{AssigneeRole: "finance-approver"})
	if err != nil || len(waits) != 1 || waits[0].RunID != started.ID() {
		t.Fatalf("expected 1 pending wait for finance-approver, got %+v (err=%v)", waits, err)
	}

	// Verify Unique rejects duplicate active start!
	dupStart, err := workflow.Start(rig.wf, cx, kind, expenseInput{ExpenseID: "exp_42", AmountCents: 5000}, workflow.Unique("exp_42"))
	if err != nil {
		t.Fatal(err)
	}
	if err := runPlanStep(t, rig, cx, dupStart.ID(), dupStart.Step()); err == nil {
		t.Fatal("expected duplicate unique start to fail")
	}

	// Advance clock past 72h timeout -> escalates to director and loops back to await-approval!
	rig.clock.Advance(73 * time.Hour)
	if _, err := rig.platform.Run(ctx); err != nil {
		t.Fatal(err)
	}
	v, _, err = rig.wf.View(ctx, cx, started.ID())
	if err != nil {
		t.Fatal(err)
	}
	if v.State != workflow.StateWaiting || v.Attributes["phase"] != "escalated" {
		t.Fatalf("expected escalated WAITING run, got state=%s attrs=%v", v.State, v.Attributes)
	}

	// Multi-tenant isolation: another client cannot see acme's workflow!
	otherCx := fw.ContextFor(fw.MustClientID("globex")).WithPrincipal(fw.MustPrincipalID("usr_other"))
	if _, found, err := rig.wf.View(ctx, otherCx, started.ID()); err != nil || found {
		t.Fatalf("tenant isolation breach: found=%v err=%v", found, err)
	}

	// Authenticated manager approves inside a usecase plan step!
	mgrCx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_director"))
	resumed, err := workflow.Resume(rig.wf, mgrCx, decisionTok.For("exp_42"), approvalDecision{Approved: true}, workflow.RequireActive())
	if err != nil {
		t.Fatal(err)
	}
	if err := runPlanStep(t, rig, mgrCx, started.ID(), resumed.Step()); err != nil {
		t.Fatal(err)
	}

	// First payout attempt returns RetryAfter(45s) -> RETRYING.
	if _, err := rig.platform.Run(ctx); err != nil {
		t.Fatal(err)
	}
	v, _, _ = rig.wf.View(ctx, cx, started.ID())
	if v.State != workflow.StateRetrying || v.CurrentState != "payout" {
		t.Fatalf("expected RETRYING at payout, got %s at %s", v.State, v.CurrentState)
	}

	// Advance 45s -> second payout attempt succeeds -> COMPLETED!
	rig.clock.Advance(45 * time.Second)
	if _, err := rig.platform.Run(ctx); err != nil {
		t.Fatal(err)
	}
	detail, ok, err := rig.wf.Detail(ctx, cx, started.ID(), false)
	if err != nil || !ok {
		t.Fatalf("detail: ok=%v err=%v", ok, err)
	}
	if detail.Run.State != workflow.StateCompleted {
		t.Fatalf("expected COMPLETED, got %s (err=%s)", detail.Run.State, detail.Run.ErrorMessage)
	}
	if !strings.Contains(detail.Mermaid, "class s_payout visited") {
		t.Errorf("expected run-highlighted Mermaid, got:\n%s", detail.Mermaid)
	}

	// The payout was attempted twice (a 429, then paid): both attempts gave the bank one key, or the
	// retry would be a second payment.
	payoutKeysMu.Lock()
	keys := slices.Clone(payoutKeys)
	payoutKeysMu.Unlock()
	if len(keys) != 2 || keys[0] != keys[1] {
		t.Errorf("idempotency keys of the two payout attempts: %q, want two equal keys", keys)
	}
	if want := started.ID() + ":payout:"; len(keys) > 0 && !strings.HasPrefix(keys[0], want) {
		t.Errorf("idempotency key %q, want the prefix %q", keys[0], want)
	}

	// Verify ended domain event written once!
	var endedCount int
	if err := rig.db.Pool().QueryRow(ctx, `SELECT COUNT(*) FROM outbox_messages WHERE type = 'EVENT' AND payload LIKE '%orders:workflow:run:ended%'`).Scan(&endedCount); err != nil {
		t.Fatal(err)
	}
	if endedCount != 1 {
		t.Errorf("expected 1 workflow ended event, got %d", endedCount)
	}

	// Now verify Fatal + OnPermanentFailure compensation, pinned flags, AND released unique key!
	failBankPermanently = true
	fl, fakeFlags := flags.NewFakeFlags(autoFlag.Definition())
	fakeFlags.SetBool(autoFlag, true)
	_ = fl.Refresh(ctx)

	s2, err := workflow.Start(rig.wf, cx, kind, expenseInput{ExpenseID: "exp_42", AmountCents: 500},
		workflow.Unique("exp_42"),
		workflow.PinBoolFlag(fl, cx, autoFlag),
	)
	if err != nil {
		t.Fatal(err)
	}
	if err := runPlanStep(t, rig, cx, s2.ID(), s2.Step()); err != nil {
		t.Fatalf("unique key should have been released after first run completed: %v", err)
	}
	// Flip flag OFF after start — pinned flag must remain true for s2!
	fakeFlags.SetBool(autoFlag, false)
	_ = fl.Refresh(ctx)

	if _, err := rig.platform.Run(ctx); err != nil {
		t.Fatal(err)
	}
	p2, ok, err := rig.wf.Payload(ctx, cx, s2.ID(), false)
	if err != nil || !ok {
		t.Fatalf("payload: ok=%v err=%v", ok, err)
	}
	var out2 expenseOutput
	if err := json.Unmarshal(p2.Output, &out2); err != nil || out2.Status != "COMPENSATED" {
		t.Fatalf("expected COMPENSATED output (proving pinned flag skipped wait + fatal triggered compensate), got %s (err=%v)", string(p2.Output), err)
	}
}

// ---- Test 2: Sleep + max-sleep-hop + Claim early resume + PurgeWhenFinished + Repair + Webhooks

type onboardInput struct {
	UserID string `json:"userId"`
}
type onboardData struct {
	UserID string `json:"userId"`
	Steps  int    `json:"steps"`
	GotSig string `json:"gotSig,omitzero"`
}

func TestSleepHopClaimPurgeRepairAndWebhooks(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	scanTok := workflow.NewToken[map[string]string]("kyc-scan")
	kind := workflow.NewKind[onboardInput, onboardData, onboardData](
		"onboard-kyc",
		workflow.InitialState("start"),
		workflow.PurgeWhenFinished(),
	)
	spec := workflow.Define(kind, func(in onboardInput) onboardData { return onboardData{UserID: in.UserID} }).
		TxState("start", func(s *workflow.TxContext[onboardData]) (workflow.Transition[onboardData], error) {
			s.Data.Steps++
			// 20-day sleep exceeds 7-day max-sleep-hop -> must chain hops!
			return workflow.Sleep(20*24*time.Hour, "await-scan", s.Data), nil
		}, workflow.TransitionsTo("await-scan")).
		WaitState("await-scan", func(_ workflow.RunMeta, d onboardData) workflow.WaitSpec[onboardData] {
			w := workflow.NewWait[onboardData]()
			return workflow.OnSignal(w, scanTok.For(d.UserID), func(s *workflow.SignalContext[onboardData], p map[string]string) (workflow.Transition[onboardData], error) {
				s.Data.Steps++
				s.Data.GotSig = p["status"]
				return workflow.Complete(s.Data, s.Data), nil
			})
		}, workflow.Terminal())

	rig := newRig(t, rigOptions{
		webhooks: true,
		register: func(wf *workflow.Workflows) error { return workflow.Register(wf, spec) },
	})
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_1"))

	// Start with Claim(token) so an early webhook callback arriving BEFORE WaitState is buffered!
	tok := scanTok.For("u_99")
	started, err := workflow.Start(rig.wf, cx, kind, onboardInput{UserID: "u_99"}, workflow.Claim(tok.Raw()))
	if err != nil {
		t.Fatal(err)
	}
	if err := runPlanStep(t, rig, cx, started.ID(), started.Step()); err != nil {
		t.Fatal(err)
	}

	// Mint signed POST webhook URL and call it EARLY (while run is still QUEUED/SLEEPING)!
	signedURL, err := rig.wf.WebhookURL(cx, tok.Raw(), 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if signedURL.String() != "[signed workflow webhook url]" {
		t.Errorf("SignedWebhookURL leaked in String(): %s", signedURL.String())
	}
	if _, err := json.Marshal(signedURL); err == nil {
		t.Error("SignedWebhookURL must refuse JSON marshalling")
	}

	pathOnly := strings.TrimPrefix(signedURL.URL(), "https://orders.example.com")
	// GET must not succeed (POST only!).
	recGet := httptest.NewRecorder()
	rig.handler.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, pathOnly, nil))
	if recGet.Code == http.StatusAccepted || recGet.Code == http.StatusOK {
		t.Fatalf("GET on webhook URL must be refused, got %d", recGet.Code)
	}
	// Invalid JSON -> 400.
	recBad := httptest.NewRecorder()
	rig.handler.ServeHTTP(recBad, httptest.NewRequest(http.MethodPost, pathOnly, bytes.NewBufferString("{bad")))
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on invalid JSON, got %d", recBad.Code)
	}
	// Valid POST -> 202 and buffers early resume!
	recOK := httptest.NewRecorder()
	rig.handler.ServeHTTP(recOK, httptest.NewRequest(http.MethodPost, pathOnly, bytes.NewBufferString(`{"status":"verified"}`)))
	if recOK.Code != http.StatusAccepted {
		t.Fatalf("expected 202 on valid webhook POST, got %d", recOK.Code)
	}
	if recOK.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("expected Cache-Control: no-store, got %q", recOK.Header().Get("Cache-Control"))
	}

	// Run step 1 -> enters SLEEPING for 20 days. Verify first hop scheduled at <= 7 days!
	if _, err := rig.platform.Run(ctx); err != nil {
		t.Fatal(err)
	}
	jobs, err := rig.platform.Jobs(ctx)
	if err != nil || len(jobs) != 1 {
		t.Fatalf("expected 1 sleep hop job, got %d (%v)", len(jobs), err)
	}
	if jobs[0].ScheduledFor.Sub(t0) != 7*24*time.Hour {
		t.Errorf("expected first hop at +7d, got +%s", jobs[0].ScheduledFor.Sub(t0))
	}

	// Advance 7d (hop 1 -> schedules hop 2 at +14d), then simulate LOST dispatch job & test Repair!
	rig.clock.Advance(7 * 24 * time.Hour)
	if _, err := rig.platform.Run(ctx); err != nil {
		t.Fatal(err)
	}
	// Drop all pending jobs and jump past 20d + repair grace -> Repair must recover and complete!
	if err := rig.platform.DropAllPending(ctx); err != nil {
		t.Fatal(err)
	}
	rig.clock.Advance(14 * 24 * time.Hour)
	repaired, err := rig.wf.Repair(ctx)
	if err != nil || repaired != 1 {
		t.Fatalf("expected Repair to recover 1 stranded run, got %d (err=%v)", repaired, err)
	}

	// Run consumed the buffered early resume and completed with PurgeWhenFinished!
	v, ok, err := rig.wf.View(ctx, cx, started.ID())
	if err != nil || !ok {
		t.Fatalf("view: ok=%v err=%v", ok, err)
	}
	if v.State != workflow.StateCompleted || !v.Purged {
		t.Fatalf("expected COMPLETED & Purged, got state=%s purged=%v", v.State, v.Purged)
	}
	payload, _, err := rig.wf.Payload(ctx, cx, started.ID(), false)
	if err != nil {
		t.Fatal(err)
	}
	if !payload.Purged || len(payload.Input) != 0 || len(payload.Output) != 0 {
		t.Errorf("expected purged payloads to be empty, got %+v", payload)
	}
}

// ---- Test 3: OperatorRetry, OperatorCancel, OperatorSignal

func TestOperatorRetryCancelAndSignal(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	shouldFail := true
	sigTok := workflow.NewToken[map[string]string]("manual-sig")
	kind := workflow.NewKind[struct{}, struct{}, struct{}](
		"ops-flow",
		workflow.InitialState("flaky"),
		workflow.AllowOperatorSignal(),
	)
	spec := workflow.Define(kind, func(struct{}) struct{} { return struct{}{} }).
		TxState("flaky", func(*workflow.TxContext[struct{}]) (workflow.Transition[struct{}], error) {
			if shouldFail {
				return workflow.Transition[struct{}]{}, workflow.Fatal("DOWNSTREAM_DOWN", errors.New("boom"))
			}
			return workflow.Goto("wait-manual", struct{}{}), nil
		}, workflow.TransitionsTo("wait-manual")).
		WaitState("wait-manual", func(m workflow.RunMeta, _ struct{}) workflow.WaitSpec[struct{}] {
			w := workflow.NewWait[struct{}]()
			return workflow.OnSignal(w, sigTok.For(m.ID()), func(*workflow.SignalContext[struct{}], map[string]string) (workflow.Transition[struct{}], error) {
				return workflow.Complete(struct{}{}, struct{}{}), nil
			})
		}, workflow.Terminal())
	// A kind that operators may not signal.
	closedKind := workflow.NewKind[struct{}, struct{}, struct{}]("closed-flow", workflow.InitialState("wait"))
	closedSpec := workflow.Define(closedKind, func(struct{}) struct{} { return struct{}{} }).
		WaitState("wait", func(m workflow.RunMeta, _ struct{}) workflow.WaitSpec[struct{}] {
			w := workflow.NewWait[struct{}]()
			return workflow.OnSignal(w, sigTok.For(m.ID()), func(*workflow.SignalContext[struct{}], map[string]string) (workflow.Transition[struct{}], error) {
				return workflow.Complete(struct{}{}, struct{}{}), nil
			})
		}, workflow.Terminal())

	rig := newRig(t, rigOptions{
		register: func(wf *workflow.Workflows) error {
			return errors.Join(workflow.Register(wf, spec), workflow.Register(wf, closedSpec))
		},
	})
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_op"))

	closed, err := workflow.Start(rig.wf, cx, closedKind, struct{}{})
	if err != nil {
		t.Fatal(err)
	}
	if err := runPlanStep(t, rig, cx, closed.ID(), closed.Step()); err != nil {
		t.Fatal(err)
	}
	s1, err := workflow.Start(rig.wf, cx, kind, struct{}{})
	if err != nil {
		t.Fatal(err)
	}
	if err := runPlanStep(t, rig, cx, s1.ID(), s1.Step()); err != nil {
		t.Fatal(err)
	}
	if _, err := rig.platform.Run(ctx); err != nil {
		t.Fatal(err)
	}
	v, _, _ := rig.wf.View(ctx, cx, s1.ID())
	if v.State != workflow.StateFailed {
		t.Fatalf("expected FAILED, got %s", v.State)
	}

	// Fix fault and OperatorRetry!
	shouldFail = false
	if _, err := rig.wf.OperatorRetry(ctx, cx, s1.ID(), "downstream recovered", false); err != nil {
		t.Fatal(err)
	}
	if _, err := rig.platform.Run(ctx); err != nil {
		t.Fatal(err)
	}
	v, _, _ = rig.wf.View(ctx, cx, s1.ID())
	if v.State != workflow.StateWaiting {
		t.Fatalf("expected WAITING after OperatorRetry, got %s", v.State)
	}

	// Another run's token is not a wait of this run, so its own kind's rule cannot be passed by.
	_, err = rig.wf.OperatorSignal(ctx, cx, s1.ID(), sigTok.For(closed.ID()).Raw(), jsontext.Value(`{}`), "", false)
	if ue, ok := errors.AsType[*usecase.Error](err); !ok || ue.Code() != workflow.CodeWaitNotFound {
		t.Fatalf("another run's token: %v, want %s", err, workflow.CodeWaitNotFound)
	}
	if v, _, _ := rig.wf.View(ctx, cx, closed.ID()); v.State != workflow.StateWaiting {
		t.Fatalf("the other run is %s, want WAITING", v.State)
	}

	// OperatorSignal manually unblocks the wait!
	if _, err := rig.wf.OperatorSignal(ctx, cx, s1.ID(), sigTok.For(s1.ID()).Raw(), jsontext.Value(`{"ok":"yes"}`), "partner lost callback", false); err != nil {
		t.Fatal(err)
	}
	if _, err := rig.platform.Run(ctx); err != nil {
		t.Fatal(err)
	}
	v, _, _ = rig.wf.View(ctx, cx, s1.ID())
	if v.State != workflow.StateCompleted {
		t.Fatalf("expected COMPLETED after OperatorSignal, got %s", v.State)
	}

	// Start a second run and OperatorCancel it while WAITING.
	s2, err := workflow.Start(rig.wf, cx, kind, struct{}{})
	if err != nil {
		t.Fatal(err)
	}
	if err := runPlanStep(t, rig, cx, s2.ID(), s2.Step()); err != nil {
		t.Fatal(err)
	}
	if _, err := rig.platform.Run(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := rig.wf.OperatorCancel(ctx, cx, s2.ID(), "account closed", false); err != nil {
		t.Fatal(err)
	}
	if _, err := rig.platform.Run(ctx); err != nil {
		t.Fatal(err)
	}
	v2, _, _ := rig.wf.View(ctx, cx, s2.ID())
	if v2.State != workflow.StateCancelled || v2.CancelReason != "account closed" {
		t.Fatalf("expected CANCELLED with reason, got %s (%q)", v2.State, v2.CancelReason)
	}
}

// A workflow's progress is pushed through the push module: each change of a run writes a PUSH row
// of the outbox, in the transaction of the change, on the run's topic (a service hosts no stream).
func TestWorkflowProgressIsWrittenAsPushRowsOfTheOutbox(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	kind := workflow.NewKind[struct{}, struct{}, struct{}]("push-flow", workflow.InitialState("work"))
	spec := workflow.Define(kind, func(struct{}) struct{} { return struct{}{} }).
		TxState("work", func(*workflow.TxContext[struct{}]) (workflow.Transition[struct{}], error) {
			return workflow.Complete(struct{}{}, struct{}{}), nil
		}, workflow.Terminal())
	rig := newRig(t, rigOptions{pushes: true, register: func(wf *workflow.Workflows) error { return workflow.Register(wf, spec) }})
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_op"))

	s, err := workflow.Start(rig.wf, cx, kind, struct{}{})
	if err != nil {
		t.Fatal(err)
	}
	if err := runPlanStep(t, rig, cx, s.ID(), s.Step()); err != nil {
		t.Fatal(err)
	}
	if _, err := rig.platform.Run(ctx); err != nil {
		t.Fatal(err)
	}
	rows, err := pushtest.Written(ctx, rig.db)
	if err != nil || len(rows) == 0 {
		t.Fatalf("PUSH rows %+v, %v", rows, err)
	}
	topic := "orders:workflow:" + s.ID()
	last := rows[len(rows)-1]
	for _, r := range rows {
		if r.Push.Topic != topic || r.Push.Type != workflow.PushType || r.ClientID != "acme" || r.MessageGroup != topic {
			t.Errorf("PUSH row %+v: want topic %s, type %s, client acme", r, topic, workflow.PushType)
		}
	}
	if !strings.Contains(string(last.Push.Data), `"state":"COMPLETED"`) {
		t.Errorf("the last push does not show the run completed: %s", last.Push.Data)
	}
}

// Nobody sees a payload whose reading could not be recorded.
func TestPayloadIsNotShownWithoutItsAuditRow(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	kind := workflow.NewKind[struct{}, struct{}, struct{}]("audited-flow", workflow.InitialState("work"))
	spec := workflow.Define(kind, func(struct{}) struct{} { return struct{}{} }).
		TxState("work", func(*workflow.TxContext[struct{}]) (workflow.Transition[struct{}], error) {
			return workflow.Complete(struct{}{}, struct{}{}), nil
		}, workflow.Terminal())
	rig := newRig(t, rigOptions{register: func(wf *workflow.Workflows) error { return workflow.Register(wf, spec) }})
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_op"))
	s, err := workflow.Start(rig.wf, cx, kind, struct{}{})
	if err != nil {
		t.Fatal(err)
	}
	if err := runPlanStep(t, rig, cx, s.ID(), s.Step()); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := rig.wf.Payload(ctx, cx, s.ID(), false); err != nil || !ok {
		t.Fatalf("payload: %t, %v", ok, err)
	}
	if _, err := rig.db.Pool().Exec(ctx, `ALTER TABLE outbox_messages RENAME TO outbox_gone`); err != nil {
		t.Fatal(err)
	}
	if p, ok, err := rig.wf.Payload(ctx, cx, s.ID(), false); err == nil || ok || p.RunID != "" {
		t.Fatalf("without an audit row: %+v, %t, %v; want an error and nothing shown", p, ok, err)
	}
}
