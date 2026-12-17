package outbox_test

import (
	"context"
	"fmt"
	"os"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/mail"
	"seroni.logres.io/go/outbox"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/workflow"
)

// Build makes the standalone outbox worker: it claims rows of the outbox_messages table with
// FOR UPDATE SKIP LOCKED and delivers them in this process, so durable timers, dispatch jobs, event
// listeners and mail work with PostgreSQL alone. Call it in the build function, after the migrations,
// on the default database instance. Never run it against a table the platform's outbox processor
// also reads. The options tune polling, batching, leases, back-off and retention.
func ExampleBuild() {
	build := func(b *fw.Boot, uc *usecase.Declared, db *database.DB) (*outbox.Worker, error) {
		return outbox.Build(b, uc, db,
			outbox.PollInterval(500*time.Millisecond),
			outbox.BatchSize(32),
			outbox.Concurrency(4),
			outbox.Lease(2*time.Minute),
			outbox.Backoff(5*time.Second, 5*time.Minute),
			outbox.MaxRetries(8),
			outbox.Retention(72*time.Hour),
		)
	}
	_ = build
}

// WithoutLoops builds a worker whose background loops are not registered: nothing polls, recovers or
// prunes until the code calls PollOnce, RecoverStuck and Prune itself. Use it when another process
// drives delivery, or in a test that must control when a row is delivered.
func ExampleWithoutLoops() {
	drive := func(ctx context.Context, b *fw.Boot, uc *usecase.Declared, db *database.DB) error {
		w, err := outbox.Build(b, uc, db, outbox.WithoutLoops())
		if err != nil {
			return err
		}
		claimed, err := w.PollOnce(ctx) // claim and deliver the rows that are due
		fmt.Fprintln(os.Stderr, "delivered", claimed)
		return err
	}
	_ = drive
}

// Worker.OnDispatch registers the handler of a named dispatch endpoint ("" is the default one). A
// dispatch job or durable timer addressed to DispatchTarget(endpoint) is delivered to it. Answer Ack
// when handled, Defer to try again later, Reject to dead-letter the job; an error is retried with
// back-off.
func ExampleWorker_OnDispatch() {
	register := func(w *outbox.Worker) (string, error) {
		err := w.OnDispatch("invoice-reminders", func(ctx context.Context, cx fw.Context, d outbox.DispatchDelivery) (outbox.DispatchResult, error) {
			if d.RetryCount > 5 {
				return outbox.Reject{Reason: "gave up on " + d.Code}, nil
			}
			if d.Payload == "" {
				return outbox.Defer{Delay: time.Minute, Reason: "no payload yet"}, nil
			}
			return outbox.Ack{}, nil
		})
		// hand the target to the use case that schedules the timer
		return w.DispatchTarget("invoice-reminders"), err
	}
	_ = register
}

// Worker.DispatchTarget is the non-routable URL that addresses a named endpoint of the worker; pass
// it to a use case that schedules a dispatch job or a durable timer.
func ExampleWorker_DispatchTarget() {
	var w outbox.Worker // the target is computed from the name alone; a built Worker gives the same
	fmt.Println(w.DispatchTarget(""))
	fmt.Println(w.DispatchTarget("reminders"))
	// Output:
	// http://standalone.invalid/dispatch
	// http://standalone.invalid/dispatch/reminders
}

// Worker.OnEvent runs a handler in process for each event a use case emitted. The pattern is an exact
// event type, a prefix ending in ":*", or "*". Several handlers may match.
func ExampleWorker_OnEvent() {
	register := func(w *outbox.Worker) error {
		return w.OnEvent("acme:sales:*", func(ctx context.Context, cx fw.Context, e outbox.EventDelivery) error {
			fmt.Fprintln(os.Stderr, "event", e.Type, e.Subject, e.Data)
			return nil // an error is retried with back-off
		})
	}
	_ = register
}

// Worker.OnAudit receives each audit row a use case wrote. Without one, audit rows are marked handled
// so the table does not grow.
func ExampleWorker_OnAudit() {
	register := func(w *outbox.Worker) error {
		return w.OnAudit(func(ctx context.Context, cx fw.Context, a outbox.AuditDelivery) error {
			fmt.Fprintln(os.Stderr, a.EntityType, a.EntityID, a.Operation, a.PrincipalID)
			return nil
		})
	}
	_ = register
}

// Worker.OnMail registers a handler for MAIL rows; ServeMail does it for you with the mail module's
// SMTP delivery, so prefer ServeMail unless you deliver mail some other way.
func ExampleWorker_OnMail() {
	register := func(w *outbox.Worker) error {
		return w.OnMail(func(ctx context.Context, rawJSON string) error {
			fmt.Fprintln(os.Stderr, "mail row", len(rawJSON))
			return nil
		})
	}
	_ = register
}

// Worker.ServeMail wires the mail module's SMTP delivery to the worker (mail.driver=smtp); with the
// log driver it does nothing, and with the platform driver it fails start-up.
func ExampleWorker_ServeMail() {
	wire := func(w *outbox.Worker, mails *mail.Mails) error { return w.ServeMail(mails) }
	_ = wire
}

// Worker.ServeLongRuns lets long-running operations run on the standalone worker, with no platform:
// the worker delivers each run's dispatch jobs to the runs. Call it once, after longrun's Build.
func ExampleWorker_ServeLongRuns() {
	wire := func(w *outbox.Worker, runs *longrun.Runs) error { return w.ServeLongRuns(runs) }
	_ = wire
}

// Worker.ServeWorkflows lets durable workflows run on the standalone worker, with no platform.
func ExampleWorker_ServeWorkflows() {
	wire := func(w *outbox.Worker, wf *workflow.Workflows) error { return w.ServeWorkflows(wf) }
	_ = wire
}

// RecoverStuck returns rows whose lease expired (a worker died mid-delivery) to pending; Prune
// deletes handled rows older than the retention. The worker's loops call both; call them yourself
// only from a worker built WithoutLoops.
func ExampleWorker_RecoverStuck() {
	housekeeping := func(ctx context.Context, w *outbox.Worker) error {
		if _, err := w.RecoverStuck(ctx); err != nil {
			return err
		}
		_, err := w.Prune(ctx)
		return err
	}
	_ = housekeeping
}
