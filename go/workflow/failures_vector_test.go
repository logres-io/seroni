package workflow_test

// The runner of conformance/workflows/failures.json: failed attempts, repeated and overlapping
// deliveries and time limits (workflows contract section 7a). The record, its masking and the steps
// are those of ledger.json (ledger_vector_test.go); this vector adds 'effects', the rows the
// handlers committed.
//
// This file is the reference for the kinds the vector's 'kinds' member names.

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/workflow"
	"seroni.logres.io/go/workflow/workflowtest"
)

type (
	failTx     = workflow.TxContext[ledgerData]
	failSignal = workflow.SignalContext[ledgerData]
	failCall   = workflow.ExternalContext[ledgerData]
	failNext   = workflow.Transition[ledgerData]
	failWait   = workflow.WaitSpec[ledgerData]
	failKind   = workflow.Kind[ledgerIn, ledgerData, ledgerOut]
	failSpec   = workflow.Spec[ledgerIn, ledgerData, ledgerOut]
)

const failBackoff = 10 * time.Second

// failRecorded makes a kind that starts in the state initial.
func failRecorded(name string, initial workflow.StateName, spec func(rec *ledgerKeys, s *failSpec) *failSpec) func(*ledgerKeys) ledgerKind {
	return func(rec *ledgerKeys) ledgerKind {
		k := workflow.NewKind[ledgerIn, ledgerData, ledgerOut](name, workflow.InitialState(initial))
		def := ledgerKindOf(k, spec(rec, workflow.Define(k, ledgerNewData)))
		register := def.register
		def.register = func(wf *workflow.Workflows) error {
			rec.wf = wf
			return register(wf)
		}
		return def
	}
}

// failEffect inserts a row in the transaction of the handler that calls it.
func failEffect(ctx context.Context, tx *database.Tx, run, label string) error {
	_, err := tx.Conn().Exec(ctx, `INSERT INTO wf_effects (run_id, label) VALUES ($1, $2)`, run, label)
	return err
}

// failDone is the terminal state done: it completes {ok:true} with the data unchanged.
func failDone(s *failTx) (failNext, error) {
	return workflow.Complete(ledgerOut{Ok: true}, s.Data), nil
}

// failToWait adds the state a (n+1, to w) in front of the wait state w.
func failToWait(s *failSpec, wait func(workflow.RunMeta, ledgerData) failWait, opts ...workflow.StateOption) *failSpec {
	return s.
		TxState("a", func(s *failTx) (failNext, error) {
			s.Data.N++
			return workflow.Goto("w", s.Data), nil
		}, workflow.TransitionsTo("w")).
		WaitState("w", wait, append([]workflow.StateOption{workflow.Terminal()}, opts...)...)
}

// failApproval is the wait on approval:k1 without a timeout, whose handler sets n+1 and completes
// {ok: <approved>}.
func failApproval(before func(s *failSignal) error) func(workflow.RunMeta, ledgerData) failWait {
	return func(workflow.RunMeta, ledgerData) failWait {
		return workflow.OnSignal(workflow.NewWait[ledgerData](), ledgerApproval.For("k1"), func(s *failSignal, p ledgerDecision) (failNext, error) {
			if err := before(s); err != nil {
				return failNext{}, err
			}
			s.Data.N++
			return workflow.Complete(ledgerOut{Ok: p.Approved}, s.Data), nil
		})
	}
}

// failFlakySignal builds the kinds whose signal handler inserts the effect w and whose first call
// then ends with fail.
func failFlakySignal(name string, fail func() error) func(*ledgerKeys) ledgerKind {
	return failRecorded(name, "a", func(_ *ledgerKeys, s *failSpec) *failSpec {
		calls := 0
		return failToWait(s, failApproval(func(s *failSignal) error {
			if err := failEffect(s.Ctx(), s.Tx(), s.ID(), "w"); err != nil {
				return err
			}
			if calls++; calls == 1 {
				return fail()
			}
			return nil
		}), workflow.Retries(2, failBackoff))
	})
}

// failOverlap builds the kinds whose external state charge is delivered again before its first call
// returns: the second call succeeds and the first then answers with late. ship inserts the effect
// ship and goes on to done with shipped.
func failOverlap(name string, late func(d ledgerData) (failNext, error), shipped func(d ledgerData) failNext) func(*ledgerKeys) ledgerKind {
	return failRecorded(name, "charge", func(rec *ledgerKeys, s *failSpec) *failSpec {
		calls := 0
		return s.
			ExternalState("charge", func(s *failCall) (failNext, error) {
				rec.add(fmt.Sprintf("%d:%s", s.Attempt(), s.IdempotencyKey()))
				s.Data.N++
				if calls++; calls > 1 {
					return workflow.Goto("ship", s.Data), nil
				}
				// no lock is held while an external handler runs, so this delivery is not turned away
				if _, err := rec.wf.Deliver(s.Ctx(), s.AppContext(), workflow.Delivery{Run: s.ID(), Seq: 1}); err != nil {
					return failNext{}, fmt.Errorf("nested delivery: %w", err)
				}
				return late(s.Data)
			}, workflow.TransitionsTo("ship"), workflow.Retries(3, failBackoff), workflow.OnPermanentFailure("refund")).
			TxState("ship", func(s *failTx) (failNext, error) {
				if err := failEffect(s.Ctx(), s.Tx(), s.ID(), "ship"); err != nil {
					return failNext{}, err
				}
				return shipped(s.Data), nil
			}, workflow.TransitionsTo("done")).
			TxState("done", failDone, workflow.Terminal()).
			TxState("refund", func(s *failTx) (failNext, error) {
				return workflow.Complete(ledgerOut{Ok: false}, s.Data), nil
			}, workflow.Terminal())
	})
}

func failDuplicate(ledgerData) (failNext, error) {
	return failNext{}, workflow.Fatal("duplicate", errors.New("already charging"))
}

func failToDone(d ledgerData) failNext { return workflow.Goto("done", d) }

// failKinds is the set of kinds of the vector's 'kinds' member, by name.
var failKinds = map[string]func(*ledgerKeys) ledgerKind{
	// "Transactional state a, Retries(3) with the single backoff 10s: inserts the effect a; the
	// first call then fails with the plain error 'flaky', the second sets n+1 and goes to done."
	"f-tx-flaky": failRecorded("f-tx-flaky", "a", func(_ *ledgerKeys, s *failSpec) *failSpec {
		calls := 0
		return s.
			TxState("a", func(s *failTx) (failNext, error) {
				if err := failEffect(s.Ctx(), s.Tx(), s.ID(), "a"); err != nil {
					return failNext{}, err
				}
				if calls++; calls == 1 {
					return failNext{}, errors.New("flaky")
				}
				s.Data.N++
				return failToDone(s.Data), nil
			}, workflow.TransitionsTo("done"), workflow.Retries(3, failBackoff)).
			TxState("done", failDone, workflow.Terminal())
	}),

	// "Transactional state a, Retries(2) with the single backoff 10s: inserts the effect a, runs a
	// statement PostgreSQL refuses (SELECT 1/0) and fails with its error, every time."
	"f-tx-sql-error": failRecorded("f-tx-sql-error", "a", func(_ *ledgerKeys, s *failSpec) *failSpec {
		return s.
			TxState("a", func(s *failTx) (failNext, error) {
				if err := failEffect(s.Ctx(), s.Tx(), s.ID(), "a"); err != nil {
					return failNext{}, err
				}
				if _, err := s.Tx().Conn().Exec(s.Ctx(), `SELECT 1/0`); err != nil {
					return failNext{}, err
				}
				return failToDone(s.Data), nil
			}, workflow.TransitionsTo("done"), workflow.Retries(2, failBackoff)).
			TxState("done", failDone, workflow.Terminal())
	}),

	// "a sets n+1 and goes to the wait state w. w waits on approval:k1 without a timeout; w is
	// terminal. Its signal handler sets n+1 and completes {ok: <approved>}."
	"f-wait": failRecorded("f-wait", "a", func(_ *ledgerKeys, s *failSpec) *failSpec {
		return failToWait(s, failApproval(func(*failSignal) error { return nil }))
	}),

	// "As f-wait, but w has Retries(2) with the single backoff 10s, and its signal handler first
	// inserts the effect w; the first call then fails with the plain error 'flaky'."
	"f-signal-flaky": failFlakySignal("f-signal-flaky", func() error { return errors.New("flaky") }),

	// "As f-signal-flaky, but the first call panics (throws an unexpected exception)."
	"f-signal-panic": failFlakySignal("f-signal-panic", func() error { panic("signal handler") }),

	// "As f-wait, but the wait's function panics (throws an unexpected exception)."
	"f-wait-panic": failRecorded("f-wait-panic", "a", func(_ *ledgerKeys, s *failSpec) *failSpec {
		return failToWait(s, func(workflow.RunMeta, ledgerData) failWait { panic("wait function") })
	}),

	// "External state charge, Retries(3) with the single backoff 10s, OnPermanentFailure(refund)..."
	"f-late-failure": failOverlap("f-late-failure", failDuplicate, failToDone),

	// "As f-late-failure, but the first call then returns success (n+1, to ship)."
	"f-late-success": failOverlap("f-late-success", func(d ledgerData) (failNext, error) {
		return workflow.Goto("ship", d), nil
	}, failToDone),

	// "As f-late-failure, but ship sleeps 1h to done, so the run is still active when the first
	// call fails."
	"f-late-failure-active": failOverlap("f-late-failure-active", failDuplicate, func(d ledgerData) failNext {
		return workflow.Sleep(time.Hour, "done", d)
	}),

	// "External state call, StepTimeout 100ms, Retries(1): blocks until its cancellation fires (at
	// most 10s of real time) and fails with the cancellation's error."
	"f-step-timeout": failRecorded("f-step-timeout", "call", func(rec *ledgerKeys, s *failSpec) *failSpec {
		return s.
			ExternalState("call", func(s *failCall) (failNext, error) {
				rec.add(fmt.Sprintf("%d:%s", s.Attempt(), s.IdempotencyKey()))
				select {
				case <-s.Ctx().Done():
					return failNext{}, s.Ctx().Err()
				case <-time.After(10 * time.Second):
					return failToDone(s.Data), nil
				}
			}, workflow.TransitionsTo("done"), workflow.StepTimeout(100*time.Millisecond), workflow.Retries(1)).
			TxState("done", failDone, workflow.Terminal())
	}),
}

// failStepNames are the vector's 'steps' keys: those of ledger.json it uses, and its own two.
var failStepNames = []string{"run", "advance:<duration>", "resume", "occupy", "redeliver"}

func TestFailuresVector(t *testing.T) {
	testRunVector(t, "workflows/failures.json", failKinds, failStepNames, recordFailures)
}

// failOccupier is the kind of the other run of the step 'occupy'.
var failOccupier = workflow.NewKind[ledgerIn, ledgerData, ledgerOut]("occupier", workflow.InitialState("w"))

func recordFailures(t *testing.T, kind func(*ledgerKeys) ledgerKind, steps []string) ledgerRaw {
	t.Helper()
	rec := &ledgerKeys{}
	def := kind(rec)
	rig := newRig(t, rigOptions{pushes: true, register: func(wf *workflow.Workflows) error {
		other := workflow.Define(failOccupier, ledgerNewData).
			WaitState("w", failApproval(func(*failSignal) error { return nil }), workflow.Terminal())
		return errors.Join(workflow.Register(wf, other), def.register(wf))
	}})
	if _, err := rig.db.Pool().Exec(t.Context(), `CREATE TABLE wf_effects (run_id text NOT NULL, label text NOT NULL, n serial)`); err != nil {
		t.Fatal(err)
	}

	occupier := ""
	deliver := func(d workflow.Delivery) *workflow.Disposition {
		cx := fw.ServiceContextFor(fw.MustClientID("acme"), fw.MustPrincipalID(workflowtest.ServicePrincipal))
		out, err := rig.wf.Deliver(t.Context(), cx, d)
		if err != nil {
			t.Fatalf("deliver %+v: %v", d, err)
		}
		return &out
	}
	raw := playLedger(t, rig, rec, def, steps, map[string]func() *workflow.Disposition{
		"occupy": func() *workflow.Disposition {
			cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_1"))
			started, err := workflow.Start(rig.wf, cx, failOccupier, ledgerIn{})
			if err != nil {
				t.Fatal(err)
			}
			occupier = started.ID()
			if err := runPlanStep(t, rig, cx, occupier, started.Step()); err != nil {
				t.Fatal(err)
			}
			for _, j := range pendingJobs(t, rig) {
				if j.Delivery.Run == occupier {
					deliver(j.Delivery)
					rig.platform.DropJob(j.ID)
				}
			}
			return nil
		},
		"redeliver": func() *workflow.Disposition {
			// a job the stand-in has acknowledged is not among its pending ones; the outbox has them all
			jobs, err := workflowtest.New(rig.wf, rig.db, rig.clock).Jobs(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			pending := pendingJobs(t, rig)
			for _, j := range slices.Backward(jobs) {
				if !slices.ContainsFunc(pending, func(p workflowtest.Job) bool { return p.ID == j.ID }) {
					return deliver(j.Delivery)
				}
			}
			t.Fatal("step redeliver: no wake job was acknowledged")
			return nil
		},
	})
	if occupier != "" {
		raw.outbox = slices.DeleteFunc(raw.outbox, func(o ledgerOutboxRow) bool { return strings.Contains(o.payload, occupier) })
	}
	raw.effects = []string{}
	for _, row := range ledgerQuery(t, rig, `SELECT label FROM wf_effects WHERE run_id = $1 ORDER BY n`, raw.runID) {
		raw.effects = append(raw.effects, row["label"])
	}
	return raw
}

func pendingJobs(t *testing.T, rig *wfRig) []workflowtest.Job {
	t.Helper()
	jobs, err := rig.platform.Jobs(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	return jobs
}
