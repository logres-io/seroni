package logres_test

import (
	"context"
	"encoding/json/jsontext"
	"fmt"
	"os"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/usecase"
)

// OrderPlaced is the data of the acme:sales:order:placed event.
type OrderPlaced struct {
	OrderID  string `json:"orderId"`
	Customer string `json:"customer"`
}

// Build is called in the application's build function, after the database is migrated and the lock
// stores are built. It validates the settings and the definitions together, reports every problem at
// once, and returns the module: register handlers on its Receivers, then hand Routes to the server.
func ExampleBuild() {
	build := func(d *logres.Declared, web *httpfw.Declared, dbs *database.Databases, all *locks.Locks) fw.BuildFunc {
		return func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
			fc, err := logres.Build(ctx, b, d, logres.WithDatabases(dbs), logres.WithLocks(all))
			if err != nil {
				return nil, err
			}
			// register handlers here (OnJob, OnDispatch, OnScheduledJob), then:
			routes, err := fc.Routes()
			if err != nil {
				return nil, err
			}
			return httpfw.NewServer(b, web, []*httpfw.Routes{routes})
		}
	}
	_ = build
}

// OnDispatch registers a typed handler for an event type: the delivery's data is decoded into the
// type parameter before the handler runs. Doing the work inside Once makes a redelivery harmless,
// because the platform delivers at least once. Return Ack when done; return an error for a failure
// worth retrying.
func ExampleOnDispatch() {
	register := func(fc *logres.Platform, db *database.DB) error {
		return logres.OnDispatch(fc.Receivers(), "acme:sales:order:placed",
			func(ctx context.Context, cx fw.Context, d logres.Delivery[OrderPlaced]) (logres.DispatchResult, error) {
				_, err := logres.Once(ctx, d.Meta, db, "bill-order", func(ctx context.Context, tx *database.Tx) (struct{}, error) {
					_, err := tx.Conn().Exec(ctx, "INSERT INTO invoices (order_id, customer) VALUES ($1, $2)",
						d.Data.OrderID, d.Data.Customer)
					return struct{}{}, err
				})
				if err != nil {
					return nil, err // transient: the platform retries
				}
				return logres.Ack{}, nil
			})
	}
	_ = register
}

// OnDispatch also answers without a handler error: Reject refuses a job that can never succeed (the
// reason is required), and Defer asks the platform to deliver it again later without spending its
// retry budget.
func ExampleDefer() {
	register := func(fc *logres.Platform) error {
		return logres.OnDispatch(fc.Receivers(), "acme:sales:order:*",
			func(ctx context.Context, cx fw.Context, d logres.Delivery[OrderPlaced]) (logres.DispatchResult, error) {
				switch {
				case !d.HasData || d.Data.OrderID == "":
					return logres.Reject{Reason: "the order has no id"}, nil
				case d.Meta.Attempt < 2:
					return logres.Defer{Delay: logres.DefaultDefer}, nil
				}
				return logres.Ack{}, nil
			})
	}
	_ = register
}

// OnDispatchNamed registers a handler on its own endpoint (POST .../dispatch/billing), so a second
// subscriber to the same event type, in the same application, has its own subscription, pool, retry
// budget and dead-letter queue. DispatchTarget gives the URL to hand to a subscription.
func ExampleOnDispatchNamed() {
	register := func(fc *logres.Platform) error {
		url, err := fc.DispatchTarget("billing") // for the subscription's target
		if err != nil {
			return err
		}
		fmt.Fprintln(os.Stderr, "billing subscription target:", url)
		return logres.OnDispatchNamed(fc.Receivers(), "billing", "acme:sales:order:placed",
			func(ctx context.Context, cx fw.Context, d logres.Delivery[OrderPlaced]) (logres.DispatchResult, error) {
				return logres.Ack{}, nil
			})
	}
	_ = register
}

// InvoiceExport is the payload of the acme:billing:invoice-export job.
type InvoiceExport struct {
	InvoiceID string `json:"invoiceId"`
}

// BillingExport is a declared job type: its code bound to its payload type, declared once next to
// the payload type and used by both ends.
var BillingExport = usecase.MustJobType[InvoiceExport]("acme:billing:invoice-export")

// OnJob registers the handler of a declared job type: exactly its code, with its payload type as
// the delivery's data, so the handler and the use case that sends the job (BillingExport.Job) cannot
// disagree on either. OnJobNamed does the same on a named endpoint, the place of a timer or a
// process manager. Keep OnDispatch for event types, patterns and codes built at run time.
func ExampleOnJob() {
	register := func(fc *logres.Platform, db *database.DB) error {
		return logres.OnJob(fc.Receivers(), BillingExport,
			func(ctx context.Context, cx fw.Context, d logres.Delivery[InvoiceExport]) (logres.DispatchResult, error) {
				if d.Data.InvoiceID == "" {
					return logres.Reject{Reason: "the export names no invoice"}, nil
				}
				_, err := logres.Once(ctx, d.Meta, db, "export-invoice", func(ctx context.Context, tx *database.Tx) (struct{}, error) {
					_, err := tx.Conn().Exec(ctx, "INSERT INTO invoice_exports (invoice_id) VALUES ($1)", d.Data.InvoiceID)
					return struct{}{}, err
				})
				if err != nil {
					return nil, err // transient: the platform retries
				}
				return logres.Ack{}, nil
			})
	}
	_ = register
}

// Platform.JobTypes lists the job types given to the module: those the definitions declare (the
// ones the application sends to another application) and those the receivers take with OnJob.
func ExamplePlatform_JobTypes() {
	declare := func(d *logres.Declared) {
		d.Definitions("billing").JobTypes(BillingExport)
	}
	list := func(fc *logres.Platform) {
		for _, jt := range fc.JobTypes() {
			fmt.Println(jt.Code, jt.PayloadType, jt.Module, jt.Endpoints)
		}
	}
	_, _ = declare, list
}

// Receivers.OnDispatchRaw registers an untyped handler: the data arrives as raw JSON. It suits a
// family pattern ("acme:sales:*") whose events have different shapes.
func ExampleReceivers_OnDispatchRaw() {
	register := func(fc *logres.Platform) error {
		return fc.Receivers().OnDispatchRaw("acme:sales:*",
			func(ctx context.Context, cx fw.Context, d logres.Delivery[jsontext.Value]) (logres.DispatchResult, error) {
				fmt.Fprintln(os.Stderr, d.Meta.EventType, string(d.Data))
				return logres.Ack{}, nil
			})
	}
	_ = register
}

// Receivers.OnDispatchRawNamed is the untyped form of OnDispatchNamed.
func ExampleReceivers_OnDispatchRawNamed() {
	register := func(fc *logres.Platform) error {
		return fc.Receivers().OnDispatchRawNamed("audit", "*",
			func(ctx context.Context, cx fw.Context, d logres.Delivery[jsontext.Value]) (logres.DispatchResult, error) {
				return logres.Ack{}, nil
			})
	}
	_ = register
}

// Receivers.OnScheduledJob registers the handler of a scheduled job by its code. A job that is not
// always concurrent takes an overlap lock for the run, so Build needs WithLocks. Return Success with
// the value to report, Failure for a failure without an error, or an error to report the failure.
func ExampleReceivers_OnScheduledJob() {
	register := func(fc *logres.Platform, db *database.DB) error {
		return fc.Receivers().OnScheduledJob("nightly-report", logres.JobOptions{},
			func(ctx context.Context, cx fw.Context, f *logres.Firing) (logres.JobResult, error) {
				var n int
				if err := db.Pool().QueryRow(ctx, "SELECT count(*) FROM orders").Scan(&n); err != nil {
					return nil, err
				}
				f.Log(logres.LogInfo, "counted the orders")
				if n == 0 {
					return logres.Failure{Message: "there are no orders to report"}, nil
				}
				return logres.Success{Value: map[string]any{"orders": n}}, nil
			})
	}
	_ = register
}

// Firing.FencingToken is the overlap lock's fencing token. Pass it to the writes of a long job so a
// run that lost its lock cannot overwrite the newer run's work. A concurrent job has no token.
func ExampleFiring_FencingToken() {
	handler := func(ctx context.Context, cx fw.Context, f *logres.Firing) (logres.JobResult, error) {
		if token, ok := f.FencingToken(); ok {
			f.Log(logres.LogDebug, fmt.Sprintf("holding the lock with token %d", token))
		}
		return logres.Success{}, nil
	}
	_ = handler
	var f logres.Firing
	_, ok := f.FencingToken()
	fmt.Println(ok)
	// Output: false
}

// Once runs work at most once per (handler, dispatch job) in one transaction with the record that it
// ran. The result says whether this call did the work, and carries its value.
func ExampleOnce() {
	handle := func(ctx context.Context, d logres.Delivery[OrderPlaced], db *database.DB) error {
		res, err := logres.Once(ctx, d.Meta, db, "reserve-stock", func(ctx context.Context, tx *database.Tx) (int, error) {
			var left int
			err := tx.Conn().QueryRow(ctx, "UPDATE stock SET qty = qty - 1 WHERE sku = $1 RETURNING qty", d.Data.OrderID).Scan(&left)
			return left, err
		})
		if err != nil {
			return err
		}
		if left, ran := res.Value(); ran {
			fmt.Fprintln(os.Stderr, "stock left:", left)
		}
		return nil
	}
	_ = handle
}

// DeliveryMeta.ContextValue reads the first context-data entry with a key: the context of the event
// the job was made from.
func ExampleDeliveryMeta_ContextValue() {
	meta := logres.DeliveryMeta{
		EventType:   "acme:sales:order:placed",
		ContextData: []logres.ContextEntry{{Key: "region", Value: "emea"}, {Key: "channel", Value: "web"}},
	}
	region, _ := meta.ContextValue("region")
	_, hasWarehouse := meta.ContextValue("warehouse")
	fmt.Println(region, hasWarehouse)
	// Output: emea false
}

// DeliveryClient.IsZero tells a delivery made for a client from one with none (a platform-level job).
func ExampleDeliveryClient_IsZero() {
	var none logres.DeliveryClient
	fmt.Println(none.IsZero(), logres.PlatformClientID)
	// Output: true _platform
}

// OnFieldRevocation receives the platform's field-worker revocation events. Type-switch on the
// event. A service hosts no push stream (the gateway ends the streams of a revoked field login
// itself), so there is nothing to end here.
func ExampleOnFieldRevocation() {
	register := func(fc *logres.Platform) error {
		return logres.OnFieldRevocation(fc.Receivers(),
			func(ctx context.Context, cx fw.Context, ev logres.FieldRevocation) error {
				switch e := ev.(type) {
				case logres.WorkerSuspended:
					fmt.Fprintln(os.Stderr, "worker suspended:", e.WorkerID)
				case logres.DeviceRevoked:
					fmt.Fprintln(os.Stderr, "device revoked:", e.DeviceID)
				case logres.SessionRevoked:
					fmt.Fprintln(os.Stderr, "session revoked:", e.SessionID, e.Reason)
				}
				return nil
			})
	}
	_ = register
}

// RequireLiveField is route middleware for an action that cannot wait for a field access token to
// expire: it asks the platform whether the worker's session is still active, remembering an active
// answer for maxAge.
func ExamplePlatform_RequireLiveField() {
	mount := func(fc *logres.Platform, rt *httpfw.Routes, open httpfw.ContextHandlerFunc) {
		rt.HandleContext("POST /api/gate/open", open, httpfw.With(fc.RequireLiveField(30*time.Second)))
	}
	_ = mount
}
