package workflow_test

// Cases of the workflows contract section 7a that the shared vector (failures_vector_test.go) cannot
// drive: they need a second transaction, a lost job, or a handler that does not come back.

import (
	"errors"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/workflow"
)

func failContext() fw.Context {
	return fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_1"))
}

func failRig(t *testing.T, specs ...*failSpec) *wfRig {
	t.Helper()
	return newRig(t, rigOptions{register: func(wf *workflow.Workflows) error {
		var errs []error
		for _, s := range specs {
			errs = append(errs, workflow.Register(wf, s))
		}
		return errors.Join(errs...)
	}})
}

func failStart(t *testing.T, rig *wfRig, k failKind, opts ...workflow.StartOption) string {
	t.Helper()
	cx := failContext()
	started, err := workflow.Start(rig.wf, cx, k, ledgerIn{}, opts...)
	if err != nil {
		t.Fatal(err)
	}
	if err := runPlanStep(t, rig, cx, started.ID(), started.Step()); err != nil {
		t.Fatal(err)
	}
	return started.ID()
}

func failView(t *testing.T, rig *wfRig, id string) workflow.RunView {
	t.Helper()
	v, ok, err := rig.wf.View(t.Context(), failContext(), id)
	if err != nil || !ok {
		t.Fatalf("view %s: ok=%v err=%v", id, ok, err)
	}
	return v
}

func failRun(t *testing.T, rig *wfRig) {
	t.Helper()
	if _, err := rig.platform.Run(t.Context()); err != nil {
		t.Fatal(err)
	}
}

// A Resume of a claimed token that commits while the run is entering its wait sees a run that does
// not wait yet, so it writes no wake-up: the run itself has to find the signal.
func TestASignalThatCommitsWhileTheRunEntersItsWaitIsTaken(t *testing.T) {
	t.Parallel()
	k := workflow.NewKind[ledgerIn, ledgerData, ledgerOut]("enter-race", workflow.InitialState("a"))
	rig := failRig(t, failToWait(workflow.Define(k, ledgerNewData), failApproval(func(*failSignal) error { return nil })))
	id := failStart(t, rig, k, workflow.ClaimTokens(ledgerApproval.For("k1")))

	ctx := t.Context()
	resume, err := rig.db.Pool().Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resume.Rollback(ctx) }()
	// what Resume does: it holds the token's row, sees waiting = FALSE and stores the signal only
	var waiting bool
	if err := resume.QueryRow(ctx, `SELECT waiting FROM fw_workflow_waits WHERE run_id = $1 FOR UPDATE`, id).Scan(&waiting); err != nil || waiting {
		t.Fatalf("waiting=%v err=%v", waiting, err)
	}
	if _, err := resume.Exec(ctx, `INSERT INTO fw_workflow_resumes (run_id, token, seq, client_id, payload, created_at)
		SELECT run_id, token, 1, client_id, '{"approved":true}', $2 FROM fw_workflow_waits WHERE run_id = $1`, id, rig.clock.Now()); err != nil {
		t.Fatal(err)
	}

	delivered := make(chan error, 1)
	go func() {
		_, err := rig.platform.Run(ctx)
		delivered <- err
	}()
	// the run has looked for a signal once it stands behind the row lock
	for blocked := 0; blocked == 0; {
		select {
		case err := <-delivered:
			t.Fatalf("the delivery ended without waiting for the token's row: %v", err)
		case <-time.After(5 * time.Millisecond):
		}
		if err := rig.db.Pool().QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'`).Scan(&blocked); err != nil {
			t.Fatal(err)
		}
	}
	if err := resume.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-delivered; err != nil {
		t.Fatal(err)
	}
	if v := failView(t, rig, id); v.State != workflow.StateCompleted {
		t.Fatalf("state %s, want COMPLETED: the signal was missed", v.State)
	}
}

func TestATimeoutDataFunctionThatPanicsEndsTheRun(t *testing.T) {
	t.Parallel()
	k := workflow.NewKind[ledgerIn, ledgerData, ledgerOut]("timeout-panic", workflow.InitialState("a"))
	spec := failToWait(workflow.Define(k, ledgerNewData), func(workflow.RunMeta, ledgerData) failWait {
		w := workflow.OnSignal(workflow.NewWait[ledgerData](), ledgerApproval.For("k1"), func(s *failSignal, p ledgerDecision) (failNext, error) {
			return workflow.Complete(ledgerOut{Ok: p.Approved}, s.Data), nil
		})
		return w.WithTimeout(time.Minute, "done", func(ledgerData) ledgerData { panic("timeout data") })
	}, workflow.TimeoutTo("done")).TxState("done", failDone, workflow.Terminal())
	rig := failRig(t, spec)
	id := failStart(t, rig, k)
	failRun(t, rig)
	rig.clock.Advance(2 * time.Minute)
	failRun(t, rig)
	if v := failView(t, rig, id); v.State != workflow.StateFailed || v.ErrorCode != workflow.CodeDecodeFailed {
		t.Fatalf("state %s, code %q; want FAILED %s", v.State, v.ErrorCode, workflow.CodeDecodeFailed)
	}
}

// A statement that failed has aborted the transaction. A handler that hides its error cannot have
// its transition written, so the attempt counts as failed instead of being redelivered for ever.
func TestAHandlerThatHidesAFailedStatementHasFailed(t *testing.T) {
	t.Parallel()
	k := workflow.NewKind[ledgerIn, ledgerData, ledgerOut]("hidden-error", workflow.InitialState("a"))
	rig := failRig(t, workflow.Define(k, ledgerNewData).
		TxState("a", func(s *failTx) (failNext, error) {
			_, _ = s.Tx().Conn().Exec(s.Ctx(), `SELECT 1/0`)
			return workflow.Complete(ledgerOut{Ok: true}, s.Data), nil
		}, workflow.Terminal(), workflow.Retries(1)))
	id := failStart(t, rig, k)
	failRun(t, rig)
	if v := failView(t, rig, id); v.State != workflow.StateFailed || v.ErrorCode != workflow.CodeStepFailed {
		t.Fatalf("state %s, code %q; want FAILED %s", v.State, v.ErrorCode, workflow.CodeStepFailed)
	}
}

func TestAnExternalHandlerThatIgnoresItsContextFailsAtTheStepTimeout(t *testing.T) {
	t.Parallel()
	release, ended := make(chan struct{}), make(chan struct{})
	k := workflow.NewKind[ledgerIn, ledgerData, ledgerOut]("deaf", workflow.InitialState("call"))
	rig := failRig(t, workflow.Define(k, ledgerNewData).
		ExternalState("call", func(s *failCall) (failNext, error) {
			defer close(ended)
			select {
			case <-release:
			case <-time.After(10 * time.Second): // the test fails rather than hangs
			}
			return failToDone(s.Data), nil
		}, workflow.TransitionsTo("done"), workflow.StepTimeout(50*time.Millisecond), workflow.Retries(1)).
		TxState("done", failDone, workflow.Terminal()))
	id := failStart(t, rig, k)
	failRun(t, rig)
	select {
	case <-ended:
		t.Error("the delivery waited for the handler")
	default:
	}
	close(release)
	<-ended
	if v := failView(t, rig, id); v.State != workflow.StateFailed || v.ErrorCode != workflow.CodeStepFailed {
		t.Fatalf("state %s, code %q; want FAILED %s", v.State, v.ErrorCode, workflow.CodeStepFailed)
	}
}

// A run whose hand-over job was lost stays RUNNING with no wake time. It is stranded only when it has
// been untouched for longer than an attempt can take: before that, an attempt may still be running.
func TestRepairAdvancesARunningRunWhoseJobWasLost(t *testing.T) {
	t.Parallel()
	k := workflow.NewKind[ledgerIn, ledgerData, ledgerOut]("lost-job", workflow.InitialState("done"))
	rig := failRig(t, workflow.Define(k, ledgerNewData).TxState("done", failDone, workflow.Terminal()))
	id := failStart(t, rig, k)
	if err := rig.platform.DropAllPending(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := rig.db.Pool().Exec(t.Context(), `UPDATE fw_workflow_runs SET state = 'RUNNING', started_at = updated_at WHERE id = $1`, id); err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct {
		advance time.Duration
		want    int
		state   workflow.RunState
	}{
		{workflow.MaxStepTimeout + time.Minute, 0, workflow.StateRunning}, // the grace is not over
		{2 * time.Minute, 1, workflow.StateCompleted},
	} {
		rig.clock.Advance(step.advance)
		n, err := rig.wf.Repair(t.Context())
		if err != nil || n != step.want {
			t.Fatalf("after %s: repaired %d, err %v; want %d", step.advance, n, err, step.want)
		}
		if v := failView(t, rig, id); v.State != step.state {
			t.Fatalf("after %s: state %s, want %s", step.advance, v.State, step.state)
		}
	}
}

func TestAPanickingRunDoesNotStopTheRepairOfTheNext(t *testing.T) {
	t.Parallel()
	bad := workflow.NewKind[ledgerIn, ledgerData, ledgerOut]("repair-bad", workflow.InitialState("w"))
	good := workflow.NewKind[ledgerIn, ledgerData, ledgerOut]("repair-good", workflow.InitialState("done"))
	rig := failRig(t,
		workflow.Define(bad, ledgerNewData).WaitState("w", func(workflow.RunMeta, ledgerData) failWait { panic("wait function") }, workflow.Terminal()),
		workflow.Define(good, ledgerNewData).TxState("done", failDone, workflow.Terminal()))
	first, second := failStart(t, rig, bad), failStart(t, rig, good)
	if first > second {
		t.Fatalf("run ids are not in order: %s, %s", first, second)
	}
	rig.clock.Advance(time.Hour)
	if n, err := rig.wf.Repair(t.Context()); err != nil || n != 2 {
		t.Fatalf("repaired %d, err %v; want 2", n, err)
	}
	if v := failView(t, rig, first); v.State != workflow.StateFailed {
		t.Errorf("the panicking run is %s, want FAILED", v.State)
	}
	if v := failView(t, rig, second); v.State != workflow.StateCompleted {
		t.Errorf("the next run is %s, want COMPLETED", v.State)
	}
}
