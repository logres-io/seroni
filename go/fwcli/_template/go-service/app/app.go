// Package app wires Sample Title: what it declares ([Declare], at declaration time, so the `openapi`
// command needs no database and no configuration), the one build function that makes the services
// in order ([Build]), and what a test replaces ([Deps]). There is no container and no scanning: a
// second aggregate is declared and built here, beside the first.
package app

import (
	"context"
	"errors"
	"net/http"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/auth"
	"seroni.logres.io/go/auth/authdb"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/locks/dblock"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/logres/platformadmin"
	"seroni.logres.io/go/ui/fwui"
	"seroni.logres.io/go/ui/fwui/adminui"
	uii18n "seroni.logres.io/go/ui/i18n"
	"seroni.logres.io/go/ui/kit"
	"seroni.logres.io/go/ui/views"
	"seroni.logres.io/go/usecase"

	"example.com/sample/service/i18n"

	"example.com/sample/service/sampleitem"
)

// Application is the application's code on the platform.
const Application = "sample-app"

// Title is the application's name as people read it.
const Title = "Sample Title"

// NewApp returns the application. Tests pass options: the environment, the configuration
// directory, the clock, the output.
func NewApp(opts ...fw.Option) *fw.App { return fw.New(Application, opts...) }

// Declared is what the application declared.
type Declared struct {
	db       *database.Declared
	outbox   *usecase.Declared
	web      *httpfw.Declared
	ui       *fwui.Declared
	auth     *auth.Declared
	adm      *admin.Declared
	section  admin.Section
	platform []platformadmin.Part
	fc       *logres.Declared
	locks    *locks.Declared
}

// Web is the HTTP declaration, for the OpenAPI test.
func (d Declared) Web() *httpfw.Declared { return d.web }

// Declare declares every module the application uses, in order: the database and the outbox, the
// sample items and their migrations, the HTTP API, the pages, the sessions, the admin area (the
// framework's sections and the sample items' own), the platform with the definitions, the lock store.
func Declare(app *fw.App) Declared {
	d := Declared{db: database.Declare(app), outbox: usecase.Declare(app)}
	sampleitem.Declare(app)
	d.web = httpfw.Declare(app)
	d.web.Info(Application, "1")
	sampleitem.DeclareAPI(d.web)
	d.ui = fwui.Declare(app)
	authdb.Declare(app)
	d.auth = auth.Declare(app, d.web)
	d.adm = admin.Declare(d.web, fw.MustApplicationCode(Application))
	d.adm.Config()
	d.platform = []platformadmin.Part{platformadmin.DeclareCatalog(d.adm), platformadmin.DeclareUsers(d.adm), platformadmin.DeclareActivity(d.adm)}
	d.section = sampleitem.Section(d.web)
	d.adm.Section(d.section)
	d.fc = logres.Declare(app)
	sampleitem.DefineFor(d.fc)
	DefineRoles(d.fc)
	d.fc.AdminDefinitions(d.adm) // after every admin section: it defines their permissions and the admin role
	d.locks = locks.Declare(app)
	dblock.Declare(app)
	return d
}

// Deps are what a test changes; `serve` leaves them zero.
type Deps struct {
	// AuthOptions are applied after the application's own, so they win.
	AuthOptions []auth.Option
	// Served is called once the server is built, with what was built.
	Served func(Built)
}

// Built is what the build function made, for tests.
type Built struct {
	DB       *database.DB
	Ids      *fw.Ids
	UseCases *sampleitem.UseCases
	Auth     *auth.Module
	Platform *logres.Platform
}

// Build is the one build function: it makes the services in order and returns the server.
func Build(d Declared, x Deps) fw.BuildFunc {
	return func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		dbs, err := database.Connect(ctx, b, d.db)
		if err != nil {
			return nil, err
		}
		if err := database.Migrate(ctx, b, dbs); err != nil {
			return nil, err
		}
		db, ok := dbs.Default()
		if !ok {
			return nil, errors.New("no database instance is configured")
		}
		runner, err := usecase.NewRunner(b, d.outbox, db)
		if err != nil {
			return nil, err
		}
		// One lock store every replica shares: the receivers' overlap lock and the framework's loops.
		all, err := locks.Build(ctx, b, d.locks, locks.WithStore("main", dblock.Store(dbs)))
		if err != nil {
			return nil, err
		}

		// A person's permissions: the roles they hold on the platform, mapped by RoleTable.
		mapping := auth.ScopesMapper().And(auth.ByRole(RoleTable(d.adm)))
		fc, err := logres.Build(ctx, b, d.fc, logres.WithDatabases(dbs), logres.WithLocks(all),
			logres.WithPermissionMapping(mapping))
		if err != nil {
			return nil, err
		}
		// The review timer's target, asked for once and handed to the use case as a value.
		reviewTarget, err := fc.DispatchTarget(sampleitem.ReviewEndpoint)
		if err != nil {
			return nil, err
		}
		store := sampleitem.Repository{}
		useCases, err := sampleitem.NewUseCases(runner, sampleitem.Deps{
			Store: store, Ids: b.Ids(), Events: event.NewFactory(b.Clock(), b.Ids()), Clock: b.Clock(),
			Review: sampleitem.Review{After: sampleitem.ReviewAfter, Target: reviewTarget},
		})
		if err != nil {
			return nil, err
		}
		if err := (&sampleitem.Reviewer{DB: db, UseCases: useCases}).Register(fc); err != nil {
			return nil, err
		}

		sessions, err := d.auth.Build(ctx, b, append([]auth.Option{
			auth.SessionStore(authdb.Factory(dbs)),
			auth.Application(fw.MustApplicationCode(Application)),
			auth.Permissions(mapping),
		}, x.AuthOptions...)...)
		if err != nil {
			return nil, err
		}

		bundle, err := i18n.Bundle()
		if err != nil {
			return nil, err
		}
		ui, err := d.ui.Build(b, fwui.WithViews(
			views.WithTitleSuffix(" - "+Title),
			views.WithShell(shell),
			views.WithLogin("/auth/login", ""),
			views.WithFlashes(sampleitem.Flashes),
			views.WithLocales(uii18n.Config{Supported: []string{"en"}, Bundle: bundle}),
		))
		if err != nil {
			return nil, err
		}
		pages := httpfw.NewRoutes("pages")
		pages.Handle("GET /", func(w http.ResponseWriter, _ *http.Request) error {
			httpfw.Redirect(w, sampleitem.ListPath)
			return nil
		})
		(&sampleitem.Pages{UI: ui, UseCases: useCases, DB: db, Store: store}).Register(pages)
		api := httpfw.NewRoutes("sample-items")
		(&sampleitem.API{UseCases: useCases, DB: db, Store: store}).Bind(api)

		// The admin area: the framework's operations and pages, and the sample items' section.
		adminOps, err := d.adm.Build(b)
		if err != nil {
			return nil, err
		}
		platformOps, err := platformadmin.Build(b, fc.Client(), d.platform...)
		if err != nil {
			return nil, err
		}
		adminPages, err := adminui.New(ui, d.adm, adminui.BackTo(sampleitem.ListPath))
		if err != nil {
			return nil, err
		}
		ownAdmin := httpfw.NewRoutes("sample-items-admin")
		(&sampleitem.Admin{DB: db, Pages: adminPages}).Bind(ownAdmin, d.section)

		receivers, err := fc.Routes()
		if err != nil {
			return nil, err
		}
		srv, err := httpfw.NewServer(b, d.web,
			[]*httpfw.Routes{sessions.Routes(), ui.Routes(), pages, api, adminOps, platformOps, adminPages.Routes(), ownAdmin, receivers},
			httpfw.WithResolver(sessions.Resolver()))
		if err != nil {
			return nil, err
		}
		if x.Served != nil {
			x.Served(Built{DB: db, Ids: b.Ids(), UseCases: useCases, Auth: sessions, Platform: fc})
		}
		return srv, nil
	}
}

// shell is the app shell around every page: the navigation and the signed-in person.
func shell(r *http.Request) kit.AppShellProps {
	user, _ := fwui.ShellUser(r)
	ctx := r.Context()
	return kit.AppShellProps{
		LogoHref: sampleitem.ListPath,
		Nav: []kit.NavGroup{{
			Items: []kit.NavItem{
				{Label: uii18n.T(ctx, "sampleitem.list.title"), Href: sampleitem.ListPath, Icon: "list", Current: true},
				{Label: uii18n.T(ctx, "app.nav.admin"), Href: adminui.Base, Icon: "settings"},
			},
		}},
		User:          user,
		SignOutAction: "/auth/logout",
		SignOutAttrs:  signOut,
	}
}
