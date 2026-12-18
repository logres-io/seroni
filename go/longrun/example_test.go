package longrun_test

import (
	"context"
	"fmt"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/push"
	"seroni.logres.io/go/usecase"
)

// The three types of an export: what a run is asked to do, where the work is, and its small result.
type (
	OrdersExportParams     struct{ Since time.Time }
	OrdersExportCheckpoint struct{ AfterID string }
	OrdersExportResult     struct{ Rows int64 }
)

// ordersExportKind declares a kind of long-running work once, as a package-level value. NewKind never
// fails; a bad name or limit is reported when the step is registered.
var ordersExportKind = longrun.NewKind[OrdersExportParams, OrdersExportCheckpoint, OrdersExportResult]("orders-export",
	longrun.MaxActive(2),
	longrun.TimeLimit(2*time.Hour),
	longrun.StepAttempts(5),
)

// Declare declares the module in main (settings, migrations and the read, list and cancel
// operations), with the routes' base path and the permissions that let someone read or cancel runs
// started by others.
func ExampleDeclare() {
	app := fw.New("orders")
	web := httpfw.Declare(app)
	runs := longrun.Declare(app, web,
		longrun.BasePath("/api"),
		longrun.ReadAll(fw.MustPermission("orders:admin:long-runs:read")),
		longrun.CancelAll(fw.MustPermission("orders:admin:long-runs:cancel")),
	)
	_ = runs
}

// Declared.Build makes the module in the build function, after the migrations and the partition
// manager. Table gives the partitioned runs table to register with the partition manager; the options
// add pushes, object stores for large results, signed result links and a lock for the repair loop.
func ExampleDeclared_Build() {
	build := func(ctx context.Context, b *fw.Boot, d *longrun.Declared, db *database.DB, parts *partitions.Partitions,
		pushes *push.Pushes, stores *objectstore.Stores, all *locks.Locks,
	) (*longrun.Runs, error) {
		_ = longrun.Table(partitions.DropAfter(90 * 24 * time.Hour)) // registered with partitions.WithTable
		return d.Build(ctx, b, db, parts,
			longrun.WithPushes(pushes),
			longrun.WithObjectStores(stores),
			longrun.WithSignedResults(),
			longrun.WithLocks(all),
		)
	}
	_ = build
}

// Handle registers the work of a kind: one bounded step. A step reads its parameters and checkpoint,
// does a little work in its transaction, and decides: Continue with the next checkpoint and the
// progress, Done with the result, DoneWithObject for a result too large to store on the record, or
// Fail for a failure that will not pass. Returning an error is a failure that may pass: the step is
// tried again.
func ExampleHandle() {
	register := func(runs *longrun.Runs) error {
		return longrun.Handle(runs, ordersExportKind,
			func(ctx context.Context, cx fw.Context, s *longrun.Step[OrdersExportParams, OrdersExportCheckpoint, OrdersExportResult]) (longrun.Outcome[OrdersExportCheckpoint, OrdersExportResult], error) {
				if s.Params.Since.IsZero() {
					return s.Fail(usecase.MustErrorCode("EXPORT_NEEDS_DATE"), "An export needs a start date."), nil
				}
				var lastID string
				var n int64
				err := s.Tx.Conn().QueryRow(ctx,
					"SELECT coalesce(max(id), $1), count(*) FROM (SELECT id FROM orders WHERE id > $1 AND created_at >= $2 ORDER BY id LIMIT 500) page",
					s.Checkpoint.AfterID, s.Params.Since).Scan(&lastID, &n)
				if err != nil {
					return longrun.Outcome[OrdersExportCheckpoint, OrdersExportResult]{}, err
				}
				if n == 0 {
					return s.Done(OrdersExportResult{Rows: int64(s.Number) * 500}), nil
				}
				return s.Continue(OrdersExportCheckpoint{AfterID: lastID}, longrun.Progress{Done: int64(s.Number+1) * 500}), nil
			})
	}
	_ = register
}

// Step.DoneWithObject ends a run whose large result the step wrote to an object store; ObjectKey
// proposes the key, so a repeated step writes the same object and the client lifecycle can find a
// client's results by ObjectPrefix.
func ExampleStep_DoneWithObject() {
	finish := func(s *longrun.Step[OrdersExportParams, OrdersExportCheckpoint, OrdersExportResult], cx fw.Context, bytes int64) longrun.Outcome[OrdersExportCheckpoint, OrdersExportResult] {
		key := longrun.ObjectKey(cx.Client(), s.Run, "orders.csv")
		return s.DoneWithObject(OrdersExportResult{}, longrun.Object{
			Store: "exports", Key: key, ContentType: "text/csv", FileName: "orders.csv", Bytes: bytes,
		})
	}
	_ = finish
}

// ObjectKey and ObjectPrefix name where a run's result object goes: long-runs/{client}/{run}/{file}.
func ExampleObjectKey() {
	client := fw.MustClientID("clt_0acme")
	fmt.Println(longrun.ObjectKey(client, "lrn_1", "orders.csv"))
	fmt.Println(longrun.ObjectPrefix(client))
	// Output:
	// long-runs/clt_0acme/lrn_1/orders.csv
	// long-runs/clt_0acme/
}

// Runs.View reads a run for a caller, applying the read rule (the starter, or a holder of the ReadAll
// permission); Read is for the application's own code and applies only the client. List pages through
// runs and Cancel asks a run to stop.
func ExampleRuns_View() {
	show := func(ctx context.Context, runs *longrun.Runs, cx fw.Context, id string) error {
		v, err := runs.View(ctx, cx, id)
		if err != nil {
			return err
		}
		fmt.Println(v.State, v.Progress)
		page, err := runs.List(ctx, cx, longrun.ListOptions{Kind: ordersExportKind.Name(), State: longrun.Running, Limit: 20})
		fmt.Println(len(page.Items))
		return err
	}
	_ = show
}

// Runs.Path is the path of a run's read route, for a caller that was told to come back later; Routes
// gives the module's routes to the HTTP server.
func ExampleRuns_Routes() {
	wire := func(runs *longrun.Runs, web *httpfw.Declared, b *fw.Boot) (fw.Serve, error) {
		fmt.Println(runs.Path("lrn_1")) // "/api/long-runs/lrn_1" under the default base path
		return httpfw.NewServer(b, web, []*httpfw.Routes{runs.Routes()})
	}
	_ = wire
}

// OwnTopicPattern and AnyTopicPattern are the push topics of a run's progress: the first lets every
// signed-in principal follow its own runs, the second lets a holder of a permission follow every run
// of its client. EndedType is the event the worker writes when a run ends; subscribe to it like any
// other event type, and JobCodePattern matches the runs' dispatch jobs.
func ExampleOwnTopicPattern() {
	fmt.Println(longrun.OwnTopicPattern("orders"))
	fmt.Println(longrun.AnyTopicPattern("orders"))
	fmt.Println(longrun.EndedType("orders"))
	fmt.Println(longrun.JobCodePattern("orders"))
	// Output:
	// orders:long-run:{principal}:{run}
	// orders:long-run:{owner}:{run}
	// orders:long-run:run:ended
	// orders:long-run:*
}

// State.Terminal says whether a run can still change: SUCCEEDED, FAILED and CANCELLED never do.
func ExampleState_Terminal() {
	for _, s := range []longrun.State{longrun.Queued, longrun.Running, longrun.Succeeded, longrun.Failed, longrun.Cancelled} {
		fmt.Println(s, s.Terminal())
	}
	// Output:
	// QUEUED false
	// RUNNING false
	// SUCCEEDED true
	// FAILED true
	// CANCELLED true
}

// Runs.Deliver runs what one dispatch job of a run asks for. The platform module's ServeLongRuns
// (or the standalone outbox worker's) calls it for you; call it yourself only to build another
// delivery path. The Disposition says whether to acknowledge or to deliver again after a wait.
func ExampleRuns_Deliver() {
	deliver := func(ctx context.Context, runs *longrun.Runs, cx fw.Context, d longrun.Delivery) (bool, error) {
		disp, err := runs.Deliver(ctx, cx, d)
		return disp.RetryIn == 0, err // true: acknowledge
	}
	_ = deliver
}

// WithLocalDelivery makes the module deliver the runs' jobs itself, in this process, when APP_ENV is
// local or test: a developer without the platform, or a test, can run a long run end to end.
func ExampleWithLocalDelivery() {
	build := func(ctx context.Context, b *fw.Boot, d *longrun.Declared, db *database.DB, parts *partitions.Partitions) (*longrun.Runs, error) {
		return d.Build(ctx, b, db, parts, longrun.WithLocalDelivery())
	}
	_ = build
}
