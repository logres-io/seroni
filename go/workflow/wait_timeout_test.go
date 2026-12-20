package workflow_test

import (
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/workflow"
)

type reviewInput struct {
	ID string `json:"id"`
}

type reviewData struct {
	ID string `json:"id"`
}

// A wait whose timeout names a state the wait did not declare (TimeoutTo, or TransitionsTo) fails
// the run when the wait is entered, not when the timer fires days later (workflows contract
// section 6, item 6).
func TestAWaitWithAnUndeclaredTimeoutTargetFailsWhenItIsEntered(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	verdict := workflow.NewToken[string]("review-verdict")
	kind := workflow.NewKind[reviewInput, reviewData, string]("review-undeclared-timeout", workflow.InitialState("open"))
	spec := workflow.Define(kind, func(in reviewInput) reviewData { return reviewData(in) }).
		TxState("open", func(s *workflow.TxContext[reviewData]) (workflow.Transition[reviewData], error) {
			if s.Data.ID == "skip" {
				return workflow.Goto("escalate", s.Data), nil
			}
			return workflow.Goto("await", s.Data), nil
		}, workflow.TransitionsTo("await", "escalate")).
		WaitState("await", func(_ workflow.RunMeta, d reviewData) workflow.WaitSpec[reviewData] {
			w := workflow.NewWait[reviewData]()
			w = workflow.OnSignal(w, verdict.For(d.ID), func(s *workflow.SignalContext[reviewData], v string) (workflow.Transition[reviewData], error) {
				return kind.Complete(v, s.Data), nil
			})
			// "escalate" is a state of the workflow, but this wait declares no TimeoutTo for it
			return w.WithTimeout(48*time.Hour, "escalate")
		}, workflow.Terminal()).
		TxState("escalate", func(s *workflow.TxContext[reviewData]) (workflow.Transition[reviewData], error) {
			return kind.Complete("escalated", s.Data), nil
		}, workflow.Terminal())

	rig := newRig(t, rigOptions{register: func(wf *workflow.Workflows) error { return workflow.Register(wf, spec) }})
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_1"))
	started, err := workflow.Start(rig.wf, cx, kind, reviewInput{ID: "r1"}, workflow.ClaimTokens(verdict.For("r1")))
	if err != nil {
		t.Fatal(err)
	}
	if err := runPlanStep(t, rig, cx, started.ID(), started.Step()); err != nil {
		t.Fatal(err)
	}
	// no clock advance: the run reaches the wait and fails there, 48 hours before its timer
	if _, err := rig.platform.Run(ctx); err != nil {
		t.Fatal(err)
	}
	v, ok, err := rig.wf.View(ctx, cx, started.ID())
	if err != nil || !ok {
		t.Fatalf("view: ok=%v err=%v", ok, err)
	}
	if v.State != workflow.StateFailed || v.ErrorCode != workflow.CodeUndeclaredTransition {
		t.Fatalf("state %s, error code %q; want FAILED and %s when the wait is entered", v.State, v.ErrorCode, workflow.CodeUndeclaredTransition)
	}
}
