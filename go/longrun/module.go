package longrun

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"regexp"
	"slices"
	"sync"
	"time"

	"seroni.logres.io/go/background"
	"seroni.logres.io/go/config"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/push"
	"seroni.logres.io/go/usecase"
)

// ModuleID is the module's id; it claims the configuration component "longrun" and contributes the
// migration set that creates fw_long_runs.
const ModuleID = "longrun"

// EndpointName is the named dispatch endpoint the runs' jobs are delivered to:
// POST {flowcatalyst.receivers.path}/dispatch/long-runs.
const EndpointName = "long-runs"

// DefaultBasePath is the path the routes are served under unless [BasePath] says otherwise.
const DefaultBasePath = "/api"

//go:embed migrations/*.sql
var migrationFiles embed.FS

// Migrations returns the module's migration set: the table fw_long_runs.
func Migrations() fs.FS {
	sub, err := fs.Sub(migrationFiles, "migrations")
	if err != nil {
		panic(err) // embedded above
	}
	return sub
}

// Table is the declaration of fw_long_runs for the partition manager: partitioned on the id, by
// week, four weeks created ahead. The retention is the application's choice (how long a finished
// run stays readable) and has no default. Give it to partitions.WithTable; [Declared.Build] refuses
// to start without it.
//
//	partitions.WithTable(longrun.Table(partitions.DropAfter(90 * 24 * time.Hour)))
func Table(retention partitions.Retention) partitions.Table {
	return partitions.Table{
		Name: TableName, By: partitions.ByID(IDPrefix), Interval: partitions.Week, Ahead: 4, Retention: retention,
	}
}

var literalPath = regexp.MustCompile(`^(/[A-Za-z0-9._~-]+)+$`)

// Declared is the module's declaration, from [Declare]: the longrun.* settings, the migration set
// and the routes' operations.
type Declared struct {
	base      string
	readAll   fw.Permission
	cancelAll fw.Permission
	ops       *operations
	problems  []string

	budget        config.Handle[time.Duration]
	backoff       config.Handle[time.Duration]
	pushInterval  config.Handle[time.Duration]
	maxCheckpoint config.Handle[int]
	maxResult     config.Handle[int]
	pool          config.Handle[string]
	repairEvery   config.Handle[time.Duration]
	repairGrace   config.Handle[time.Duration]
}

// DeclareOption sets a fact of the module that is code: the routes' base path and who may read and
// cancel the runs of others.
type DeclareOption func(*Declared)

// BasePath sets the path the routes are served under (default [DefaultBasePath]): literal segments,
// no trailing slash. The routes are {base}/long-runs, {base}/long-runs/{id},
// {base}/long-runs/{id}/cancel and {base}/long-runs/{id}/result.
func BasePath(path string) DeclareOption { return func(d *Declared) { d.base = path } }

// ReadAll names the permission whose holders may read and list every run of their client. Without
// it only the principal that started a run reads it.
func ReadAll(p fw.Permission) DeclareOption { return func(d *Declared) { d.readAll = p } }

// CancelAll names the permission whose holders may cancel every run of their client that they may
// read. Without it only the principal that started a run cancels it.
func CancelAll(p fw.Permission) DeclareOption { return func(d *Declared) { d.cancelAll = p } }

// Declare declares the module: the settings longrun.delivery-budget, longrun.retry-backoff,
// longrun.progress-interval, longrun.max-checkpoint-bytes, longrun.max-result-bytes,
// longrun.dispatch-pool-id, longrun.repair-interval and longrun.repair-grace, the claim on the
// "longrun" component, the migration set, and the read, list and cancel operations on web, so that
// they are in the OpenAPI document. Declare it after the database and HTTP modules, before Start.
func Declare(app *fw.App, web *httpfw.Declared, opts ...DeclareOption) *Declared {
	m := app.Module(ModuleID)
	m.ClaimComponent("longrun")
	m.Migrations(Migrations())
	d := &Declared{
		base: DefaultBasePath,
		budget: config.Declare(m, config.Duration("longrun.delivery-budget",
			"How long a delivery goes on taking steps of a run before it hands over to a follow-up dispatch job.").
			WithDefault(10*time.Second).Checked(config.Between(0, 10*time.Minute))),
		backoff: config.Declare(m, config.Duration("longrun.retry-backoff",
			"The wait before a failed step is tried again; doubled for each failure in a row, at most 5 minutes.").
			WithDefault(5*time.Second).Checked(config.Between(0, 5*time.Minute))),
		pushInterval: config.Declare(m, config.Duration("longrun.progress-interval",
			"The shortest time between two progress pushes of one run.").
			WithDefault(time.Second).Checked(config.Between(0, time.Minute))),
		maxCheckpoint: config.Declare(m, config.Int("longrun.max-checkpoint-bytes",
			"The largest checkpoint, and the largest parameters, of a run, in bytes of JSON.").
			WithDefault(64<<10).Checked(config.Between(1024, 1<<20))),
		maxResult: config.Declare(m, config.Int("longrun.max-result-bytes",
			"The largest result stored on a run's record, in bytes of JSON.").
			WithDefault(64<<10).Checked(config.Between(1024, 1<<20))),
		pool: config.Declare(m, config.String("longrun.dispatch-pool-id",
			"The platform's id of the dispatch pool the runs' jobs use.").Checked(func(id string) string {
			if !poolID.MatchString(id) {
				return "must match [0-9A-Za-z_-]{1,17}"
			}
			return ""
		})),
		repairEvery: config.Declare(m, config.Duration("longrun.repair-interval",
			"How often the repair loop looks for runs that nothing ended at their deadline (1m to 24h); 0s turns the loop off.").
			WithDefault(time.Hour).Checked(func(d time.Duration) string {
			if d != 0 && (d < time.Minute || d > 24*time.Hour) {
				return "must be 0s (off) or from 1m to 24h"
			}
			return ""
		})),
		repairGrace: config.Declare(m, config.Duration("longrun.repair-grace",
			"How long past its deadline a run must be before the repair loop ends it, so that a deadline timer that is only late is not taken for a lost one.").
			WithDefault(10*time.Minute).Checked(config.Between(time.Minute, 24*time.Hour))),
	}
	for _, o := range opts {
		o(d)
	}
	if !literalPath.MatchString(d.base) {
		d.problems = append(d.problems, fmt.Sprintf("the base path %q must be literal segments such as /api", d.base))
		d.base = DefaultBasePath
	}
	d.ops = newOperations(d.base)
	if web != nil {
		web.Operations(d.ops.get, d.ops.list, d.ops.cancel)
	}
	return d
}

var poolID = regexp.MustCompile(`^[0-9A-Za-z_-]{1,17}$`)

// Option sets what the built module works with.
type Option func(*Runs)

// WithPushes makes the worker write a push when a run changes (contract section 10): on every
// change of state, and on progress at most once per longrun.progress-interval. Without it the
// module pushes nothing and a view names no topic.
func WithPushes(p *push.Pushes) Option { return func(r *Runs) { r.pushes = p } }

// WithObjectStores lets the result route read a run's result object from the stores (contract
// section 11). Without it the route does not exist and a view's result object has no link.
func WithObjectStores(s *objectstore.Stores) Option { return func(r *Runs) { r.stores = s } }

// ResultLinkExpiry is how long the signed URL of a result works ([WithSignedResults]). It is short
// because the result route makes a new one for every request it allows.
const ResultLinkExpiry = time.Minute

// WithSignedResults makes the result route answer a redirect to a signed read URL of the result
// object (contract section 11), so that the bytes go from the store to the caller and not through
// this process. It needs [WithObjectStores]. The read rule is checked first, on every request; the
// URL is made then and works for [ResultLinkExpiry]. A store that cannot sign or cannot list
// ([objectstore.ErrUnsupported]: a memory or folder store without the signed routes) keeps the
// answer without it: the bytes through this process.
func WithSignedResults() Option { return func(r *Runs) { r.signResults = true } }

// WithLocks puts the repair loop (contract section 9.1) behind the service lock
// [RepairLockName] on the default lock instance, so that one replica runs each pass. Without it
// every replica looks; that is safe (a run is ended under its own lock by a guarded update, so it
// is ended once whoever finds it) and only repeats a cheap look.
func WithLocks(l *locks.Locks) Option { return func(r *Runs) { r.locks = l } }

// WithLocalDelivery makes the module deliver the runs' dispatch jobs itself, in this process,
// instead of the platform (contract section 6a): a loop reads the runs' pending job rows from the
// outbox and gives each one that is due to [Runs.Deliver], as a platform delivery would. It is for
// a developer without the platform and for tests, and is allowed only when APP_ENV is local or
// test: anywhere else Build refuses to start. It cannot be used together with the platform's
// receiver (flowcatalyst.ServeLongRuns with the FlowCatalyst module enabled refuses to start).
//
// What differs from production: one process delivers one job at a time; a job is picked up at the
// next poll ([LocalPollInterval]), by the application's clock; the jobs' code and events carry the
// application's name (fw.New) as the application code; only the runs' jobs are delivered, so the
// application's other dispatch jobs and its events still wait for a platform.
func WithLocalDelivery() Option { return func(r *Runs) { r.local = true } }

// limits are the sizes a step's values are held to.
type limits struct {
	maxCheckpoint int
	maxResult     int
}

// Runs is the built module: it starts runs ([Start]), runs their steps ([Runs.Deliver]), and reads
// and cancels them (the routes of [Runs.Routes], [Runs.Read], [Runs.Cancel]).
type Runs struct {
	db     *database.DB
	clock  fw.Clock
	ids    *fw.Ids
	log    *slog.Logger
	outbox *usecase.OutboxWriter
	pushes *push.Pushes
	stores *objectstore.Stores
	routes *httpfw.Routes
	locks  *locks.Locks
	// signResults: the result route redirects to a signed URL ([WithSignedResults])
	signResults bool
	// local: the module delivers the runs' jobs itself ([WithLocalDelivery]); set only when APP_ENV
	// is local or test, or Build fails
	local bool

	base      string
	readAll   fw.Permission
	cancelAll fw.Permission
	budget    time.Duration
	backoff   time.Duration
	pushEvery time.Duration
	limits    limits
	pool      string
	// repairGrace is how long past its deadline a run must be before the repair loop ends it
	repairGrace time.Duration

	mu    sync.RWMutex
	kinds map[string]*work
	// application is the application's code: the application's name until DeliverTo gives the code
	// on the platform. target is where the runs' jobs are delivered; "" until something delivers them.
	application string
	target      string

	started  *metrics.Counter
	finished *metrics.Counter
	stepped  *metrics.Counter
	stepTime *metrics.Timer
	repaired *metrics.Counter
}

// Build builds the module on db, the database fw_long_runs is in (the default instance). parts is
// the partition manager, which must have been given [Table]: Build refuses to start otherwise, so
// that a forgotten registration is a start-up problem and not a failed insert on the first run.
// Call it after database.Migrate and partitions.Build. Every problem is returned at once as a
// *fw.StartupError.
func (d *Declared) Build(ctx context.Context, b *fw.Boot, db *database.DB, parts *partitions.Partitions, opts ...Option) (*Runs, error) {
	var problems []fw.Problem
	add := func(key, msg string) {
		problems = append(problems, fw.Problem{Module: ModuleID, Key: key, Message: msg})
	}
	for _, p := range d.problems {
		add("longrun", p)
	}
	if db == nil {
		add("longrun", "Build needs the database fw_long_runs is in")
	}
	if parts == nil || !slices.Contains(parts.Tables(), TableName) {
		add(TableName, "the table "+TableName+" is not registered with the partition manager: add partitions.WithTable(longrun.Table(retention)) to partitions.Build, and build the partitions before this module")
	}
	r := &Runs{
		db: db, clock: b.Clock(), ids: b.Ids(), log: b.Logger(ModuleID),
		outbox: usecase.NewOutboxWriter(b.Ids(), b.Clock()),
		base:   d.base, readAll: d.readAll, cancelAll: d.cancelAll,
		budget: d.budget.Get(b), backoff: d.backoff.Get(b), pushEvery: d.pushInterval.Get(b),
		limits:      limits{maxCheckpoint: d.maxCheckpoint.Get(b), maxResult: d.maxResult.Get(b)},
		repairGrace: d.repairGrace.Get(b),
		kinds:       map[string]*work{},
		application: b.AppName(),
	}
	r.pool, _ = d.pool.Lookup(b)
	for _, o := range opts {
		o(r)
	}
	var err error
	if r.started, err = b.Metrics().Counter("fw_longrun_started_total", "Long runs a delivery has reached.", "kind"); err != nil {
		add("longrun", err.Error())
	}
	if r.finished, err = b.Metrics().Counter("fw_longrun_finished_total", "Long runs that ended, by state.", "kind", "state"); err != nil {
		add("longrun", err.Error())
	}
	if r.stepped, err = b.Metrics().Counter("fw_longrun_steps_total", "Steps of long runs, by outcome.", "kind", "outcome"); err != nil {
		add("longrun", err.Error())
	}
	if r.stepTime, err = b.Metrics().Timer("fw_longrun_step_duration_seconds", "How long a step of a long run took.", "kind"); err != nil {
		add("longrun", err.Error())
	}
	if r.repaired, err = b.Metrics().Counter("fw_longrun_repaired_total",
		"Long runs the repair loop ended because nothing had ended them at their deadline. Above zero means dispatch jobs of the runs were lost.", "kind"); err != nil {
		add("longrun", err.Error())
	}
	env := b.Environment()
	if r.local && env != "local" && env != "test" {
		add("longrun", "longrun.WithLocalDelivery delivers the runs' dispatch jobs in this process and is allowed only when APP_ENV is local or test (it is '"+env+"'); in every other environment the platform delivers them (flowcatalyst.ServeLongRuns)")
	}
	repairEvery := d.repairEvery.Get(b)
	var gate background.Gate
	if r.locks != nil && repairEvery > 0 {
		g, err := locks.ServiceGate(r.locks, RepairLockName, repairLease)
		if err != nil {
			add("longrun", "longrun.WithLocks: "+err.Error())
		} else {
			gate = g
		}
	}
	if len(problems) > 0 {
		return nil, &fw.StartupError{Problems: problems}
	}
	r.routes = r.buildRoutes(d.ops)
	if repairEvery > 0 {
		b.Loop(RepairLoopName, background.Options{
			Interval: repairEvery, InitialDelay: min(repairEvery, repairFirstDelay), Jitter: repairEvery / 10, Gate: gate,
		}, func(ctx context.Context, _ background.Tick) error {
			_, err := r.Repair(ctx)
			return err
		})
	}
	if r.local {
		r.serveLocally(ctx, b)
	}
	return r, nil
}

// Routes returns the module's routes, to mount with the HTTP module: the read, list and cancel
// operations, and the result route when the module was given the object stores.
func (r *Runs) Routes() *httpfw.Routes { return r.routes }

// ObjectStores returns the object stores the module was given ([WithObjectStores]), nil without
// them: the stores a run's result object is read from. The client lifecycle's purge deletes a
// client's result objects in them.
func (r *Runs) ObjectStores() *objectstore.Stores { return r.stores }

// Path returns the path of a run's read route: {base}/long-runs/{id}.
func (r *Runs) Path(id string) string { return r.base + "/long-runs/" + id }

// DeliverTo tells the module where the platform delivers the runs' dispatch jobs: application is
// the application's code on the platform (the first segment of every job's code and of the type of
// the event of a run that ended), targetURL the absolute address of the named dispatch endpoint.
// flowcatalyst.ServeLongRuns calls it; until it is called no run can be started, unless the module
// delivers the jobs itself ([WithLocalDelivery]), and then it fails: a run has one deliverer.
func (r *Runs) DeliverTo(application, targetURL string) error {
	if r.local {
		return errors.New("longrun: the module was built with longrun.WithLocalDelivery and delivers the runs' dispatch jobs in this process; the platform cannot deliver them too")
	}
	// the checks are the dispatch job's own: a code and a target it accepts
	if _, err := usecase.NewDispatchJob(application+":long-run:check", targetURL); err != nil {
		return fmt.Errorf("longrun: %w", err)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.application, r.target = application, targetURL
	return nil
}

// DeliversLocally reports whether the module delivers the runs' dispatch jobs itself
// ([WithLocalDelivery]). The receiving half reads it to refuse to deliver them too.
func (r *Runs) DeliversLocally() bool { return r.local }

// JobCodePattern is the dispatch-code pattern of every job of the runs of one application:
// {application}:long-run:*. The receiving half registers its handler for it.
func JobCodePattern(application string) string { return application + ":long-run:*" }

// Handle registers the step function of a kind: the work. Call it in the build function, once per
// kind. A kind whose name or limits break a rule, and a kind handled twice, are returned as a
// *fw.StartupError.
func Handle[P, C, R any](r *Runs, k Kind[P, C, R], step StepFunc[P, C, R]) error {
	problem := func(msg string) error {
		return &fw.StartupError{Problems: []fw.Problem{{Module: ModuleID, Key: "kind " + k.Name(), Message: msg}}}
	}
	if k.spec == nil {
		return problem("the kind was not made by longrun.NewKind")
	}
	if step == nil {
		return problem("the kind '" + k.spec.name + "' was given no step function")
	}
	if ps := k.spec.problems(); len(ps) > 0 {
		out := make([]fw.Problem, len(ps))
		for i, p := range ps {
			out[i] = fw.Problem{Module: ModuleID, Key: "kind " + k.spec.name, Message: p}
		}
		return &fw.StartupError{Problems: out}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, dup := r.kinds[k.spec.name]; dup {
		return problem("the kind '" + k.spec.name + "' is handled twice")
	}
	r.kinds[k.spec.name] = erase(k, step, r.limits)
	return nil
}

// work returns the step function of a kind; nil when this process has none.
func (r *Runs) work(kind string) *work {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.kinds[kind]
}

func (r *Runs) endpoint() (application, target string, ok bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.application, r.target, r.target != ""
}

// applicationCode is the application's code: the first segment of the type of the event of a run
// that ended.
func (r *Runs) applicationCode() string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.application
}
