package usecase_test

import (
	"context"
	"fmt"
	"log"

	"seroni.logres.io/go/usecase"
)

// Run runs the whole use case in its own transaction. The error is always a *usecase.Error, and
// the Committed result is either a committed change (Event returns the result event) or a no-change
// outcome (Changed is false, nothing was written).
func ExampleDefined_Run() {
	var (
		r         *usecase.Runner
		shipments ShipmentStore
	)
	dispatch, err := usecase.DefineLoaded(r, usecase.MustName("dispatch-shipment"),
		DispatchShipmentUseCase{Shipments: shipments})
	if err != nil {
		log.Fatal(err)
	}

	done, err := dispatch.Run(context.Background(), acmeAdmin(), DispatchShipment{ShipmentID: "shp_1"})
	if e, ok := usecase.AsError(err); ok {
		// e.Kind().Status() is the HTTP status; e.Message() is safe to show the caller.
		fmt.Println(e.Kind(), e.Code(), e.Message())
		return
	}
	if ev, ok := done.Event(); ok {
		fmt.Println("dispatched", ev.ShipmentID, "changed:", done.Changed())
	}
}

// Committed is what a successful run returns. Event is the result event of a committed change;
// Changed tells a committed change from a no-change outcome, and NoChangeReason says why nothing
// was written. The zero Committed (what a failed run returns alongside its error) is not changed.
func ExampleCommitted() {
	var none usecase.Committed[ShipmentDispatched]
	_, ok := none.Event()
	fmt.Println(none.Changed(), ok, none.NoChangeReason() == "")
	// Output: false false true
}
