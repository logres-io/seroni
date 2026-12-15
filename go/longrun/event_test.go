package longrun_test

import (
	"context"
	"encoding/json/v2"
	"errors"
	"maps"
	"slices"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/longrun/longruntest"
)

// ---- the event of a run that ended ---------------------------------------------------------------

// dataKeys are the names in an end event's data.
func dataKeys(t *testing.T, e endedEvent) []string {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(e.Data), &m); err != nil {
		t.Fatalf("the event's data %s: %v", e.Data, err)
	}
	return slices.Sorted(maps.Keys(m))
}

func TestARunThatSucceedsWritesOneEndEventWithItsEndAndNoneBefore(t *testing.T) {
	// a budget of nothing: every step is a delivery of its own, so the test sees the run between steps
	r := newRig(t, rigOptions{env: map[string]string{"LONGRUN_DELIVERY_BUDGET": "0s"}})
	id := r.startExport(acmeAnn, 3)
	if got := r.endedEvents(id); len(got) != 0 {
		t.Fatalf("an end event for a queued run: %+v", got)
	}
	work := r.jobs()[0]
	r.clock.Advance(2 * time.Second)
	if _, err := r.platform.Deliver(t.Context(), work); err != nil {
		t.Fatal(err)
	}
	// QUEUED to RUNNING and a step that continues are changes, not endings
	if run := r.read(acmeAnn, id); run.State != longrun.Running || run.Steps != 1 {
		t.Fatalf("after one step: %+v", run)
	}
	if got := r.endedEvents(id); len(got) != 0 {
		t.Fatalf("an end event for a running run: %+v", got)
	}
	r.clock.Advance(3 * time.Second)
	r.deliverAll()
	run := r.read(acmeAnn, id)
	if run.State != longrun.Succeeded {
		t.Fatalf("finished run: %+v", run)
	}

	e := r.endedEvent(id)
	if e.Type != "orders:long-run:run:ended" || e.Source != "orders:long-run" || e.Subject != "long-run.run."+id ||
		e.MessageGroup != "long-run:run:"+id || e.ClientCode != "acme" || e.CorrelationID != acmeAnn.Correlation().String() {
		t.Fatalf("the event's envelope: %+v", e)
	}
	// the worker made the change: the event's principal is the delivery's service principal
	if len(e.ContextData) != 1 || e.ContextData[0].Key != "principalId" || e.ContextData[0].Value != "svc_longruntest" {
		t.Fatalf("the event's context data: %+v", e.ContextData)
	}
	got := e.ended(t)
	if got.ID != id || got.Kind != "orders-export" || got.State != longrun.Succeeded || got.ErrorCode != "" || got.StartedBy != "usr_ann" ||
		!got.CreatedAt.Equal(t0) || !got.StartedAt.Equal(t0.Add(2*time.Second)) || !got.FinishedAt.Equal(t0.Add(5*time.Second)) ||
		!got.FinishedAt.Equal(run.FinishedAt) {
		t.Fatalf("the event's data: %+v", got)
	}
	// ids, a state and instants: never the parameters ({"pages":3}), the checkpoint or the result ({"rows":300})
	if keys := dataKeys(t, e); !slices.Equal(keys, []string{"createdAt", "finishedAt", "id", "kind", "startedAt", "startedBy", "state"}) {
		t.Fatalf("the data's names: %v", keys)
	}
	if strings.Contains(e.Data, "pages") || strings.Contains(e.Data, "rows") {
		t.Fatalf("the data carries a value of the run: %s", e.Data)
	}

	// every job of the run delivered again by a platform that remembers none, and its timer an hour
	// later: one ending, one event
	again := longruntest.New(r.runs, r.db, r.clock)
	r.clock.Advance(time.Hour)
	if n, err := again.Run(t.Context()); err != nil || n != 4 {
		t.Fatalf("the jobs delivered again: %d %v", n, err)
	}
	if got := r.endedEvents(id); len(got) != 1 {
		t.Fatalf("end events after every job was delivered again: %d", len(got))
	}
}

func TestEveryWayARunEndsWritesOneEndEventWithItsStateAndCode(t *testing.T) {
	r := newRig(t, rigOptions{})
	only := func(run string) longrun.Ended {
		t.Helper()
		return r.endedEvent(run).ended(t)
	}

	// cancelled before a delivery reached it: no startedAt
	cancelled := r.startExport(acmeAnn, 3)
	if _, err := r.runs.Cancel(t.Context(), acmeAnn, cancelled); err != nil {
		t.Fatal(err)
	}
	if got := r.endedEvents(cancelled); len(got) != 0 {
		t.Fatalf("a cancel request is a mark, not an ending: %+v", got)
	}
	r.deliverAll()
	if e := only(cancelled); e.State != longrun.Cancelled || e.ErrorCode != "" || !e.StartedAt.IsZero() || e.StartedBy != "usr_ann" {
		t.Fatalf("cancelled: %+v", e)
	}
	if keys := dataKeys(t, r.endedEvent(cancelled)); !slices.Equal(keys, []string{"createdAt", "finishedAt", "id", "kind", "startedBy", "state"}) {
		t.Fatalf("the names of a run that never started: %v", keys)
	}

	// failed by its step, with the application's code; the message written for the reader stays on the run
	committed, err := r.report.Run(t.Context(), acmeBob, ReportParams{Title: "Q4", Reject: true})
	if err != nil {
		t.Fatal(err)
	}
	ev, _ := committed.Event()
	rejected := ev.Run
	r.deliverAll()
	if e := only(rejected); e.State != longrun.Failed || e.ErrorCode != "REPORT_EMPTY" || e.Kind != "orders-report" || e.StartedBy != "usr_bob" {
		t.Fatalf("failed by its step: %+v", e)
	}
	if data := r.endedEvent(rejected).Data; strings.Contains(data, "no orders") || strings.Contains(data, "Q4") {
		t.Fatalf("the data carries the error message or a parameter: %s", data)
	}

	// failed because a step kept failing: three attempts, each after its backoff
	r.onStep(func(context.Context, *longrun.Step[ExportParams, ExportCheckpoint, ExportResult]) error {
		return errors.New("the warehouse of customer 4711 is unreachable")
	})
	broken := r.startExport(acmeAnn, 3)
	for range 3 {
		r.deliverAll()
		if got := r.read(acmeAnn, broken); got.State == longrun.Running && len(r.endedEvents(broken)) != 0 {
			t.Fatalf("an end event for a run that waits for its retry: %+v", got)
		}
		r.clock.Advance(time.Minute)
	}
	r.onStep(nil)
	if e := only(broken); e.State != longrun.Failed || e.ErrorCode != longrun.CodeStepFailed {
		t.Fatalf("failed by its attempts: %+v", e)
	}
	if data := r.endedEvent(broken).Data; strings.Contains(data, "4711") {
		t.Fatalf("the data carries the error's text: %s", data)
	}

	// stopped at its time limit by its timer: FAILED with TIMED_OUT
	late := r.startExport(globexAl, 3)
	r.clock.Advance(31 * time.Minute)
	for _, j := range r.jobs() {
		if j.Delivery.Run == late && j.Delivery.Deadline {
			if _, err := r.platform.Deliver(t.Context(), j); err != nil {
				t.Fatal(err)
			}
		}
	}
	timedOut := r.endedEvent(late)
	if timedOut.ClientCode != "globex" {
		t.Fatalf("timed out: %+v", timedOut)
	}
	if e := timedOut.ended(t); e.State != longrun.Failed || e.ErrorCode != longrun.CodeTimedOut || !e.StartedAt.IsZero() || e.StartedBy != "usr_al" {
		t.Fatalf("timed out: %+v", e)
	}
	// the work job arriving after the end changes nothing and writes nothing
	r.deliverAll()
	for _, run := range []string{cancelled, rejected, broken, late} {
		only(run)
	}
}
