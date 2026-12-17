package meteringtest_test

import (
	"context"
	"errors"
	"fmt"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/metering"
	"seroni.logres.io/go/metering/meteringtest"
)

const dispatched = "orders:fulfilment:shipment:dispatched"

// New is a stand-in for the platform's quota check, with the answers a test sets.
func ExamplePlatform_Answer() {
	platform := meteringtest.New("orders")
	platform.Answer("acme", dispatched, metering.Reply{
		Exceeded: true, Quota: 100, Used: 100,
		Window: metering.WindowMonth, WindowEndsAt: time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC),
	})
	reply, err := platform.Check(context.Background(),
		metering.Question{Meter: dispatched, Quantity: 1, ClientCode: "acme"})
	fmt.Println(platform.Application(), platform.Enabled(), reply.Exceeded, err, len(platform.Questions()))
	// Output: orders true true <nil> 1
}

// Fail makes every check fail, as a platform that cannot be asked; Disable makes the stand-in a
// disabled FlowCatalyst module.
func ExamplePlatform_Fail() {
	platform := meteringtest.New("orders")
	platform.Fail(errors.New("platform down"))
	_, err := platform.Check(context.Background(), metering.Question{Meter: dispatched, Quantity: 1, ClientCode: "acme"})
	fmt.Println(err)
	platform.Fail(nil)
	platform.Disable()
	fmt.Println(platform.Enabled())
	// Output:
	// platform down
	// false
}

// Recorded reads the USAGE rows a use case wrote to the outbox, to assert what was recorded.
func ExampleRecorded() {
	check := func(ctx context.Context, db *database.DB) error {
		usage, err := meteringtest.Recorded(ctx, db)
		if err != nil {
			return err
		}
		for _, u := range usage {
			fmt.Println(u.Meter, u.Quantity, u.ClientCode, u.Reference)
		}
		return nil
	}
	_ = check
}
