package usecase_test

import (
	"context"
	"errors"
	"fmt"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// NewPlan is what Execute returns: the result event first, then the writes in order. Nothing is
// written until the runner commits the whole plan in one transaction, with the event and the audit
// row. A step from Steps stands for several steps, in its place.
func ExampleNewPlan() {
	cx := acmeAdmin()
	store := newMemStore()
	booked := ShipmentBooked{Meta: meta(cx, shipmentBooked, "shp_1"), ShipmentID: "shp_1", Destination: "Rotterdam"}

	plan := usecase.NewPlan(booked,
		usecase.Insert(usecase.NewFresh(cx, Shipment{ID: "shp_1", Destination: "Rotterdam"}), store))

	ev, ok := plan.Event()
	fmt.Println(ev.ShipmentID, ok, plan.IsNoChange())
	// Output: shp_1 true false
}

// Insert stores a new aggregate at version 1. NewFresh binds it to the Context's client, so a use
// case cannot create another client's data. The second argument is any Inserter; a Repository is one.
func ExampleInsert() {
	var shipments ShipmentStore
	cx := acmeAdmin()
	ev := ShipmentBooked{Meta: meta(cx, shipmentBooked, "shp_1"), ShipmentID: "shp_1"}

	plan := usecase.NewPlan(ev, usecase.Insert(usecase.NewFresh(cx, Shipment{ID: "shp_1"}), shipments))
	fmt.Println(plan.IsNoChange())
	// Output: false
}

// Update writes a loaded aggregate: the row is matched on id, client and the version that was
// read, and written at version + 1. A stale version is a conflict, handled by the conflict policy.
// Loaded.With changes the value and keeps the client and version.
func ExampleUpdate() {
	var shipments ShipmentStore
	cx := acmeAdmin()
	loaded := usecase.LoadedFrom(cx.Client(), 4, Shipment{ID: "shp_1"}) // what shipments.Find returned
	ev := ShipmentDispatched{Meta: meta(cx, shipmentDispatched, "shp_1"), ShipmentID: "shp_1"}

	plan := usecase.NewPlan(ev, usecase.Update(loaded.With(Shipment{ID: "shp_1", Dispatched: true}), shipments))
	fmt.Println(plan.IsNoChange())
	// Output: false
}

// Delete deletes a loaded aggregate, matching the version that was read.
func ExampleDelete() {
	var shipments ShipmentStore
	cx := acmeAdmin()
	loaded := usecase.LoadedFrom(cx.Client(), 2, Shipment{ID: "shp_1"})
	ev := ShipmentCancelled{Meta: meta(cx, shipmentCancelled, "shp_1"), ShipmentID: "shp_1"}

	plan := usecase.NewPlan(ev, usecase.Delete(loaded, shipments))
	fmt.Println(plan.IsNoChange())
	// Output: false
}

// ScanEvent is an append-only row: inserted once, never loaded, changed or version-checked.
type ScanEvent struct {
	ShipmentID string
	Depot      string
	At         time.Time
}

// ScanLog writes ScanEvent rows. It is an Appender: one INSERT the application owns.
type ScanLog struct{}

// Append inserts the row in the plan's transaction.
func (ScanLog) Append(_ context.Context, _ *database.Tx, row ScanEvent) error { return nil }

// Append writes an append-only row (an activity entry, a log line, a projection) in the plan's
// transaction, beside the aggregate steps. The row carries its own client. A plan of appends
// with no aggregate step is refused: the appends belong to an aggregate change.
func ExampleAppend() {
	cx := acmeAdmin()
	loaded := usecase.LoadedFrom(cx.Client(), 3, Shipment{ID: "shp_1"})
	ev := ShipmentDispatched{Meta: meta(cx, shipmentDispatched, "shp_1"), ShipmentID: "shp_1"}
	scan := ScanEvent{ShipmentID: "shp_1", Depot: "RTM-2", At: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)}

	plan := usecase.NewPlan(ev,
		usecase.Update(loaded.With(Shipment{ID: "shp_1", Dispatched: true}), newMemStore()),
		usecase.Append(scan, ScanLog{}))
	fmt.Println(plan.IsNoChange())
	// Output: false
}

// Steps stands for several steps as one, for a helper that returns the writes of one thing so the
// caller adds a single value. NewPlan puts the steps in its place.
func ExampleSteps() {
	cx := acmeAdmin()
	store := newMemStore()
	both := usecase.Steps(
		usecase.Insert(usecase.NewFresh(cx, Shipment{ID: "shp_1"}), store),
		usecase.Insert(usecase.NewFresh(cx, Shipment{ID: "shp_2"}), store),
	)
	ev := ShipmentBooked{Meta: meta(cx, shipmentBooked, "shp_1"), ShipmentID: "shp_1"}
	_, ok := usecase.NewPlan(ev, both).Event()
	fmt.Println(ok)
	// Output: true
}

// NoChange is the plan of an idempotent no-op with no reason: nothing is written and Run returns
// a Committed whose Changed is false.
func ExampleNoChange() {
	plan := usecase.NoChange[ShipmentDispatched]()
	_, hasEvent := plan.Event()
	fmt.Println(plan.IsNoChange(), hasEvent)
	// Output: true false
}

// Emit adds another event to the plan, written to the outbox after the first, which stays the
// result. Use it when one business operation tells the world several things.
func ExamplePlan_Emit() {
	cx := acmeAdmin()
	plan := usecase.NewPlan(ShipmentBooked{Meta: meta(cx, shipmentBooked, "shp_1"), ShipmentID: "shp_1"}).
		Emit(ShipmentDispatched{Meta: meta(cx, shipmentDispatched, "shp_1"), ShipmentID: "shp_1"})
	first, _ := plan.Event()
	fmt.Println(first.Metadata().Type())
	// Output: acme:logistics:shipment:booked
}

// LabelRequest is the payload of the acme:logistics:print-label job.
type LabelRequest struct {
	ShipmentID string `json:"shipmentId"`
}

// PrintLabel binds the job's code to its payload type, declared once next to the payload type. The
// receiver registers its handler with the same value (logres.OnJob), so a misspelt code or a
// payload of another type does not compile.
var PrintLabel = usecase.MustJobType[LabelRequest]("acme:logistics:print-label")

// A job type makes the job: the payload is the type's own, written as JSON, and the options are the
// JobOptions of NewDispatchJob, checked the same way. Plan.Dispatch adds it to the plan, in the same
// transaction as the aggregate change. The outbox row is the one NewDispatchJob writes for the same
// code and payload.
func ExampleJobType_Job() {
	cx := acmeAdmin()
	job, err := PrintLabel.Job("https://labels.example.com/print", LabelRequest{ShipmentID: "shp_1"},
		usecase.MessageGroup("shipment:shp_1"),
		usecase.IdempotencyKey("print-label-shp_1"),
		usecase.Subject("shipment shp_1"))
	if err != nil {
		fmt.Println(err)
		return
	}
	plan := usecase.NewPlan(ShipmentBooked{Meta: meta(cx, shipmentBooked, "shp_1"), ShipmentID: "shp_1"}).Dispatch(job)
	fmt.Println(plan.IsNoChange())
	// Output: false
}

// NewJobType checks a code known only at run time; a package-level declaration uses MustJobType,
// whose literal the seronivet analyzer checks when the code is vetted. A code is
// {application}:{name}, never a pattern.
func ExampleNewJobType() {
	_, err := usecase.NewJobType[LabelRequest]("acme:logistics:*")
	fmt.Println(errors.Is(err, usecase.ErrInvalidJobType))
	// Output: true
}

// NewDispatchJob is the string form, for a job whose code is built at run time or whose payload is
// not JSON; a job with a fixed code and a JSON payload is made by its JobType. It checks every rule
// up front, so a row the platform would refuse is never written.
func ExampleNewDispatchJob() {
	cx := acmeAdmin()
	job, err := usecase.NewDispatchJob("acme:logistics:print-label-zpl", "https://labels.example.com/print",
		usecase.TextPayload("^XA^FDshp_1^FS^XZ", "application/zpl"),
		usecase.IdempotencyKey("print-label-shp_1"))
	if err != nil {
		fmt.Println(err)
		return
	}
	plan := usecase.NewPlan(ShipmentBooked{Meta: meta(cx, shipmentBooked, "shp_1"), ShipmentID: "shp_1"}).Dispatch(job)
	fmt.Println(plan.IsNoChange())

	_, err = usecase.NewDispatchJob("no-application-prefix", "https://labels.example.com/print")
	fmt.Println(err != nil)
	// Output:
	// false
	// true
}

// OverdueCheck is the payload of the shipment-overdue timer.
type OverdueCheck struct {
	ShipmentID string `json:"shipmentId"`
}

// ShipmentOverdue is the timer's job type.
var ShipmentOverdue = usecase.MustJobType[OverdueCheck]("acme:logistics:shipment-overdue")

// ScheduledFor turns a dispatch job into the framework's durable timer: the platform does not
// deliver it before that instant, and delivers it to the application's own receiver. Take the time
// from the injected clock, never the wall clock. A timer cannot be taken back, so the receiver
// decides from the state it finds, and IdempotencyKey keeps a repeated use case from setting it twice.
func ExampleScheduledFor() {
	cx := acmeAdmin()
	var clock fw.Clock = fixedClock{time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)}

	reminder, err := ShipmentOverdue.Job("https://shipping.example.com/hooks/overdue", OverdueCheck{ShipmentID: "shp_1"},
		usecase.ScheduledFor(clock.Now().Add(48*time.Hour)),
		usecase.ExpiresAt(clock.Now().Add(72*time.Hour)),
		usecase.IdempotencyKey("overdue-shp_1"))
	if err != nil {
		fmt.Println(err)
		return
	}
	plan := usecase.NewPlan(ShipmentBooked{Meta: meta(cx, shipmentBooked, "shp_1"), ShipmentID: "shp_1"}).Dispatch(reminder)
	fmt.Println(plan.IsNoChange())
	// Output: false
}

// fixedClock is a fw.Clock that always reads the same instant.
type fixedClock struct{ t time.Time }

func (c fixedClock) Now() time.Time { return c.t }

// NewPush validates a push message (a small notice to the browsers and apps listening on a topic)
// and Plan.Push attaches it; it is sent only if the transaction commits. NewPush returns the
// error at once, inside Execute, where a bad topic can be fixed. Push is the same as a Step that
// reports a bad topic when the plan is applied.
func ExampleNewPush() {
	cx := acmeAdmin()
	msg, err := usecase.NewPush("acme:shipments:shp_1", "shipment.dispatched",
		map[string]any{"shipmentId": "shp_1"})
	if err != nil {
		fmt.Println(err)
		return
	}
	plan := usecase.NewPlan(ShipmentDispatched{Meta: meta(cx, shipmentDispatched, "shp_1"), ShipmentID: "shp_1"}).Push(msg)
	fmt.Println(plan.IsNoChange())

	_, err = usecase.NewPush("bad topic", "shipment.dispatched", map[string]any{})
	fmt.Println(err != nil)
	// Output:
	// false
	// true
}

// Push is the step form: pass it to NewPlan beside the writes. Options such as PushMessageGroup
// and PushUngrouped only apply to the platform driver.
func ExamplePush() {
	cx := acmeAdmin()
	ev := ShipmentDispatched{Meta: meta(cx, shipmentDispatched, "shp_1"), ShipmentID: "shp_1"}
	plan := usecase.NewPlan(ev,
		usecase.Push("acme:shipments:shp_1", "shipment.dispatched", map[string]any{"shipmentId": "shp_1"}))
	fmt.Println(plan.IsNoChange())
	// Output: false
}

// AfterCommit runs a function once the plan's transaction commits, never for a discarded
// attempt or a failed run. Framework modules use it for metrics and logs; an application does its
// after-commit work in an event receiver, not here.
func ExampleAfterCommit() {
	cx := acmeAdmin()
	execute := func(ctx context.Context) *usecase.Plan[ShipmentDispatched] {
		ev := ShipmentDispatched{Meta: meta(cx, shipmentDispatched, "shp_1"), ShipmentID: "shp_1"}
		return usecase.NewPlan(ev, usecase.AfterCommit(func(context.Context) {}))
	}
	fmt.Println(execute(context.Background()).IsNoChange())
	// Output: false
}

// Statement runs a framework module's own SQL in the plan's transaction, bound to the Context's
// client. It is the seam of the framework's modules (an application's own rows are aggregates or
// appends); an application calls the module, never this.
func ExampleStatement() {
	cx := acmeAdmin()
	ev := ShipmentDispatched{Meta: meta(cx, shipmentDispatched, "shp_1"), ShipmentID: "shp_1"}
	plan := usecase.NewPlan(ev, usecase.Statement(cx, func(context.Context, *database.Tx) error { return nil }))
	fmt.Println(plan.IsNoChange())
	// Output: false
}

// Dispatch adds a job to the plan, written to the outbox in the same transaction after the events.
func ExamplePlan_Dispatch() {
	cx := acmeAdmin()
	job, err := PrintLabel.Job("https://labels.example.com/print", LabelRequest{ShipmentID: "shp_1"},
		usecase.IdempotencyKey("print-label-shp_1"))
	if err != nil {
		fmt.Println(err)
		return
	}
	plan := usecase.NewPlan(ShipmentBooked{Meta: meta(cx, shipmentBooked, "shp_1"), ShipmentID: "shp_1"})
	_ = plan.Dispatch(job)
	fmt.Println(plan.IsNoChange())
	// Output: false
}

// Push adds validated push messages (from NewPush) to the plan, written in plan order in the same
// transaction; clients are told only if it commits.
func ExamplePlan_Push() {
	cx := acmeAdmin()
	msg, err := usecase.NewPush("acme:shipments:shp_1", "shipment.dispatched", map[string]any{"shipmentId": "shp_1"},
		usecase.PushMessageGroup("shipment:shp_1"))
	if err != nil {
		fmt.Println(err)
		return
	}
	plan := usecase.NewPlan(ShipmentDispatched{Meta: meta(cx, shipmentDispatched, "shp_1"), ShipmentID: "shp_1"})
	fmt.Println(plan.Push(msg) == plan)
	// Output: true
}
