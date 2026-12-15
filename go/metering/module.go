package metering

import (
	"context"
	"log/slog"
	"slices"
	"sync"
	"time"

	"seroni.logres.io/go/background"
	"seroni.logres.io/go/config"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/metrics"
)

// ModuleID is the module's id and its configuration component.
const ModuleID = "metering"

// Driver is the value of metering.driver.
type Driver string

// The drivers (contract section 8).
const (
	// DriverPlatform is the default: USAGE rows are delivered by the platform's outbox processor
	// and a check asks the platform. It needs the FlowCatalyst module ([WithPlatform]).
	DriverPlatform Driver = "platform"
	// DriverLog is for local development and tests only (APP_ENV local or test): a USAGE row is
	// written as usual and, in place of delivery, the module logs one INFO line for it and marks it
	// handled; every check is allowed.
	DriverLog Driver = "log"
)

// Declared is the module's declaration, from [Declare]: its settings and the application's meters.
type Declared struct {
	meters   []Meter
	driver   config.Handle[Driver]
	cacheTTL config.Handle[time.Duration]
	timeout  config.Handle[time.Duration]
	refusals config.Handle[time.Duration]
}

// Declare declares the module (contract section 8) with every meter of the application, and its
// settings: metering.driver (platform or log, default platform), metering.check.cache-ttl (0 to 5m,
// default 10s), metering.check.timeout (50ms to 5s, default 500ms) and metering.refusals.interval
// (0s, which turns the loop off, or 10s to 1h; default 1m). A meter that is not given here cannot
// be recorded on or checked. The meters are checked by [Build].
func Declare(app *fw.App, meters ...Meter) *Declared {
	m := app.Module(ModuleID)
	m.ClaimComponent("metering")
	return &Declared{
		meters: slices.Clone(meters),
		driver: config.Declare(m, config.Enum("metering.driver",
			"Where usage goes: platform (the platform's outbox processor delivers USAGE rows and a quota check asks the platform) or log (local and test only: each row is logged in place of delivery and every check is allowed).",
			DriverPlatform, DriverLog).WithDefault(DriverPlatform)),
		cacheTTL: config.Declare(m, config.Duration("metering.check.cache-ttl",
			"How long a quota check's answer is kept in the process per client and meter (0 to 5m; 0 keeps none). An exceeded answer is kept at most until its window ends.").
			WithDefault(10*time.Second).Checked(config.Between(time.Duration(0), 5*time.Minute))),
		timeout: config.Declare(m, config.Duration("metering.check.timeout",
			"Longest wait for the platform's answer to a quota check (50ms to 5s); a check that takes longer is unavailable.").
			WithDefault(500*time.Millisecond).Checked(config.Between(50*time.Millisecond, 5*time.Second))),
		refusals: config.Declare(m, config.Duration("metering.refusals.interval",
			"How often the platform driver looks in the outbox for USAGE rows the platform refused, to count and log each once (10s to 1h); 0s turns the loop off.").
			WithDefault(time.Minute).Checked(func(d time.Duration) string {
			if d != 0 && (d < 10*time.Second || d > time.Hour) {
				return "must be 0s (off) or from 10s to 1h"
			}
			return ""
		})),
	}
}

// Definitions returns the declared meters as the sync sends them, in the order given. The
// FlowCatalyst module reads it (flowcatalyst.Metering).
func (d *Declared) Definitions() []Definition {
	out := make([]Definition, 0, len(d.meters))
	for _, m := range d.meters {
		if m.spec != nil {
			out = append(out, m.spec.definition())
		}
	}
	return out
}

// Question is a quota check as the platform is asked it (POST /api/usage/check).
type Question struct {
	Meter      string
	Quantity   int64
	ClientCode string
}

// Window is a quota's window, in UTC.
type Window string

// The windows of a quota (contract section 5).
const (
	WindowHour  Window = "HOUR"
	WindowDay   Window = "DAY"
	WindowMonth Window = "MONTH"
)

// Reply is the platform's answer to a [Question].
type Reply struct {
	// Exceeded is true when the quantity would take the client over a quota: Quota, Used, Window
	// and WindowEndsAt then describe the exceeded window that ends last.
	Exceeded bool
	// Limited is true, for an allowed answer, when a quota is set: Remaining (after this quantity),
	// Window and WindowEndsAt then describe the tightest window.
	Limited      bool
	Remaining    int64
	Quota, Used  int64
	Window       Window
	WindowEndsAt time.Time
}

// Platform is the platform as the module uses it: the application's code there, whether it can be
// asked, and the check. flowcatalyst.Metering makes the one an application uses; meteringtest
// has a stand-in.
type Platform interface {
	// Application is the application's code on the platform, the first segment of every meter.
	Application() string
	// Enabled reports whether the platform can be asked (false when the FlowCatalyst module is
	// disabled).
	Enabled() bool
	// Check asks the platform. An error is an answer the platform did not give: the check is
	// unavailable. A refusal of the request itself (a meter the platform does not hold, a client
	// it does not serve) is a [*RefusedError].
	Check(ctx context.Context, q Question) (Reply, error)
}

// RefusedError is the platform refusing a check (HTTP 4xx): a meter that was not synced
// (METER_NOT_FOUND), another application's meter, a client the application does not serve. It is a
// bug in the application, not an outcome: the check is unavailable and the module logs it at ERROR.
type RefusedError struct {
	Status int
	Code   string
}

func (e *RefusedError) Error() string {
	return "the platform refused the usage check: " + e.Code
}

// BuildOption gives [Build] what it works with.
type BuildOption func(*buildConfig)

type buildConfig struct {
	platform Platform
	db       *database.DB
	locks    *locks.Locks
}

// WithPlatform gives the module the platform (flowcatalyst.Metering(platform, declared)): the
// platform driver needs it, enabled.
func WithPlatform(p Platform) BuildOption { return func(c *buildConfig) { c.platform = p } }

// WithDatabase gives the module the database whose outbox it reads (the default instance, where
// the use cases write their USAGE rows). The log driver reads the rows it logs; the platform driver
// reads the rows the platform refused (metering.refusals.interval). Both need it, unless that
// interval is 0s with the platform driver.
func WithDatabase(db *database.DB) BuildOption { return func(c *buildConfig) { c.db = db } }

// WithLocks puts the refusals loop behind the service lock [RefusalsLockName] on the default lock
// instance, so that one replica runs each pass. Without it every replica looks; that is safe (a row
// is marked and returned by one statement, so it is counted by one pass) and only repeats a cheap
// look.
func WithLocks(l *locks.Locks) BuildOption { return func(c *buildConfig) { c.locks = l } }

// Meters is the built module: [Meters.Record] and [Meters.Check]. Safe for concurrent use.
type Meters struct {
	driver   Driver
	meters   map[string]*meterSpec
	platform Platform
	ids      *fw.Ids
	clock    fw.Clock
	log      *slog.Logger
	ttl      time.Duration
	timeout  time.Duration

	recorded *metrics.Counter
	checks   *metrics.Counter
	refused  *metrics.Counter

	mu    sync.Mutex
	cache map[cacheKey]cached
}

// Build builds the module. Every problem is returned at once as a *fw.StartupError (contract
// section 8): a malformed meter, a meter code of another application, two meters with one code,
// the log driver outside local and test (or without [WithDatabase]), the platform driver without
// the FlowCatalyst module ([WithPlatform], enabled) or, with a refusals interval, without
// [WithDatabase], and [WithLocks] without a default lock instance.
func Build(ctx context.Context, b *fw.Boot, d *Declared, opts ...BuildOption) (*Meters, error) {
	var cfg buildConfig
	for _, o := range opts {
		if o != nil {
			o(&cfg)
		}
	}
	var problems []fw.Problem
	add := func(key, msg string) {
		problems = append(problems, fw.Problem{Module: ModuleID, Key: key, Message: msg})
	}
	if d == nil {
		add("metering", "metering.Build called with a nil *Declared; call metering.Declare(app, meters...) before Start")
		return nil, &fw.StartupError{Problems: problems}
	}
	m := &Meters{
		driver: d.driver.Get(b), meters: map[string]*meterSpec{}, platform: cfg.platform, ids: b.Ids(), clock: b.Clock(),
		log: b.Logger(ModuleID), ttl: d.cacheTTL.Get(b), timeout: d.timeout.Get(b), cache: map[cacheKey]cached{},
	}
	driverKey := d.driver.Setting().Key()
	refusalsEvery := d.refusals.Get(b)
	app := b.AppName()
	switch m.driver {
	case DriverLog:
		if env := b.Environment(); env != "local" && env != "test" {
			add(driverKey, "the log driver is allowed only when APP_ENV is local or test (it is '"+env+"'); elsewhere usage goes to the platform")
		}
		if cfg.db == nil {
			add(driverKey, "the log driver reads the USAGE rows of the outbox: build the module with metering.WithDatabase(db)")
		}
	case DriverPlatform:
		if cfg.platform == nil || !cfg.platform.Enabled() {
			add(driverKey, "the platform driver needs the FlowCatalyst module, enabled: build with metering.WithPlatform(flowcatalyst.Metering(platform, declared)), "+
				"or set metering.driver to log (APP_ENV local or test only)")
		} else {
			app = cfg.platform.Application()
		}
		if refusalsEvery > 0 && cfg.db == nil {
			add(d.refusals.Setting().Key(), "the platform driver reads the USAGE rows the platform refused from the outbox: build the module with metering.WithDatabase(db), "+
				"or set metering.refusals.interval to 0s (a refusal is then seen only on the platform)")
		}
	}
	for _, meter := range d.meters {
		if meter.spec == nil {
			add("metering", "the zero Meter: declare a meter with metering.NewMeter")
			continue
		}
		for _, msg := range meter.spec.problems(app) {
			add("meter "+meter.spec.code, msg)
		}
		if _, dup := m.meters[meter.spec.code]; dup {
			add("meter "+meter.spec.code, "two meters have the code '"+meter.spec.code+"'")
			continue
		}
		m.meters[meter.spec.code] = meter.spec
	}
	var err error
	if m.recorded, err = b.Metrics().Counter("fw_usage_recorded_total",
		"USAGE rows written to the outbox, by meter, counted once the use case has committed.", "meter"); err != nil {
		add("metering", err.Error())
	}
	if m.checks, err = b.Metrics().Counter("fw_usage_checks_total",
		"Quota checks by meter and outcome: allowed, exceeded, unavailable, allowed_cached, exceeded_cached.", "meter", "outcome"); err != nil {
		add("metering", err.Error())
	}
	if m.refused, err = b.Metrics().Counter("fw_usage_refused_total",
		"USAGE rows the platform refused (a bug in the application: the row is kept and not retried), by meter and the platform's code; each row once.", "meter", "code"); err != nil {
		add("metering", err.Error())
	}
	serveRefusals := m.driver == DriverPlatform && refusalsEvery > 0
	var gate background.Gate
	if cfg.locks != nil && serveRefusals {
		g, err := locks.ServiceGate(cfg.locks, RefusalsLockName, refusalsLease)
		if err != nil {
			add("metering", "metering.WithLocks: "+err.Error())
		} else {
			gate = g
		}
	}
	if len(problems) > 0 {
		return nil, &fw.StartupError{Problems: problems}
	}
	if m.driver == DriverLog {
		m.serveLog(ctx, b, cfg.db)
	}
	if serveRefusals {
		m.serveRefusals(b, cfg.db, refusalsEvery, gate)
	}
	return m, nil
}

// Driver returns the module's driver.
func (m *Meters) Driver() Driver { return m.driver }
