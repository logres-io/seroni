package workflow

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/url"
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
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/push"
	"seroni.logres.io/go/usecase"
)

// Module constants (docs/contracts/workflows.md section 2).
const (
	ModuleID     = "workflow"
	EndpointName = "workflows"
	IDPrefix     = "wfr"

	TableRuns        = "fw_workflow_runs"
	TableTransitions = "fw_workflow_transitions"
	TableResumes     = "fw_workflow_resumes"
	TableAttributes  = "fw_workflow_attributes"
	TableUniqueKeys  = "fw_workflow_unique_keys"
	TableWaits       = "fw_workflow_waits"

	DefaultWebhookPrefix = "/workflow-webhooks"
)

var (
	idPrefix    = fw.MustIDPrefix(IDPrefix)
	poolIDPat   = regexp.MustCompile(`^[0-9A-Za-z_-]{1,17}$`)
	poolCodePat = regexp.MustCompile(`^[0-9A-Za-z_-]{1,100}$`)
	literalPath = regexp.MustCompile(`^(/[A-Za-z0-9._~-]+)+$`)
)

//go:embed migrations/*.sql
var migrationFiles embed.FS

// Migrations returns the module's embedded migration set (V0001__create_workflows.sql).
func Migrations() fs.FS {
	sub, err := fs.Sub(migrationFiles, "migrations")
	if err != nil {
		panic(err) // embedded above
	}
	return sub
}

// Tables returns the partition-manager declarations for all four weekly TSID-partitioned workflow
// tables (fw_workflow_runs, fw_workflow_transitions, fw_workflow_resumes, fw_workflow_attributes).
// Register every returned table with partitions.WithTable; [Declared.Build] refuses to start if
// any is missing.
func Tables(retention partitions.Retention) []partitions.Table {
	return []partitions.Table{
		{Name: TableRuns, By: partitions.ByID(IDPrefix), Interval: partitions.Week, Ahead: 4, Retention: retention},
		{Name: TableTransitions, By: partitions.ByIDColumn("run_id", IDPrefix), Interval: partitions.Week, Ahead: 4, Retention: retention},
		{Name: TableResumes, By: partitions.ByIDColumn("run_id", IDPrefix), Interval: partitions.Week, Ahead: 4, Retention: retention},
		{Name: TableAttributes, By: partitions.ByIDColumn("run_id", IDPrefix), Interval: partitions.Week, Ahead: 4, Retention: retention},
	}
}

// WithTables registers all four partitioned workflow tables on a partitions.Build call.
func WithTables(retention partitions.Retention) []partitions.Option {
	ts := Tables(retention)
	out := make([]partitions.Option, 0, len(ts))
	for _, t := range ts {
		out = append(out, partitions.WithTable(t))
	}
	return out
}

// Declared is the workflow module's declaration from [Declare].
type Declared struct {
	budget         config.Handle[time.Duration]
	maxSleepHop    config.Handle[time.Duration]
	maxPayload     config.Handle[int]
	pushInterval   config.Handle[time.Duration]
	poolID         config.Handle[string]
	poolCode       config.Handle[string]
	repairEvery    config.Handle[time.Duration]
	repairGrace    config.Handle[time.Duration]
	webhookBaseURL config.Handle[string]
	webhookSignKey config.Handle[config.Secret]
	webhookPrefix  string
}

// DeclareOption configures [Declare].
type DeclareOption func(*Declared)

// WebhookPrefix sets the path prefix for signed POST webhook callbacks (default "/workflow-webhooks").
func WebhookPrefix(prefix string) DeclareOption {
	return func(d *Declared) { d.webhookPrefix = prefix }
}

// Declare declares the workflow module: its settings under "workflow.*", its migration set, and
// its component claim. Call it in main after database.Declare and before Start.
func Declare(app *fw.App, opts ...DeclareOption) *Declared {
	m := app.Module(ModuleID)
	m.ClaimComponent("workflow")
	m.Migrations(Migrations())
	d := &Declared{
		webhookPrefix: DefaultWebhookPrefix,
		budget: config.Declare(m, config.Duration("workflow.delivery-budget",
			"How long one dispatch delivery keeps advancing Goto transitions before handing over.").
			WithDefault(10*time.Second).Checked(config.Between(0, 10*time.Minute))),
		maxSleepHop: config.Declare(m, config.Duration("workflow.max-sleep-hop",
			"Maximum delay of a single scheduled wake-up dispatch job; longer sleeps chain hops to stay in recent platform partitions.").
			WithDefault(7*24*time.Hour).Checked(config.Between(time.Hour, 30*24*time.Hour))),
		maxPayload: config.Declare(m, config.Int("workflow.max-payload-bytes",
			"Maximum serialized JSON size in bytes for workflow input, state data, output, and resume payloads.").
			WithDefault(65536).Checked(config.Between(1024, 1<<20))),
		pushInterval: config.Declare(m, config.Duration("workflow.progress-interval",
			"Shortest interval between progress pushes for one run on non-state-change transitions.").
			WithDefault(time.Second).Checked(config.Between(0, time.Minute))),
		poolID: config.Declare(m, config.String("workflow.dispatch-pool-id",
			"Optional platform dispatch pool id for workflow jobs ([0-9A-Za-z_-]{1,17}).")),
		poolCode: config.Declare(m, config.String("workflow.dispatch-pool-code",
			"Optional platform dispatch pool code for workflow jobs ([0-9A-Za-z_-]{1,100}); cannot be combined with workflow.dispatch-pool-id.")),
		repairEvery: config.Declare(m, config.Duration("workflow.repair-interval",
			"How often the repair loop checks for overdue sleeping/waiting runs whose wake-up job was lost (0s disables).").
			WithDefault(5*time.Minute).Checked(config.Between(0, 24*time.Hour))),
		repairGrace: config.Declare(m, config.Duration("workflow.repair-grace",
			"How long past wake_at an active run must be before the repair loop intervenes.").
			WithDefault(2*time.Minute).Checked(config.Between(10*time.Second, 24*time.Hour))),
		webhookBaseURL: config.Declare(m, config.String("workflow.webhook-public-base-url",
			"Public base URL used when minting signed POST webhook callback URLs for external systems.")),
		webhookSignKey: config.Declare(m, config.SecretValue("workflow.webhook-signing-key",
			"HMAC-SHA256 signing key for signed POST webhook callback URLs (required outside local/test when webhooks are enabled).")),
	}
	for _, o := range opts {
		o(d)
	}
	return d
}

// BuildOption configures [Declared.Build].
type BuildOption func(*buildOpts)

type buildOpts struct {
	pushes        *push.Pushes
	locks         *locks.Locks
	localDelivery bool
	webhookLimit  httpfw.Middleware
	webhooksOn    bool
}

// WithPushes enables throttled workflow.changed pushes when runs advance or end.
func WithPushes(p *push.Pushes) BuildOption { return func(o *buildOpts) { o.pushes = p } }

// WithLocks gates the repair loop with the distributed service lock "fw-workflows-repair".
func WithLocks(l *locks.Locks) BuildOption { return func(o *buildOpts) { o.locks = l } }

// WithLocalDelivery enables the in-process outbox poller for workflow dispatch jobs in APP_ENV
// local or test only. Refused in any other environment and refused alongside an enabled
// flowcatalyst receiver.
func WithLocalDelivery() BuildOption { return func(o *buildOpts) { o.localDelivery = true } }

// WithWebhooks enables signed POST webhook callback URLs behind the required rate-limiting
// middleware limit.
func WithWebhooks(limit httpfw.Middleware) BuildOption {
	return func(o *buildOpts) {
		o.webhooksOn = true
		o.webhookLimit = limit
	}
}

// Workflows is the built durable-workflow engine.
type Workflows struct {
	appName      string
	env          string
	db           *database.DB
	clock        fw.Clock
	ids          *fw.Ids
	outbox       *usecase.OutboxWriter
	log          *slog.Logger
	pushes       *push.Pushes
	locks        *locks.Locks
	budget       time.Duration
	maxSleepHop  time.Duration
	maxPayload   int
	pushEvery    time.Duration
	poolID       string
	poolCode     string
	repairGrace  time.Duration
	localDeliver bool

	webhooksOn     bool
	webhookBaseURL string
	webhookPrefix  string
	webhookKey     []byte
	webhookLimit   httpfw.Middleware
	webhookRoutes  *httpfw.Routes

	mu          sync.RWMutex
	application string
	target      string
	defsOrder   []string
	defs        map[string]*workflowDef

	started     *metrics.Counter
	finished    *metrics.Counter
	transitions *metrics.Counter
	stateTime   *metrics.Timer
	waitTime    *metrics.Timer
	repaired    *metrics.Counter
}

// Build builds the workflow engine after database.Migrate and partitions.Build. It verifies that
// all four partitioned tables are registered with parts, validates settings, registers metrics and
// starts the repair loop (and local delivery loop in local/test if requested).
func (d *Declared) Build(ctx context.Context, b *fw.Boot, db *database.DB, parts *partitions.Partitions, opts ...BuildOption) (*Workflows, error) {
	var o buildOpts
	for _, opt := range opts {
		opt(&o)
	}
	var problems []fw.Problem
	addProb := func(key, msg string) {
		problems = append(problems, fw.Problem{Module: ModuleID, Key: key, Message: msg})
	}
	if db == nil {
		addProb("database", "workflow.Build requires the default database instance")
	}
	if parts == nil {
		addProb("partitions", "workflow.Build requires the partition manager with workflow.Tables(...) registered")
	} else {
		managed := parts.Tables()
		for _, tbl := range []string{TableRuns, TableTransitions, TableResumes, TableAttributes} {
			if !slices.Contains(managed, tbl) {
				addProb("partitions", fmt.Sprintf("table %s must be registered with the partition manager (workflow.WithTables)", tbl))
			}
		}
	}

	poolID, _ := d.poolID.Lookup(b)
	poolCode, _ := d.poolCode.Lookup(b)
	if poolID != "" && !poolIDPat.MatchString(poolID) {
		addProb(d.poolID.Setting().Key(), "must match [0-9A-Za-z_-]{1,17}")
	}
	if poolCode != "" && !poolCodePat.MatchString(poolCode) {
		addProb(d.poolCode.Setting().Key(), "must match [0-9A-Za-z_-]{1,100}")
	}
	if poolID != "" && poolCode != "" {
		addProb(d.poolCode.Setting().Key(), "cannot be set together with workflow.dispatch-pool-id")
	}

	repairEvery := d.repairEvery.Get(b)
	if repairEvery > 0 && repairEvery < 30*time.Second {
		addProb(d.repairEvery.Setting().Key(), "must be 0s (disabled) or between 30s and 24h")
	}

	env := b.Environment()
	if o.localDelivery && env != "local" && env != "test" {
		addProb("WithLocalDelivery", fmt.Sprintf("local workflow delivery is allowed only when APP_ENV is local or test (got %q)", env))
	}

	var webhookBase string
	var webhookKey []byte
	if o.webhooksOn {
		if !literalPath.MatchString(d.webhookPrefix) {
			addProb("WebhookPrefix", fmt.Sprintf("prefix %q must be literal path segments", d.webhookPrefix))
		}
		if o.webhookLimit == nil {
			addProb("WithWebhooks", "a rate-limiting middleware is required when workflow webhooks are enabled")
		}
		webhookBase, _ = d.webhookBaseURL.Lookup(b)
		if webhookBase != "" {
			u, err := url.Parse(webhookBase)
			if err != nil || !u.IsAbs() || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil {
				addProb(d.webhookBaseURL.Setting().Key(), "must be an absolute http(s) URL with a host and no user info")
			}
		} else if env != "local" && env != "test" {
			addProb(d.webhookBaseURL.Setting().Key(), "required outside local and test when workflow webhooks are enabled")
		}
		sec, hasSec := d.webhookSignKey.Lookup(b)
		switch {
		case hasSec && sec.Reveal() != "":
			webhookKey = []byte(sec.Reveal())
		case env != "local" && env != "test":
			addProb(d.webhookSignKey.Setting().Key(), "required outside local and test when workflow webhooks are enabled")
		default:
			webhookKey = []byte("local-dev-workflow-webhook-signing-key")
		}
	}

	var gate background.Gate
	if o.locks != nil && repairEvery > 0 {
		g, err := locks.ServiceGate(o.locks, RepairLockName, repairLease)
		if err != nil {
			addProb("WithLocks", err.Error())
		} else {
			gate = g
		}
	}

	reg := b.Metrics()
	startedCounter, err := reg.Counter("fw_workflow_started_total", "Workflow runs that started executing.", "workflow")
	if err != nil {
		addProb("metrics", err.Error())
	}
	finishedCounter, err := reg.Counter("fw_workflow_finished_total", "Workflow runs that reached a terminal state.", "workflow", "state")
	if err != nil {
		addProb("metrics", err.Error())
	}
	transitionsCounter, err := reg.Counter("fw_workflow_transitions_total", "Workflow state transitions by outcome.", "workflow", "state", "outcome")
	if err != nil {
		addProb("metrics", err.Error())
	}
	stateTimer, err := reg.Timer("fw_workflow_state_duration_seconds", "Duration of workflow state executions.", "workflow", "state")
	if err != nil {
		addProb("metrics", err.Error())
	}
	waitTimer, err := reg.Timer("fw_workflow_wait_duration_seconds", "How long workflow runs spent waiting before resume or timeout.", "workflow", "state")
	if err != nil {
		addProb("metrics", err.Error())
	}
	repairedCounter, err := reg.Counter("fw_workflow_repaired_total", "Stranded workflow runs woken by the repair loop.", "workflow")
	if err != nil {
		addProb("metrics", err.Error())
	}

	if len(problems) > 0 {
		return nil, &fw.StartupError{Problems: problems}
	}

	w := &Workflows{
		appName:        b.AppName(),
		env:            env,
		db:             db,
		clock:          b.Clock(),
		ids:            b.Ids(),
		outbox:         usecase.NewOutboxWriter(b.Ids(), b.Clock()),
		log:            b.Logger(ModuleID),
		pushes:         o.pushes,
		locks:          o.locks,
		budget:         d.budget.Get(b),
		maxSleepHop:    d.maxSleepHop.Get(b),
		maxPayload:     d.maxPayload.Get(b),
		pushEvery:      d.pushInterval.Get(b),
		poolID:         poolID,
		poolCode:       poolCode,
		repairGrace:    d.repairGrace.Get(b),
		localDeliver:   o.localDelivery,
		webhooksOn:     o.webhooksOn,
		webhookBaseURL: webhookBase,
		webhookPrefix:  d.webhookPrefix,
		webhookKey:     webhookKey,
		webhookLimit:   o.webhookLimit,
		defs:           map[string]*workflowDef{},
		started:        startedCounter,
		finished:       finishedCounter,
		transitions:    transitionsCounter,
		stateTime:      stateTimer,
		waitTime:       waitTimer,
		repaired:       repairedCounter,
	}

	if o.webhooksOn {
		w.webhookRoutes = w.buildWebhookRoutes()
	}

	if o.localDelivery {
		w.serveLocally(ctx, b)
	}

	if repairEvery > 0 {
		b.Loop(RepairLoopName, background.Options{
			Interval: repairEvery, InitialDelay: min(repairEvery, repairFirstDelay), Jitter: repairEvery / 10, Gate: gate,
		}, func(ctx context.Context, _ background.Tick) error {
			_, err := w.Repair(ctx)
			return err
		})
	}

	return w, nil
}

// Register validates and registers a workflow [Spec] on w. Returns a *fw.StartupError if the
// workflow definition has any graph, naming, or limit problem, or if a workflow with the same name
// is already registered.
func Register[I, D, O any](w *Workflows, spec *Spec[I, D, O]) error {
	if w == nil || spec == nil || spec.def == nil {
		return errors.New("workflow: Register requires a built *Workflows and a non-nil *Spec")
	}
	probs := spec.def.validate()
	w.mu.Lock()
	defer w.mu.Unlock()
	if spec.def.spec != nil {
		if _, exists := w.defs[spec.def.spec.name]; exists {
			probs = append(probs, fmt.Sprintf("workflow %q is already registered", spec.def.spec.name))
		}
	}
	if len(probs) > 0 {
		out := make([]fw.Problem, 0, len(probs))
		for _, p := range probs {
			out = append(out, fw.Problem{Module: ModuleID, Key: "Register", Message: p})
		}
		return &fw.StartupError{Problems: out}
	}
	name := spec.def.spec.name
	w.defs[name] = spec.def
	w.defsOrder = append(w.defsOrder, name)
	return nil
}

// DeliverTo tells the engine the application code and target URL for its dispatch jobs. Called by
// flowcatalyst.ServeWorkflows.
func (w *Workflows) DeliverTo(application, targetURL string) error {
	if application == "" || targetURL == "" {
		return errors.New("workflow: DeliverTo requires application code and target URL")
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.application = application
	w.target = targetURL
	return nil
}

// DeliversLocally reports whether the module was built with [WithLocalDelivery].
func (w *Workflows) DeliversLocally() bool { return w.localDeliver }

func (w *Workflows) endpoint() (app, target string, ok bool) {
	w.mu.RLock()
	defer w.mu.RUnlock()
	return w.application, w.target, w.application != "" && w.target != ""
}

func (w *Workflows) applicationCode() string {
	w.mu.RLock()
	app := w.application
	w.mu.RUnlock()
	if app != "" {
		return app
	}
	return w.appName
}

func (w *Workflows) def(name string) *workflowDef {
	w.mu.RLock()
	defer w.mu.RUnlock()
	return w.defs[name]
}

// Definitions returns summaries (including deterministic Mermaid stateDiagram-v2) for all
// registered workflows in registration order. Used by admin views and flowcatalyst.ServeWorkflows.
func (w *Workflows) Definitions() []DefinitionSummary {
	w.mu.RLock()
	defer w.mu.RUnlock()
	out := make([]DefinitionSummary, 0, len(w.defsOrder))
	for _, name := range w.defsOrder {
		d := w.defs[name]
		if d == nil || d.spec == nil {
			continue
		}
		states := make([]string, 0, len(d.stateOrder))
		for _, sn := range d.stateOrder {
			states = append(states, string(sn))
		}
		out = append(out, DefinitionSummary{
			Name:              d.spec.name,
			Description:       d.spec.description,
			Version:           int32(d.spec.version), //nolint:gosec // version is small positive int
			InitialState:      string(d.spec.initial),
			States:            states,
			Stages:            slices.Clone(d.spec.stages),
			PurgeWhenFinished: d.spec.purgeWhenFinished,
			AllowManualSignal: d.spec.allowManualSignal,
			Mermaid:           d.mermaid(),
		})
	}
	return out
}

// Mermaid returns the deterministic Mermaid stateDiagram-v2 for a registered workflow, or "" if unknown.
func (w *Workflows) Mermaid(workflowName string) string {
	d := w.def(workflowName)
	if d == nil {
		return ""
	}
	return d.mermaid()
}

// WebhookRoutes returns the signed POST webhook routes when built with [WithWebhooks], or nil.
func (w *Workflows) WebhookRoutes() *httpfw.Routes { return w.webhookRoutes }

// DB returns the underlying database instance (used by workflowtest and lifecycle hooks).
func (w *Workflows) DB() *database.DB { return w.db }

// Clock returns the application's injected clock.
func (w *Workflows) Clock() fw.Clock { return w.clock }
