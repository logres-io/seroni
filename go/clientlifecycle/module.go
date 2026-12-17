package clientlifecycle

import (
	"context"
	"embed"
	"fmt"
	"io/fs"
	"log/slog"
	"regexp"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/background"
	"seroni.logres.io/go/config"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/protect"
	"seroni.logres.io/go/usecase"
)

// ModuleID is the module's id; it claims the configuration component "client-lifecycle" and
// contributes the migration set that creates fw_clients and fw_client_purges.
const ModuleID = "client-lifecycle"

// EndpointName is the named dispatch endpoint the platform's announcements and the module's own
// timers are delivered to: POST {flowcatalyst.receivers.path}/dispatch/client-lifecycle.
const EndpointName = "client-lifecycle"

// AnnouncementType is the platform's announcement that a client's answer changed for this
// application: data {"clientId"} only, addressed to the application.
const AnnouncementType = "platform:lifecycle:client:changed"

// The names of the module's background loops and of the lock of the reconcile.
const (
	ReconcileLoopName = "client-lifecycle-reconcile"
	FillLoopName      = "client-lifecycle-fill"
	ReconcileLockName = "client-lifecycle-reconcile"
)

// DefaultBasePath is the path the export routes are served under unless [BasePath] says otherwise.
const DefaultBasePath = "/api"

// fillInterval is how often the first listing is tried while the registry has never been filled.
const fillInterval = 15 * time.Second

//go:embed migrations/*.sql
var migrationFiles embed.FS

// Migrations returns the module's migration set: fw_clients and fw_client_purges.
func Migrations() fs.FS {
	sub, err := fs.Sub(migrationFiles, "migrations")
	if err != nil {
		panic(err) // embedded above
	}
	return sub
}

var literalPath = regexp.MustCompile(`^(/[A-Za-z0-9._~-]+)+$`)

// Declared is the module's declaration, from [Declare]: the settings, the migration set, the
// export routes' operations and the admin section.
type Declared struct {
	base       string
	exportPerm fw.Permission
	adm        *admin.Declared
	ops        *operations
	admOps     *adminOperations
	problems   []string

	reconcileEvery  config.Handle[time.Duration]
	cacheTTL        config.Handle[time.Duration]
	unknownRecheck  config.Handle[time.Duration]
	suspendedDefer  config.Handle[time.Duration]
	attempts        config.Handle[int]
	purgeLead       config.Handle[time.Duration]
	minWait         config.Handle[time.Duration]
	backupRetention config.Handle[time.Duration]
	linkExpiry      config.Handle[time.Duration]
}

// DeclareOption sets a fact of the module that is code.
type DeclareOption func(*Declared)

// BasePath sets the path the export routes are served under (default [DefaultBasePath]): literal
// segments, no trailing slash.
func BasePath(path string) DeclareOption { return func(d *Declared) { d.base = path } }

// ExportPermission names the permission whose holders may start and fetch the export of their own
// client (contract section 9.2). Without it the export routes are not mounted and only an operator
// fetches an export, from the admin section.
func ExportPermission(p fw.Permission) DeclareOption {
	return func(d *Declared) { d.exportPerm = p }
}

// WithAdmin registers the operators-only admin section "clients" (contract section 13) on the
// admin area, with the permissions {application}:admin:clients:view and :manage.
func WithAdmin(adm *admin.Declared) DeclareOption { return func(d *Declared) { d.adm = adm } }

// Declare declares the module: the client-lifecycle.* settings, the claim on the
// "client-lifecycle" component, the migration set, the export operations (with [ExportPermission])
// and the admin section (with [WithAdmin]). Declare it after the database and HTTP modules, before
// Start.
func Declare(app *fw.App, web *httpfw.Declared, opts ...DeclareOption) *Declared {
	m := app.Module(ModuleID)
	m.ClaimComponent("client-lifecycle")
	m.Migrations(Migrations())
	dur := func(key, help string, def, lo, hi time.Duration) config.Handle[time.Duration] {
		return config.Declare(m, config.Duration(key, help).WithDefault(def).Checked(config.Between(lo, hi)))
	}
	d := &Declared{
		base: DefaultBasePath,
		reconcileEvery: dur("client-lifecycle.reconcile-interval",
			"How often the reconcile compares the registry with the platform's listing and repairs what a lost message left (1m to 24h).",
			time.Hour, time.Minute, 24*time.Hour),
		cacheTTL: dur("client-lifecycle.cache-ttl",
			"How long a replica may use a client's state without reading the table (1s to 5m).",
			15*time.Second, time.Second, 5*time.Minute),
		unknownRecheck: dur("client-lifecycle.unknown-recheck",
			"The shortest time between two questions to the platform about one client that has no row (10s to 1h).",
			time.Minute, 10*time.Second, time.Hour),
		suspendedDefer: dur("client-lifecycle.suspended-defer",
			"The delay answered to a delivery for a client that is held (1m to 24h).",
			15*time.Minute, time.Minute, 24*time.Hour),
		attempts: config.Declare(m, config.Int("client-lifecycle.transition-attempts",
			"How often the reconcile starts a failed transition again before it waits for an operator (1 to 100).").
			WithDefault(5).Checked(config.Between(1, 100))),
		purgeLead: dur("client-lifecycle.purge-lead",
			"How long before the platform's date the purge starts (1h to 30 days).",
			72*time.Hour, time.Hour, 30*24*time.Hour),
		minWait: dur("client-lifecycle.min-wait",
			"The shortest time between an announcement and a purge without an operator's confirmation (0 to 90 days; 0 only when APP_ENV is local or test).",
			30*24*time.Hour, 0, 90*24*time.Hour),
		backupRetention: dur("client-lifecycle.backup-retention",
			"The retention of the application's own database backups, used for the proof's date (0 to 720h).",
			30*24*time.Hour, 0, 30*24*time.Hour),
		linkExpiry: dur("client-lifecycle.export-link-expiry",
			"How long a signed URL of an export file is valid (1s to 1h).",
			5*time.Minute, time.Second, time.Hour),
	}
	for _, o := range opts {
		o(d)
	}
	if !literalPath.MatchString(d.base) {
		d.problems = append(d.problems, fmt.Sprintf("the base path %q must be literal segments such as /api", d.base))
		d.base = DefaultBasePath
	}
	if d.exportPerm != (fw.Permission{}) {
		d.ops = newOperations(d.base, d.exportPerm)
		if web != nil {
			web.Operations(d.ops.start, d.ops.read)
		}
	}
	if d.adm != nil {
		d.admOps = declareAdmin(d.adm)
	}
	return d
}

// Option sets what the built module works with.
type Option func(*Registry)

// ExportStore names the object store the export files are written to (contract section 9.2). It is
// required when an [OnExport] hook is registered.
func ExportStore(stores *objectstore.Stores, name string) Option {
	return func(r *Registry) { r.stores, r.exportStore = stores, name }
}

// PurgePrefix registers a prefix of keys the purge deletes for a client (contract section 9.4,
// step 7), a page of the listing per step: prefix gives the client's prefix, which must contain the
// client's code as a whole segment and end with "/" (clients/c1 is also a prefix of clients/c10/...).
// The store must be able to list. It needs the stores ([ExportStore] or [ObjectStores]).
func PurgePrefix(store string, prefix func(fw.ClientID) string) Option {
	return func(r *Registry) { r.prefixes = append(r.prefixes, purgePrefix{store: store, of: prefix}) }
}

// ObjectStores gives the module the object stores without naming an export store: the stores of
// [PurgePrefix]. The purge deletes the client's long-run result objects in the long-run module's
// stores (longrun.WithObjectStores), and in these when the long-run module was given none.
func ObjectStores(stores *objectstore.Stores) Option { return func(r *Registry) { r.stores = stores } }

// WithProtector makes the purge destroy the client's data key (contract section 9.4, step 4) with
// the data-protection module. An application with protected fields must give it: Build refuses an
// application that declared the protection module (protect.Declare) and gave no protector, because
// its purge would report the client erased and leave the key. An application whose clients are
// [Static] is exempt: it never purges.
func WithProtector(p *protect.Protector) Option { return func(r *Registry) { r.protector = p } }

// WithLocks puts the reconcile behind the service lock [ReconcileLockName], so that one replica
// runs each pass. Without it every replica reconciles; that is safe (every change is a use case on
// a versioned row) and only repeats the platform's listing.
func WithLocks(l *locks.Locks) Option { return func(r *Registry) { r.locks = l } }

// AdoptExisting writes the clients found by the first listing ACTIVE at once, their onboarding
// hooks running behind them, for an application that already had clients when it first built this
// module (contract section 7). It applies only while the registry has never been filled.
func AdoptExisting() Option { return func(r *Registry) { r.adopt = true } }

// Static names the clients in code, for an application without the platform
// (flowcatalyst.enabled false; contract section 4.5): at start-up each is written and onboarded in
// process. A static client is never suspended or offboarded.
func Static(clients ...fw.ClientID) Option {
	return func(r *Registry) { r.static, r.isStatic = slices.Clone(clients), true }
}

type purgePrefix struct {
	store string
	of    func(fw.ClientID) string
}

// Registry is the built module: the registry of the clients the application serves, the gate, the
// hooks and the offboarding.
type Registry struct {
	db        *database.DB
	runs      *longrun.Runs
	runner    *usecase.Runner
	clock     fw.Clock
	ids       *fw.Ids
	log       *slog.Logger
	events    *event.Factory
	stores    *objectstore.Stores
	protector *protect.Protector
	locks     *locks.Locks

	exportStore string
	prefixes    []purgePrefix
	adopt       bool
	static      []fw.ClientID
	isStatic    bool
	base        string
	exportPerm  fw.Permission
	environment string

	reconcileEvery  time.Duration
	cacheTTL        time.Duration
	unknownRecheck  time.Duration
	suspendedDefer  time.Duration
	attempts        int
	purgeLead       time.Duration
	minWait         time.Duration
	backupRetention time.Duration
	linkExpiry      time.Duration

	routes *httpfw.Routes

	mu          sync.RWMutex
	source      Source
	application string
	target      string
	hooks       map[hookPoint][]*hook
	sealed      bool

	cacheMu sync.Mutex
	cache   map[fw.ClientID]cached
	asked   map[fw.ClientID]time.Time

	filled     atomic.Bool
	lastListed atomic.Int64 // unix nanoseconds of the last successful listing; 0 for none

	uc useCases

	transitions *metrics.Counter
	refused     *metrics.Counter
	reconciled  *metrics.Counter
	differences *metrics.Counter
	clients     *metrics.Gauge
	stuck       *metrics.Gauge
	overdue     *metrics.Gauge
}

type cached struct {
	client Client
	found  bool
	at     time.Time
}

// Build builds the module on db, the database fw_clients is in (the default instance). runner is
// the use-case runner the transitions run through; runs is the long-run module, in which the hooks
// of a transition and the export run. Call it after database.Migrate and the long-run module's
// Build. Every problem is returned at once as a *fw.StartupError.
func (d *Declared) Build(ctx context.Context, b *fw.Boot, db *database.DB, runner *usecase.Runner, runs *longrun.Runs, opts ...Option) (*Registry, error) {
	var problems []fw.Problem
	add := func(key, msg string) {
		problems = append(problems, fw.Problem{Module: ModuleID, Key: key, Message: msg})
	}
	for _, p := range d.problems {
		add(ModuleID, p)
	}
	if db == nil {
		add(ModuleID, "Build needs the database fw_clients is in")
	}
	if runner == nil {
		add(ModuleID, "Build needs the use-case runner: the transitions are use cases")
	}
	if runs == nil {
		add(ModuleID, "the module is built without the long-run module: the hooks of a transition and the export run as long runs (longrun.Declare and Build first)")
	}
	r := &Registry{
		db: db, runs: runs, runner: runner, clock: b.Clock(), ids: b.Ids(), log: b.Logger(ModuleID),
		events: event.NewFactory(b.Clock(), b.Ids()), base: d.base, exportPerm: d.exportPerm,
		environment: b.Environment(), application: b.AppName(),
		reconcileEvery: d.reconcileEvery.Get(b), cacheTTL: d.cacheTTL.Get(b), unknownRecheck: d.unknownRecheck.Get(b),
		suspendedDefer: d.suspendedDefer.Get(b), attempts: d.attempts.Get(b), purgeLead: d.purgeLead.Get(b),
		minWait: d.minWait.Get(b), backupRetention: d.backupRetention.Get(b), linkExpiry: d.linkExpiry.Get(b),
		hooks: map[hookPoint][]*hook{}, cache: map[fw.ClientID]cached{}, asked: map[fw.ClientID]time.Time{},
	}
	for _, o := range opts {
		o(r)
	}
	if r.protector == nil && !r.isStatic && b.ModuleDeclared(protect.ModuleID) {
		add(ModuleID, "the application declares protected fields (protect.Declare) and the client lifecycle was built without clientlifecycle.WithProtector: a purge would report the client erased and leave its data key (contract section 9.4, step 4)")
	}
	if r.minWait == 0 && r.environment != "local" && r.environment != "test" {
		add("client-lifecycle.min-wait", "may be 0s only when APP_ENV is local or test (it is '"+r.environment+"'): one mistaken or stolen account on the platform must not be able to erase a client within the hour")
	}
	if r.exportStore != "" {
		if r.stores == nil {
			add(ModuleID, "clientlifecycle.ExportStore was given no object stores")
		} else if _, err := r.stores.Get(r.exportStore); err != nil {
			add(ModuleID, "the export store: "+err.Error())
		}
	}
	for _, p := range r.prefixes {
		add := func(msg string) { add("PurgePrefix "+p.store, msg) }
		if r.stores == nil {
			add("a purge prefix needs the object stores (clientlifecycle.ObjectStores or ExportStore)")
			continue
		}
		s, err := r.stores.Get(p.store)
		if err != nil {
			add(err.Error())
			continue
		}
		if _, ok := s.(objectstore.Lister); !ok {
			add("the store cannot list its keys, so the purge cannot find what to delete")
		}
		if p.of == nil {
			add("no prefix function")
			continue
		}
		if msg := checkPrefix(p.of(fw.MustClientID("c1")), fw.MustClientID("c1")); msg != "" {
			add(msg)
		}
	}
	var err error
	metric := func(name string, e error) {
		if e != nil {
			add(ModuleID, "the metric "+name+": "+e.Error())
		}
	}
	r.reconciled, err = b.Metrics().Counter("fw_client_lifecycle_reconcile_total", "Passes of the client-lifecycle reconcile, by outcome.", "outcome")
	metric("fw_client_lifecycle_reconcile_total", err)
	r.transitions, err = b.Metrics().Counter("fw_client_lifecycle_transitions_total", "Client state transitions, by the state reached and outcome.", "to", "outcome")
	metric("fw_client_lifecycle_transitions_total", err)
	r.refused, err = b.Metrics().Counter("fw_client_lifecycle_refused_total", "Requests and deliveries refused or held for a client that is not served, by edge and code.", "edge", "code")
	metric("fw_client_lifecycle_refused_total", err)
	r.differences, err = b.Metrics().Counter("fw_client_lifecycle_reconcile_differences_total", "Differences between the registry and the platform's listing that the reconcile applied.")
	metric("fw_client_lifecycle_reconcile_differences_total", err)
	r.clients, err = b.Metrics().Gauge("fw_client_lifecycle_clients", "Clients in the registry, by state.", "state")
	metric("fw_client_lifecycle_clients", err)
	r.stuck, err = b.Metrics().Gauge("fw_client_lifecycle_stuck", "Clients whose transition waits for an operator, by state.", "state")
	metric("fw_client_lifecycle_stuck", err)
	r.overdue, err = b.Metrics().Gauge("fw_client_lifecycle_purge_overdue", "Clients whose purge_at has passed and that are not PURGED.")
	metric("fw_client_lifecycle_purge_overdue", err)
	metric("fw_client_lifecycle_platform_age", b.Metrics().GaugeFunc("fw_client_lifecycle_platform_age",
		"Seconds since the last successful listing of the platform's clients (0 before the first).", func() float64 {
			last := r.lastListed.Load()
			if last == 0 {
				return 0
			}
			return r.clock.Now().Sub(time.Unix(0, last)).Seconds()
		}))
	var gate background.Gate
	if r.locks != nil {
		g, err := locks.ServiceGate(r.locks, ReconcileLockName, 2*r.reconcileEvery)
		if err != nil {
			add(ModuleID, "clientlifecycle.WithLocks: "+err.Error())
		} else {
			gate = g
		}
	}
	if runner != nil {
		if err := r.defineUseCases(runner); err != nil {
			add(ModuleID, err.Error())
		}
	}
	if runs != nil {
		if err := longrun.Handle(runs, transitionKind, r.transitionStep); err != nil {
			return nil, err
		}
		if err := longrun.Handle(runs, exportKind, r.exportStep); err != nil {
			return nil, err
		}
	}
	if len(problems) > 0 {
		return nil, &fw.StartupError{Problems: problems}
	}
	r.routes = r.buildRoutes(d.ops, d.admOps)

	n, err := countRows(ctx, db)
	if err != nil {
		return nil, fmt.Errorf("clientlifecycle: count the registry: %w", err)
	}
	if n > 0 {
		r.filled.Store(true)
	}
	b.Health(ModuleID, fw.Critical, func(context.Context) error {
		if !r.filled.Load() {
			return fmt.Errorf("the registry of clients has never been filled from the platform")
		}
		return nil
	})
	b.Health(ModuleID+"-freshness", fw.Informational, r.freshness)
	if r.isStatic {
		b.OnStarted("client-lifecycle-static", r.startStatic)
		return r, nil
	}
	b.OnStarted("client-lifecycle-hooks", func(context.Context) error {
		r.seal()
		return nil
	})
	if n > 0 {
		r.log.InfoContext(ctx, "client lifecycle: starting with the registry as it is; the platform has not been asked yet", "clients", n)
	}
	b.Loop(FillLoopName, background.Options{Interval: fillInterval}, func(ctx context.Context, _ background.Tick) error {
		if r.filled.Load() {
			return nil
		}
		return r.fill(ctx)
	})
	b.Loop(ReconcileLoopName, background.Options{
		Interval: r.reconcileEvery, InitialDelay: min(r.reconcileEvery, time.Minute), Jitter: r.reconcileEvery / 10, Gate: gate,
	}, func(ctx context.Context, _ background.Tick) error {
		_, err := r.Reconcile(ctx)
		return err
	})
	return r, nil
}

func countRows(ctx context.Context, db *database.DB) (int, error) {
	var n int
	err := db.Pool().QueryRow(ctx, "SELECT count(*) FROM fw_clients").Scan(&n)
	return n, err
}

// checkPrefix checks a purge prefix made for client c.
func checkPrefix(prefix string, c fw.ClientID) string {
	if err := objectstore.CheckPrefix(prefix); err != nil || prefix == "" {
		return fmt.Sprintf("the prefix %q is not a valid prefix of keys", prefix)
	}
	if prefix[len(prefix)-1] != '/' {
		return fmt.Sprintf("the prefix %q must end with '/' (clients/c1 is also a prefix of clients/c10/...)", prefix)
	}
	segment := "/" + c.String() + "/"
	if !regexp.MustCompile(`(^|/)` + regexp.QuoteMeta(c.String()) + `/`).MatchString(prefix) {
		return fmt.Sprintf("the prefix %q must contain the client's code as a whole segment (%s)", prefix, segment)
	}
	return ""
}

// ConnectPlatform gives the module the platform: source answers what the platform says,
// application is the application's code on the platform (the first segment of the module's event
// types and of its jobs' codes), target the absolute address of the named dispatch endpoint
// client-lifecycle, where the module's timers are delivered. flowcatalyst.ServeClientLifecycle calls
// it; a test calls it with the source of package clientlifecycletest. It fails for a module that
// names its clients in code.
func (r *Registry) ConnectPlatform(source Source, application, target string) error {
	if r.isStatic {
		return fmt.Errorf("clientlifecycle: the clients are named in code (clientlifecycle.Static); the platform cannot be a second source")
	}
	if source == nil {
		return fmt.Errorf("clientlifecycle: ConnectPlatform needs a source")
	}
	if _, err := usecase.NewDispatchJob(application+":client-lifecycle:check", target); err != nil {
		return fmt.Errorf("clientlifecycle: %w", err)
	}
	if _, err := event.ParseType(application + ":lifecycle:client:changed"); err != nil {
		return fmt.Errorf("clientlifecycle: the application code: %w", err)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.source, r.application, r.target = source, application, target
	return nil
}

// Static reports whether the module names its clients in code ([Static]).
func (r *Registry) Static() bool { return r.isStatic }

// JobCodePattern is the dispatch-code pattern of the module's own jobs: {application}:client-lifecycle:*.
func JobCodePattern(application string) string { return application + ":client-lifecycle:*" }

// RunKinds are the long-run kinds of the module: their deliveries run whatever the client's state.
func RunKinds() []string { return []string{transitionKind.Name(), exportKind.Name()} }

func (r *Registry) platform() (Source, string, string) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.source, r.application, r.target
}

func (r *Registry) applicationCode() string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.application
}

// Routes returns the module's routes, to mount with the HTTP module: the export routes (with
// [ExportPermission]) and the admin section's operations (with [WithAdmin]).
func (r *Registry) Routes() *httpfw.Routes { return r.routes }

// freshness is the informational health check: down when the last listing is older than three
// intervals, or a purge is overdue.
func (r *Registry) freshness(ctx context.Context) error {
	if r.isStatic {
		return nil
	}
	last := r.lastListed.Load()
	if last != 0 && r.clock.Now().Sub(time.Unix(0, last)) > 3*r.reconcileEvery {
		return fmt.Errorf("the platform's listing of clients is older than three reconcile intervals")
	}
	var overdue int
	if err := r.db.Pool().QueryRow(ctx, `SELECT count(*) FROM fw_clients
		WHERE (state = 'OFFBOARDING' AND purge_at <= $1) OR (state = 'PURGING' AND offboard_date <= $1)`, r.clock.Now()).Scan(&overdue); err != nil {
		return fmt.Errorf("the registry cannot be read")
	}
	if overdue > 0 {
		return fmt.Errorf("%d client purges are overdue", overdue)
	}
	return nil
}
