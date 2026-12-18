package metering_test

import (
	"context"
	"errors"
	"fmt"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/metering"
)

// ShipmentsDispatched is declared once, as a package variable. Its code starts with the
// application's code on the platform; its unit never changes once usage is recorded.
var ShipmentsDispatched = metering.NewMeter("orders:fulfilment:shipment:dispatched", "count",
	"Shipments dispatched", "One per shipment handed to a carrier.")

// NewMeter declares a meter; Declare gives every meter of the application to the module, which
// syncs them to the platform. A meter that is not declared cannot be recorded or checked.
func ExampleNewMeter() {
	app := fw.New("orders")
	d := metering.Declare(app, ShipmentsDispatched)
	for _, def := range d.Definitions() {
		fmt.Println(def.Code, def.Unit, def.Name)
	}
	fmt.Println(ShipmentsDispatched.Code(), ShipmentsDispatched.Unit(), ShipmentsDispatched.IsZero())
	// Output:
	// orders:fulfilment:shipment:dispatched count Shipments dispatched
	// orders:fulfilment:shipment:dispatched count false
}

// Build wires the module in the build function, after the FlowCatalyst module: the platform
// answers checks, the database holds the outbox the USAGE rows are written to.
func ExampleBuild() {
	var (
		d        *metering.Declared
		platform metering.Platform // flowcatalyst.Metering(platform, d)
		db       *database.DB
		lk       *locks.Locks
	)
	build := func(ctx context.Context, b *fw.Boot) (*metering.Meters, error) {
		return metering.Build(ctx, b, d,
			metering.WithPlatform(platform),
			metering.WithDatabase(db),
			metering.WithLocks(lk))
	}
	_ = build
}

// Check asks, before the work, whether the client may use some quantity. It is advisory.
// The third choice, what to do when the platform cannot be asked, is made at each call. A route
// returns Answer.Refusal (429 QUOTA_EXCEEDED or 503 UNAVAILABLE).
func ExampleMeters_Check() {
	dispatch := func(ctx context.Context, meters *metering.Meters, cx fw.Context) error {
		answer, err := meters.Check(ctx, cx, ShipmentsDispatched, 1, metering.RefuseWhenUnavailable)
		if err != nil {
			return err // a bug: an undeclared meter, a bad quantity
		}
		switch a := answer.(type) {
		case metering.Allowed:
			if a.Limited {
				fmt.Println("allowed,", a.Remaining, "left this", a.Window)
			}
		case metering.Exceeded:
			fmt.Println("over quota; try again in", a.RetryAfter)
		case metering.Unavailable:
			fmt.Println("cannot tell for", a.Meter)
		}
		return answer.Refusal() // nil when the work may go ahead
	}
	_ = dispatch
}

// AllowWhenUnavailable lets work through when the platform cannot answer: use it where a missed
// quota costs less than refusing the work.
func ExampleAllowWhenUnavailable() {
	background := func(ctx context.Context, meters *metering.Meters, cx fw.Context) (bool, error) {
		answer, err := meters.Check(ctx, cx, ShipmentsDispatched, 25, metering.AllowWhenUnavailable)
		if err != nil {
			return false, err
		}
		return answer.Refusal() == nil, nil
	}
	_ = background
}

// Record is a plan step of a use case: the USAGE row commits with the change that caused it.
// The use case is not shown here (the use-case interface is under change); the call is.
func ExampleMeters_Record() {
	var meters *metering.Meters
	var cx fw.Context
	step, err := meters.Record(cx, ShipmentsDispatched, 1, metering.Reference("shp_0AB12"))
	_, _ = step, err // put the step in the use case's plan
}

// An Exceeded answer becomes a 429 with Retry-After to the end of the window.
func ExampleExceeded() {
	e := metering.Exceeded{
		Meter: ShipmentsDispatched.Code(), Quota: 100, Used: 100,
		Window: metering.WindowMonth, RetryAfter: 36 * time.Hour,
	}
	err := e.Refusal()
	qe, _ := errors.AsType[*metering.QuotaError](err)
	fmt.Println(qe.Status(), qe.Code(), qe.RetryAfter())
	// Output: 429 QUOTA_EXCEEDED 36h0m0s
}

// Unavailable is the answer of a check the platform could not answer, made with
// RefuseWhenUnavailable: a 503.
func ExampleUnavailable() {
	err := metering.Unavailable{Meter: ShipmentsDispatched.Code()}.Refusal()
	fmt.Println(err != nil, metering.Allowed{}.Refusal() == nil)
	// Output: true true
}

// The log driver is for local development: USAGE rows are logged instead of delivered and every
// check is allowed (metering.driver=log, APP_ENV local or test). Meters.Driver reports it.
func ExampleDriver() {
	report := func(meters *metering.Meters) {
		fmt.Println(meters.Driver() == metering.DriverLog, metering.DriverPlatform)
	}
	_ = report
}
