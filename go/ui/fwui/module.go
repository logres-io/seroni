package fwui

import (
	"context"
	"io/fs"
	"log/slog"
	"net/http"
	"slices"

	"seroni.logres.io/go/errlog"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/ui/assets"
	"seroni.logres.io/go/ui/views"
)

// ModuleID is the UI module's id.
const ModuleID = "ui"

// Declared is the module's declaration, from [Declare].
type Declared struct{}

// Declare adds the module to the application. It declares no settings: what the UI does is code,
// set with the options of [Declared.Build].
func Declare(app *fw.App) *Declared {
	app.Module(ModuleID)
	return &Declared{}
}

// Option changes how [Declared.Build] builds the module.
type Option func(*options)

type options struct {
	assets      []assets.Option
	views       []views.Option
	compress    bool
	clientTheme func(context.Context, fw.Context) (views.ClientTheme, error)
	pushGateway string
}

// WithAssets passes options to assets.Load: a prefix other than /fw-ui/, application files from an
// fs.FS.
func WithAssets(opts ...assets.Option) Option {
	return func(o *options) { o.assets = append(o.assets, opts...) }
}

// WithViews passes options to views.New: the shell, the title suffix, the login, the flash
// messages, extra image hosts for the page policy (views.WithImageSources, for a map's tiles), and a
// copy of the component kit kept in the application (views.WithLook, views.WithShellComponent,
// views.WithStylesheets). The push gateway's origin is added by [WithPushGateway], not here.
// Build adds views.WithPlainHTTPCookies itself when APP_ENV is local or test.
func WithViews(opts ...views.Option) Option {
	return func(o *options) { o.views = append(o.views, opts...) }
}

// CompressAssets serves the static files compressed (assets.WithCompression): Brotli or gzip from
// Accept-Encoding, each file compressed once and kept, an ETag per encoding, Vary: Accept-Encoding
// (contract section 12). Pages and streams are compressed by wrapping the whole server
// (compress.Handler around srv.Handler()), which passes the compressed files through as they are.
func CompressAssets() Option { return func(o *options) { o.compress = true } }

// WithTheme serves the application's theme, the file name read from the root of fsys (one CSS file of design
// token values, contract server-rendered-ui.md section 18 rule 7), as an asset, and links it after the kit's
// stylesheet: assets.WithFiles and views.WithTheme in one. Build fails when the file is missing or fails
// theme.CheckFile.
func WithTheme(fsys fs.FS, name string) Option {
	return func(o *options) {
		o.assets = append(o.assets, assets.WithFiles(fsys, name))
		o.views = append(o.views, views.WithTheme(name))
	}
}

// WithClientTheme lets each client override token values and the shell's logo (contract section 18 rules 9 to
// 12): source returns the theme of the context's client, typically a client setting
// (clientsettings.Read with a Setting[views.ClientTheme] whose rule is views.ClientTheme.Problem); the zero
// value is "no override". Build registers GET <prefix>client/theme.css with the context resolved, so the
// stylesheet is always the requester's own client's. A document of a route without a context gets no
// override. A failing source or a refused theme is logged (without the values) and the page renders with the
// application's theme. Without this option nothing is registered and no source is called.
func WithClientTheme(source func(ctx context.Context, cx fw.Context) (views.ClientTheme, error)) Option {
	return func(o *options) { o.clientTheme = source }
}

// clientThemeSource adapts a source over the framework's context to the views' source over the request: a
// request without a context has no override.
func clientThemeSource(source func(context.Context, fw.Context) (views.ClientTheme, error)) func(*http.Request) (views.ClientTheme, error) {
	return func(r *http.Request) (views.ClientTheme, error) {
		cx, ok := httpfw.ContextIfAny(r)
		if !ok {
			return views.ClientTheme{}, nil
		}
		return source(r.Context(), cx)
	}
}

// Module is the built module.
type Module struct {
	assets *assets.Assets
	views  *views.Views
	routes *httpfw.Routes
	logr   *slog.Logger
	// pushGateway is the push gateway's base URL, "" for none (WithPushGateway). pushLoopback says
	// it is plain http on a loopback host, which Build takes in local and test only.
	pushGateway  string
	pushLoopback bool
}

// Assets is the assets instance (URLs for the pages' own links, Names).
func (m *Module) Assets() *assets.Assets { return m.assets }

// Views is what handlers render pages and answers with.
func (m *Module) Views() *views.Views { return m.views }

// Routes is the module's route table: GET <prefix>{file} for each static file and the sprite alias
// /icons/lucide-sprite.svg. Pass it among the tables of httpfw.NewServer.
func (m *Module) Routes() *httpfw.Routes { return m.routes }

// Build builds the module: it loads the assets, builds the views and the route table. Every problem
// is a *fw.StartupError naming the module.
func (d *Declared) Build(b *fw.Boot, opts ...Option) (*Module, error) {
	return build(b.Environment(), b.Logger(ModuleID), opts)
}

func build(environment string, log *slog.Logger, opts []Option) (*Module, error) {
	var o options
	for _, f := range opts {
		f(&o)
	}
	fail := func(err error) (*Module, error) {
		return nil, &fw.StartupError{Problems: []fw.Problem{{Module: ModuleID, Message: err.Error()}}}
	}
	assetOpts := o.assets
	if o.compress {
		assetOpts = append(slices.Clone(assetOpts), assets.WithCompression())
	}
	a, err := assets.Load(assetOpts...)
	if err != nil {
		return fail(err)
	}
	viewOpts := o.views
	if environment == "local" || environment == "test" {
		viewOpts = append([]views.Option{views.WithPlainHTTPCookies()}, viewOpts...)
	}
	gateway, gatewayOrigin, gatewayLoopback, err := pushGateway(environment, o.pushGateway, func(msg string) { log.Warn(msg) })
	if err != nil {
		return fail(err)
	}
	if gateway != "" {
		// the element may be patched into any page, so every document loads its script, and the
		// policy lets a script reach the gateway's origin and nothing else
		viewOpts = append(slices.Clone(viewOpts), views.WithConnectSources(gatewayOrigin), views.WithDocumentScripts(PushScript))
		if gatewayLoopback {
			viewOpts = append(viewOpts, views.WithLoopbackConnectSources())
		}
	}
	if o.clientTheme != nil {
		viewOpts = append(slices.Clone(viewOpts), views.WithClientTheme(clientThemeSource(o.clientTheme), func(r *http.Request, err error) {
			log.WarnContext(r.Context(), "ui: the client theme is not applied", errlog.Args(err)...)
		}))
	}
	v, err := views.New(a, viewOpts...)
	if err != nil {
		return fail(err)
	}
	files := a.Handler()
	serve := func(w http.ResponseWriter, r *http.Request) error {
		files.ServeHTTP(w, r)
		return nil
	}
	rt := httpfw.NewRoutes(ModuleID)
	rt.Handle("GET "+a.Prefix()+"{file}", serve)
	rt.Handle("GET "+assets.SpriteAliasPath, serve)
	if o.clientTheme != nil {
		clientCSS := v.ClientThemeHandler()
		rt.Handle("GET "+v.ClientThemePath(), func(w http.ResponseWriter, r *http.Request) error {
			clientCSS.ServeHTTP(w, r)
			return nil
		}, httpfw.RequiresContext())
	}
	return &Module{assets: a, views: v, routes: rt, logr: log, pushGateway: gateway, pushLoopback: gatewayLoopback}, nil
}
