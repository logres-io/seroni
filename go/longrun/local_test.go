package longrun_test

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"seroni.logres.io/go/longrun"
)

// ---- the local driver -------------------------------------------------------------------------------

// state reads a run's state without failing the test from inside a wait.
func (r *rig) state(id string) longrun.Run {
	run, _, _ := r.runs.Read(r.t.Context(), cxOf("acme", "usr_ann", readAll.String()), id)
	return run
}

type jobRow struct {
	status  int
	payload string
}

func (r *rig) jobRows() []jobRow {
	r.t.Helper()
	rows, err := r.db.Pool().Query(r.t.Context(), "SELECT status, payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id")
	if err != nil {
		r.t.Fatal(err)
	}
	defer rows.Close()
	var out []jobRow
	for rows.Next() {
		var j jobRow
		if err := rows.Scan(&j.status, &j.payload); err != nil {
			r.t.Fatal(err)
		}
		out = append(out, j)
	}
	if err := rows.Err(); err != nil {
		r.t.Fatal(err)
	}
	return out
}

func TestTheLocalDriverRunsARunToItsEndInThisProcessWithoutThePlatform(t *testing.T) {
	// nothing calls DeliverTo and nothing delivers by hand: the module's own loop does. A budget of
	// nothing makes every step hand over, so the run takes three jobs.
	r := newRig(t, rigOptions{local: true, env: map[string]string{"LONGRUN_DELIVERY_BUDGET": "0s"}})
	if !r.runs.DeliversLocally() {
		t.Fatal("the module does not say it delivers locally")
	}
	id := r.startExport(acmeAnn, 3)
	eventually(t, "the run to succeed", func() bool { return r.state(id).State == longrun.Succeeded })
	run := r.read(acmeAnn, id)
	if run.Steps != 3 || string(run.Result) != `{"rows":300}` || r.pages(id) != 3 {
		t.Fatalf("finished run: %+v pages=%d", run, r.pages(id))
	}
	// the jobs lie in the outbox as in production, addressed to the local target; the driver marks
	// the ones it had acknowledged as the platform's outbox processor marks a row it has sent
	eventually(t, "the three work jobs to be marked handled", func() bool {
		return r.count("SELECT count(*) FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND status = 1") == 3
	})
	jobs := r.jobRows()
	if len(jobs) != 4 {
		t.Fatalf("jobs: %+v", jobs)
	}
	for i, want := range []struct {
		status int
		part   string
	}{{1, `\"seq\":1`}, {0, `\"deadline\":true`}, {1, `\"seq\":2`}, {1, `\"seq\":3`}} {
		j := jobs[i]
		if j.status != want.status || !strings.Contains(j.payload, want.part) ||
			!strings.Contains(j.payload, `"code":"orders:long-run:orders-export"`) ||
			!strings.Contains(j.payload, `"targetUrl":"`+longrun.LocalTarget+`"`) {
			t.Fatalf("job %d: %+v", i, j)
		}
	}
	// only the runs' jobs: the use case's event and audit row still wait for a platform
	if n := r.count("SELECT count(*) FROM outbox_messages WHERE type <> 'DISPATCH_JOB' AND status <> 0"); n != 0 {
		t.Fatalf("the local driver handled %d rows that are not jobs of runs", n)
	}
	// the end event is written as in production, by the local deliveries' principal
	if e := r.endedEvent(id); e.ended(t).State != longrun.Succeeded || e.principal() != longrun.LocalPrincipal ||
		e.CorrelationID != acmeAnn.Correlation().String() {
		t.Fatalf("the end event: %+v", e)
	}
	if !strings.Contains(r.logs.String(), "long runs are delivered in this process by the local driver") {
		t.Fatalf("no line that says the local driver is on:\n%s", r.logs.String())
	}

	// the timer of the time limit is delivered when the application's clock reaches it, and finds
	// the run finished
	r.clock.Advance(30 * time.Minute)
	eventually(t, "the timer to be delivered", func() bool {
		return r.count("SELECT count(*) FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND status = 0") == 0
	})
	if after := r.read(acmeAnn, id); after.State != longrun.Succeeded || !after.UpdatedAt.Equal(run.UpdatedAt) {
		t.Fatalf("the timer changed a finished run: %+v", after)
	}
}

func TestTheLocalDriverRetriesAFailingStepAfterItsBackoff(t *testing.T) {
	r := newRig(t, rigOptions{local: true})
	var failed atomic.Bool
	r.onStep(func(_ context.Context, s *longrun.Step[ExportParams, ExportCheckpoint, ExportResult]) error {
		if s.Number == 1 && failed.CompareAndSwap(false, true) {
			return errors.New("the page could not be read")
		}
		return nil
	})
	id := r.startExport(acmeAnn, 3)
	eventually(t, "the failed attempt to be recorded", func() bool { return r.state(id).StepFailures == 1 })
	waiting := r.read(acmeAnn, id)
	if waiting.State != longrun.Running || waiting.Steps != 1 || !waiting.NextAttemptAt.Equal(t0.Add(5*time.Second)) {
		t.Fatalf("after the failed attempt: %+v", waiting)
	}
	// the retry is a job scheduled for five seconds later by the application's clock: while the
	// clock stands, the polls deliver nothing
	time.Sleep(3 * longrun.LocalPollInterval)
	if still := r.read(acmeAnn, id); still.Steps != 1 || still.State != longrun.Running {
		t.Fatalf("the retry ran before its time: %+v", still)
	}
	r.clock.Advance(5 * time.Second)
	eventually(t, "the run to succeed after the retry", func() bool { return r.state(id).State == longrun.Succeeded })
	if run := r.read(acmeAnn, id); run.Steps != 3 || run.StepFailures != 0 || r.pages(id) != 3 {
		t.Fatalf("after the retry: %+v pages=%d", run, r.pages(id))
	}
}

func TestTheLocalDriverHonoursCancelAndTheTimeLimit(t *testing.T) {
	r := newRig(t, rigOptions{local: true})

	// cancel: the second step waits until the test has asked for the cancel; it then commits, and
	// the worker sees the mark before the third
	entered, release := make(chan struct{}), make(chan struct{})
	var once atomic.Bool
	r.onStep(func(ctx context.Context, s *longrun.Step[ExportParams, ExportCheckpoint, ExportResult]) error {
		if s.Number == 1 && once.CompareAndSwap(false, true) {
			close(entered)
			select {
			case <-release:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		return nil
	})
	cancelled := r.startExport(acmeAnn, 5)
	select {
	case <-entered:
	case <-time.After(20 * time.Second):
		t.Fatal("the second step never started")
	}
	if view, err := r.runs.Cancel(t.Context(), acmeAnn, cancelled); err != nil || !view.CancelRequested || view.State != longrun.Running {
		t.Fatalf("cancel: %+v %v", view, err)
	}
	close(release)
	eventually(t, "the run to be cancelled", func() bool { return r.state(cancelled).State == longrun.Cancelled })
	if run := r.read(acmeAnn, cancelled); run.Steps != 2 || r.pages(cancelled) != 2 {
		t.Fatalf("cancelled: %+v pages=%d", run, r.pages(cancelled))
	}

	// the time limit: a run whose step keeps failing waits for a retry; at the limit its timer,
	// delivered by the local driver like any job, ends it
	r.onStep(func(context.Context, *longrun.Step[ExportParams, ExportCheckpoint, ExportResult]) error {
		return errors.New("the page could not be read")
	})
	late := r.startExport(acmeAnn, 3)
	eventually(t, "the failed attempt to be recorded", func() bool { return r.state(late).StepFailures == 1 })
	r.clock.Advance(31 * time.Minute)
	eventually(t, "the run to be stopped at its time limit", func() bool { return r.state(late).State == longrun.Failed })
	if run := r.read(acmeAnn, late); run.ErrorCode != longrun.CodeTimedOut || run.Steps != 0 {
		t.Fatalf("timed out: %+v", run)
	}
	if e := r.endedEvent(late).ended(t); e.ErrorCode != longrun.CodeTimedOut {
		t.Fatalf("the end event: %+v", e)
	}
}

func TestTheLocalDriverIsRefusedOutsideLocalAndTestAndBesideAnotherDeliverer(t *testing.T) {
	// any environment but local and test: start-up fails, and no loop of the driver exists
	for _, env := range []string{"production", "staging"} {
		_, err := tryRig(t, rigOptions{local: true, bare: true, env: map[string]string{"APP_ENV": env}})
		if got := problemsOf(err); err == nil || !strings.Contains(got, "longrun.WithLocalDelivery") ||
			!strings.Contains(got, "allowed only when APP_ENV is local or test (it is '"+env+"')") {
			t.Fatalf("APP_ENV %s: %v", env, got)
		}
	}
	// the same module without the option starts there
	prod, err := tryRig(t, rigOptions{bare: true, env: map[string]string{"APP_ENV": "production"}})
	if err != nil {
		t.Fatalf("without the option: %v", problemsOf(err))
	}
	if prod.runs.DeliversLocally() {
		t.Fatal("a module built without the option says it delivers locally")
	}
	for _, c := range prod.boot.HealthReport(t.Context()).Results {
		if strings.Contains(c.Name, longrun.LocalLoopName) {
			t.Fatalf("the local driver's loop exists in production: %+v", c)
		}
	}
	// local is allowed as test is
	local, err := tryRig(t, rigOptions{local: true, bare: true, env: map[string]string{"APP_ENV": "local"}})
	if err != nil {
		t.Fatalf("APP_ENV local: %v", problemsOf(err))
	}
	// a run has one deliverer: the platform's receiver cannot be told to deliver a local module's jobs
	if err := local.runs.DeliverTo("orders", "https://orders.example.com/fc/dispatch/long-runs"); err == nil || !strings.Contains(err.Error(), "longrun.WithLocalDelivery") {
		t.Fatalf("DeliverTo on a module that delivers locally: %v", err)
	}
}
