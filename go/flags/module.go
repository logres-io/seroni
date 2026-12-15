package flags

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"seroni.logres.io/go/fw"
)

// BootErrorPolicy controls start-up behaviour when the initial snapshot load fails (owner ruling
// 2026-12-01: default UseDefaultsAndRetry).
type BootErrorPolicy int

const (
	// UseDefaultsAndRetry logs a WARN, serves code-declared defaults, marks the informational
	// health check degraded, and keeps retrying in the background.
	UseDefaultsAndRetry BootErrorPolicy = iota
	// FailBoot aborts start-up if the initial snapshot load fails.
	FailBoot
)

// DriverFactory constructs the SnapshotSource (and optional Manager) for a flags module at boot.
type DriverFactory func(ctx context.Context, b *fw.Boot, defs []Definition) (DriverResult, error)

// DriverResult bundles the source, optional manager, and driver name returned by a DriverFactory.
type DriverResult struct {
	Source  SnapshotSource
	Manager Manager
	Name    string
}

// Memory returns a DriverFactory backed by an in-process Fake store (tests & single-process dev).
func Memory(fake *Fake) DriverFactory {
	return func(ctx context.Context, b *fw.Boot, defs []Definition) (DriverResult, error) {
		f := fake
		if f == nil {
			f = NewFake(b.Clock())
		}
		if err := f.SyncDefinitions(ctx, defs); err != nil {
			return DriverResult{}, err
		}
		return DriverResult{Source: f, Manager: f, Name: "memory"}, nil
	}
}

// Declared is the flags module's declaration from [Declare].
type Declared struct {
	defs     []Definition
	problems []string
}

// Definitions returns a copy of the declared flag definitions.
func (d *Declared) Definitions() []Definition {
	out := make([]Definition, len(d.defs))
	for i, def := range d.defs {
		def.AllowedValues = slices.Clone(def.AllowedValues)
		out[i] = def
	}
	return out
}

// Declare registers the flags module with app and validates defs (failing start-up in [Build] on
// invalid or duplicate keys). Claims the "flags" config component. It adds [TracingCapture], the
// framework's own flag, after the application's; an application cannot declare that key itself.
func Declare(app *fw.App, defs ...Definition) *Declared {
	mod := app.Module(ModuleID)
	mod.ClaimComponent("flags")
	defs = append(slices.Clone(defs), TracingCapture.Definition())
	seen := make(map[string]bool, len(defs))
	copied := make([]Definition, 0, len(defs))
	var problems []string
	for _, d := range defs {
		if err := d.Validate(); err != nil {
			problems = append(problems, err.Error())
			continue
		}
		if seen[d.Key] {
			problems = append(problems, fmt.Sprintf("duplicate feature flag key %q", d.Key))
			continue
		}
		seen[d.Key] = true
		cp := d
		cp.AllowedValues = slices.Clone(d.AllowedValues)
		copied = append(copied, cp)
	}
	return &Declared{defs: copied, problems: problems}
}

// BuildOption configures [Build].
type BuildOption func(*buildOptions)

type buildOptions struct {
	driver         DriverFactory
	pollInterval   time.Duration
	staleThreshold time.Duration
	bootError      BootErrorPolicy
}

// WithDriver sets the DriverFactory (e.g. Memory, flagsdb.Driver, flagsredis.Driver,
// flagsplatform.Driver). Defaults to an in-memory Fake when omitted.
func WithDriver(f DriverFactory) BuildOption { return func(o *buildOptions) { o.driver = f } }

// PollInterval sets the fallback polling interval (default 30s).
func PollInterval(d time.Duration) BuildOption { return func(o *buildOptions) { o.pollInterval = d } }

// StaleThreshold sets how old a snapshot may be before health degrades (default 5m).
func StaleThreshold(d time.Duration) BuildOption {
	return func(o *buildOptions) { o.staleThreshold = d }
}

// OnBootError sets cold-start behaviour when the initial snapshot load fails (default
// UseDefaultsAndRetry).
func OnBootError(p BootErrorPolicy) BuildOption { return func(o *buildOptions) { o.bootError = p } }

// Build wires the Flags runtime into b (initial refresh, informational health check, background
// watch/poll loop on Started, clean Stop on Shutdown).
func Build(ctx context.Context, b *fw.Boot, d *Declared, opts ...BuildOption) (*Flags, error) {
	o := buildOptions{
		pollInterval:   DefaultPollInterval,
		staleThreshold: DefaultStaleThreshold,
		bootError:      UseDefaultsAndRetry,
	}
	for _, opt := range opts {
		opt(&o)
	}
	if d == nil {
		return nil, &fw.StartupError{Problems: []fw.Problem{{
			Module:  ModuleID,
			Key:     "flags",
			Message: "flags.Build called with a nil *Declared; call flags.Declare(app, ...) before Launch",
		}}}
	}
	if len(d.problems) > 0 {
		problems := make([]fw.Problem, 0, len(d.problems))
		for _, msg := range d.problems {
			problems = append(problems, fw.Problem{Module: ModuleID, Key: "flags", Message: msg})
		}
		return nil, &fw.StartupError{Problems: problems}
	}
	if o.driver == nil {
		return nil, &fw.StartupError{Problems: []fw.Problem{{
			Module:  ModuleID,
			Key:     "flags.driver",
			Message: "missing flag store driver; pass flags.WithDriver(...) (for example dbflags.Driver(db), flowcatalyst.PlatformFlags(...), or flags.Memory(nil) in tests)",
		}}}
	}
	defs := d.Definitions()
	drv, err := o.driver(ctx, b, defs)
	if err != nil {
		return nil, fmt.Errorf("flags: build driver: %w", err)
	}
	name := drv.Name
	if name == "" {
		name = "custom"
	}
	logger := b.Logger(ModuleID)
	f, err := New(defs, drv.Source,
		WithManager(drv.Manager),
		WithDriverName(name),
		WithClock(b.Clock()),
		WithLogger(logger),
		WithMetrics(b.Metrics()),
		WithPollInterval(o.pollInterval),
		WithStaleThreshold(o.staleThreshold),
	)
	if err != nil {
		return nil, err
	}

	if err := f.Refresh(ctx); err != nil {
		switch o.bootError {
		case FailBoot:
			return nil, fmt.Errorf("flags: initial refresh failed: %w", err)
		case UseDefaultsAndRetry:
			logger.WarnContext(ctx, "feature flags cold-start refresh failed; serving code defaults until recovered",
				slog.String("driver", name), slog.Any("error", err))
		}
	}

	if err := f.captureFor(b); err != nil {
		return nil, err
	}
	b.Health(ModuleID, fw.Informational, f.HealthCheck)
	b.OnStarted(ModuleID, func(runCtx context.Context) error {
		f.Start(runCtx)
		return nil
	})
	b.OnShutdown(ModuleID, func(stopCtx context.Context) error {
		return f.Stop(stopCtx)
	})
	return f, nil
}
