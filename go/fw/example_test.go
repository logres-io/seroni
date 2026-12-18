package fw_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"
	"time"

	"seroni.logres.io/go/background"
	"seroni.logres.io/go/fw"
)

// testApp is an application the examples start without a configuration directory or a process
// environment: APP_ENV=test is what lets configuration load.
func testApp(opts ...fw.Option) *fw.App {
	base := []fw.Option{
		fw.WithEnvironment(map[string]string{"APP_ENV": "test"}),
		fw.WithConfigDir(os.TempDir() + "/no-config-here"),
		fw.WithOutput(io.Discard, io.Discard),
	}
	return fw.New("orders", append(base, opts...)...)
}

// New names the application and takes options; here the environment, configuration directory and
// output are set so nothing reads the process. Name returns what was given.
func ExampleNew() {
	app := fw.New("orders",
		fw.WithEnvironment(map[string]string{"APP_ENV": "test"}),
		fw.WithConfigDir("config"),
		fw.WithVersion("2026.12.1"),
		fw.WithOutput(io.Discard, io.Discard),
	)
	fmt.Println(app.Name())
	// Output: orders
}

// An application's main function is one call: Launch configures, builds, serves and shuts down on
// SIGTERM, and returns the exit code. The build function constructs services in order and
// registers lifecycle work on the Boot.
func ExampleApp_Launch() {
	app := fw.New("orders", fw.WithVersion("2026.12.1"))

	code := app.Launch(context.Background(), os.Args[1:], func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		log := b.Logger("orders")
		log.InfoContext(ctx, "orders starting")
		return fw.ServeFunc(func(ctx context.Context) error {
			<-ctx.Done() // serve until shutdown begins, then drain and return
			return nil
		}), nil
	})
	os.Exit(code)
}

// Start is Launch's steps without the process: tests start the application, use it, and shut it
// down. Shutdown runs the registered shutdown actions.
func ExampleApp_Start() {
	app := testApp()

	run, err := app.Start(context.Background(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		b.OnShutdown("close-pool", func(context.Context) error {
			fmt.Println("pool closed")
			return nil
		})
		return nil, nil
	})
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println("ready:", run.Ready())
	fmt.Println("shutdown:", run.Shutdown())
	fmt.Println("ready:", run.Ready())
	// Output:
	// ready: true
	// pool closed
	// shutdown: <nil>
	// ready: false
}

// A configuration problem stops the start with a *StartupError listing every problem at once.
func ExampleStartupError() {
	app := fw.New("Orders!", fw.WithEnvironment(map[string]string{"APP_ENV": "test"}),
		fw.WithConfigDir(os.TempDir()+"/no-config-here"), fw.WithOutput(io.Discard, io.Discard))

	_, err := app.Start(context.Background(), func(context.Context, *fw.Boot) (fw.Serve, error) { return nil, nil })

	if startup, ok := errors.AsType[*fw.StartupError](err); ok {
		for _, p := range startup.Problems {
			fmt.Println(p.Message)
		}
	}
	// Output: application name "Orders!" must match [a-z][a-z0-9-]*
}

// Module returns the Declarer a capability's Declare function uses, so that problems name the
// module. A module's id is a lower-case slug.
func ExampleApp_Module() {
	app := fw.New("orders")
	d := app.Module("invoicing")
	fmt.Println(d.Module(), d.App().Name())
	// Output: invoicing orders
}

// A module declares a setting before launch with config.Declare on its Declarer; the Boot then
// reads it. This shows the Declarer's role: it is what a capability package's Declare function
// receives from the application.
func ExampleDeclarer() {
	app := testApp()
	d := app.Module("invoicing")
	d.ClaimComponent("invoicing") // every key under "invoicing" must now be declared by some module
	fmt.Println(d.Module())
	// Output: invoicing
}

// A module contributes its SQL migrations as an fs.FS (usually an embedded directory); the Boot
// lists every set in module order for the database capability to apply.
func ExampleDeclarer_Migrations() {
	app := testApp()
	d := app.Module("invoicing")
	d.Migrations(os.DirFS("sql")) // normally a //go:embed directory made a root with fs.Sub

	_, _ = app.Start(context.Background(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		for _, set := range b.MigrationSets() {
			fmt.Println(set.Module)
		}
		return nil, nil
	})
}

// DeclarationCommand claims a command that Launch runs right after declaration, before any
// configuration is read: for tools that print the application's shape.
func ExampleDeclarer_DeclarationCommand() {
	app := fw.New("orders")
	app.Module("invoicing").DeclarationCommand("openapi", func(_ context.Context, _ []string, out io.Writer) int {
		_, _ = fmt.Fprintln(out, `{"openapi":"3.1.0"}`)
		return 0
	})
	os.Exit(app.Launch(context.Background(), []string{"openapi"}, nil))
}

// Command claims a command name during build: `orders reindex` runs the function after build, with
// no loops and no serving, then exits with its code.
func ExampleBoot_Command() {
	var out bytes.Buffer
	app := testApp(fw.WithOutput(&out, io.Discard))

	code := app.Launch(context.Background(), []string{"reindex", "--since", "2026-01-01"},
		func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
			b.Command("reindex", func(_ context.Context, args []string, out io.Writer) int {
				_, _ = fmt.Fprintln(out, "reindexing", strings.Join(args, " "))
				return 0
			})
			return nil, nil
		})
	fmt.Print(out.String())
	fmt.Println("exit code", code)
	// Output:
	// reindexing --since 2026-01-01
	// exit code 0
}

// Health adds a check. A Critical check decides readiness; an Informational one is reported only.
func ExampleBoot_Health() {
	app := testApp()
	run, err := app.Start(context.Background(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		b.Health("ledger", fw.Critical, func(context.Context) error { return nil })
		b.Health("mail-relay", fw.Informational, func(context.Context) error {
			return errors.New("connection refused")
		})
		return nil, nil
	})
	if err != nil {
		fmt.Println(err)
		return
	}
	defer func() { _ = run.Shutdown() }()

	report := run.Health(context.Background())
	fmt.Println("up:", report.IsUp(), "ready:", report.IsReady())
	for _, r := range report.Results {
		fmt.Printf("%s %s %s %q\n", r.Name, r.Status, r.Criticality, r.Reason)
	}
	res, ok := report.Result("ledger")
	fmt.Println(res.Status, ok)
	// Output:
	// up: false ready: true
	// ledger UP CRITICAL ""
	// mail-relay DOWN INFORMATIONAL "connection refused"
	// UP true
}

// OnStarted runs after build and before serving (a failure stops the start); OnShutdown runs at
// shutdown in reverse registration order. Register the close right after the open.
func ExampleBoot_OnShutdown() {
	app := testApp()
	run, err := app.Start(context.Background(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		b.OnStarted("warm-cache", func(context.Context) error { fmt.Println("cache warm"); return nil })
		b.OnShutdown("close-db", func(context.Context) error { fmt.Println("db closed"); return nil })
		b.OnShutdown("close-cache", func(context.Context) error { fmt.Println("cache closed"); return nil })
		return nil, nil
	})
	if err != nil {
		fmt.Println(err)
		return
	}
	_ = run.Shutdown()
	// Output:
	// cache warm
	// cache closed
	// db closed
}

// Loop registers a background loop; the framework starts it after the started actions and stops it
// first at shutdown. The loop's health check is background:<name>.
func ExampleBoot_Loop() {
	app := testApp()
	_, _ = app.Start(context.Background(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		b.Loop("expire-quotes", background.Options{Interval: time.Minute},
			func(ctx context.Context, tick background.Tick) error {
				b.Logger("quotes").InfoContext(ctx, "expiring quotes", slog.Int64("run", int64(tick.Run)))
				return nil
			})
		return nil, nil
	})
}

// Boot also exposes what a module's build code needs: the clock, ids, metrics, tracer, and
// environment lookups.
func ExampleBoot_Clock() {
	app := testApp(fw.WithClock(fixedClock{time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC)}))
	run, err := app.Start(context.Background(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		fmt.Println(b.AppName(), b.Environment(), b.Clock().Now().Format(time.DateOnly))
		v, ok := b.LookupEnv("APP_ENV")
		fmt.Println(v, ok, b.ShutdownDrain())
		return nil, nil
	})
	if err != nil {
		fmt.Println(err)
		return
	}
	_ = run.Shutdown()
	// Output:
	// orders test 2026-12-17
	// test true 10s
}

type fixedClock struct{ t time.Time }

func (c fixedClock) Now() time.Time { return c.t }

// SystemClock is the default Clock; framework code reads time only through a Clock so that tests
// can supply their own with WithClock.
func ExampleSystemClock() {
	clock := fw.SystemClock()
	fmt.Println(clock.Now().IsZero())
	// Output: false
}

// A Context says who acts, for which client, under which correlation id. It is passed explicitly
// beside the standard context.Context, never stored in it.
func ExampleNewContext() {
	cx, err := fw.NewContext(fw.MustClientID("acme"), fw.MustCorrelationID("corr-1"))
	fmt.Println(cx.Client(), cx.Correlation(), err)

	_, err = fw.NewContext(fw.ClientID{}, fw.MustCorrelationID("corr-2"))
	fmt.Println(err)
	// Output:
	// acme corr-1 <nil>
	// fw: a Context needs a client
}

// ContextFor is the usual way to make a Context for a client; the correlation id is generated.
// The With... methods return copies that add what is known about the caller.
func ExampleContextFor() {
	cx := fw.ContextFor(fw.MustClientID("acme")).
		WithPrincipal(fw.MustPrincipalID("usr_0001")).
		WithApplication(fw.MustApplicationCode("orders")).
		WithPermissions(fw.MustPermission("orders:orders:*"))

	p, _ := cx.Principal()
	app, _ := cx.Application()
	fmt.Println(cx.Client(), p, app, cx.Correlation().IsZero())
	fmt.Println(cx.HasPermission(fw.MustPermission("orders:orders:write")))
	fmt.Println(cx.HasPermission(fw.MustPermission("invoices:invoices:write")))
	// Output:
	// acme usr_0001 orders false
	// true
	// false
}

// ServiceContextFor makes the Context of work a service does on its own account, for example the
// handling of an inbound provider webhook matched to its client.
func ExampleServiceContextFor() {
	cx := fw.ServiceContextFor(fw.MustClientID("acme"), fw.MustPrincipalID("svc_carrier-hooks"))
	kind, _ := cx.PrincipalKind()
	fmt.Println(kind, cx.IsZero())
	// Output: SERVICE false
}

// WithPrincipalOfKind, WithActor, WithTier, WithCausation, WithExecution and WithSubjectName
// refine a Context. Each returns a copy.
func ExampleContext_WithActor() {
	cx := fw.ContextFor(fw.MustClientID("acme")).
		WithPrincipalOfKind(fw.MustPrincipalID("fwu_17"), fw.PrincipalFieldWorker).
		WithActor(fw.Actor{ID: "usr_9", Type: "principal", Name: "Dana"}).
		WithTier(fw.TierClient).
		WithCausation(fw.MustCausationID("evt_88")).
		WithExecution(fw.MustExecutionID("exe_5"))

	actor, _ := cx.Actor()
	tier, _ := cx.Tier()
	cause, _ := cx.Causation()
	exec, _ := cx.Execution()
	fmt.Println(actor.Name, tier, cause, exec, cx.IsPlatformOperator())
	// Output: Dana CLIENT evt_88 exe_5 false
}

// ForClient re-scopes a Context to another client and keeps everything else; the use case's own
// authorization still decides whether the principal may act there.
func ExampleContext_ForClient() {
	base := fw.ContextFor(fw.PlatformClient).WithPrincipal(fw.MustPrincipalID("usr_ops"))
	cx := base.ForClient(fw.MustClientID("acme"))
	p, _ := cx.Principal()
	fmt.Println(base.Client(), cx.Client(), p)
	// Output: _platform acme usr_ops
}

// LogAttrs returns the Context's fields for a log line.
func ExampleContext_LogAttrs() {
	cx := fw.ContextFor(fw.MustClientID("acme")).
		WithCorrelation(fw.MustCorrelationID("corr-1")).
		WithPrincipalOfKind(fw.MustPrincipalID("usr_0001"), fw.PrincipalUser)
	for _, a := range cx.LogAttrs() {
		fmt.Println(a.Key, a.Value)
	}
	// Output:
	// client acme
	// correlation_id corr-1
	// principal usr_0001
	// principal_kind USER
}

// EachClient runs a task for each client in turn: one client's failure or panic is recorded and
// the others still run. Use it in a scheduled job that works for every client.
func ExampleEachClient() {
	base := fw.ContextFor(fw.PlatformClient)
	clients := []fw.ClientID{fw.MustClientID("acme"), fw.MustClientID("globex-test"), fw.MustClientID("initech-test")}

	results := fw.EachClient(context.Background(), nil, base, clients,
		func(_ context.Context, cx fw.Context) (int, error) {
			switch cx.Client().String() {
			case "globex-test":
				return 0, errors.New("ledger closed")
			case "initech-test":
				panic("nil invoice")
			}
			return 12, nil // invoices generated
		})

	for _, r := range results {
		var pe *fw.PanicError
		fmt.Println(r.Client, r.Value, r.Done(), r.Failed(), errors.As(r.Err, &pe))
	}
	// Output:
	// acme 12 true false false
	// globex-test 0 false true false
	// initech-test 0 false true true
}

// ForClient (the function) re-scopes both the Context and the log fields carried by ctx, so they
// cannot drift apart.
func ExampleForClient() {
	ctx := context.Background()
	cx := fw.ContextFor(fw.PlatformClient)
	ctx, cx = fw.ForClient(ctx, cx, fw.MustClientID("acme"))
	fmt.Println(cx.Client())
	_ = ctx
	// Output: acme
}

// WithLogContext puts a Context's fields on ctx, so every line logged with that ctx (through a
// logger made with ContextFields) carries them without the call site adding them.
func ExampleWithLogContext() {
	log := fw.ContextFields(slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{
		ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
			if a.Key == slog.TimeKey {
				return slog.Attr{}
			}
			return a
		},
	})))
	cx, _ := fw.NewContext(fw.MustClientID("acme"), fw.MustCorrelationID("corr-1"))
	ctx := fw.WithLogContext(context.Background(), cx)

	log.InfoContext(ctx, "invoice issued")
	// Output: level=INFO msg="invoice issued" client=acme correlation_id=corr-1
}

// PlaceContext is what the framework does where it makes a Context for a piece of work; call it
// yourself where you make one outside a route, loop or receiver, and CaptureWhen switches on
// keeping every trace of a client an operator is looking at.
func ExampleBoot_PlaceContext() {
	app := testApp()
	run, err := app.Start(context.Background(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		b.CaptureWhen(func(cx fw.Context) bool { return cx.Client().String() == "acme" })
		cx := fw.ContextFor(fw.MustClientID("acme"))
		ctx = b.PlaceContext(ctx, cx)
		b.Logger("orders").InfoContext(ctx, "placed")
		return nil, nil
	})
	if err != nil {
		fmt.Println(err)
		return
	}
	_ = run.Shutdown()
}

// The typed ids are parsed from input with Parse... (an error to show the caller) and written in
// source with Must... (a panic on a bad literal).
func ExampleParseClientID() {
	_, err := fw.ParseClientID("acme corp")
	fmt.Println(errors.Is(err, fw.ErrInvalidID))

	id, err := fw.ParseClientID("acme")
	fmt.Println(id, id.IsZero(), err)
	// Output:
	// true
	// acme false <nil>
}

// ParsePrincipalID, ParseApplicationCode, ParseCorrelationID, ParseCausationID, ParseExecutionID
// and ParsePermission work the same way; each id marshals to JSON as a string.
func ExampleParsePermission() {
	p, err := fw.ParsePermission("orders:orders:write")
	fmt.Println(p, err)

	_, err = fw.ParsePermission("orders::write")
	fmt.Println(err != nil)

	_, err = fw.ParsePrincipalID("  ")
	fmt.Println(err != nil)

	code, _ := fw.ParseApplicationCode("orders")
	text, _ := code.MarshalText()
	fmt.Println(string(text))
	// Output:
	// orders:orders:write <nil>
	// true
	// true
	// orders
}

// NewCorrelationID generates a fresh id for work that has none (an inbound request without the
// header, a scheduled firing).
func ExampleNewCorrelationID() {
	id := fw.NewCorrelationID()
	fmt.Println(id.IsZero(), id.String() != "")
	// Output: false true
}

// Ids generates TSIDs, time-ordered text ids, with the application's Clock. Prefixed adds a
// type prefix such as ord_.
func ExampleIds() {
	ids := fw.NewIds(fixedClock{time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC)})

	prefix := fw.MustIDPrefix("ord")
	orderID := ids.Prefixed(prefix)
	fmt.Println(strings.HasPrefix(orderID, "ord_"), len(ids.Generate()), fw.ValidTSID(ids.Generate()))
	// Output: true 13 true
}

// A TSID is a 64-bit number written in 13 Crockford base-32 characters. Encode and decode move
// between the two; CanonicalTSID is the strict check for ids the application issued.
func ExampleEncodeTSID() {
	text := fw.EncodeTSID(1_000_000)
	v, ok := fw.DecodeTSID(text)
	fmt.Println(text, v, ok)
	fmt.Println(fw.CanonicalTSID(text), fw.CanonicalTSID("8000000000000"), fw.ValidTSID("8000000000000"))
	// Output:
	// 000000000YGJ0 1000000 true
	// true false true
}

// ParseIDPrefix and ValidIDPrefix check the prefix of a typed id.
func ExampleParseIDPrefix() {
	p, err := fw.ParseIDPrefix("inv")
	fmt.Println(p, p.IsZero(), err, fw.ValidIDPrefix("Inv"))
	// Output: inv false <nil> false
}

// WithLogger gives the application a logger of its own; its lines still gain the fields of the
// context they are logged with. Boot.Logger adds module=<module> to every line.
func ExampleWithLogger() {
	base := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{
		ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
			if a.Key == slog.TimeKey {
				return slog.Attr{}
			}
			return a
		},
	}))
	app := testApp(fw.WithLogger(base))
	run, err := app.Start(context.Background(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		b.Logger("invoicing").InfoContext(ctx, "module ready")
		return nil, nil
	})
	if err != nil {
		fmt.Println(err)
		return
	}
	_ = run.Shutdown()
	// Output: level=INFO msg="module ready" module=invoicing
}

// Running is a started application: tests read its Boot (metrics, ids, clock), ask whether it is
// ready and wait for Done, which closes when serve has returned.
func ExampleRunning() {
	app := testApp()
	run, err := app.Start(context.Background(), func(context.Context, *fw.Boot) (fw.Serve, error) {
		return fw.ServeFunc(func(context.Context) error { return nil }), nil // returns at once
	})
	if err != nil {
		fmt.Println(err)
		return
	}
	<-run.Done()
	fmt.Println(run.Boot().AppName())
	_ = run.Shutdown()
	// Output: orders
}
