// Package ticketsweb is the tickets service as a web application: the write path of the tickets
// package, the HTTP server, sessions and login against the platform, the typed API, the admin area, the
// definitions the platform needs, the receivers the platform calls (a dispatch receiver that notifies an
// assignee, a scheduled-job receiver that runs the SLA sweep), the gauge loop and the single-page
// application built from ui/apps/tickets. It is a library so that the command (main.go), the tests and
// the browser end-to-end launcher run the same code. The Java counterpart is TicketsWeb.
package ticketsweb

import (
	"context"
	"io/fs"
	"net/url"
	"time"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/auth"
	"seroni.logres.io/go/auth/authdb"
	"seroni.logres.io/go/clientsettings"
	"seroni.logres.io/go/config"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpclient/module"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/spa"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/locks/dblock"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/logres/examples/tickets-trial/tickets"
	"seroni.logres.io/go/logres/examples/tickets-trial/web"
	"seroni.logres.io/go/ratelimit"
	"seroni.logres.io/go/secrets"
	"seroni.logres.io/go/usecase"
)

// NewApp returns the application, named tickets-trial.
func NewApp(opts ...fw.Option) *fw.App { return fw.New(tickets.Application, opts...) }

// CommentLimit is the usual comment limit: thirty a minute per person, a burst of ten.
var CommentLimit = ratelimit.MustPolicy(30, time.Minute, 10)

// Tuning is the numbers a test changes: how often one person may comment, and how often the gauges
// of active and overdue tickets are refreshed.
type Tuning struct {
	CommentLimit  ratelimit.Policy
	GaugeInterval time.Duration
}

// DefaultTuning is the numbers of a deployment: thirty comments a minute and a refresh every thirty seconds.
func DefaultTuning() Tuning {
	return Tuning{CommentLimit: CommentLimit, GaugeInterval: tickets.GaugeInterval}
}

var notifierBaseURLSetting = config.URL("tickets.notifier.base-url",
	"Base URL of the notification service.").Required()

// Declared is what the application declared.
type Declared struct {
	db          *database.Declared
	outbox      *usecase.Declared
	settings    *clientsettings.Declared
	web         *httpfw.Declared
	auth        *auth.Declared
	adm         *admin.Declared
	fc          *logres.Declared
	locks       *locks.Declared
	secrets     *secrets.Declared
	clients     *module.Declared
	notifierURL config.Handle[url.URL]
	tickets     tickets.Web
}

// OpenAPI writes the document of everything declared, or every problem found; it needs no
// configuration and no database.
func (d Declared) OpenAPI() (document []byte, problems []string) { return d.web.OpenAPI() }

// DeclareCore declares only the write path: the database, the outbox, the client settings and the
// tickets (the Java TicketsCore). It needs no HTTP or auth settings.
func DeclareCore(app *fw.App) Declared {
	d := Declared{db: database.Declare(app), outbox: usecase.Declare(app), settings: clientsettings.Declare(app)}
	tickets.Declare(app)
	return d
}

// Declare declares what the web application uses, in the Java module order: the write path, the HTTP
// module with the tickets API, the session table and the auth module, the admin area (the skeleton, the
// configuration page and the service's own section), the platform with the definitions, the lock
// store, the secrets, the HTTP clients. Everything the openapi command needs is declared here, so
// `tickets-trial openapi` needs no database or configuration.
func Declare(app *fw.App) Declared {
	d := DeclareCore(app)
	d.web = httpfw.Declare(app)
	authdb.Declare(app)
	d.auth = auth.Declare(app, d.web)
	d.adm = admin.Declare(d.web, fw.MustApplicationCode(tickets.Application))
	d.adm.Config()
	// the domains: one line each (this trial has one)
	d.tickets = tickets.DeclareWeb(d.web, d.adm)
	d.fc = logres.Declare(app)
	tickets.DefineFor(d.fc)
	d.fc.AdminDefinitions(d.adm)
	d.locks = locks.Declare(app)
	dblock.Declare(app)
	d.secrets = secrets.Declare(app)
	d.clients = module.Declare(app)
	d.notifierURL = config.Declare(app.Module("tickets-notifier"), notifierBaseURLSetting)
	return d
}

// Deps are the parts of the application that tests and the end-to-end launcher replace; a plain
// `serve` leaves them zero.
type Deps struct {
	// Tuning is the numbers a test changes; DefaultTuning when zero.
	Tuning *Tuning
	// AuthOptions are applied after the service's own, so they win.
	AuthOptions []auth.Option
	// SPA is the single-page application; the embedded build when nil.
	SPA fs.FS
	// Policies are the use cases' conflict policies; DefaultPolicies when nil.
	Policies *tickets.Policies
	// Store replaces the ticket repository (a test's gated wrapper).
	Store tickets.Store
	// Served is called once the server is built.
	Served func(*Built)
}

// Built is what the build function made, for tests and the launcher.
type Built struct {
	Auth    *auth.Module
	DB      *database.DB
	Service *tickets.Service
	Locks   *locks.Locks
	// Platform is the platform module (the sync, the receivers).
	Platform *logres.Platform
	// Runner and Deps are what the service was defined with, for a test that defines another one.
	Runner *usecase.Runner
	Deps   tickets.Deps
}

// BuildWeb is the build function for `tickets-trial serve`.
func BuildWeb(d Declared, x Deps) fw.BuildFunc {
	return func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		tuning := DefaultTuning()
		if x.Tuning != nil {
			tuning = *x.Tuning
		}
		dbs, err := database.Connect(ctx, b, d.db)
		if err != nil {
			return nil, err
		}
		if err := database.Migrate(ctx, b, dbs); err != nil {
			return nil, err
		}
		db, err := dbs.RequireDefault()
		if err != nil {
			return nil, err
		}
		runner, err := usecase.NewRunner(b, d.outbox, db)
		if err != nil {
			return nil, err
		}
		var store tickets.Store = tickets.Repository{}
		if x.Store != nil {
			store = x.Store
		}
		policies, err := policiesOf(x)
		if err != nil {
			return nil, err
		}
		deps := tickets.Deps{Tickets: store, Ids: b.Ids(), Events: event.NewFactory(b.Clock(), b.Ids()), Clock: b.Clock()}
		svc, err := tickets.NewService(runner, deps, policies)
		if err != nil {
			return nil, err
		}

		// The scheduled-job receiver takes an overlap lock; the database store is shared by replicas.
		all, err := locks.Build(ctx, b, d.locks, locks.WithStore("main", dblock.Store(dbs)))
		if err != nil {
			return nil, err
		}
		// A client's key for the notification service: one environment variable per client
		// (TICKETS_NOTIFY_<CLIENT>__NOTIFY_KEY). The base URL of the service is configuration.
		resolver, err := secrets.Build(ctx, b, d.secrets, secrets.WithStore("env", secrets.Env("TICKETS_NOTIFY_")))
		if err != nil {
			return nil, err
		}
		clients, err := module.Build(ctx, b, d.clients)
		if err != nil {
			return nil, err
		}
		notifierURL := d.notifierURL.Get(b)
		if _, err := clients.Register(tickets.NotifierClient, &notifierURL); err != nil {
			return nil, err
		}
		fc, err := logres.Build(ctx, b, d.fc, logres.WithDatabases(dbs), logres.WithLocks(all))
		if err != nil {
			return nil, err
		}
		if err := tickets.RegisterReceivers(fc,
			&tickets.Notifier{Clients: clients, Secrets: resolver, Log: b.Logger("tickets-receivers")},
			&tickets.Sweeper{DB: db, Service: svc, Clock: b.Clock(), Log: b.Logger("tickets-receivers")}); err != nil {
			return nil, err
		}
		if err := tickets.Gauges(b, db, all, tuning.GaugeInterval); err != nil {
			return nil, err
		}

		failures, err := auth.RedirectFailuresTo("/sign-in-failed")
		if err != nil {
			return nil, err
		}
		opts := append([]auth.Option{
			auth.SessionStore(authdb.Factory(dbs)),
			auth.Application(fw.MustApplicationCode(tickets.Application)),
			auth.PostLogoutRedirect("/signed-out"),
			// A failed sign-in lands on the SPA's page for it, not on the JSON envelope.
			auth.FailureHandler(failures),
			// The roles are written once (tickets.RoleDefinitions) and shared between sync and sign-in.
			auth.Permissions(auth.ScopesMapper().
				And(auth.ByRoleDefinitions(fw.MustApplicationCode(tickets.Application), tickets.RoleDefinitions()...)).
				And(auth.ByRole(map[string][]string{tickets.Application + ":admin": {tickets.Application + ":admin:*:*"}}))),
		}, x.AuthOptions...)
		mod, err := d.auth.Build(ctx, b, opts...)
		if err != nil {
			return nil, err
		}

		d.web.AddRoutes(mod.Routes())
		// the domains: one line each, in the order they were declared
		api := &tickets.API{Service: svc, DB: db, Store: store, Clock: b.Clock(), CommentLimit: tuning.CommentLimit}
		if err := d.tickets.Build(api); err != nil {
			return nil, err
		}
		adminRoutes, err := d.adm.Build(b)
		if err != nil {
			return nil, err
		}
		receiverRoutes, err := fc.Routes()
		if err != nil {
			return nil, err
		}
		dist := x.SPA
		if dist == nil {
			dist = web.Dist()
		}
		site, err := spa.New(dist, spa.Options{})
		if err != nil {
			return nil, err
		}
		app := httpfw.NewRoutes("spa")
		app.SPA(site)
		d.web.AddRoutes(adminRoutes, receiverRoutes, app)
		srv, err := httpfw.NewServer(b, d.web, nil, httpfw.WithResolver(mod.Resolver()))
		if err != nil {
			return nil, err
		}
		if x.Served != nil {
			x.Served(&Built{Auth: mod, DB: db, Service: svc, Locks: all, Platform: fc, Runner: runner, Deps: deps})
		}
		return srv, nil
	}
}

func policiesOf(x Deps) (tickets.Policies, error) {
	if x.Policies != nil {
		return *x.Policies, nil
	}
	return tickets.DefaultPolicies()
}

// BuildCore is the build function of the write path alone, for tests of the use cases: no HTTP, no
// platform.
func BuildCore(d Declared, x Deps) fw.BuildFunc {
	return func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		dbs, err := database.Connect(ctx, b, d.db)
		if err != nil {
			return nil, err
		}
		if err := database.Migrate(ctx, b, dbs); err != nil {
			return nil, err
		}
		db, err := dbs.RequireDefault()
		if err != nil {
			return nil, err
		}
		runner, err := usecase.NewRunner(b, d.outbox, db)
		if err != nil {
			return nil, err
		}
		var store tickets.Store = tickets.Repository{}
		if x.Store != nil {
			store = x.Store
		}
		policies, err := policiesOf(x)
		if err != nil {
			return nil, err
		}
		deps := tickets.Deps{Tickets: store, Ids: b.Ids(), Events: event.NewFactory(b.Clock(), b.Ids()), Clock: b.Clock()}
		svc, err := tickets.NewService(runner, deps, policies)
		if err != nil {
			return nil, err
		}
		if x.Served != nil {
			x.Served(&Built{DB: db, Service: svc, Runner: runner, Deps: deps})
		}
		return nil, nil //nolint:nilnil // nothing to serve: the caller drives the use cases
	}
}
