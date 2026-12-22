package workflow_test

// The runner of conformance/workflows/ledger.json: the record a workflow run leaves (the run's row,
// its ledger rows, the wake jobs, the pushes, the run:ended event, the delivery answers and the
// external state's idempotency key per attempt), compared member by member with the vector.
//
// This file is the reference for the workflow kinds the vector's 'kinds' member names: every other
// language defines the same kinds in its own code.

import (
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/conformance"
	"seroni.logres.io/go/workflow"
	"seroni.logres.io/go/workflow/workflowtest"
)

type ledgerIn struct{}

type ledgerData struct {
	N int `json:"n"`
}

type ledgerOut struct {
	Ok   bool `json:"ok"`
	Late bool `json:"late,omitzero"`
}

type ledgerDecision struct {
	Approved bool `json:"approved"`
}

var ledgerApproval = workflow.NewToken[ledgerDecision]("approval")

// ledgerKeys records '<attempt>:<idempotency key>' of every call of an external state.
type ledgerKeys struct {
	mu   sync.Mutex
	keys []string
	wf   *workflow.Workflows // set for the kinds of failures.json, whose handlers deliver again
}

func (k *ledgerKeys) add(s string) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.keys = append(k.keys, s)
}

func (k *ledgerKeys) list() []string {
	k.mu.Lock()
	defer k.mu.Unlock()
	return slices.Clone(k.keys)
}

// ledgerKind is one workflow kind of the vector: how a process registers it and how a run of it is
// started.
type ledgerKind struct {
	register func(wf *workflow.Workflows) error
	start    func(wf *workflow.Workflows, cx fw.Context) (workflow.Started, error)
}

func ledgerKindOf(k workflow.Kind[ledgerIn, ledgerData, ledgerOut], spec *workflow.Spec[ledgerIn, ledgerData, ledgerOut]) ledgerKind {
	return ledgerKind{
		register: func(wf *workflow.Workflows) error { return workflow.Register(wf, spec) },
		start: func(wf *workflow.Workflows, cx fw.Context) (workflow.Started, error) {
			return workflow.Start(wf, cx, k, ledgerIn{})
		},
	}
}

func ledgerNewData(ledgerIn) ledgerData { return ledgerData{} }

// ledgerExternal builds the kinds with one external state 'call' that goes to 'done': the call
// records '<attempt>:<key>' and answers with behave(attempt) (nil: success). A target adds the
// compensation state 'refund' and OnPermanentFailure(refund).
func ledgerExternal(name string, retries int, target bool, behave func(attempt int) error) func(*ledgerKeys) ledgerKind {
	return func(rec *ledgerKeys) ledgerKind {
		k := workflow.NewKind[ledgerIn, ledgerData, ledgerOut](name, workflow.InitialState("call"))
		opts := []workflow.StateOption{workflow.TransitionsTo("done"), workflow.Retries(retries, 10*time.Second)}
		if target {
			opts = append(opts, workflow.OnPermanentFailure("refund"))
		}
		spec := workflow.Define(k, ledgerNewData).
			ExternalState("call", func(s *workflow.ExternalContext[ledgerData]) (workflow.Transition[ledgerData], error) {
				rec.add(fmt.Sprintf("%d:%s", s.Attempt(), s.IdempotencyKey()))
				if err := behave(s.Attempt()); err != nil {
					return workflow.Transition[ledgerData]{}, err
				}
				s.Data.N++
				return workflow.Goto("done", s.Data), nil
			}, opts...).
			TxState("done", func(s *workflow.TxContext[ledgerData]) (workflow.Transition[ledgerData], error) {
				return workflow.Complete(ledgerOut{Ok: true}, s.Data), nil
			}, workflow.Terminal())
		if target {
			spec = spec.TxState("refund", func(s *workflow.TxContext[ledgerData]) (workflow.Transition[ledgerData], error) {
				return workflow.Complete(ledgerOut{Ok: false}, s.Data), nil
			}, workflow.Terminal())
		}
		return ledgerKindOf(k, spec)
	}
}

// ledgerSleeping builds the kinds where a sets n+1 and sleeps for d to b, and b sets n+1 and completes.
func ledgerSleeping(name string, d time.Duration, kindOpts ...workflow.KindOption) func(*ledgerKeys) ledgerKind {
	return func(*ledgerKeys) ledgerKind {
		k := workflow.NewKind[ledgerIn, ledgerData, ledgerOut](name, append([]workflow.KindOption{workflow.InitialState("a")}, kindOpts...)...)
		spec := workflow.Define(k, ledgerNewData).
			TxState("a", func(s *workflow.TxContext[ledgerData]) (workflow.Transition[ledgerData], error) {
				s.Data.N++
				return workflow.Sleep(d, "b", s.Data), nil
			}, workflow.TransitionsTo("b")).
			TxState("b", func(s *workflow.TxContext[ledgerData]) (workflow.Transition[ledgerData], error) {
				s.Data.N++
				return workflow.Complete(ledgerOut{Ok: true}, s.Data), nil
			}, workflow.Terminal())
		return ledgerKindOf(k, spec)
	}
}

// ledgerKinds is the set of kinds of the vector's 'kinds' member, by name.
var ledgerKinds = map[string]func(*ledgerKeys) ledgerKind{
	// "Stages prep 'Preparing' and done 'Done'. Transactional state a (stage prep) sets n+1 and
	// goes to b; b (stage done) sets n+1 and completes {ok:true}."
	"p-tx": func(*ledgerKeys) ledgerKind {
		k := workflow.NewKind[ledgerIn, ledgerData, ledgerOut]("p-tx", workflow.InitialState("a"),
			workflow.Stages(workflow.NewStage("prep", "Preparing"), workflow.NewStage("done", "Done")))
		spec := workflow.Define(k, ledgerNewData).
			TxState("a", func(s *workflow.TxContext[ledgerData]) (workflow.Transition[ledgerData], error) {
				s.Data.N++
				return workflow.Goto("b", s.Data), nil
			}, workflow.TransitionsTo("b"), workflow.StageOf("prep")).
			TxState("b", func(s *workflow.TxContext[ledgerData]) (workflow.Transition[ledgerData], error) {
				s.Data.N++
				return workflow.Complete(ledgerOut{Ok: true}, s.Data), nil
			}, workflow.Terminal(), workflow.StageOf("done"))
		return ledgerKindOf(k, spec)
	},

	// "External state call, Retries(3) with the single backoff 10s, its only declared target done:
	// the first attempt fails with the plain error 'flaky', the second sets n+1 and goes to done.
	// done is terminal and completes {ok:true} with the data unchanged."
	"p-ext-once": ledgerExternal("p-ext-once", 3, false, func(attempt int) error {
		if attempt == 1 {
			return errors.New("flaky")
		}
		return nil
	}),

	// "As p-ext-once but Retries(2), and every attempt fails with the plain error 'boom'."
	"p-exhausted": ledgerExternal("p-exhausted", 2, false, func(int) error { return errors.New("boom") }),

	// "As p-exhausted, with OnPermanentFailure(refund). refund is terminal and completes {ok:false}
	// with the data unchanged."
	"p-exhausted-target": ledgerExternal("p-exhausted-target", 2, true, func(int) error { return errors.New("boom") }),

	// "As p-ext-once (Retries(3)), but the first attempt fails with Fatal('card_declined',
	// 'declined')."
	"p-fatal": ledgerExternal("p-fatal", 3, false, func(int) error {
		return workflow.Fatal("card_declined", errors.New("declined"))
	}),

	// "As p-fatal, with OnPermanentFailure(refund) as in p-exhausted-target."
	"p-fatal-target": ledgerExternal("p-fatal-target", 3, true, func(int) error {
		return workflow.Fatal("card_declined", errors.New("declined"))
	}),

	// "a sets n+1 and sleeps 1h to b; b sets n+1 and completes {ok:true}."
	"p-sleep": ledgerSleeping("p-sleep", time.Hour),

	// "As p-sleep but a sleeps 2h, and the kind has DefaultTimeout(1h)."
	"p-deadline": ledgerSleeping("p-deadline", 2*time.Hour, workflow.DefaultTimeout(time.Hour)),

	// "a sets n+1 and goes to the wait state w. w waits on the token approval:k1 with a timeout of
	// 1h to late (TimeoutTo(late)); w is terminal. Its signal handler sets n+1 and completes
	// {ok: <the payload's approved>}. late sets n+1 and completes {ok:false, late:true}."
	"p-wait": func(*ledgerKeys) ledgerKind {
		k := workflow.NewKind[ledgerIn, ledgerData, ledgerOut]("p-wait", workflow.InitialState("a"))
		spec := workflow.Define(k, ledgerNewData).
			TxState("a", func(s *workflow.TxContext[ledgerData]) (workflow.Transition[ledgerData], error) {
				s.Data.N++
				return workflow.Goto("w", s.Data), nil
			}, workflow.TransitionsTo("w")).
			WaitState("w", func(_ workflow.RunMeta, _ ledgerData) workflow.WaitSpec[ledgerData] {
				w := workflow.NewWait[ledgerData]()
				w = workflow.OnSignal(w, ledgerApproval.For("k1"), func(s *workflow.SignalContext[ledgerData], p ledgerDecision) (workflow.Transition[ledgerData], error) {
					s.Data.N++
					return workflow.Complete(ledgerOut{Ok: p.Approved}, s.Data), nil
				})
				return w.WithTimeout(time.Hour, "late")
			}, workflow.TimeoutTo("late"), workflow.Terminal()).
			TxState("late", func(s *workflow.TxContext[ledgerData]) (workflow.Transition[ledgerData], error) {
				s.Data.N++
				return workflow.Complete(ledgerOut{Ok: false, Late: true}, s.Data), nil
			}, workflow.Terminal())
		return ledgerKindOf(k, spec)
	},

	// "a and b each set n+1 and go to each other for ever; MaxTransitions(3)."
	"p-loop": func(*ledgerKeys) ledgerKind {
		k := workflow.NewKind[ledgerIn, ledgerData, ledgerOut]("p-loop", workflow.InitialState("a"), workflow.MaxTransitions(3))
		spec := workflow.Define(k, ledgerNewData).
			TxState("a", func(s *workflow.TxContext[ledgerData]) (workflow.Transition[ledgerData], error) {
				s.Data.N++
				return workflow.Goto("b", s.Data), nil
			}, workflow.TransitionsTo("b")).
			TxState("b", func(s *workflow.TxContext[ledgerData]) (workflow.Transition[ledgerData], error) {
				s.Data.N++
				return workflow.Goto("a", s.Data), nil
			}, workflow.TransitionsTo("a"))
		return ledgerKindOf(k, spec)
	},
}

// ledgerStepNames are the vector's 'steps' keys this runner implements ('advance:<duration>' is
// one key).
var ledgerStepNames = []string{"run", "advance:<duration>", "resume", "cancel", "ghost", "deliver"}

type ledgerVector struct {
	Kinds map[string]string `json:"kinds"`
	Steps map[string]string `json:"steps"`
	Runs  map[string]struct {
		Kind   string         `json:"kind"`
		Steps  []string       `json:"steps"`
		Expect jsontext.Value `json:"expect"`
	} `json:"runs"`
}

// ledgerStepKey is the key of the vector's 'steps' member a step of a run belongs to.
func ledgerStepKey(step string) string {
	if strings.HasPrefix(step, "advance:") {
		return "advance:<duration>"
	}
	return step
}

func TestLedgerVector(t *testing.T) {
	testRunVector(t, "workflows/ledger.json", ledgerKinds, ledgerStepNames, runLedger)
}

// testRunVector runs a vector of workflow runs: file names it, kinds and stepNames are what this
// process defines for it, and record starts a run of a kind, applies the steps and reads what is left.
func testRunVector(t *testing.T, file string, kinds map[string]func(*ledgerKeys) ledgerKind, stepNames []string,
	record func(t *testing.T, kind func(*ledgerKeys) ledgerKind, steps []string) ledgerRaw,
) {
	var vec ledgerVector
	conformance.ReadJSON(t, file, &vec)

	// The vector and the test must name the same kinds, steps and runs.
	vecKinds := slices.Sorted(maps.Keys(vec.Kinds))
	ownKinds := slices.Sorted(maps.Keys(kinds))
	if !slices.Equal(vecKinds, ownKinds) {
		t.Fatalf("%s 'kinds' names %v, this test defines %v", file, vecKinds, ownKinds)
	}
	if got, want := slices.Sorted(maps.Keys(vec.Steps)), slices.Sorted(slices.Values(stepNames)); !slices.Equal(got, want) {
		t.Fatalf("%s 'steps' names %v, this test runs %v", file, got, want)
	}
	if len(vec.Runs) == 0 {
		t.Fatalf("%s has no runs", file)
	}
	runNames := slices.Sorted(maps.Keys(vec.Runs))
	used := map[string]bool{}
	for _, name := range runNames {
		r := vec.Runs[name]
		if _, ok := kinds[r.Kind]; !ok {
			t.Fatalf("run %s: unknown kind %q", name, r.Kind)
		}
		used[r.Kind] = true
		for _, s := range r.Steps {
			if !slices.Contains(stepNames, ledgerStepKey(s)) {
				t.Fatalf("run %s: unknown step %q", name, s)
			}
			if d, ok := strings.CutPrefix(s, "advance:"); ok {
				if _, err := time.ParseDuration(d); err != nil {
					t.Fatalf("run %s: step %q: %v", name, s, err)
				}
			}
		}
	}
	for _, k := range ownKinds {
		if !used[k] {
			t.Fatalf("this test defines kind %q, which no run of %s uses", k, file)
		}
	}

	for _, name := range runNames {
		r := vec.Runs[name]
		t.Run(name, func(t *testing.T) {
			var want any
			if err := json.Unmarshal(r.Expect, &want); err != nil {
				t.Fatalf("decode expect: %v", err)
			}
			got := maskLedger(t, record(t, kinds[r.Kind], r.Steps))
			for _, d := range diffLedger(name, "", want, got) {
				t.Error(d)
			}
		})
	}
}

// ledgerRaw is the record as the database and the engine hold it, before masking.
type ledgerRaw struct {
	runID        string
	run          []map[string]string // a NULL column is absent from its row
	transitions  []map[string]string
	outbox       []ledgerOutboxRow
	externalKeys []string
	failures     []string
	dispositions []string
	effects      []string // nil when the vector's record has no 'effects'
}

type ledgerOutboxRow struct {
	typ, messageGroup, payload string
	hasGroup                   bool
}

// runLedger starts one run of a kind (inside a use case for acme by usr_1) and applies the steps.
func runLedger(t *testing.T, kind func(*ledgerKeys) ledgerKind, steps []string) ledgerRaw {
	t.Helper()
	rec := &ledgerKeys{}
	def := kind(rec)
	rig := newRig(t, rigOptions{pushes: true, register: def.register})
	return playLedger(t, rig, rec, def, steps, nil)
}

// playLedger is runLedger on a rig that is built already. A step that extra knows is extra's: it
// answers the delivery's disposition when the step made one.
func playLedger(t *testing.T, rig *wfRig, rec *ledgerKeys, def ledgerKind, steps []string, extra map[string]func() *workflow.Disposition) ledgerRaw {
	t.Helper()
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_1"))
	ctx := context.Background()

	started, err := def.start(rig.wf, cx)
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	id := started.ID()
	if err := runPlanStep(t, rig, cx, id, started.Step()); err != nil {
		t.Fatalf("start: %v", err)
	}

	var failures, dispositions []string
	disposed := func(d workflow.Disposition) {
		dispositions = append(dispositions, fmt.Sprintf("retryInMs=%d", d.RetryIn.Milliseconds()))
	}
	for _, s := range steps {
		if step, ok := extra[s]; ok {
			if d := step(); d != nil {
				disposed(*d)
			}
			continue
		}
		switch {
		case s == "run":
			if _, err := rig.platform.Run(ctx); err != nil {
				failures = append(failures, "run: "+err.Error())
			}
		case strings.HasPrefix(s, "advance:"):
			d, err := time.ParseDuration(strings.TrimPrefix(s, "advance:"))
			if err != nil {
				t.Fatalf("step %q: %v", s, err)
			}
			rig.clock.Advance(d)
		case s == "resume":
			r, err := workflow.Resume(rig.wf, cx, ledgerApproval.For("k1"), ledgerDecision{Approved: true})
			if err == nil {
				err = runPlanStep(t, rig, cx, id, r.Step())
			}
			if err != nil {
				failures = append(failures, "resume: "+err.Error())
			}
		case s == "cancel":
			step, err := workflow.Cancel(rig.wf, cx, id, "no longer needed")
			if err == nil {
				err = runPlanStep(t, rig, cx, id, step)
			}
			if err != nil {
				failures = append(failures, "cancel: "+err.Error())
			}
		case s == "ghost":
			if _, err := rig.db.Pool().Exec(ctx, `UPDATE fw_workflow_runs SET workflow = 'ghost' WHERE id = $1`, id); err != nil {
				t.Fatalf("step ghost: %v", err)
			}
		case s == "deliver":
			jobs, err := rig.platform.Jobs(ctx)
			if err != nil || len(jobs) == 0 {
				failures = append(failures, fmt.Sprintf("deliver: %d jobs, %v", len(jobs), err))
				break
			}
			dcx := fw.ServiceContextFor(jobs[0].Client, fw.MustPrincipalID(workflowtest.ServicePrincipal))
			disp, err := rig.wf.Deliver(ctx, dcx, jobs[0].Delivery)
			if err != nil {
				failures = append(failures, "deliver: "+err.Error())
			} else {
				disposed(disp)
			}
		default:
			t.Fatalf("unknown step %q", s)
		}
	}

	ledgerTime := func(c string) string { return "(extract(epoch from " + c + ")*1000)::bigint::text AS " + c }
	raw := ledgerRaw{runID: id, externalKeys: rec.list(), failures: failures, dispositions: dispositions}
	raw.run = ledgerQuery(t, rig, `SELECT workflow, state, current_state, stage, transitions::text AS transitions,
		state_attempts::text AS state_attempts, dispatch_seq::text AS dispatch_seq, `+
		ledgerTime("started_at")+", "+ledgerTime("finished_at")+", "+ledgerTime("wake_at")+", "+
		ledgerTime("deadline_at")+", "+ledgerTime("progress_pushed_at")+", "+ledgerTime("cancel_requested_at")+`,
		cancel_reason, error_code, error_step, error_message, output::text AS output, data::text AS data
		FROM fw_workflow_runs WHERE id = $1`, id)
	raw.transitions = ledgerQuery(t, rig, `SELECT seq::text AS seq, state_name, state_kind, outcome, next_state, signal_token,
		attempts::text AS attempts, error_code, error_message, detail::text AS detail, actor_id, `+
		ledgerTime("started_at")+", "+ledgerTime("finished_at")+`, duration_ms::text AS duration_ms
		FROM fw_workflow_transitions WHERE run_id = $1 ORDER BY seq`, id)
	for _, row := range ledgerQuery(t, rig, `SELECT type, message_group, payload::text AS payload FROM outbox_messages
		WHERE type IN ('DISPATCH_JOB','PUSH','EVENT') ORDER BY id`) {
		g, has := row["message_group"]
		raw.outbox = append(raw.outbox, ledgerOutboxRow{typ: row["type"], messageGroup: g, hasGroup: has, payload: row["payload"]})
	}
	return raw
}

// ledgerQuery returns the rows as text; a NULL column is absent from its row's map.
func ledgerQuery(t *testing.T, rig *wfRig, sql string, args ...any) []map[string]string {
	t.Helper()
	rows, err := rig.db.Pool().Query(t.Context(), sql, args...)
	if err != nil {
		t.Fatalf("query: %v", err)
	}
	defer rows.Close()
	fields := rows.FieldDescriptions()
	var out []map[string]string
	for rows.Next() {
		vals, err := rows.Values()
		if err != nil {
			t.Fatalf("query: %v", err)
		}
		m := map[string]string{}
		for i, f := range fields {
			switch v := vals[i].(type) {
			case nil:
			case string:
				m[f.Name] = v
			default:
				t.Fatalf("query: column %s is %T, not text", f.Name, v)
			}
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("query: %v", err)
	}
	return out
}

var (
	ledgerISOTime  = regexp.MustCompile(`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z`)
	ledgerDeadline = regexp.MustCompile(`:dl:(\d+)$`)
)

// ledgerOffset writes a time (Unix milliseconds) as its offset from t0: '+0s', '+10s', '+3600s'.
func ledgerOffset(ms int64) string {
	return "+" + strconv.FormatFloat(float64(ms-t0.UnixMilli())/1000, 'f', -1, 64) + "s"
}

// ledgerText masks a text: the run id is written RUN, an RFC 3339 time and a ':dl:<unix seconds>'
// tail are written as offsets from t0.
func ledgerText(s, runID string) string {
	s = strings.ReplaceAll(s, runID, "RUN")
	s = ledgerISOTime.ReplaceAllStringFunc(s, func(m string) string {
		at, err := time.Parse(time.RFC3339Nano, m)
		if err != nil {
			return m
		}
		return ledgerOffset(at.UnixMilli())
	})
	return ledgerDeadline.ReplaceAllStringFunc(s, func(m string) string {
		n, err := strconv.ParseInt(strings.TrimPrefix(m, ":dl:"), 10, 64)
		if err != nil {
			return m
		}
		return ":dl:" + ledgerOffset(n*1000)
	})
}

// ledgerDeep masks every text of a decoded JSON value.
func ledgerDeep(v any, runID string) any {
	switch x := v.(type) {
	case string:
		return ledgerText(x, runID)
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = ledgerDeep(e, runID)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, e := range x {
			out[k] = ledgerDeep(e, runID)
		}
		return out
	}
	return v
}

var ledgerTimeColumns = []string{"started_at", "finished_at", "wake_at", "deadline_at", "progress_pushed_at", "cancel_requested_at"}

var (
	ledgerRunColumns = []string{
		"workflow", "state", "current_state", "stage", "transitions", "state_attempts", "dispatch_seq",
		"started_at", "finished_at", "wake_at", "deadline_at", "progress_pushed_at", "cancel_requested_at",
		"cancel_reason", "error_code", "error_step", "error_message", "output", "data",
	}
	ledgerTransitionColumns = []string{
		"seq", "state_name", "state_kind", "outcome", "next_state", "signal_token", "attempts",
		"error_code", "error_message", "detail", "actor_id", "started_at", "finished_at", "duration_ms",
	}
)

// ledgerRow masks a row of text values: a time column as an offset, the other columns as texts;
// NULL is null.
func ledgerRow(row map[string]string, columns []string, runID string) (map[string]any, error) {
	out := map[string]any{}
	for _, c := range columns {
		v, ok := row[c]
		switch {
		case !ok:
			out[c] = nil
		case slices.Contains(ledgerTimeColumns, c):
			ms, err := strconv.ParseInt(v, 10, 64)
			if err != nil {
				return nil, fmt.Errorf("column %s: %w", c, err)
			}
			out[c] = ledgerOffset(ms)
		default:
			out[c] = ledgerText(v, runID)
		}
	}
	return out, nil
}

// maskLedger writes the record as the vector's 'expect' does (see the vector's 'masking').
func maskLedger(t *testing.T, raw ledgerRaw) any {
	t.Helper()
	runID := raw.runID
	fail := func(err error) { t.Helper(); t.Fatalf("mask: %v", err) }
	group := func(o ledgerOutboxRow) any {
		if !o.hasGroup {
			return nil
		}
		return o.messageGroup
	}

	out := map[string]any{}
	run := map[string]any{}
	if len(raw.run) > 0 {
		r, err := ledgerRow(raw.run[0], ledgerRunColumns, runID)
		if err != nil {
			fail(err)
		}
		run = r
	}
	out["run"] = run
	transitions := []any{}
	for _, row := range raw.transitions {
		r, err := ledgerRow(row, ledgerTransitionColumns, runID)
		if err != nil {
			fail(err)
		}
		transitions = append(transitions, r)
	}
	out["transitions"] = transitions

	jobs, pushes, events := []any{}, []any{}, []any{}
	for _, o := range raw.outbox {
		p := map[string]any{}
		if err := json.Unmarshal([]byte(o.payload), &p); err != nil {
			fail(fmt.Errorf("%s payload: %w", o.typ, err))
		}
		switch o.typ {
		case "EVENT":
			if p["type"] == "orders:test:wf:acted" { // the event of the test's own use case
				continue
			}
			delete(p, "correlationId")
			delete(p, "causationId")
			delete(p, "deduplicationId")
			if s, ok := p["data"].(string); ok {
				var d any
				if err := json.Unmarshal([]byte(s), &d); err != nil {
					fail(fmt.Errorf("event data: %w", err))
				}
				p["data"] = d
			}
			ctxData, _ := p["contextData"].([]any)
			masked := []any{}
			for _, c := range ctxData {
				if cm, ok := c.(map[string]any); ok && cm["key"] == "executionId" {
					cm["value"] = "(generated)"
				}
				masked = append(masked, c)
			}
			p["contextData"] = masked
			p["rowMessageGroup"] = group(o)
			events = append(events, ledgerDeep(p, runID))
		case "DISPATCH_JOB":
			var inner any = map[string]any{}
			if s, ok := p["payload"].(string); ok {
				if err := json.Unmarshal([]byte(s), &inner); err != nil {
					fail(fmt.Errorf("job payload: %w", err))
				}
			}
			jobs = append(jobs, ledgerDeep(map[string]any{
				"idempotencyKey": p["idempotencyKey"],
				"scheduledFor":   p["scheduledFor"],
				"code":           p["code"],
				"payload":        inner,
				"messageGroup":   group(o),
			}, runID))
		case "PUSH":
			delete(p, "pushId")
			p["messageGroup"] = group(o)
			pushes = append(pushes, ledgerDeep(p, runID))
		}
	}
	out["wakeJobs"], out["pushes"], out["events"] = jobs, pushes, events

	keys := []any{}
	for _, k := range raw.externalKeys {
		keys = append(keys, ledgerText(k, runID))
	}
	out["externalKeys"] = keys
	out["dispositions"] = ledgerStrings(raw.dispositions)
	out["failures"] = ledgerStrings(raw.failures)
	if raw.effects != nil {
		out["effects"] = ledgerStrings(raw.effects)
	}

	// through JSON, so that every number and null has the type the vector's decoding gives
	b, err := json.Marshal(out)
	if err != nil {
		fail(err)
	}
	var got any
	if err := json.Unmarshal(b, &got); err != nil {
		fail(err)
	}
	return got
}

func ledgerStrings(in []string) []any {
	out := make([]any, len(in))
	for i, s := range in {
		out[i] = s
	}
	return out
}

// diffLedger lists the differences between the expected and the actual record, one per line:
// 'run: path: want X, got Y'.
func diffLedger(run, path string, want, got any) []string {
	show := func(v any) string {
		b, err := json.Marshal(v)
		if err != nil {
			return fmt.Sprintf("%v", v)
		}
		return string(b)
	}
	line := func(p, w, g string) string {
		return fmt.Sprintf("%s: %s: want %s, got %s", run, strings.TrimPrefix(p, "."), w, g)
	}
	switch w := want.(type) {
	case map[string]any:
		g, ok := got.(map[string]any)
		if !ok {
			return []string{line(path, show(want), show(got))}
		}
		var out []string
		for _, k := range slices.Sorted(maps.Keys(w)) {
			gv, present := g[k]
			if !present {
				out = append(out, line(path+"."+k, show(w[k]), "(absent)"))
				continue
			}
			out = append(out, diffLedger(run, path+"."+k, w[k], gv)...)
		}
		for _, k := range slices.Sorted(maps.Keys(g)) {
			if _, ok := w[k]; !ok {
				out = append(out, line(path+"."+k, "(absent)", show(g[k])))
			}
		}
		return out
	case []any:
		g, ok := got.([]any)
		if !ok {
			return []string{line(path, show(want), show(got))}
		}
		var out []string
		if len(w) != len(g) {
			out = append(out, line(path, fmt.Sprintf("%d items", len(w)), fmt.Sprintf("%d items", len(g))))
		}
		for i := range min(len(w), len(g)) {
			out = append(out, diffLedger(run, fmt.Sprintf("%s[%d]", path, i), w[i], g[i])...)
		}
		return out
	}
	if show(want) != show(got) {
		return []string{line(path, show(want), show(got))}
	}
	return nil
}
