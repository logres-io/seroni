package httpfw

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw/spa"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/trace"
)

// HandlerFunc is the one handler shape: write the response to w and return nil, or return an error
// for the error-mapping middleware to answer (a [ServiceError] with its envelope, anything else as
// 500 INTERNAL; the cause is logged with the correlation id and never returned).
type HandlerFunc func(w http.ResponseWriter, r *http.Request) error

// ContextHandlerFunc is a handler for a route that requires a context: the framework resolved the
// fw.Context (principal, client, permissions) before calling it.
type ContextHandlerFunc func(w http.ResponseWriter, r *http.Request, cx fw.Context) error

// Middleware wraps a handler. Application middleware runs inside the framework's own (correlation
// id, error mapping, access log) and, on a route, after context resolution. It may answer without
// calling next.
type Middleware func(next HandlerFunc) HandlerFunc

// ContextResolver turns a request into the fw.Context a route requires. It returns a
// 401 UNAUTHENTICATED [Error] when it cannot (the session and bearer resolver of sessions-and-login
// is one).
type ContextResolver interface {
	Resolve(r *http.Request) (fw.Context, error)
}

// RouteOption changes how a route is registered.
type RouteOption interface{ apply(*routeOptions) }

type routeOptions struct {
	requiresContext bool
	acceptForms     bool
	openToHeld      bool
	resource        *ResourceAudience // ForResource: bearer tokens must be issued for this resource
	middleware      []Middleware
	maxBody         int64 // the route's body limit when maxBodySet, else http.max-body-bytes
	maxBodySet      bool
}

type routeOptionFunc func(*routeOptions)

func (f routeOptionFunc) apply(o *routeOptions) { f(o) }

// Options combines several RouteOptions into one.
func Options(opts ...RouteOption) RouteOption {
	return routeOptionFunc(func(o *routeOptions) {
		for _, opt := range opts {
			if opt != nil {
				opt.apply(o)
			}
		}
	})
}

// RequiresContext resolves the fw.Context before the handler runs (ContextOf reads it).
func RequiresContext() RouteOption {
	return routeOptionFunc(func(o *routeOptions) { o.requiresContext = true })
}

// OpenToHeldClients marks a route that a client the application holds (suspended, or announced
// for offboarding) may still call, such as the export routes of the client lifecycle (contract
// tenant-lifecycle section 8). The mark is read by the gate the lifecycle fills
// ([RouteOpenToHeldClients]); without a gate it changes nothing.
func OpenToHeldClients() RouteOption {
	return routeOptionFunc(func(o *routeOptions) { o.openToHeld = true })
}

// ResourceAudience is the audience a route's bearer tokens must name when the route is a protected
// resource of its own (RFC 8707 resource indicators; MCP contract section 4.4), such as the MCP
// endpoint. A value.
type ResourceAudience struct {
	// Resource is the resource's canonical URI: a token is accepted when its aud is this string or
	// an array containing it.
	Resource string
	// IssuerAllowedBy, when not "", also accepts a token whose audience is the platform's issuer,
	// as every other route requires, and names the setting that allows it (the one-release
	// transition of MCP contract section 4.4). The resolver says so at WARN, once per process.
	IssuerAllowedBy string
}

// ForResource marks a route that is a protected resource of its own: it requires a context, and
// the [ResourceResolver] accepts a bearer token there only when the token was issued for
// a.Resource, never one issued for the platform (unless a.IssuerAllowedBy says otherwise). A
// session cookie or any other credential does not open it. A table with such a route and a
// resolver that is not a ResourceResolver is a start-up problem naming the route.
func ForResource(a ResourceAudience) RouteOption {
	return routeOptionFunc(func(o *routeOptions) { o.requiresContext, o.resource = true, &a })
}

// ResourceResolver is a [ContextResolver] that also resolves the Context of a route marked with
// [ForResource]. The auth module's resolver is one.
type ResourceResolver interface {
	ContextResolver
	// ResolveResource resolves the Context from a bearer token issued for the route's resource
	// (aud), and answers 401 UNAUTHENTICATED for anything else.
	ResolveResource(r *http.Request, a ResourceAudience) (fw.Context, error)
}

// AcceptForms declares a route that server-rendered pages post to: the sessions CSRF check
// ([SessionsGuard]) also accepts application/x-www-form-urlencoded and multipart/form-data bodies on
// it (sessions-and-login 7.2 rule 5, server-rendered-ui section 8 rule 2). The provenance rules still
// apply first, and every other route keeps the JSON-only rule.
func AcceptForms() RouteOption {
	return routeOptionFunc(func(o *routeOptions) { o.acceptForms = true })
}

// MaxBody sets the largest request body this route accepts, in bytes, in place of
// http.max-body-bytes: smaller for a route that takes little, larger for one that takes uploads (a
// proof photo). Over it the request is 413 PAYLOAD_TOO_LARGE, by Content-Length before the handler
// runs or while the body is read ([DecodeJSON], [ReadBody], typed operations). Less than 1 is a
// start-up problem.
func MaxBody(n int64) RouteOption {
	return routeOptionFunc(func(o *routeOptions) { o.maxBody, o.maxBodySet = n, true })
}

// With adds route middleware, inside the global middleware and after context resolution.
func With(mw ...Middleware) RouteOption {
	return routeOptionFunc(func(o *routeOptions) { o.middleware = append(o.middleware, mw...) })
}

type registration struct {
	pattern    routePattern
	registrant string
	handler    HandlerFunc
	opts       routeOptions
	desc       *opDesc // the typed operation the route serves; nil for any other route
}

type spaMount struct {
	registrant string
	spa        *spa.SPA
}

type binding struct {
	registrant string
	desc       *opDesc
	mismatch   bool
}

// Routes is a module's route table. Several tables (one per module) are checked together when the
// server is built ([Compile], [Serve]); registering after that panics.
type Routes struct {
	module string
	mu     sync.Mutex
	sealed bool
	regs   []registration
	global []Middleware
	spas   []spaMount
	binds  []binding
	issues []string
	// ownPaths marks the server's own table (health, metrics): its literal paths bypass the
	// application's global middleware, so a limiter can never refuse a probe (resilience contract
	// section 2.5).
	ownPaths bool
}

// NewRoutes returns an empty table whose registrations are attributed to a module id (named in
// duplicate-route problems).
func NewRoutes(module string) *Routes { return &Routes{module: module} }

func (rt *Routes) mustBeOpen() {
	if rt.sealed {
		panic("httpfw: routes cannot be registered after the server was built")
	}
}

// Handle registers a route: "POST /orders/{id}/lines". The method is GET, HEAD, POST, PUT, PATCH,
// DELETE or OPTIONS; segments are literals or {name} parameters (name [a-z][A-Za-z0-9]*), no
// wildcards. A malformed pattern or a duplicate (same method and shape, parameter names ignored)
// is a start-up problem, reported when the table is compiled.
func (rt *Routes) Handle(pattern string, h HandlerFunc, opts ...RouteOption) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	rt.mustBeOpen()
	p, err := parsePattern(pattern)
	if err != nil {
		rt.issues = append(rt.issues, err.Error())
		return
	}
	var ro routeOptions
	for _, o := range opts {
		o.apply(&ro)
	}
	rt.regs = append(rt.regs, registration{pattern: p, registrant: rt.module, handler: h, opts: ro})
}

// HandleContext registers a route that requires a fw.Context: the ContextResolver supplies it. A
// table with such a route and no resolver is a start-up problem naming the route.
func (rt *Routes) HandleContext(pattern string, h ContextHandlerFunc, opts ...RouteOption) {
	rt.Handle(pattern, func(w http.ResponseWriter, r *http.Request) error {
		return h(w, r, ContextOf(r))
	}, append([]RouteOption{RequiresContext()}, opts...)...)
}

// Use adds global middleware, run in registration order inside the framework's own and outside
// context resolution.
func (rt *Routes) Use(mw Middleware) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	rt.mustBeOpen()
	rt.global = append(rt.global, mw)
}

// SPA mounts the application's single-page application as the router's fallback: a request whose
// path matches no route is answered by it (static-assets contract). One per application.
func (rt *Routes) SPA(s *spa.SPA) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	rt.mustBeOpen()
	rt.spas = append(rt.spas, spaMount{registrant: rt.module, spa: s})
}

// Option configures [Compile].
type Option func(*options)

type options struct {
	environment string
	maxBody     int64
	resolver    ContextResolver
	logger      *slog.Logger
	clock       fw.Clock
	metrics     *metrics.Registry
	declared    []Described
	declaredSet bool
	drain       <-chan struct{}
	cors        *cors
	tracer      *trace.Tracer
	place       func(context.Context, fw.Context) context.Context
	keep        fw.Permission
}

// DefaultMaxBodyBytes is http.max-body-bytes' default: 5 MiB, the same as the Java
// framework (http contract).
const DefaultMaxBodyBytes = 5 << 20

// WithEnvironment sets APP_ENV, which decides whether an SPA without index.html may start (local,
// test). Unset, a missing index.html is a start-up problem.
func WithEnvironment(env string) Option { return func(o *options) { o.environment = env } }

// WithMaxBodyBytes sets the largest request body accepted (default [DefaultMaxBodyBytes]).
func WithMaxBodyBytes(n int64) Option { return func(o *options) { o.maxBody = n } }

// WithResolver sets the ContextResolver for routes that require a context.
func WithResolver(r ContextResolver) Option { return func(o *options) { o.resolver = r } }

// WithLogger sets the logger for the access log and for failures (default: discard).
func WithLogger(l *slog.Logger) Option { return func(o *options) { o.logger = l } }

// WithTracing makes every request a SERVER span of the application's tracer (tracing contract
// sections 3 and 6): the caller's traceparent is read, the span's is written on every response, and
// place (Boot.PlaceContext) puts a resolved Context's log fields and attributes beside it. A caller
// whose Context holds keep ({application}:admin:tracing:capture) keeps its request's trace with
// the X-Trace-Keep: 1 header. Without this option requests are not traced.
func WithTracing(t *trace.Tracer, place func(context.Context, fw.Context) context.Context, keep fw.Permission) Option {
	return func(o *options) { o.tracer, o.place, o.keep = t, place, keep }
}

// WithClock sets the clock access-log durations are measured with (default fw.SystemClock).
func WithClock(c fw.Clock) Option { return func(o *options) { o.clock = c } }

// WithMetrics records fw_http_server_requests_total and fw_http_server_request_duration_seconds in
// the registry.
func WithMetrics(m *metrics.Registry) Option { return func(o *options) { o.metrics = m } }

// WithDeclared tells Compile which operations the application declared, so it can check that each
// is bound exactly once and that every bound one was declared.
func WithDeclared(ops ...Described) Option {
	return func(o *options) { o.declared, o.declaredSet = append(o.declared, ops...), true }
}

// WithDrain gives the dispatcher a drain signal, the one [Draining] returns to a handler: the
// channel is closed when the host begins to shut down. [NewServer] passes its own. A host that
// serves a dispatcher without a [Server] (a module's Handler mounted in another router) passes the
// signal of its own shutdown, so a handler that keeps its response open, such as a push stream,
// ends. Without it the signal is never closed.
func WithDrain(ch <-chan struct{}) Option { return func(o *options) { o.drain = ch } }

// Compile checks the tables together, seals them and builds the dispatcher. Every problem is
// reported at once as a *fw.StartupError: a malformed or duplicate route, a route that requires a
// context with no resolver, an operation bound twice, undeclared or declared but not bound, and
// the SPA's own checks.
func Compile(tables []*Routes, opts ...Option) (*Dispatcher, error) {
	o := options{maxBody: DefaultMaxBodyBytes}
	for _, f := range opts {
		f(&o)
	}
	if o.logger == nil {
		o.logger = slog.New(slog.DiscardHandler)
	}
	if o.clock == nil {
		o.clock = fw.SystemClock()
	}
	if o.drain == nil {
		o.drain = neverDraining
	}
	var (
		regs     []registration
		global   []Middleware
		spas     []spaMount
		binds    []binding
		problems []fw.Problem
		bypass   = map[bypassKey]bool{}
	)
	for _, t := range tables {
		t.mu.Lock()
		t.sealed = true
		regs = append(regs, t.regs...)
		global = append(global, t.global...)
		spas = append(spas, t.spas...)
		binds = append(binds, t.binds...)
		if t.ownPaths {
			for _, r := range t.regs {
				if !strings.Contains(r.pattern.text, "{") {
					bypass[bypassKey{method: r.pattern.method, path: r.pattern.text}] = true
					if r.pattern.method == http.MethodGet {
						bypass[bypassKey{method: http.MethodHead, path: r.pattern.text}] = true
					}
				}
			}
		}
		for _, msg := range t.issues {
			problems = append(problems, config.Problem{Module: t.module, Message: msg})
		}
		t.mu.Unlock()
	}
	problems = append(problems, checkOperations(o, binds)...)

	rt := newRouter()
	operations := map[*opDesc]*compiled{}
	var routes []*compiled
	var lines []string
	seen := map[string]registration{}
	for _, r := range regs {
		key := r.pattern.method + " " + r.pattern.shape()
		label := r.pattern.method + " " + r.pattern.text
		if first, dup := seen[key]; dup {
			problems = append(problems, config.Problem{Module: r.registrant, Key: label, Message: fmt.Sprintf(
				"duplicate route: %s (module '%s') collides with %s %s (module '%s')",
				label, r.registrant, first.pattern.method, first.pattern.text, first.registrant)})
			continue
		}
		seen[key] = r
		if r.opts.requiresContext && o.resolver == nil {
			problems = append(problems, config.Problem{
				Module: r.registrant, Key: label,
				Message: "route " + label + " requires a context but no ContextResolver is provided",
			})
			continue
		}
		if _, ok := o.resolver.(ResourceResolver); r.opts.resource != nil && !ok {
			problems = append(problems, config.Problem{
				Module: r.registrant, Key: label,
				Message: "route " + label + " accepts only tokens issued for its resource (ForResource), but the ContextResolver is not an httpfw.ResourceResolver",
			})
			continue
		}
		if r.opts.maxBodySet && r.opts.maxBody < 1 {
			problems = append(problems, config.Problem{Module: r.registrant, Key: label, Message: fmt.Sprintf(
				"route %s: MaxBody must be at least 1 byte, was %d", label, r.opts.maxBody)})
			continue
		}
		limit := o.maxBody
		if r.opts.maxBodySet {
			limit = r.opts.maxBody
		}
		h := r.handler
		for _, mw := range slices.Backward(r.opts.middleware) {
			h = mw(h)
		}
		c := &compiled{pattern: r.pattern, registrant: r.registrant, requiresContext: r.opts.requiresContext, acceptForms: r.opts.acceptForms, openToHeld: r.opts.openToHeld, resource: r.opts.resource, maxBody: limit, handler: h}
		rt.add(c)
		routes = append(routes, c)
		if r.desc != nil {
			operations[r.desc] = c
		}
		lines = append(lines, label+" ("+r.registrant+")")
	}

	var spaHandler *spa.Handler
	if len(spas) > 0 {
		first := spas[0]
		for _, other := range spas[1:] {
			problems = append(problems, config.Problem{Module: other.registrant, Key: "spa", Message: fmt.Sprintf(
				"a second SPA: module '%s' mounts one at %s but module '%s' already mounted one at %s; an application serves one SPA",
				other.registrant, other.spa.PrefixText(), first.registrant, first.spa.PrefixText())})
		}
		infos := make([]spa.Route, len(routes))
		for i, c := range routes {
			infos[i] = spa.Route{Method: c.pattern.method, Pattern: c.pattern.text, Segments: c.pattern.segs, Registrant: c.registrant}
		}
		h, ps, line := spa.Mount(first.spa, first.registrant, infos, o.environment, o.logger)
		for _, p := range ps {
			problems = append(problems, config.Problem{Module: first.registrant, Key: "spa", Message: p})
		}
		if h != nil {
			spaHandler = h
			lines = append(lines, line)
		}
	}
	if len(problems) > 0 {
		return nil, &fw.StartupError{Problems: problems}
	}
	d := &Dispatcher{router: rt, global: global, bypass: bypass, spa: spaHandler, lines: lines, opts: o, operations: operations}
	if o.metrics != nil {
		var err error
		d.requests, err = o.metrics.Counter("fw_http_server_requests_total", "HTTP requests by method, route pattern and status.", "method", "route", "status")
		if err == nil {
			d.durations, err = o.metrics.Timer("fw_http_server_request_duration_seconds", "HTTP request duration by method and route pattern.", "method", "route")
		}
		if err != nil {
			return nil, &fw.StartupError{Problems: []fw.Problem{{Module: "http", Message: err.Error()}}}
		}
	}
	d.buildPipelines()
	return d, nil
}

// RouteLines returns one line per route and the SPA, as logged at start-up.
func (d *Dispatcher) RouteLines() []string { return append([]string(nil), d.lines...) }
