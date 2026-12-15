package longrun

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/dbtx"
)

// EndedType is the type of the event the module writes when a run ends (contract section 10a):
// {application}:long-run:run:ended, where application is the application's code on the platform.
// Subscribe to it like any other event type of the application:
//
//	flowcatalyst.NewSubscription("export-ended", "An export ended", "/fc/dispatch/export-ended",
//		longrun.EndedType("orders"))
func EndedType(application string) string { return application + ":long-run:run:ended" }

// Ended is the event of a run that reached a terminal state: SUCCEEDED, FAILED (ErrorCode says why;
// a run stopped at its time limit is FAILED with [CodeTimedOut]) or CANCELLED. The worker writes it
// to the outbox in the transaction that ends the run, so it exists exactly when the run ended, once.
//
// It carries ids, the state and instants. It never carries the parameters, the checkpoint, the
// result or the error message, which can hold customer data: a subscriber that needs more reads the
// run ([Runs.Read]) for the event's client.
type Ended struct {
	Meta event.Metadata `json:"-"`
	// ID is the run's id, run_<TSID>; Kind the kind's name.
	ID   string `json:"id"`
	Kind string `json:"kind"`
	// State is the terminal state the run reached.
	State State `json:"state"`
	// ErrorCode says why a FAILED run failed: a code of the framework ([CodeStepFailed],
	// [CodeTimedOut], ...) or the application's own, from a step that returned Fail. Absent
	// otherwise.
	ErrorCode string `json:"errorCode,omitzero"`
	// StartedBy is the id of the principal that started the run; absent when none did.
	StartedBy string `json:"startedBy,omitzero"`
	// CreatedAt is when the run was started (the starting use case ran).
	CreatedAt time.Time `json:"createdAt"`
	// StartedAt is the first delivery; absent for a run that ended before one reached it.
	StartedAt time.Time `json:"startedAt,omitzero"`
	// FinishedAt is when the run ended.
	FinishedAt time.Time `json:"finishedAt"`
}

// Metadata implements event.Event.
func (e Ended) Metadata() event.Metadata { return e.Meta }

// emitEnded writes the run's end event to the outbox in tx, the transaction whose guarded update
// just ended the run (rec.state is the terminal state). The event's subject is the run and its
// correlation id is the run's, whoever delivered the job that ended it.
func (r *Runs) emitEnded(ctx context.Context, cx fw.Context, tx pgx.Tx, rec *record, code string, now time.Time) error {
	if c, err := fw.ParseCorrelationID(rec.correlation); err == nil {
		cx = cx.WithCorrelation(c)
	}
	typ, err := event.ParseType(EndedType(r.applicationCode()))
	if err != nil {
		return err
	}
	ev := Ended{
		Meta: event.New(cx, event.Fields{EventID: r.ids.Generate(), Type: typ, SubjectID: rec.id, Time: now}),
		ID:   rec.id, Kind: rec.kind, State: rec.state, ErrorCode: code, StartedBy: rec.principal,
		CreatedAt: rec.createdAt, StartedAt: timeOf(rec.startedAt), FinishedAt: now,
	}
	return r.outbox.WriteEvents(ctx, dbtx.New(tx), cx, []event.Event{ev})
}
