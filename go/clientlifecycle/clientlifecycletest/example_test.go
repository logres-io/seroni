package clientlifecycletest_test

import (
	"context"
	"time"

	"seroni.logres.io/go/clientlifecycle"
	"seroni.logres.io/go/clientlifecycle/clientlifecycletest"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/longrun"
)

// New stands in for the platform in a test: Serve enables the application for a client, Run
// delivers the announcements and the onboarding steps, Offboard announces an offboarding, and
// advancing the clock to its date makes Run claim, purge, prove and report.
func ExampleNew() {
	var (
		registry *clientlifecycle.Registry
		runs     *longrun.Runs
		db       *database.DB
		clock    interface {
			fw.Clock
			Advance(time.Duration)
		}
	)
	test := func(ctx context.Context) error {
		p, err := clientlifecycletest.New(registry, runs, db, clock, "orders")
		if err != nil {
			return err
		}
		acme := fw.MustClientID("acme")
		p.Serve(acme)
		if _, err := p.Run(ctx); err != nil {
			return err
		}
		p.Offboard(acme, clock.Now().Add(60*24*time.Hour))
		clock.Advance(59 * 24 * time.Hour)
		_, err = p.Run(ctx)
		_ = p.Claims()  // the offboarding ids the module claimed
		_ = p.Reports() // the proofs it reported
		return err
	}
	_ = test
}

// The stand-in changes what the platform says about a client, and can lose messages or go away.
func ExamplePlatform_Suspend() {
	change := func(ctx context.Context, p *clientlifecycletest.Platform) {
		acme := fw.MustClientID("acme")
		p.Suspend(acme)
		p.Deactivate(acme)
		p.Disable(acme)
		p.DropAnnouncements() // the module learns of the change from its reconcile
		p.Unreachable(true)   // every call to the platform fails with ErrUnreachable
		p.Unreachable(false)
		_, _ = p.Announce(ctx)
		p.CancelOffboarding(acme)
		p.Delete(acme)
		_ = clientlifecycletest.Target("orders")
	}
	_ = change
}
