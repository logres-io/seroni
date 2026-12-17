package workflowtest_test

import (
	"context"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/workflow"
	"seroni.logres.io/go/workflow/workflowtest"
)

// New makes the in-process stand-in for the platform's dispatch delivery. A test starts a workflow
// in a use case, then Run delivers every due job; advancing the fake clock makes sleeps and timeouts
// due, and Run delivers those too. It needs the application's database (the workflow engine's
// outbox rows).
func ExampleNew() {
	test := func(ctx context.Context, wf *workflow.Workflows, db *database.DB, clock *fwtest.Clock) error {
		platform := workflowtest.New(wf, db, clock)
		// ... start a workflow inside a use case ...
		if _, err := platform.Run(ctx); err != nil { // the first states run
			return err
		}
		clock.Advance(72 * time.Hour) // the run was sleeping
		_, err := platform.Run(ctx)
		return err
	}
	_ = test
}

// Platform.Jobs lists the queued workflow jobs; DropJob and DropAllPending throw them away, to prove
// that Workflows.Repair recovers a run whose wake-up job was lost.
func ExamplePlatform_DropAllPending() {
	test := func(ctx context.Context, wf *workflow.Workflows, db *database.DB, clock *fwtest.Clock) error {
		platform := workflowtest.New(wf, db, clock)
		jobs, err := platform.Jobs(ctx)
		if err != nil || len(jobs) == 0 {
			return err
		}
		platform.DropJob(jobs[0].ID)
		if err := platform.DropAllPending(ctx); err != nil {
			return err
		}
		clock.Advance(time.Hour)
		_, err = wf.Repair(ctx)
		return err
	}
	_ = test
}
