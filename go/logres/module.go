package logres

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"seroni.logres.io/go/auth"
	"seroni.logres.io/go/background"
	"seroni.logres.io/go/config"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/errlog"
	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/mcp"
	"seroni.logres.io/go/metering"
	"seroni.logres.io/go/push"
)

// FlagDefinitions provides declared feature-flag definitions for definition sync.
// Both [*flags.Declared] and [*flags.Flags] implement it.
type FlagDefinitions interface {
	Definitions() []flags.Definition
}

// BuildOption gives [Build] the capabilities the module uses when the application has them.
type BuildOption func(*buildConfig)

type buildConfig struct {
	dbs    *database.Databases
	locks  *locks.Locks
	pushes *push.Pushes
	flags  FlagDefinitions
	mail   MailTypes
	mcp    *mcp.Declared
	// mapping is the application's permission mapping (see WithPermissionMapping).
	mapping auth.PermissionMapper
}

// WithFlags gives the module the application's declared feature flags (pass either [*flags.Declared]
// or [*flags.Flags]) so sync (and sync on boot) sends them to POST /api/applications/{app}/flags/sync
// as category [CategoryFlags].
func WithFlags(f FlagDefinitions) BuildOption { return func(c *buildConfig) { c.flags = f } }

// WithPushes gives the module the push module: sync (and sync on boot) also sends the push gateway
// its topic rules and the public ticket keys, as POST /api/applications/{app}/push/sync (the
// platform's push-gateway specification section 8; push contract amendment 17.17), a category PUSH
// after the definitions. A service's push.driver is always platform (push contract section 18); a
// module built with a push host, whose driver is postgres or redis, sends nothing. The streams a
// revoked field login holds are ended by the gateway itself.
func WithPushes(p *push.Pushes) BuildOption { return func(c *buildConfig) { c.pushes = p } }

// WithDatabases lets the module watch the outbox (the outbox health check, on the default instance,
// when it has an outbox_messages table) and purge old Once records (when it has fw_dispatch_once).
// Build after the migrations ran, so both tables exist.
func WithDatabases(dbs *database.Databases) BuildOption { return func(c *buildConfig) { c.dbs = dbs } }

// WithLocks gives the module the lock stores: the scheduled-job overlap lock and the single-replica
// purge use the default store. Handlers that are not JobOptions.AlwaysConcurrent need one.
func WithLocks(l *locks.Locks) BuildOption { return func(c *buildConfig) { c.locks = l } }

// Platform is the built module: the platform client, the validated definitions, the receivers and
// the sync. It is made by [Build].
type Platform struct {
	client  *PlatformClient
	catalog *Catalog
	recv    *Receivers
	s       settings
	b       *fw.Boot
	ctx     context.Context
	log     *slog.Logger
	cfg     buildConfig
	pushes  *push.Pushes
	flags   FlagDefinitions
	// meters are the declared meters the sync sends (set by Metering)
	meters *metering.Declared
	guard  operatorsOnlyGuard

	targetBase string
	ready      atomic.Bool
	inFlight   sync.WaitGroup
	runner     *jobRunner
	routes     *httpfw.Routes
	mounted    bool
	bg         sync.WaitGroup
}

// Client returns the platform client; on a disabled module every method but Enabled fails with
// [ErrDisabled].
func (p *Platform) Client() *PlatformClient { return p.client }

// Catalog returns the validated definitions (empty when the module is disabled).
func (p *Platform) Catalog() *Catalog { return p.catalog }

// Receivers returns the registry to register handlers in, before [Platform.Routes].
func (p *Platform) Receivers() *Receivers { return p.recv }

// JobTypes lists the application's declared job types (write-path contract section 7b), sorted by
// code: those its definitions declare ([Definitions.JobTypes]; none while the module is disabled,
// as for the other definitions) and those its receivers take ([OnJob], [OnJobNamed]), one entry per
// code with the declaring module and the receiving endpoints. It is complete once the receivers are
// sealed ([Platform.Routes]). Nothing is found by scanning: a job type is listed only when it was
// given to the module.
func (p *Platform) JobTypes() []JobTypeEntry { return p.recv.jobTypeList() }

// DispatchTarget returns the absolute URL of a dispatch endpoint of this service, as the platform
// must be given it: {logres.subscription-target-base-url}{logres.receivers.path}/dispatch/{endpoint}
// for a named endpoint (the base without its trailing slashes), and .../dispatch, the default
// endpoint, when endpoint is "". It is the target of a dispatch job or a durable timer the
// application sends to an endpoint of its own: call it in the build function and hand the result
// to the use case as a value, for usecase.JobType.Job (or usecase.NewDispatchJob).
//
// A name that breaks the rule of [OnDispatchNamed] is an error, and so is a service without
// logres.subscription-target-base-url: a job's target must be an absolute URL. The base is
// used as it is configured; usecase.NewDispatchJob checks that the result is an http or https URL.
// It works whether or not the module is enabled, and it does not look at the handlers: nothing ties
// a job's target to a registered endpoint (owner ruling 2026-12-03), so a name no handler is
// registered on gives a URL the platform is answered 404 at.
func (p *Platform) DispatchTarget(endpoint string) (string, error) {
	if endpoint != "" && !endpointRe.MatchString(endpoint) {
		return "", fmt.Errorf("dispatch endpoint '%s' is malformed: use [a-z0-9][a-z0-9._-]{0,63}", clean(endpoint, 200))
	}
	if p.targetBase == "" {
		return "", fmt.Errorf("%s is not set: a dispatch job's target must be an absolute URL, so set it to the address the platform reaches this service at",
			p.s.targetBaseURL.Setting().Key())
	}
	path := p.s.rPath.Get(p.b) + "/dispatch"
	if endpoint != "" {
		path += "/" + endpoint
	}
	return p.resolveTarget(path), nil
}

// PushBaseURL returns the base URL of the platform's push gateway, {logres.base-url}/api: the
// address a push reader subscribes and listens at (POST {base}/push/subscriptions, GET
// {base}/push/stream). A server-rendered page listens there from the browser, so the application
// hands it to the UI module in the build function (fwui.WithPushGateway), which must not depend on
// this module.
//
// It is the address this service calls the platform at. A deployment whose service reaches the
// platform over an internal address must give the UI module the public one from its own
// configuration instead: a browser has to reach it. A disabled module answers [ErrDisabled]; the
// UI module is then built without a gateway and its pages use the polling bridge.
func (p *Platform) PushBaseURL() (string, error) {
	base, err := p.client.BaseURL()
	if err != nil {
		return "", err
	}
	return base + "/api", nil
}

// Build makes the module (flowcatalyst contract sections 1 to 4): the platform client, the
// validated definitions, the receivers' registry, the `sync` command, the `flowcatalyst` and
// `outbox` health checks (informational) and the purge of old Once records, and registers the
// start-up and shutdown work. Every missing or malformed setting and every invalid definition is
// reported at once as a *fw.StartupError. With logres.enabled false nothing but the sync
// command (which exits 2) is made.
func Build(ctx context.Context, b *fw.Boot, d *Declared, opts ...BuildOption) (*Platform, error) {
	var cfg buildConfig
	for _, o := range opts {
		o(&cfg)
	}
	p := &Platform{s: d.s, b: b, ctx: context.WithoutCancel(ctx), log: b.Logger(ModuleID), cfg: cfg, pushes: cfg.pushes, flags: cfg.flags, recv: newReceivers(), catalog: &Catalog{}}
	p.guard = operatorsOnlyGuard{adm: d.adm, mapping: cfg.mapping}
	guarded := append(slices.Clone(d.adminProblems), p.guard.problems(rolesOf(d.reg.all()))...)
	if d.adminWithoutRole {
		if warning := p.guard.consoleViewWarning(rolesOf(d.reg.all())); warning != "" {
			p.log.WarnContext(ctx, warning)
		}
	}
	b.Command("sync", p.syncCommand)
	// read whether or not the module is enabled: DispatchTarget composes a job's target from it
	target, hasTarget := d.s.targetBaseURL.Lookup(b)
	if hasTarget {
		p.targetBase = target.String()
	}
	if !d.s.enabled.Get(b) {
		if len(guarded) > 0 {
			return nil, &fw.StartupError{Problems: guarded}
		}
		p.client = disabledClient()
		p.log.InfoContext(ctx, "flowcatalyst is disabled (logres.enabled=false)")
		if cfg.pushes != nil && cfg.pushes.UsesPlatform() {
			p.log.WarnContext(ctx, "logres: push.driver is platform but the module is disabled; the push rules and ticket keys are not synced to the gateway")
		}
		b.OnStarted("flowcatalyst:open", p.open)
		return p, nil
	}
	problems := p.validateSettings(b)
	var app fw.ApplicationCode
	if a, ok := d.s.application.Lookup(b); ok {
		var err error
		if app, err = fw.ParseApplicationCode(a); err != nil {
			problems = append(problems, fw.Problem{Module: ModuleID, Key: d.s.application.Setting().Key(), Message: "must match [a-z][a-z0-9-]*"})
		}
	}
	if len(problems) == 0 {
		cat, ps := buildCatalog(d.reg.all(), app, hasTarget)
		problems = append(problems, ps...)
		problems = append(problems, mailTypeProblems(cfg.mail, app.String())...)
		p.catalog = cat
		if cat != nil {
			p.recv.declareJobTypes(cat.jobTypes)
		}
	}
	problems = append(problems, guarded...)
	if len(problems) > 0 {
		return nil, &fw.StartupError{Problems: problems}
	}
	baseURL, _ := d.s.baseURL.Lookup(b)
	secret, _ := d.s.clientSecret.Lookup(b)
	clientID, _ := d.s.clientID.Lookup(b)
	p.client = newPlatformClient(baseURL, app, clientID, secret, d.s.timeout.Get(b))

	// informational: the platform is not on the request path; with receiver handlers open the check
	// also needs the service principal (a token that does not name one runs no handler)
	b.Health(PlatformCheckName, fw.Informational, func(ctx context.Context) error {
		if err := p.client.VerifyCredentials(ctx); err != nil {
			return err
		}
		if p.ready.Load() && (p.recv.hasDispatch() || p.recv.hasJobs()) {
			if _, err := p.client.ServicePrincipal(ctx); err != nil {
				return err
			}
		}
		return nil
	})
	p.addOutboxCheck(ctx, b)
	p.addPurge(ctx, b)
	b.OnStarted("flowcatalyst:open", p.open)
	b.OnShutdown("flowcatalyst", p.shutdown)
	return p, nil
}

// validateSettings reports the settings that are required while enabled.
func (p *Platform) validateSettings(b *fw.Boot) []fw.Problem {
	s := p.s
	var ps []fw.Problem
	missing := func(key string) {
		ps = append(ps, fw.Problem{Module: ModuleID, Key: key, Message: "required while logres.enabled is true"})
	}
	base, hasBase := s.baseURL.Lookup(b)
	switch {
	case !hasBase:
		missing(s.baseURL.Setting().Key())
	case (base.Scheme != "http" && base.Scheme != "https") || base.Hostname() == "":
		ps = append(ps, fw.Problem{Module: ModuleID, Key: s.baseURL.Setting().Key(), Message: "must be an absolute http or https URL"})
	}
	if _, ok := s.application.Lookup(b); !ok {
		missing(s.application.Setting().Key())
	}
	if _, ok := s.clientID.Lookup(b); !ok {
		missing(s.clientID.Setting().Key())
	}
	if _, ok := s.clientSecret.Lookup(b); !ok {
		missing(s.clientSecret.Setting().Key())
	}
	return ps
}

func (p *Platform) addOutboxCheck(ctx context.Context, b *fw.Boot) {
	db := p.defaultDB()
	if db == nil {
		p.log.DebugContext(ctx, "logres: no database instance, so no 'outbox' health check")
		return
	}
	present, err := db.TableExists(ctx, outboxTable)
	if err != nil {
		// unknown: add the check, which reports the database error rather than hiding it
		p.log.WarnContext(ctx, "logres: could not look for the outbox table; its health check is added and reports the database's error",
			append([]any{slog.String("table", outboxTable), slog.String("instance", db.Name())}, errlog.Args(err)...)...)
		present = true
	}
	if !present {
		p.log.InfoContext(ctx, "logres: the database has no outbox table, so no 'outbox' health check",
			slog.String("table", outboxTable), slog.String("instance", db.Name()))
		return
	}
	b.Health(OutboxCheckName, fw.Informational, outboxCheck(db, p.s.staleAfter.Get(b), b.Clock()))
}

func (p *Platform) defaultDB() *database.DB {
	if p.cfg.dbs == nil {
		return nil
	}
	db, ok := p.cfg.dbs.Default()
	if !ok {
		return nil
	}
	return db
}

func (p *Platform) defaultLock() *locks.Lock {
	if p.cfg.locks == nil {
		return nil
	}
	l, ok := p.cfg.locks.Default()
	if !ok {
		return nil
	}
	return l
}

// addPurge registers the loop that deletes old Once records, when the database has the table.
func (p *Platform) addPurge(ctx context.Context, b *fw.Boot) {
	db := p.defaultDB()
	if db == nil {
		return
	}
	present, err := db.TableExists(ctx, purgeTable)
	if err != nil {
		p.log.WarnContext(ctx, "logres: could not look for the table of the once records; no purge task",
			append([]any{slog.String("table", purgeTable), slog.String("instance", db.Name())}, errlog.Args(err)...)...)
		return
	}
	if !present {
		p.log.InfoContext(ctx, "logres: the database has no table of once records, so no purge task",
			slog.String("table", purgeTable), slog.String("instance", db.Name()))
		return
	}
	retention := p.s.rOnceRetention.Get(b)
	purge := &oncePurge{db: db, retention: retention, now: b.Clock().Now}
	opts := background.Options{Interval: p.s.rOncePurge.Get(b)}
	if lock := p.defaultLock(); lock != nil {
		key, err := purgeGateKey()
		if err != nil {
			p.log.WarnContext(ctx, "logres: the purge of old once records cannot take its lock; no purge task", errlog.Args(err)...)
			return
		}
		// several replicas: the run takes the service lock without waiting and is skipped if it is held
		gate, err := locks.NewGate(lock, key, 5*time.Minute)
		if err != nil {
			p.log.WarnContext(ctx, "logres: the purge of old once records cannot take its lock; no purge task", errlog.Args(err)...)
			return
		}
		opts.Gate = gate
	}
	b.Loop("flowcatalyst-once-purge", opts, func(ctx context.Context, _ background.Tick) error {
		n, err := purge.runOnce(ctx)
		if n > 0 {
			p.log.InfoContext(ctx, "logres: purged old once records", slog.Int64("rows", n), slog.String("table", purgeTable), slog.Duration("older_than", retention))
		}
		if err != nil {
			p.log.WarnContext(ctx, "logres: purging old once records failed; will retry", append([]any{slog.String("table", purgeTable)}, errlog.Args(err)...)...)
		}
		return nil // never stops the task: the next run tries again
	})
}

// Routes returns the receivers' routes, to hand to httpfw.NewServer, and seals the registry: a
// handler registered later is [ErrSealed]. Only a receiver that has handlers is routed (every
// method of the other answers 404 as an unknown path, before any signature work), and with
// logres.receivers.enabled false nothing is: start-up then warns which handlers can never be
// called. The routes are POST {logres.receivers.path}/dispatch and
// {path}/scheduled-jobs; deliveries are answered 503 until start-up has checked the registrations.
func (p *Platform) Routes() (*httpfw.Routes, error) {
	if p.routes != nil {
		return p.routes, nil
	}
	p.recv.seal()
	rt := httpfw.NewRoutes(ModuleID)
	p.routes = rt
	if !p.client.Enabled() {
		return rt, nil
	}
	if !p.s.rEnabled.Get(p.b) {
		p.log.InfoContext(p.ctx, "logres: the receivers are switched off, so their routes are not mounted", slog.String("setting", p.s.rEnabled.Setting().Key()))
		return rt, nil
	}
	prefix := p.s.rPath.Get(p.b)
	require := p.s.rRequireSig.Get(p.b)
	if !require {
		p.log.WarnContext(p.ctx, "logres: unsigned deliveries are accepted: the setting that requires a signature is false. Anyone who can reach these routes can run your handlers.",
			slog.String("setting", p.s.rRequireSig.Setting().Key()), slog.String("path", prefix))
	}
	deps := func(route string, secret, shared, bearer, sharedBearer config.Handle[config.Secret]) receiverDeps {
		g := gate{require: require, clock: p.b.Clock()}
		g.signing, g.hasSigning = p.effective(secret, shared)
		g.bearer, g.hasBearer = p.effective(bearer, sharedBearer)
		return receiverDeps{
			recv: p.recv, gate: g, app: p.client.app, principal: p.client.ServicePrincipal, ready: &p.ready, log: p.log, route: route,
			place: p.b.PlaceContext,
		}
	}
	if p.recv.hasDefaultDispatch() {
		route := prefix + "/dispatch"
		dr := &dispatchReceiver{
			receiverDeps: deps(route, p.s.rDispatchSecret, p.s.rSigningSecret, p.s.rDispatchBearer, p.s.rBearerToken),
			timeout:      p.s.rDispatchTO.Get(p.b), inFlight: &p.inFlight,
		}
		rt.Handle("POST "+route, dr.handle)
		p.mounted = true
	}
	for _, ep := range p.recv.namedEndpoints() {
		route := prefix + "/dispatch/" + ep
		dr := &dispatchReceiver{
			receiverDeps: deps(route, p.s.rDispatchSecret, p.s.rSigningSecret, p.s.rDispatchBearer, p.s.rBearerToken),
			endpoint:     ep,
			timeout:      p.s.rDispatchTO.Get(p.b), inFlight: &p.inFlight,
		}
		rt.Handle("POST "+route, dr.handle)
		p.mounted = true
	}
	if p.recv.hasJobs() {
		route := prefix + "/scheduled-jobs"
		p.runner = newJobRunner(p.ctx, p.client, p.client.app, p.cfg.locks, p.s.rJobTO.Get(p.b), p.s.rLockLease.Get(p.b), p.s.rRetryDelay.Get(p.b), p.log)
		p.runner.tracer, p.runner.place = p.b.Tracer(), p.b.PlaceContext
		jr := &jobReceiver{receiverDeps: deps(route, p.s.rJobsSecret, p.s.rSigningSecret, p.s.rJobsBearer, p.s.rBearerToken), runner: p.runner, platform: p.client}
		rt.Handle("POST "+route, jr.handle)
		p.mounted = true
	}
	return rt, nil
}

// effective is the receiver's own secret, else the shared one; a blank value counts as unset.
func (p *Platform) effective(own, shared config.Handle[config.Secret]) (config.Secret, bool) {
	if s, ok := own.Lookup(p.b); ok && strings.TrimSpace(s.Reveal()) != "" {
		return s, true
	}
	if s, ok := shared.Lookup(p.b); ok && strings.TrimSpace(s.Reveal()) != "" {
		return s, true
	}
	return config.Secret{}, false
}

// open runs when start-up reaches the started actions: it seals the registry, checks the
// registrations (a missing secret, a missing lock store, routes never mounted), opens the
// receivers, and starts the first-token check and, if asked, the sync on boot (never fatal).
func (p *Platform) open(ctx context.Context) error {
	p.recv.seal()
	have := p.recv.hasDispatch() || p.recv.hasJobs()
	if !p.client.Enabled() {
		if have {
			p.log.WarnContext(ctx, "logres: receivers are registered but the module is disabled; nothing is mounted")
		}
		return nil
	}
	if !p.s.rEnabled.Get(p.b) {
		if have {
			p.log.WarnContext(ctx, "logres: handlers are registered but the receivers are switched off; nothing is mounted, so the platform cannot deliver to them",
				slog.String("setting", p.s.rEnabled.Setting().Key()), slog.Any("dispatch", p.recv.dispatchPatterns()), slog.Any("scheduled_jobs", p.recv.jobCodes()))
		}
	} else if err := p.checkRegistrations(have); err != nil {
		return err
	}
	if p.s.rEnabled.Get(p.b) {
		if p.recv.hasDispatch() {
			p.log.InfoContext(ctx, "logres: dispatch handlers", slog.Any("event_types", p.recv.dispatchPatterns()))
		}
		if p.recv.hasJobs() {
			p.log.InfoContext(ctx, "logres: scheduled-job handlers", slog.Any("job_codes", p.recv.jobCodes()))
		}
		p.ready.Store(true)
	}
	p.startBackground(have)
	if p.s.syncOnBoot.Get(p.b) {
		// the platform is not on the request path: a failed sync is logged, never fatal
		if _, err := p.Sync(ctx, SyncApply); err != nil {
			p.log.ErrorContext(ctx, "logres: sync on boot failed; the application continues", errlog.Args(err)...)
		}
	}
	return nil
}

func (p *Platform) checkRegistrations(have bool) error {
	var ps []fw.Problem
	problem := func(key, msg string) { ps = append(ps, fw.Problem{Module: ModuleID, Key: key, Message: msg}) }
	if have && !p.mounted {
		problem("", "receivers are registered but their routes were never mounted: pass Platform.Routes() to the HTTP server")
	}
	if p.s.rRequireSig.Get(p.b) {
		if p.recv.hasDispatch() {
			if _, ok := p.effective(p.s.rDispatchSecret, p.s.rSigningSecret); !ok {
				problem(p.s.rDispatchSecret.Setting().Key(), p.missingSecret("dispatch"))
			}
		}
		if p.recv.hasJobs() {
			if _, ok := p.effective(p.s.rJobsSecret, p.s.rSigningSecret); !ok {
				problem(p.s.rJobsSecret.Setting().Key(), p.missingSecret("scheduled-job"))
			}
		}
	}
	if excl := p.recv.exclusiveJobCodes(); len(excl) > 0 && p.defaultLock() == nil {
		problem("", fmt.Sprintf("scheduled-job handlers %v need the overlap lock, but no lock store is given: build the locks with a default store "+
			"(dblock.Store or redislock.Store across replicas), pass them with logres.WithLocks, or register the handlers with JobOptions{AlwaysConcurrent: true}", excl))
	}
	if len(ps) > 0 {
		return &fw.StartupError{Problems: ps}
	}
	return nil
}

func (p *Platform) missingSecret(receiver string) string {
	return "required while " + receiver + " handlers are registered and " + p.s.rRequireSig.Setting().Key() +
		" is true (or set the shared " + p.s.rSigningSecret.Setting().Key() + ")"
}

// startBackground learns early, and in the log, whether the credentials work, and (with handlers)
// the service principal. It never blocks or fails start-up.
func (p *Platform) startBackground(handlers bool) {
	ctx := p.ctx
	p.bg.Go(func() {
		if err := p.client.VerifyCredentials(ctx); err != nil {
			p.log.WarnContext(ctx, "logres: platform not usable at start-up; the application continues and the health check reports it",
				append([]any{slog.String("check", PlatformCheckName)}, errlog.Args(err)...)...)
			return
		}
		p.log.InfoContext(ctx, "logres: platform reachable, credentials accepted")
		if handlers {
			if id, err := p.client.ServicePrincipal(ctx); err != nil {
				p.log.WarnContext(ctx, "logres: cannot run receiver handlers yet; deliveries are answered 503 until the platform token names the application's service principal",
					errlog.Args(err)...)
			} else {
				p.log.InfoContext(ctx, "logres: receiver handlers run as the service principal", slog.String("principal", id.String()))
			}
		}
	})
}

func (p *Platform) shutdown(context.Context) error {
	drain := p.b.ShutdownDrain()
	if p.runner != nil {
		// running jobs are cancelled and reported as failed; the platform client is still open
		p.runner.stop(drain)
	}
	done := make(chan struct{})
	go func() { p.inFlight.Wait(); p.bg.Wait(); close(done) }()
	t := time.NewTimer(drain)
	defer t.Stop()
	select {
	case <-done:
	case <-t.C:
		p.log.WarnContext(p.ctx, "logres: dispatch handlers still running after the drain; abandoned")
	}
	return nil
}
