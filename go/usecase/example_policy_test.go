package usecase_test

import (
	"fmt"
	"log"
	"time"

	"seroni.logres.io/go/usecase"
)

// WithConflictPolicy sets what Run does when an attempt finds the data changed underneath it. The
// default is Fail; Retry runs the whole use case again (Load and Execute included) up to a number
// of attempts. The policy belongs to the definition, never to the use case.
func ExampleWithConflictPolicy() {
	var (
		r         *usecase.Runner
		shipments ShipmentStore
	)
	dispatch, err := usecase.DefineLoaded(r, usecase.MustName("dispatch-shipment"),
		DispatchShipmentUseCase{Shipments: shipments},
		usecase.WithConflictPolicy(usecase.MustRetry(3, 25*time.Millisecond)))
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(dispatch.Name())
}

// Fail is the default policy: the first conflict ends the run with CONFLICT / STALE_AGGREGATE,
// for a human-driven edit that should be reloaded rather than silently re-applied.
func ExampleFail() {
	var r *usecase.Runner
	dispatch, err := usecase.Define(r, usecase.MustName("dispatch-now"), DispatchNowUseCase{},
		usecase.WithConflictPolicy(usecase.Fail())) // the same as giving no option
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(dispatch.Name())
}

// Retry makes the policy for a use case that is safe to run again, such as one that recomputes
// from what it loads. Attempts is the total (2 to 10); the wait between attempts is randomised
// around backoff. Invalid arguments are returned as an error.
func ExampleRetry() {
	_, err := usecase.Retry(1, time.Millisecond)
	fmt.Println(err)

	policy, err := usecase.Retry(3, 25*time.Millisecond)
	fmt.Println(err)
	_ = usecase.WithConflictPolicy(policy)
	// Output:
	// retry attempts must be 2 to 10: 1
	// <nil>
}

// MustRetry is Retry for a literal policy; it panics on invalid arguments, so use it where the
// numbers are written in the code.
func ExampleMustRetry() {
	opt := usecase.WithConflictPolicy(usecase.MustRetry(5, 50*time.Millisecond))
	_ = opt
	fmt.Println("retry up to 5 attempts")
	// Output: retry up to 5 attempts
}
