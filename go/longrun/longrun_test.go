package longrun_test

import (
	"context"
	"encoding/json/v2"
	"errors"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/push"
)

// ---- starting -----------------------------------------------------------------------------------

func TestARunStartedByAUseCaseIsARecordAndTwoJobsAndRunsToItsResult(t *testing.T) {
	r := newRig(t, rigOptions{})
	id := r.startExport(acmeAnn, 3)
	if !strings.HasPrefix(id, "run_") {
		t.Fatalf("id %q", id)
	}
	run := r.read(acmeAnn, id)
	if run.State != longrun.Queued || run.Kind != "orders-export" || run.StartedBy != "usr_ann" || run.Client.String() != "acme" ||
		!run.CreatedAt.Equal(t0) || !run.DeadlineAt.Equal(t0.Add(30*time.Minute)) || string(run.Params) != `{"pages":3}` {
		t.Fatalf("queued run: %+v", run)
	}
	// the work job, in the run's message group, and the timer of the time limit, in none
	jobs := r.jobs()
	if len(jobs) != 2 {
		t.Fatalf("jobs: %+v", jobs)
	}
	work, timer := jobs[0], jobs[1]
	if work.Code != "orders:long-run:orders-export" || work.TargetURL != "https://orders.example.com/fc/dispatch/long-runs" ||
		work.Delivery != (longrun.Delivery{Run: id, Seq: 1}) || work.MessageGroup != id || !work.ScheduledFor.IsZero() || work.Client.String() != "acme" {
		t.Fatalf("work job: %+v", work)
	}
	if timer.Delivery != (longrun.Delivery{Run: id, Deadline: true}) || timer.MessageGroup != "" || !timer.ScheduledFor.Equal(run.DeadlineAt) {
		t.Fatalf("timer: %+v", timer)
	}
	// the use case's audit row names the run
	if n := r.count(`SELECT count(*) FROM outbox_messages WHERE type = 'AUDIT_LOG' AND payload::jsonb->>'entityType' = 'LongRun' AND payload::jsonb->>'entityId' = $1`, id); n != 1 {
		t.Fatalf("audit rows: %d", n)
	}

	if n := r.deliverAll(); n != 1 {
		t.Fatalf("deliveries: %d", n)
	}
	run = r.read(acmeAnn, id)
	if run.State != longrun.Succeeded || run.Steps != 3 || string(run.Result) != `{"rows":300}` || run.StartedAt.IsZero() || run.FinishedAt.IsZero() ||
		run.Done != 3 || run.Total != 3 {
		t.Fatalf("finished run: %+v", run)
	}
	if n := r.pages(id); n != 3 {
		t.Fatalf("pages written: %d", n)
	}
	if !strings.Contains(r.logs.String(), `msg="long run finished"`) || !strings.Contains(r.logs.String(), "state=SUCCEEDED") {
		t.Fatalf("no finish line:\n%s", r.logs.String())
	}
}

func TestAUseCaseThatFailsLeavesNoRunAndNoJob(t *testing.T) {
	r := newRig(t, rigOptions{})
	if _, err := r.export.Run(t.Context(), acmeAnn, RequestExport{Pages: 0}); err == nil {
		t.Fatal("the command is invalid")
	}
	r.startExport(acmeAnn, 1)
	r.startExport(acmeAnn, 1)
	// the kind allows two at once: the third start fails the use case, and nothing of it is written
	_, err := r.export.Run(t.Context(), acmeAnn, RequestExport{Pages: 1})
	ue := usecaseError(t, err)
	if ue.Code() != longrun.CodeLimit || ue.Status() != 409 || ue.Details()["limit"] != "2" {
		t.Fatalf("refusal: %v %v", ue, ue.Details())
	}
	if n := r.count("SELECT count(*) FROM fw_long_runs"); n != 2 {
		t.Fatalf("runs: %d", n)
	}
	if n := len(r.jobs()); n != 4 {
		t.Fatalf("jobs: %d", n)
	}
	// the limit is per client
	r.startExport(globexAl, 1)
	// and counts the runs that have not ended
	r.deliverAll()
	r.startExport(acmeAnn, 1)
}

func TestStartFailsWithoutAStepFunctionOrAnEndpointAndForLargeParameters(t *testing.T) {
	r := newRig(t, rigOptions{noEndpoint: true})
	_, err := longrun.Start(r.runs, acmeAnn, OrdersExport, ExportParams{Pages: 1})
	if err == nil || !strings.Contains(err.Error(), "logres.ServeLongRuns") {
		t.Fatalf("no endpoint: %v", err)
	}
	if err := r.runs.DeliverTo("orders", "/fc/dispatch/long-runs"); err == nil {
		t.Fatal("a relative target was accepted")
	}
	if err := r.runs.DeliverTo("Orders", "https://orders.example.com/fc/dispatch/long-runs"); err == nil {
		t.Fatal("a malformed application code was accepted")
	}
	if err := r.runs.DeliverTo("orders", "https://orders.example.com/fc/dispatch/long-runs"); err != nil {
		t.Fatal(err)
	}
	other := longrun.NewKind[ExportParams, ExportCheckpoint, ExportResult]("not-handled")
	if _, err := longrun.Start(r.runs, acmeAnn, other, ExportParams{}); err == nil || !strings.Contains(err.Error(), "longrun.Handle") {
		t.Fatalf("no step function: %v", err)
	}
	if _, err := longrun.Start(r.runs, fw.Context{}, OrdersExport, ExportParams{}); !errors.Is(err, fw.ErrZeroContext) {
		t.Fatalf("zero context: %v", err)
	}
	_, err = longrun.Start(r.runs, acmeAnn, OrdersReport, ReportParams{Title: strings.Repeat("t", 70_000)})
	if ue := usecaseError(t, err); ue.Code() != longrun.CodeParamsTooLarge || ue.Status() != 400 {
		t.Fatalf("large parameters: %v", ue)
	}
}

// ---- steps, the budget and the hand-over ---------------------------------------------------------

func TestADeliveryHandsOverWhenItsBudgetIsSpentAndASupersededJobDoesNothing(t *testing.T) {
	// a step takes 4s and the budget is 10s: a delivery takes three steps, then hands over
	r := newRig(t, rigOptions{stepTakes: 4 * time.Second})
	id := r.startExport(acmeAnn, 7)
	first := r.jobs()[0]
	if _, err := r.platform.Deliver(t.Context(), first); err != nil {
		t.Fatal(err)
	}
	run := r.read(acmeAnn, id)
	if run.State != longrun.Running || run.Steps != 3 || run.Done != 3 || run.Total != 7 {
		t.Fatalf("after the first delivery: %+v", run)
	}
	jobs := r.jobs()
	if len(jobs) != 2 || jobs[1].Delivery != (longrun.Delivery{Run: id, Seq: 2}) || jobs[1].MessageGroup != id {
		t.Fatalf("the follow-up job: %+v", jobs)
	}
	// the platform delivers the first job again (its answer was lost): it was superseded
	svc := fw.ServiceContextFor(fw.MustClientID("acme"), fw.MustPrincipalID("svc_orders"))
	out, err := r.runs.Deliver(t.Context(), svc, first.Delivery)
	if err != nil || out.RetryIn != 0 {
		t.Fatalf("duplicate: %+v %v", out, err)
	}
	if again := r.read(acmeAnn, id); again.Steps != 3 || r.pages(id) != 3 {
		t.Fatalf("a superseded job took a step: %+v", again)
	}
	// the follow-up jobs finish it: 3 + 3 + 1 steps
	out, err = r.runs.Deliver(t.Context(), svc, longrun.Delivery{Run: id, Seq: 2})
	if err != nil || out.RetryIn != 0 {
		t.Fatalf("second: %+v %v", out, err)
	}
	if mid := r.read(acmeAnn, id); mid.State != longrun.Running || mid.Steps != 6 {
		t.Fatalf("after the second delivery: %+v", mid)
	}
	if _, err = r.runs.Deliver(t.Context(), svc, longrun.Delivery{Run: id, Seq: 3}); err != nil {
		t.Fatal(err)
	}
	run = r.read(acmeAnn, id)
	if run.State != longrun.Succeeded || run.Steps != 7 || r.pages(id) != 7 || string(run.Result) != `{"rows":700}` {
		t.Fatalf("finished: %+v pages=%d", run, r.pages(id))
	}
	// every job delivered once more changes nothing
	for seq := 1; seq <= 3; seq++ {
		if _, err := r.runs.Deliver(t.Context(), svc, longrun.Delivery{Run: id, Seq: seq}); err != nil {
			t.Fatal(err)
		}
	}
	if after := r.read(acmeAnn, id); after.Steps != 7 || !after.UpdatedAt.Equal(run.UpdatedAt) {
		t.Fatalf("a finished run changed: %+v", after)
	}
}

func TestADeliveryThatDiesInAStepIsRepeatedFromTheCheckpointAndTwoDeliveriesExcludeEachOther(t *testing.T) {
	r := newRig(t, rigOptions{})
	id := r.startExport(acmeAnn, 5)
	entered, release := make(chan struct{}), make(chan struct{})
	first := true
	r.onStep(func(_ context.Context, s *longrun.Step[ExportParams, ExportCheckpoint, ExportResult]) error {
		if s.Number == 2 && first {
			first = false
			close(entered)
			<-release // the process hangs in its third step
		}
		return nil
	})
	job := r.jobs()[0]
	cx := r.platform.Context(job)
	hung := make(chan error, 1)
	go func() {
		_, err := r.runs.Deliver(context.WithoutCancel(t.Context()), cx, job.Delivery)
		hung <- err
	}()
	<-entered
	// two steps are committed; the third is open
	if run := r.read(acmeAnn, id); run.State != longrun.Running || run.Steps != 2 {
		t.Fatalf("while the step is open: %+v", run)
	}
	// the platform delivers the same job again while the first delivery holds the run: deferred
	out, err := r.runs.Deliver(t.Context(), cx, job.Delivery)
	if err != nil || out.RetryIn != 2*time.Second {
		t.Fatalf("a second delivery at once: %+v %v", out, err)
	}
	// the process dies: its connection goes, and with it the open step and the run's lock
	if n := r.count(`SELECT count(*) FROM (SELECT pg_terminate_backend(pid) FROM pg_locks
		WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) t`); n != 1 {
		t.Fatalf("backends holding a run's lock: %d", n)
	}
	// nothing acknowledged the job, so the platform delivers it again: the run goes on from its checkpoint
	for range 500 { // the server drops the dead connection's lock within moments
		if out, err = r.runs.Deliver(t.Context(), cx, job.Delivery); err != nil {
			t.Fatal(err)
		}
		if out.RetryIn == 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	run := r.read(acmeAnn, id)
	if run.State != longrun.Succeeded || run.Steps != 5 || run.StepFailures != 0 || string(run.Result) != `{"rows":500}` {
		t.Fatalf("after the redelivery: %+v", run)
	}
	// each page was written once: the open step's page went with its transaction
	if n := r.pages(id); n != 5 {
		t.Fatalf("pages: %d", n)
	}
	// the hung process, if it ever wakes, changes nothing
	close(release)
	if err := <-hung; err != nil {
		t.Logf("the hung delivery ended with: %v", err)
	}
	if after := r.read(acmeAnn, id); after.State != longrun.Succeeded || after.Steps != 5 || r.pages(id) != 5 {
		t.Fatalf("the hung delivery changed the run: %+v", after)
	}
}

// ---- failure --------------------------------------------------------------------------------------

func TestAFailedStepIsTriedAgainAfterABackoffAndGoesOn(t *testing.T) {
	r := newRig(t, rigOptions{})
	id := r.startExport(acmeAnn, 3)
	failures := 0
	r.onStep(func(_ context.Context, s *longrun.Step[ExportParams, ExportCheckpoint, ExportResult]) error {
		if s.Number == 1 && failures < 2 {
			failures++
			if failures == 2 {
				panic("the second attempt panics")
			}
			return errors.New("the warehouse did not answer for customer 42")
		}
		return nil
	})
	if n := r.deliverAll(); n != 1 {
		t.Fatalf("deliveries: %d", n)
	}
	run := r.read(acmeAnn, id)
	if run.State != longrun.Running || run.Steps != 1 || run.StepFailures != 1 || !run.NextAttemptAt.Equal(t0.Add(5*time.Second)) {
		t.Fatalf("after the first failure: %+v", run)
	}
	// the failed step's page is not written; the retry is a job of its own, held until its time
	if n := r.pages(id); n != 1 {
		t.Fatalf("pages: %d", n)
	}
	jobs := r.jobs()
	retry := jobs[len(jobs)-1]
	if retry.Delivery != (longrun.Delivery{Run: id, Seq: 2}) || !retry.ScheduledFor.Equal(t0.Add(5*time.Second)) {
		t.Fatalf("retry job: %+v", retry)
	}
	if n := r.deliverAll(); n != 0 {
		t.Fatalf("a job was delivered before its time: %d", n)
	}
	// delivered early all the same, it is put off until its time
	if out, err := r.platform.Deliver(t.Context(), retry); err != nil || out.RetryIn != 5*time.Second {
		t.Fatalf("early: %+v %v", out, err)
	}
	// the reader sees that a retry is waiting, and never the error's text
	v, err := r.runs.View(t.Context(), acmeAnn, id)
	if err != nil || v.StepFailures != 1 || v.NextAttemptAt == nil || v.Error != nil {
		t.Fatalf("view: %+v %v", v, err)
	}
	r.clock.Advance(5 * time.Second)
	r.deliverAll() // the second attempt panics: twice the wait
	run = r.read(acmeAnn, id)
	if run.StepFailures != 2 || !run.NextAttemptAt.Equal(t0.Add(15*time.Second)) || run.Steps != 1 {
		t.Fatalf("after the second failure: %+v", run)
	}
	r.clock.Advance(10 * time.Second)
	r.deliverAll() // the third attempt works, and the run goes on to its end
	run = r.read(acmeAnn, id)
	if run.State != longrun.Succeeded || run.Steps != 3 || run.StepFailures != 0 || !run.NextAttemptAt.IsZero() || r.pages(id) != 3 {
		t.Fatalf("finished: %+v", run)
	}
	logs := r.logs.String()
	if !strings.Contains(logs, "a step failed and is tried again") || !strings.Contains(logs, "the step panicked") || !strings.Contains(logs, "longrun_test.go") {
		t.Fatalf("no warning:\n%s", logs)
	}
}

func TestAStepThatKeepsFailingFailsTheRunAndTheReaderNeverSeesTheErrorText(t *testing.T) {
	r := newRig(t, rigOptions{})
	id := r.startExport(acmeAnn, 3)
	r.onStep(func(_ context.Context, s *longrun.Step[ExportParams, ExportCheckpoint, ExportResult]) error {
		if s.Number == 1 {
			return errors.New("the warehouse did not answer for customer 42")
		}
		return nil
	})
	for range 3 { // the kind allows three attempts
		r.deliverAll()
		r.clock.Advance(time.Minute)
	}
	run := r.read(acmeAnn, id)
	if run.State != longrun.Failed || run.ErrorCode != longrun.CodeStepFailed || run.Steps != 1 || run.FinishedAt.IsZero() {
		t.Fatalf("failed run: %+v", run)
	}
	if strings.Contains(run.ErrorMessage, "customer 42") {
		t.Fatalf("the error's text reached the record: %q", run.ErrorMessage)
	}
	v, err := r.runs.View(t.Context(), acmeAnn, id)
	if err != nil || v.Error == nil || v.Error.Code != "STEP_FAILED" || v.Result != nil {
		t.Fatalf("view: %+v %v", v, err)
	}
	// the jobs left over are acknowledged and do nothing
	r.clock.Advance(time.Hour)
	r.deliverAll()
	if after := r.read(acmeAnn, id); after.State != longrun.Failed || !after.UpdatedAt.Equal(run.UpdatedAt) {
		t.Fatalf("a failed run changed: %+v", after)
	}
	if n := len(r.jobs()); n != 0 {
		t.Fatalf("jobs left: %d", n)
	}
}

func TestAStepFailsTheRunForGoodWithItsOwnCodeAndABadOutcomeIsAProgrammingError(t *testing.T) {
	r := newRig(t, rigOptions{})
	committed, err := r.report.Run(t.Context(), acmeAnn, ReportParams{Title: "empty", Reject: true})
	if err != nil {
		t.Fatal(err)
	}
	ev, _ := committed.Event()
	id := ev.Run
	r.deliverAll()
	run := r.read(acmeAnn, id)
	if run.State != longrun.Failed || run.ErrorCode != "REPORT_EMPTY" || run.ErrorMessage != "There are no orders to report on." || run.Steps != 1 {
		t.Fatalf("failed by its step: %+v", run)
	}

	// a checkpoint over longrun.max-checkpoint-bytes fails the run at once, without a retry
	small := newRig(t, rigOptions{env: map[string]string{"LONGRUN_MAX_CHECKPOINT_BYTES": "1024"}})
	committed, err = small.report.Run(t.Context(), acmeAnn, ReportParams{Title: "huge", Huge: true})
	if err != nil {
		t.Fatal(err)
	}
	small.deliverAll()
	smallEv, _ := committed.Event()
	run = small.read(acmeAnn, smallEv.Run)
	if run.State != longrun.Failed || run.ErrorCode != longrun.CodeCheckpointTooLarge || run.Steps != 0 {
		t.Fatalf("a checkpoint too large: %+v", run)
	}
}

// ---- cancel ---------------------------------------------------------------------------------------

func TestCancelMarksTheRunAndTheWorkerStopsAtItsNextStep(t *testing.T) {
	// the budget is 0: every delivery takes one step and hands over
	r := newRig(t, rigOptions{env: map[string]string{"LONGRUN_DELIVERY_BUDGET": "0s"}})
	id := r.startExport(acmeAnn, 5)
	if _, err := r.platform.Deliver(t.Context(), r.jobs()[0]); err != nil {
		t.Fatal(err)
	}
	v, err := r.runs.Cancel(t.Context(), acmeAnn, id)
	if err != nil || v.State != longrun.Running || !v.CancelRequested || v.Steps != 1 {
		t.Fatalf("cancel: %+v %v", v, err)
	}
	// asking again changes nothing
	again, err := r.runs.Cancel(t.Context(), acmeAnn, id)
	if err != nil || !again.UpdatedAt.Equal(v.UpdatedAt) {
		t.Fatalf("second cancel: %+v %v", again, err)
	}
	r.clock.Advance(time.Second)
	r.deliverAll()
	run := r.read(acmeAnn, id)
	if run.State != longrun.Cancelled || run.Steps != 1 || r.pages(id) != 1 || run.ErrorCode != "" || !run.FinishedAt.Equal(t0.Add(time.Second)) {
		t.Fatalf("cancelled: %+v", run)
	}
	// a job for a cancelled run is acknowledged and does nothing, and so is its timer
	r.clock.Advance(time.Hour)
	if n := r.deliverAll(); n != 1 {
		t.Fatalf("the timer was not delivered: %d", n)
	}
	if after := r.read(acmeAnn, id); after.State != longrun.Cancelled || !after.UpdatedAt.Equal(run.UpdatedAt) {
		t.Fatalf("a cancelled run changed: %+v", after)
	}
	// a cancel of a run that has ended answers it as it is
	if v, err := r.runs.Cancel(t.Context(), acmeAnn, id); err != nil || v.State != longrun.Cancelled {
		t.Fatalf("cancel of an ended run: %+v %v", v, err)
	}

	// a queued run is cancelled when its first job arrives, without a step
	queued := r.startExport(acmeAnn, 5)
	if v, err := r.runs.Cancel(t.Context(), acmeAnn, queued); err != nil || v.State != longrun.Queued || !v.CancelRequested {
		t.Fatalf("cancel of a queued run: %+v %v", v, err)
	}
	r.deliverAll()
	if run := r.read(acmeAnn, queued); run.State != longrun.Cancelled || run.Steps != 0 || !run.StartedAt.IsZero() {
		t.Fatalf("queued, then cancelled: %+v", run)
	}
}

// ---- the time limit -------------------------------------------------------------------------------

func TestARunStillUnfinishedAtItsTimeLimitIsFailedByItsTimer(t *testing.T) {
	r := newRig(t, rigOptions{env: map[string]string{"LONGRUN_DELIVERY_BUDGET": "0s"}})
	id := r.startExport(acmeAnn, 5)
	jobs := r.jobs()
	work, timer := jobs[0], jobs[1]
	if _, err := r.platform.Deliver(t.Context(), work); err != nil {
		t.Fatal(err)
	}
	// the timer delivered before its time is put off (at most five minutes at once)
	if out, err := r.platform.Deliver(t.Context(), timer); err != nil || out.RetryIn != 5*time.Minute {
		t.Fatalf("an early timer: %+v %v", out, err)
	}
	// nothing delivers the follow-up job; at the time limit the timer ends the run
	r.clock.Advance(30 * time.Minute)
	if out, err := r.platform.Deliver(t.Context(), timer); err != nil || out.RetryIn != 0 {
		t.Fatalf("the timer: %+v %v", out, err)
	}
	run := r.read(acmeAnn, id)
	if run.State != longrun.Failed || run.ErrorCode != longrun.CodeTimedOut || run.Steps != 1 || run.ErrorMessage == "" {
		t.Fatalf("timed out: %+v", run)
	}
	// and the follow-up job, arriving late, does nothing
	r.deliverAll()
	if after := r.read(acmeAnn, id); !after.UpdatedAt.Equal(run.UpdatedAt) {
		t.Fatalf("changed after the time limit: %+v", after)
	}

	// the worker itself fails a run whose next step would start after the limit
	late := r.startExport(acmeAnn, 5)
	r.clock.Advance(31 * time.Minute)
	for _, j := range r.jobs() {
		if j.Delivery.Run == late && !j.Delivery.Deadline {
			if _, err := r.platform.Deliver(t.Context(), j); err != nil {
				t.Fatal(err)
			}
		}
	}
	if run := r.read(acmeAnn, late); run.State != longrun.Failed || run.ErrorCode != longrun.CodeTimedOut || run.Steps != 0 {
		t.Fatalf("late: %+v", run)
	}
}

// ---- who may read and cancel ----------------------------------------------------------------------

func TestARunIsReadByItsStarterOrWithThePermissionAndNeverByAnotherClient(t *testing.T) {
	r := newRig(t, rigOptions{})
	id := r.startExport(acmeAnn, 2)
	ctx := t.Context()

	if _, ok, err := r.runs.Read(ctx, globexAl, id); err != nil || ok {
		t.Fatalf("another client read the run: %v %v", ok, err)
	}
	for name, cx := range map[string]fw.Context{
		"another client":                     globexAl,
		"another client with the permission": cxOf("globex", "usr_al", readAll.String(), cancelAll.String()),
		"another principal":                  acmeBob,
		"the same principal id elsewhere":    cxOf("globex", "usr_ann"),
		"no principal":                       cxOf("acme", ""),
	} {
		if _, err := r.runs.View(ctx, cx, id); !isStatus(err, 404) {
			t.Errorf("%s: view answered %v", name, err)
		}
		if _, err := r.runs.Cancel(ctx, cx, id); !isStatus(err, 404) {
			t.Errorf("%s: cancel answered %v", name, err)
		}
	}
	if n := r.count("SELECT count(*) FROM fw_long_runs WHERE cancel_requested_at IS NOT NULL"); n != 0 {
		t.Fatalf("a refused cancel marked the run")
	}
	reader := cxOf("acme", "usr_bob", readAll.String())
	if v, err := r.runs.View(ctx, reader, id); err != nil || v.ID != id || v.CanCancel {
		t.Fatalf("with the read permission: %+v %v", v, err)
	}
	// canCancel is the reader's: the starter and a holder of the cancel-all permission, while the
	// run is active and carries no mark (section 12.1)
	if v, err := r.runs.View(ctx, acmeAnn, id); err != nil || !v.CanCancel {
		t.Fatalf("the starter may cancel: %+v %v", v, err)
	}
	if v, err := r.runs.View(ctx, cxOf("acme", "usr_bob", readAll.String(), cancelAll.String()), id); err != nil || !v.CanCancel {
		t.Fatalf("a holder of both permissions may cancel: %+v %v", v, err)
	}
	// reading is not cancelling
	if _, err := r.runs.Cancel(ctx, reader, id); !isStatus(err, 403) {
		t.Fatalf("cancel with the read permission only: %v", err)
	}
	if v, err := r.runs.Cancel(ctx, cxOf("acme", "usr_bob", readAll.String(), cancelAll.String()), id); err != nil || !v.CancelRequested || v.CanCancel {
		t.Fatalf("cancel with both permissions: %+v %v", v, err)
	}
	if v, err := r.runs.View(ctx, acmeAnn, id); err != nil || v.CanCancel {
		t.Fatalf("a marked run cannot be cancelled again: %+v %v", v, err)
	}
	// a wildcard permission is a permission
	if _, err := r.runs.View(ctx, cxOf("acme", "usr_bob", "orders:admin:*:*"), id); err != nil {
		t.Fatalf("with a wildcard: %v", err)
	}
	// the delivery of a job that names another client's run finds nothing and is acknowledged
	out, err := r.runs.Deliver(ctx, fw.ServiceContextFor(fw.MustClientID("globex"), fw.MustPrincipalID("svc_orders")), longrun.Delivery{Run: id, Seq: 1})
	if err != nil || out.RetryIn != 0 {
		t.Fatalf("a delivery for another client: %+v %v", out, err)
	}
	if run := r.read(acmeAnn, id); run.State != longrun.Queued {
		t.Fatalf("another client's delivery moved the run: %+v", run)
	}
}

func isStatus(err error, status int) bool {
	var se interface{ Status() int }
	return errors.As(err, &se) && se.Status() == status
}

func TestTheListIsTheCallersOwnOrEveryRunWithThePermission(t *testing.T) {
	r := newRig(t, rigOptions{})
	ctx := t.Context()
	// Start alone writes nothing: its step must be in a plan that commits
	if _, err := longrun.Start(r.runs, acmeAnn, OrdersExport, ExportParams{Pages: 1}); err != nil {
		t.Fatal(err)
	}
	if n := r.count("SELECT count(*) FROM fw_long_runs"); n != 0 {
		t.Fatalf("Start wrote %d runs", n)
	}
	report := func() string {
		t.Helper()
		committed, err := r.report.Run(ctx, acmeAnn, ReportParams{Title: "t"})
		if err != nil {
			t.Fatal(err)
		}
		ev, _ := committed.Event()
		return ev.Run
	}
	// the limit of a kind is the client's, whoever starts the run
	a1 := r.startExport(acmeAnn, 1)
	b1 := r.startExport(acmeBob, 1)
	g1 := r.startExport(globexAl, 1)
	a2, a3 := report(), report()
	ids := func(p longrun.RunPage) string {
		var out []string
		for _, v := range p.Items {
			out = append(out, v.ID)
		}
		return strings.Join(out, " ")
	}
	page, err := r.runs.List(ctx, acmeAnn, longrun.ListOptions{})
	if err != nil || ids(page) != a3+" "+a2+" "+a1 || page.NextCursor != nil {
		t.Fatalf("ann's runs: %v %v", ids(page), err)
	}
	// pages of two, newest first
	first, err := r.runs.List(ctx, acmeAnn, longrun.ListOptions{Limit: 2})
	if err != nil || ids(first) != a3+" "+a2 || first.NextCursor == nil || *first.NextCursor != a2 {
		t.Fatalf("first page: %v %v", ids(first), err)
	}
	second, err := r.runs.List(ctx, acmeAnn, longrun.ListOptions{Limit: 2, After: *first.NextCursor})
	if err != nil || ids(second) != a1 || second.NextCursor != nil {
		t.Fatalf("second page: %v %v", ids(second), err)
	}
	if byKind, err := r.runs.List(ctx, acmeAnn, longrun.ListOptions{Kind: "orders-export"}); err != nil || ids(byKind) != a1 {
		t.Fatalf("by kind: %v %v", ids(byKind), err)
	}
	r.deliverAll()
	if done, err := r.runs.List(ctx, acmeAnn, longrun.ListOptions{State: longrun.Succeeded}); err != nil || len(done.Items) != 3 {
		t.Fatalf("by state: %v %v", ids(done), err)
	}
	if _, err := r.runs.List(ctx, acmeAnn, longrun.ListOptions{All: true}); !isStatus(err, 403) {
		t.Fatalf("all without the permission: %v", err)
	}
	all, err := r.runs.List(ctx, cxOf("acme", "usr_bob", readAll.String()), longrun.ListOptions{All: true})
	if err != nil || len(all.Items) != 4 || strings.Contains(ids(all), g1) || !strings.Contains(ids(all), b1) {
		t.Fatalf("every run of the client: %v %v", ids(all), err)
	}
	if none, err := r.runs.List(ctx, cxOf("acme", ""), longrun.ListOptions{}); err != nil || len(none.Items) != 0 {
		t.Fatalf("a caller without a principal: %v %v", ids(none), err)
	}
}

// ---- the routes -----------------------------------------------------------------------------------

func TestTheRoutesAnswer202WithTheLocationAndTheRunAndRefuseOthers(t *testing.T) {
	r := newRig(t, rigOptions{pushes: true})
	a := r.call("POST", "/api/orders/exports?pages=2", "acme usr_ann")
	if a.status != 202 {
		t.Fatalf("start: %d %s", a.status, a.body)
	}
	id, _ := a.json(t)["id"].(string)
	if a.header.Get("Location") != "/api/long-runs/"+id || a.json(t)["state"] != "QUEUED" {
		t.Fatalf("start answer: %q %s", a.header.Get("Location"), a.body)
	}
	if a.json(t)["topic"] != "orders:long-run:usr_ann:"+id {
		t.Fatalf("topic: %s", a.body)
	}
	if _, has := a.json(t)["params"]; has {
		t.Fatalf("the view carries the parameters: %s", a.body)
	}
	r.deliverAll()
	a = r.call("GET", "/api/long-runs/"+id, "acme usr_ann")
	want := `"state":"SUCCEEDED"`
	if a.status != 200 || !strings.Contains(a.body, want) || !strings.Contains(a.body, `"result":{"rows":200}`) ||
		!strings.Contains(a.body, `"progress":{"done":2,"total":2}`) {
		t.Fatalf("read: %d %s", a.status, a.body)
	}
	for _, caller := range []string{"globex usr_al", "acme usr_bob", "globex usr_ann orders:admin:long-runs:read"} {
		if a := r.call("GET", "/api/long-runs/"+id, caller); a.status != 404 || a.code(t) != "NOT_FOUND" {
			t.Errorf("%s read the run: %d %s", caller, a.status, a.body)
		}
		if a := r.call("POST", "/api/long-runs/"+id+"/cancel", caller); a.status != 404 {
			t.Errorf("%s cancelled the run: %d %s", caller, a.status, a.body)
		}
	}
	if a := r.call("GET", "/api/long-runs/"+id, ""); a.status != 401 {
		t.Fatalf("no caller: %d %s", a.status, a.body)
	}
	if a := r.call("GET", "/api/long-runs/"+id, "acme usr_bob orders:admin:long-runs:read"); a.status != 200 {
		t.Fatalf("with the permission: %d %s", a.status, a.body)
	}
	if a := r.call("POST", "/api/long-runs/"+id+"/cancel", "acme usr_bob orders:admin:long-runs:read"); a.status != 403 {
		t.Fatalf("cancel with the read permission: %d %s", a.status, a.body)
	}
	if a := r.call("POST", "/api/long-runs/"+id+"/cancel", "acme usr_ann"); a.status != 200 || a.json(t)["state"] != "SUCCEEDED" {
		t.Fatalf("cancel of a finished run: %d %s", a.status, a.body)
	}
	a = r.call("GET", "/api/long-runs?state=SUCCEEDED&limit=1", "acme usr_ann")
	if a.status != 200 || !strings.Contains(a.body, `"items":[{"id":"`+id) || strings.Contains(a.body, "nextCursor") {
		t.Fatalf("list: %d %s", a.status, a.body)
	}
	if a := r.call("GET", "/api/long-runs?all=true", "acme usr_ann"); a.status != 403 {
		t.Fatalf("all: %d %s", a.status, a.body)
	}
	if a := r.call("GET", "/api/long-runs?limit=500", "acme usr_ann"); a.status != 400 {
		t.Fatalf("limit: %d %s", a.status, a.body)
	}
	if a := r.call("GET", "/api/long-runs?state=PAUSED", "acme usr_ann"); a.status != 400 {
		t.Fatalf("an unknown state: %d %s", a.status, a.body)
	}
	// the third export at once is refused by the use case, as 409
	r.call("POST", "/api/orders/exports", "acme usr_ann")
	r.call("POST", "/api/orders/exports", "acme usr_ann")
	if a := r.call("POST", "/api/orders/exports", "acme usr_ann"); a.status != 409 || a.code(t) != "LONG_RUN_LIMIT" {
		t.Fatalf("over the limit: %d %s", a.status, a.body)
	}

	// the operations are in the OpenAPI document
	doc, problems := r.web.OpenAPI()
	if len(problems) > 0 {
		t.Fatalf("the document: %v", problems)
	}
	for _, want := range []string{`"getLongRun"`, `"listLongRuns"`, `"cancelLongRun"`, `"/api/long-runs/{id}"`, `"RunView"`, `"202"`} {
		if !strings.Contains(string(doc), want) {
			t.Errorf("the document lacks %s", want)
		}
	}
}

func TestAResultIsARedirectToAShortLivedSignedURLWhenTheModuleSignsResults(t *testing.T) {
	r := newRig(t, rigOptions{signedResults: true, env: map[string]string{"OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL": "http://files.test"}})
	committed, err := r.report.Run(t.Context(), acmeAnn, ReportParams{Title: "November"})
	if err != nil {
		t.Fatal(err)
	}
	ev, _ := committed.Event()
	id := ev.Run
	r.deliverAll()
	run := r.read(acmeAnn, id)
	if run.State != longrun.Succeeded || run.Object == nil {
		t.Fatalf("run: %+v", run)
	}
	a := r.call("GET", "/api/long-runs/"+id+"/result", "acme usr_ann")
	if a.status != http.StatusSeeOther || a.body != "" || a.header.Get("Cache-Control") != "private, no-store" ||
		a.header.Get("Referrer-Policy") != "no-referrer" {
		t.Fatalf("the result: %d %q %v", a.status, a.body, a.header)
	}
	// the location is a URL this application signed: for this object, as a download, for a minute
	loc, err := url.Parse(a.header.Get("Location"))
	if err != nil || loc.Scheme != "http" || loc.Host != "files.test" {
		t.Fatalf("the location does not start at the public base URL: %v", err)
	}
	signed, err := r.stores.VerifySignedRequest(http.MethodGet, path.Base(loc.Path), loc.RawQuery)
	if err != nil {
		t.Fatal(err)
	}
	if signed.Store.Name() != "reports" || signed.Method != http.MethodGet || signed.Key != run.Object.Key || signed.DownloadAs != "orders.csv" {
		t.Fatalf("the signed request: %s %s %s %q", signed.Store.Name(), signed.Method, signed.Key, signed.DownloadAs)
	}
	if exp := loc.Query().Get("exp"); exp != strconv.FormatInt(r.clock.Now().Add(longrun.ResultLinkExpiry).Unix(), 10) {
		t.Fatalf("the URL expires at %s, want one minute from now", exp)
	}
	// the read rule comes first: nobody else is given a URL
	for _, caller := range []string{"globex usr_al", "acme usr_bob", ""} {
		if a := r.call("GET", "/api/long-runs/"+id+"/result", caller); a.status == http.StatusSeeOther || a.header.Get("Location") != "" {
			t.Errorf("%q was given a signed URL: %d", caller, a.status)
		}
	}
	// an object that is no longer kept is a 404 here, not a redirect to the store's error
	store, err := r.stores.Get("reports")
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Delete(t.Context(), run.Object.Key); err != nil {
		t.Fatal(err)
	}
	if a := r.call("GET", "/api/long-runs/"+id+"/result", "acme usr_ann"); a.status != 404 || a.header.Get("Location") != "" {
		t.Fatalf("a deleted object: %d %s", a.status, a.body)
	}
}

func TestAStoreThatCannotSignStillServesTheResultThroughTheApplication(t *testing.T) {
	// no public base URL: the memory store answers ErrUnsupported for a signed URL
	r := newRig(t, rigOptions{signedResults: true})
	committed, err := r.report.Run(t.Context(), acmeAnn, ReportParams{Title: "November"})
	if err != nil {
		t.Fatal(err)
	}
	ev, _ := committed.Event()
	id := ev.Run
	r.deliverAll()
	a := r.call("GET", "/api/long-runs/"+id+"/result", "acme usr_ann")
	if a.status != 200 || a.body != "order,total\n1,10.00\n2,12.50\n" || a.header.Get("Location") != "" {
		t.Fatalf("the result: %d %q %v", a.status, a.body, a.header)
	}
}

func TestTheResultKeyHasTheClientAsASegment(t *testing.T) {
	acme, c10 := fw.MustClientID("acme"), fw.MustClientID("c10")
	if got := longrun.ObjectKey(acme, "run_1", "orders.csv"); got != "long-runs/acme/run_1/orders.csv" {
		t.Fatalf("ObjectKey: %q", got)
	}
	if got := longrun.ObjectPrefix(acme); got != "long-runs/acme/" {
		t.Fatalf("ObjectPrefix: %q", got)
	}
	// the prefix ends with "/": client c1's prefix is not a prefix of client c10's keys
	if strings.HasPrefix(longrun.ObjectKey(c10, "run_1", "a.csv"), longrun.ObjectPrefix(fw.MustClientID("c1"))) {
		t.Fatal("c1's prefix reaches c10's keys")
	}
}

func TestAResultWrittenUnderTheOldKeyIsStillServed(t *testing.T) {
	// go/v0.5.0 proposed long-runs/{run}/{file}; the key is stored on the record, so such an object
	// stays readable after the key gained its client segment
	r := newRig(t, rigOptions{})
	committed, err := r.report.Run(t.Context(), acmeAnn, ReportParams{Title: "November", OldKey: true})
	if err != nil {
		t.Fatal(err)
	}
	ev, _ := committed.Event()
	id := ev.Run
	r.deliverAll()
	if run := r.read(acmeAnn, id); run.Object == nil || run.Object.Key != "long-runs/"+id+"/orders.csv" {
		t.Fatalf("run: %+v", run)
	}
	a := r.call("GET", "/api/long-runs/"+id+"/result", "acme usr_ann")
	if a.status != 200 || a.body != "order,total\n1,10.00\n2,12.50\n" {
		t.Fatalf("the result under the old key: %d %q", a.status, a.body)
	}
}

func TestALargeResultIsAnObjectServedUnderTheReadRule(t *testing.T) {
	r := newRig(t, rigOptions{})
	committed, err := r.report.Run(t.Context(), acmeAnn, ReportParams{Title: "November"})
	if err != nil {
		t.Fatal(err)
	}
	ev, _ := committed.Event()
	id := ev.Run
	if a := r.call("GET", "/api/long-runs/"+id+"/result", "acme usr_ann"); a.status != 404 {
		t.Fatalf("a result before the run ended: %d %s", a.status, a.body)
	}
	r.deliverAll()
	run := r.read(acmeAnn, id)
	if run.State != longrun.Succeeded || run.Object == nil || run.Object.Store != "reports" || run.Object.Key != "long-runs/acme/"+id+"/orders.csv" || run.Object.Bytes != 28 {
		t.Fatalf("run: %+v %+v", run, run.Object)
	}
	a := r.call("GET", "/api/long-runs/"+id, "acme usr_ann")
	obj, _ := a.json(t)["resultObject"].(map[string]any)
	if obj["href"] != "/api/long-runs/"+id+"/result" || obj["fileName"] != "orders.csv" || obj["contentType"] != "text/csv" || obj["bytes"] != float64(28) {
		t.Fatalf("the view's object: %s", a.body)
	}
	// the view never shows where the object is kept
	if strings.Contains(a.body, "reports") || strings.Contains(a.body, "/"+id+"/orders.csv") {
		t.Fatalf("the view shows the store or the key: %s", a.body)
	}
	a = r.call("GET", "/api/long-runs/"+id+"/result", "acme usr_ann")
	if a.status != 200 || a.body != "order,total\n1,10.00\n2,12.50\n" || a.header.Get("Content-Type") != "text/csv" ||
		a.header.Get("Content-Disposition") != `attachment; filename="orders.csv"` {
		t.Fatalf("the result: %d %q %v", a.status, a.body, a.header)
	}
	for _, caller := range []string{"globex usr_al", "acme usr_bob", ""} {
		if a := r.call("GET", "/api/long-runs/"+id+"/result", caller); a.status == 200 || strings.Contains(a.body, "order,total") {
			t.Errorf("%q read the result: %d", caller, a.status)
		}
	}
	// an object that is no longer kept is a 404, not an error
	store, err := r.stores.Get("reports")
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Delete(t.Context(), run.Object.Key); err != nil {
		t.Fatal(err)
	}
	if a := r.call("GET", "/api/long-runs/"+id+"/result", "acme usr_ann"); a.status != 404 {
		t.Fatalf("a deleted object: %d %s", a.status, a.body)
	}
}

// ---- pushes ---------------------------------------------------------------------------------------

type pushRow struct {
	Topic string         `json:"topic"`
	Type  string         `json:"type"`
	Data  map[string]any `json:"data"`
}

func (r *rig) pushRows() []pushRow {
	r.t.Helper()
	rows, err := r.db.Pool().Query(r.t.Context(), "SELECT payload FROM outbox_messages WHERE type = 'PUSH' ORDER BY id")
	if err != nil {
		r.t.Fatal(err)
	}
	defer rows.Close()
	var out []pushRow
	for rows.Next() {
		var payload string
		if err := rows.Scan(&payload); err != nil {
			r.t.Fatal(err)
		}
		var p pushRow
		if err := json.Unmarshal([]byte(payload), &p); err != nil {
			r.t.Fatalf("push row %s: %v", payload, err)
		}
		out = append(out, p)
	}
	return out
}

func TestProgressIsPushedOnATopicOfTheRunThrottledAndOnlyItsStarterMayFollowIt(t *testing.T) {
	// a step takes 400ms and the interval is 1s: of six continuing steps, every third is pushed
	r := newRig(t, rigOptions{pushes: true, stepTakes: 400 * time.Millisecond})
	id := r.startExport(acmeAnn, 7)
	r.deliverAll()
	rows := r.pushRows()
	var states []string
	for _, p := range rows {
		if p.Topic != "orders:long-run:usr_ann:"+id || p.Type != longrun.PushType {
			t.Fatalf("push: %+v", p)
		}
		if len(p.Data) != 6 || p.Data["id"] != id || p.Data["kind"] != "orders-export" {
			t.Fatalf("push data: %+v", p.Data)
		}
		states = append(states, p.Data["state"].(string))
	}
	// RUNNING, then progress after 3 steps (1.2s) and after 6 (2.4s), then SUCCEEDED
	if len(rows) != 4 || strings.Join(states, " ") != "RUNNING RUNNING RUNNING SUCCEEDED" {
		t.Fatalf("pushes: %v", rows)
	}
	if rows[1].Data["done"] != float64(3) || rows[2].Data["done"] != float64(6) || rows[3].Data["steps"] != float64(7) {
		t.Fatalf("progress pushed: %v", rows)
	}

	// who may subscribe is the push module's rule, declared with the module's patterns
	topic := "orders:long-run:usr_ann:" + id
	own, err := push.NewRule(longrun.OwnTopicPattern("orders"))
	if err != nil {
		t.Fatal(err)
	}
	if !own.Allows(acmeAnn, topic) || own.Allows(acmeBob, topic) {
		t.Fatal("the starter's rule lets another principal follow the run")
	}
	anyRun, err := push.NewRule(longrun.AnyTopicPattern("orders"), push.Requires(readAll.String()))
	if err != nil {
		t.Fatal(err)
	}
	if anyRun.Allows(acmeBob, topic) || !anyRun.Allows(cxOf("acme", "usr_bob", readAll.String()), topic) {
		t.Fatal("the permission's rule is wrong")
	}

	// a run started without a principal has a topic nobody's own rule matches
	cx := cxOf("acme", "")
	none := r.startExport(cx, 1)
	r.deliverAll()
	last := r.pushRows()
	if len(last) != 6 || last[5].Topic != "orders:long-run:_:"+none {
		t.Fatalf("topic of a run without a principal: %v", last)
	}
	if own.Allows(acmeAnn, "orders:long-run:_:"+none) {
		t.Fatal("the starter's rule matches a run nobody started")
	}
}

// ---- start-up -------------------------------------------------------------------------------------

func TestTheModuleRefusesToStartWithoutItsPartitionsOrWithABadKind(t *testing.T) {
	_, err := tryRig(t, rigOptions{noTable: true})
	if err == nil || !strings.Contains(problemsOf(err), "longrun.Table(retention)") {
		t.Fatalf("without the table: %v", problemsOf(err))
	}
	_, err = tryRig(t, rigOptions{declare: []longrun.DeclareOption{longrun.BasePath("api/")}})
	if err == nil || !strings.Contains(problemsOf(err), "literal segments") {
		t.Fatalf("a bad base path: %v", problemsOf(err))
	}
	_, err = tryRig(t, rigOptions{env: map[string]string{"LONGRUN_DISPATCH_POOL_ID": "not a pool id"}})
	if err == nil || !strings.Contains(problemsOf(err), "longrun.dispatch-pool-id") {
		t.Fatalf("a bad pool id: %v", problemsOf(err))
	}
	for name, kind := range map[string]longrun.Kind[ExportParams, ExportCheckpoint, ExportResult]{
		"must match [a-z]":  longrun.NewKind[ExportParams, ExportCheckpoint, ExportResult]("Orders Export"),
		"MaxActive must be": longrun.NewKind[ExportParams, ExportCheckpoint, ExportResult]("k", longrun.MaxActive(0)),
		"TimeLimit must be": longrun.NewKind[ExportParams, ExportCheckpoint, ExportResult]("k", longrun.TimeLimit(25*time.Hour)),
		"StepAttempts must": longrun.NewKind[ExportParams, ExportCheckpoint, ExportResult]("k", longrun.StepAttempts(21)),
		"not made by":       {},
	} {
		_, err := tryRig(t, rigOptions{kinds: func(runs *longrun.Runs, _ *objectstore.Stores) error {
			return longrun.Handle(runs, kind, exportPage)
		}})
		if err == nil || !strings.Contains(problemsOf(err), name) {
			t.Errorf("%s: %v", name, problemsOf(err))
		}
	}
	_, err = tryRig(t, rigOptions{kinds: func(runs *longrun.Runs, _ *objectstore.Stores) error {
		if err := longrun.Handle(runs, OrdersExport, exportPage); err != nil {
			return err
		}
		return longrun.Handle(runs, OrdersExport, exportPage)
	}})
	if err == nil || !strings.Contains(problemsOf(err), "handled twice") {
		t.Fatalf("a kind handled twice: %v", problemsOf(err))
	}
}

func TestTheDispatchPoolIsNamedOnEveryJob(t *testing.T) {
	r := newRig(t, rigOptions{env: map[string]string{"LONGRUN_DISPATCH_POOL_ID": "pool_long"}})
	r.startExport(acmeAnn, 1)
	if n := r.count(`SELECT count(*) FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND payload::jsonb->>'dispatchPoolId' = 'pool_long'`); n != 2 {
		t.Fatalf("jobs naming the pool: %d", n)
	}
}

func TestARunOfAKindThisProcessDoesNotKnowIsDeferred(t *testing.T) {
	r := newRig(t, rigOptions{})
	id := r.startExport(acmeAnn, 1)
	// another replica, deployed without the kind, receives the job
	if _, err := r.db.Pool().Exec(t.Context(), "UPDATE fw_long_runs SET kind = 'orders-archive' WHERE id = $1", id); err != nil {
		t.Fatal(err)
	}
	out, err := r.platform.Deliver(t.Context(), r.jobs()[0])
	if err != nil || out.RetryIn != 30*time.Second {
		t.Fatalf("unknown kind: %+v %v", out, err)
	}
	if run := r.read(acmeAnn, id); run.State != longrun.Queued {
		t.Fatalf("the run moved: %+v", run)
	}
}
