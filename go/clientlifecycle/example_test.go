package clientlifecycle_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"time"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/clientlifecycle"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/protect"
	"seroni.logres.io/go/usecase"
)

// Declare belongs in main, after the database and HTTP modules. ExportPermission lets holders of
// a permission export their own client's data, WithAdmin adds the operators' "clients" section.
func ExampleDeclare() {
	app := fw.New("orders")
	web := httpfw.Declare(app)
	adm := admin.Declare(web, fw.MustApplicationCode("orders"))
	cl := clientlifecycle.Declare(app, web,
		clientlifecycle.ExportPermission(fw.MustPermission("orders:data:export")),
		clientlifecycle.WithAdmin(adm),
		clientlifecycle.BasePath("/api"))
	_ = cl
}

// Build, in the build function, makes the registry of the clients the application serves. The
// options say where exports go, how the purge destroys the client's key, which prefixes it
// clears, and which replica reconciles with the platform.
func ExampleDeclared_Build() {
	var (
		cl        *clientlifecycle.Declared
		db        *database.DB
		runner    *usecase.Runner
		runs      *longrun.Runs
		stores    *objectstore.Stores
		protector *protect.Protector
		lk        *locks.Locks
	)
	build := func(ctx context.Context, b *fw.Boot) (*clientlifecycle.Registry, error) {
		return cl.Build(ctx, b, db, runner, runs,
			clientlifecycle.ExportStore(stores, "exports"),
			clientlifecycle.WithProtector(protector),
			clientlifecycle.WithLocks(lk),
			clientlifecycle.PurgePrefix("exports", func(c fw.ClientID) string { return "scans/" + c.String() + "/" }))
	}
	_ = build
}

// An application without the platform names its clients in code with Static; AdoptExisting is for
// an application that already had clients when it first used the module.
func ExampleStatic() {
	var (
		cl     *clientlifecycle.Declared
		db     *database.DB
		runner *usecase.Runner
		runs   *longrun.Runs
	)
	build := func(ctx context.Context, b *fw.Boot) (*clientlifecycle.Registry, error) {
		return cl.Build(ctx, b, db, runner, runs,
			clientlifecycle.Static(fw.MustClientID("acme"), fw.MustClientID("globex")),
			clientlifecycle.ObjectStores(nil),
			clientlifecycle.AdoptExisting())
	}
	_ = build
}

// OnOnboard registers a hook that runs while a client is ONBOARDING; the client is not ACTIVE
// until every onboarding hook is done. A step is bounded and safe to repeat; the type parameter
// is the checkpoint a step hands to the next (struct{} when a hook is a single step).
func ExampleOnOnboard() {
	register := func(registry *clientlifecycle.Registry) error {
		return clientlifecycle.OnOnboard(registry, "default-depots",
			func(ctx context.Context, cx fw.Context, s *clientlifecycle.Step[struct{}]) (clientlifecycle.Outcome[struct{}], error) {
				_, err := s.Tx.Conn().Exec(ctx, `INSERT INTO depots (client, code) VALUES ($1, 'main') ON CONFLICT DO NOTHING`, cx.Client())
				if err != nil {
					return clientlifecycle.Outcome[struct{}]{}, err
				}
				return s.Done(1), nil
			})
	}
	_ = register
}

// OnSuspend and OnResume run after the client's state changed; the gate does not wait for them.
func ExampleOnSuspend() {
	pause := func(ctx context.Context, cx fw.Context, s *clientlifecycle.Step[struct{}]) (clientlifecycle.Outcome[struct{}], error) {
		return s.Done(0), nil // e.g. stop the client's scheduled jobs
	}
	register := func(registry *clientlifecycle.Registry) error {
		return errors.Join(
			clientlifecycle.OnSuspend(registry, "pause-schedules", pause),
			clientlifecycle.OnResume(registry, "resume-schedules", pause))
	}
	_ = register
}

// OnPurge deletes the client's rows in bounded batches: Continue with a checkpoint until the batch
// is empty, then Done with the count; Kept records rows the law says to keep. Purge hooks run in
// reverse registration order, so tables that point at others are cleared first.
func ExampleOnPurge() {
	register := func(registry *clientlifecycle.Registry) error {
		return clientlifecycle.OnPurge(registry, "shipments",
			func(ctx context.Context, cx fw.Context, s *clientlifecycle.Step[int64]) (clientlifecycle.Outcome[int64], error) {
				tag, err := s.Tx.Conn().Exec(ctx, `DELETE FROM shipments WHERE client = $1 AND id IN
				(SELECT id FROM shipments WHERE client = $1 LIMIT 500)`, cx.Client())
				if err != nil {
					return clientlifecycle.Outcome[int64]{}, err
				}
				n := tag.RowsAffected()
				if n == 500 {
					return s.Continue(s.Checkpoint + n), nil
				}
				return s.Done(s.Checkpoint+n).Kept(12, "invoices-7y", time.Date(2033, 1, 1, 0, 0, 0, 0, time.UTC)).Remaining(12), nil
			})
	}
	_ = register
}

// BeforeErase runs at the start of the purge, while the client's key still opens its data.
func ExampleBeforeErase() {
	register := func(registry *clientlifecycle.Registry) error {
		return clientlifecycle.BeforeErase(registry, "tell-carrier",
			func(ctx context.Context, cx fw.Context, s *clientlifecycle.Step[struct{}]) (clientlifecycle.Outcome[struct{}], error) {
				if s.First {
					// call the carrier's API, keyed by s.Run and s.Number so a repeat is harmless
				}
				return s.Fail(usecase.MustErrorCode("CARRIER_REFUSED"), "carrier did not confirm"), nil
			})
	}
	_ = register
}

// OnExport registers a hook of the client's data export; each step writes files that the module
// lists in a manifest.
func ExampleOnExport() {
	register := func(registry *clientlifecycle.Registry) error {
		return clientlifecycle.OnExport(registry, "shipments",
			func(ctx context.Context, cx fw.Context, s *clientlifecycle.ExportStep[struct{}]) (clientlifecycle.Outcome[struct{}], error) {
				err := s.Write(ctx, "shipments.csv", "text/csv", strings.NewReader("id,status\n1001,delivered\n"))
				if err != nil {
					return clientlifecycle.Outcome[struct{}]{}, err
				}
				return s.Done(1), nil
			})
	}
	_ = register
}

// Each runs a task for every ACTIVE client, for a loop or a scheduled job that must leave out
// clients that are held or being erased.
func ExampleEach() {
	each := func(ctx context.Context, registry *clientlifecycle.Registry, log *slog.Logger, base fw.Context) error {
		_, err := clientlifecycle.Each(ctx, registry, log, base,
			func(ctx context.Context, cx fw.Context) (int, error) {
				return 0, nil // e.g. count the client's overdue shipments
			})
		return err
	}
	_ = each
}

// The registry answers about clients and gates requests. Check goes in the auth module's
// GateClients; Active and OnlyActive narrow lists of clients; State reads one row.
func ExampleRegistry_Check() {
	check := func(ctx context.Context, registry *clientlifecycle.Registry) {
		gate := registry.Check // authModule.GateClients(registry.Check)
		_ = gate

		active, _ := registry.Active(ctx)
		overdue, _ := registry.OnlyActive(ctx, []fw.ClientID{fw.MustClientID("acme")})
		row, found, _ := registry.State(ctx, fw.MustClientID("acme"))
		fmt.Println(active, overdue, row.State == clientlifecycle.Active, found, registry.Static())
	}
	_ = check
}

// An operator's acts on a client from code: retry a failed transition, confirm a purge date that
// is nearer than the minimum notice, purge without an export, or run the reconcile now.
func ExampleRegistry_RetryTransition() {
	act := func(ctx context.Context, registry *clientlifecycle.Registry, operator fw.Context) {
		acme := fw.MustClientID("acme")
		_ = registry.RetryTransition(ctx, operator, acme)
		_ = registry.ConfirmPurgeDate(ctx, operator, acme)
		_ = registry.PurgeWithoutExport(ctx, operator, acme)
		_, _ = registry.Reconcile(ctx)
	}
	_ = act
}

// An export is started by a holder of the export permission; LatestExport reads it and Proofs
// lists the proofs of earlier purges.
func ExampleRegistry_StartExport() {
	export := func(ctx context.Context, registry *clientlifecycle.Registry, cx fw.Context) {
		run, err := registry.StartExport(ctx, cx)
		latest, found, _ := registry.LatestExport(ctx, cx)
		proofs, _ := registry.Proofs(ctx, cx.Client())
		fmt.Println(run, err, found, len(latest.Files), len(proofs))
	}
	_ = export
}

// The receiver of platform deliveries gates each one with Admit: run it, hold it for later,
// drop it (the client is closed) or refuse it.
func ExampleRegistry_Admit() {
	var registry *clientlifecycle.Registry
	gate := func(ctx context.Context, cx fw.Context) (string, error) {
		a, err := registry.Admit(ctx, cx)
		if err != nil {
			return "", err
		}
		switch v := a.(type) {
		case clientlifecycle.Admit:
			return "run", nil
		case clientlifecycle.Hold:
			return fmt.Sprint("retry in ", v.Delay), nil
		case clientlifecycle.Drop:
			return "acknowledge, do not run", nil
		case clientlifecycle.Refuse:
			return "reject: " + v.Reason, nil
		}
		return "", nil
	}
	_ = gate
}

// The module's routes (the export routes and the admin section) are mounted with the HTTP module.
func ExampleRegistry_Routes() {
	mount := func(b *fw.Boot, web *httpfw.Declared, api *httpfw.Routes, registry *clientlifecycle.Registry) error {
		_, err := httpfw.NewServer(b, web, []*httpfw.Routes{api, registry.Routes()})
		return err
	}
	_ = mount
}

// The permissions and names of the module are computed from the application's code.
func ExampleManagePermission() {
	app := fw.MustApplicationCode("orders")
	fmt.Println(clientlifecycle.ViewPermission(app))
	fmt.Println(clientlifecycle.ManagePermission(app))
	fmt.Println(clientlifecycle.EventType("orders", "purged"))
	fmt.Println(clientlifecycle.JobCodePattern("orders"))
	fmt.Println(clientlifecycle.EventNames())
	fmt.Println(len(clientlifecycle.FrameworkTables()) > 0)
	fmt.Println(clientlifecycle.RunKinds())
	// Output:
	// orders:admin:clients:view
	// orders:admin:clients:manage
	// orders:lifecycle:client:purged
	// orders:client-lifecycle:*
	// [onboarding-started onboarded suspended resumed offboarding-started offboarding-cancelled export-started exported purge-date-confirmed purge-forced purge-started purged transition-failed transition-started]
	// true
	// [client-lifecycle client-export]
}

// A refused request carries one of the codes; the message names no reason.
func ExampleCodeSuspended() {
	fmt.Println(clientlifecycle.CodeNotReady, clientlifecycle.CodeSuspended,
		clientlifecycle.CodeClosed, clientlifecycle.CodeNotServed)
	// Output: CLIENT_NOT_READY CLIENT_SUSPENDED CLIENT_CLOSED CLIENT_NOT_SERVED
}

// ViewOf is the admin view of a client's row; State is the lifecycle position.
func ExampleViewOf() {
	row := clientlifecycle.Client{Code: fw.MustClientID("acme"), State: clientlifecycle.Active}
	v := clientlifecycle.ViewOf(row)
	fmt.Println(v.Client, v.State, clientlifecycle.Active.EnumValues())
	// Output: acme ACTIVE [ONBOARDING ACTIVE SUSPENDED OFFBOARDING PURGING PURGED]
}

// Registry.Announced and Deliver are called by the FlowCatalyst module's receiver; Migrations is
// the file set of fw_clients and fw_client_purges.
func ExampleRegistry_Announced() {
	announced := func(ctx context.Context, registry *clientlifecycle.Registry, cx fw.Context) {
		d, err := registry.Announced(ctx, cx, "clt_0ABC")
		_, _ = d.RetryIn, err
	}
	_ = announced
	_ = clientlifecycle.Migrations()
	_ = io.Discard
}
