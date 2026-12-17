package longruntest_test

import (
	"context"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/longrun/longruntest"
)

// New makes the in-process stand-in for the platform's delivery of long runs. A test starts a run in
// a use case, then Run delivers every due job, step after step, by the application's fake clock,
// until none is due. It needs the application's database (the outbox rows of the runs).
func ExampleNew() {
	test := func(ctx context.Context, runs *longrun.Runs, db *database.DB, clock *fwtest.Clock) error {
		platform := longruntest.New(runs, db, clock)
		// ... start a run inside a use case ...
		if _, err := platform.Run(ctx); err != nil { // the steps run until the run ends
			return err
		}
		clock.Advance(2 * time.Hour) // a run with a deadline timer
		_, err := platform.Run(ctx)
		return err
	}
	_ = test
}

// Platform.Jobs lists the runs' jobs waiting in the outbox; Deliver delivers one by hand, with the
// Context the platform would give it (Context), to test one step at a time or a deferred answer.
func ExamplePlatform_Deliver() {
	test := func(ctx context.Context, runs *longrun.Runs, db *database.DB, clock *fwtest.Clock) error {
		platform := longruntest.New(runs, db, clock)
		jobs, err := platform.Jobs(ctx)
		if err != nil || len(jobs) == 0 {
			return err
		}
		disp, err := platform.Deliver(ctx, jobs[0])
		_ = disp.RetryIn // zero when the job was acknowledged
		_ = platform.Context(jobs[0])
		return err
	}
	_ = test
}
