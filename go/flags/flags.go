package flags

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/metrics"
)

// Default refresh and staleness timings.
const (
	DefaultPollInterval   = 30 * time.Second
	DefaultStaleThreshold = 5 * time.Minute
)

// Flags evaluates declared feature flags strictly in memory against an atomically swapped Snapshot.
type Flags struct {
	defs           []Definition
	byKey          map[string]Definition
	source         SnapshotSource
	manager        Manager
	driverName     string
	clock          fw.Clock
	logger         *slog.Logger
	pollInterval   time.Duration
	staleThreshold time.Duration

	snap        atomic.Pointer[indexedSnapshot]
	lastLoaded  atomic.Int64 // unix nanos; 0 before first successful load
	refreshMu   sync.Mutex
	evalCounter *metrics.Counter
	errCounter  *metrics.Counter
	refCounter  *metrics.Counter

	stopMu sync.Mutex
	cancel context.CancelFunc
	done   chan struct{}
}

// Option configures [New].
type Option func(*newOptions)

type newOptions struct {
	manager        Manager
	driverName     string
	clock          fw.Clock
	logger         *slog.Logger
	metrics        *metrics.Registry
	pollInterval   time.Duration
	staleThreshold time.Duration
}

// WithManager attaches the optional management backend used by flagsadmin.
func WithManager(m Manager) Option { return func(o *newOptions) { o.manager = m } }

// WithDriverName labels refresh error metrics with the driver name (e.g. "database", "redis", "platform").
func WithDriverName(name string) Option { return func(o *newOptions) { o.driverName = name } }

// WithClock sets the wall clock used for snapshot age and health checks.
func WithClock(c fw.Clock) Option { return func(o *newOptions) { o.clock = c } }

// WithLogger sets the structured logger.
func WithLogger(l *slog.Logger) Option { return func(o *newOptions) { o.logger = l } }

// WithMetrics registers Prometheus counters and snapshot-age gauge on reg.
func WithMetrics(reg *metrics.Registry) Option { return func(o *newOptions) { o.metrics = reg } }

// WithPollInterval sets the periodic fallback refresh interval (default 30s).
func WithPollInterval(d time.Duration) Option { return func(o *newOptions) { o.pollInterval = d } }

// WithStaleThreshold sets how old a snapshot may be before the informational health check reports
// degraded (default 5m).
func WithStaleThreshold(d time.Duration) Option { return func(o *newOptions) { o.staleThreshold = d } }

// New creates a Flags evaluator for defs backed by source. Duplicate or invalid definitions return
// an error. Call Refresh (and optionally Start) to populate and keep the snapshot fresh.
func New(defs []Definition, source SnapshotSource, opts ...Option) (*Flags, error) {
	if source == nil {
		return nil, errors.New("flags: SnapshotSource is required")
	}
	o := newOptions{
		driverName:     "custom",
		clock:          fw.SystemClock(),
		logger:         slog.New(slog.DiscardHandler),
		pollInterval:   DefaultPollInterval,
		staleThreshold: DefaultStaleThreshold,
	}
	for _, opt := range opts {
		opt(&o)
	}
	if o.clock == nil {
		o.clock = fw.SystemClock()
	}
	if o.logger == nil {
		o.logger = slog.New(slog.DiscardHandler)
	}
	if o.pollInterval <= 0 {
		return nil, errors.New("flags: poll interval must be positive")
	}
	if o.staleThreshold <= 0 {
		return nil, errors.New("flags: stale threshold must be positive")
	}

	byKey := make(map[string]Definition, len(defs))
	copied := make([]Definition, 0, len(defs))
	for _, d := range defs {
		if err := d.Validate(); err != nil {
			return nil, err
		}
		if _, dup := byKey[d.Key]; dup {
			return nil, fmt.Errorf("flags: duplicate flag key %q", d.Key)
		}
		cp := d
		cp.AllowedValues = slices.Clone(d.AllowedValues)
		byKey[cp.Key] = cp
		copied = append(copied, cp)
	}

	f := &Flags{
		defs:           copied,
		byKey:          byKey,
		source:         source,
		manager:        o.manager,
		driverName:     o.driverName,
		clock:          o.clock,
		logger:         o.logger,
		pollInterval:   o.pollInterval,
		staleThreshold: o.staleThreshold,
	}
	f.snap.Store(&indexedSnapshot{byKey: map[string]*indexedFlag{}})

	if o.metrics != nil {
		if c, err := o.metrics.Counter("fw_flags_evaluations_total", "Feature flag evaluations by flag and reason.", "flag", "reason"); err == nil {
			f.evalCounter = c
		}
		if c, err := o.metrics.Counter("fw_flags_eval_errors_total", "Feature flag fallback errors caused by invalid stored values.", "flag"); err == nil {
			f.errCounter = c
		}
		if c, err := o.metrics.Counter("fw_flags_refresh_errors_total", "Feature flag snapshot refresh failures by driver.", "driver"); err == nil {
			f.refCounter = c
		}
		_ = o.metrics.GaugeFunc("fw_flags_snapshot_age", "Age in seconds of the active feature flag snapshot.", f.SnapshotAgeSeconds)
	}
	return f, nil
}

// Definitions returns all code-declared flags in declaration order.
func (f *Flags) Definitions() []Definition {
	out := make([]Definition, len(f.defs))
	for i, d := range f.defs {
		d.AllowedValues = slices.Clone(d.AllowedValues)
		out[i] = d
	}
	return out
}

// Definition returns the code-declared definition for key.
func (f *Flags) Definition(key string) (Definition, bool) {
	d, ok := f.byKey[key]
	if !ok {
		return Definition{}, false
	}
	d.AllowedValues = slices.Clone(d.AllowedValues)
	return d, true
}

// Manager returns the attached write manager, if any.
func (f *Flags) Manager() (Manager, bool) { return f.manager, f.manager != nil }

// Revision returns the active snapshot revision (empty before first load).
func (f *Flags) Revision() string {
	if s := f.snap.Load(); s != nil {
		return s.revision
	}
	return ""
}

// SnapshotAgeSeconds returns the elapsed seconds since the last successful refresh (or -1 if never
// loaded).
func (f *Flags) SnapshotAgeSeconds() float64 {
	ts := f.lastLoaded.Load()
	if ts == 0 {
		return -1
	}
	age := f.clock.Now().Sub(time.Unix(0, ts)).Seconds()
	if age < 0 {
		return 0
	}
	return age
}

// HealthCheck implements fw.HealthCheck (informational): UP when loaded and within staleThreshold,
// error otherwise (staleIfError continues serving the last snapshot).
func (f *Flags) HealthCheck(_ context.Context) error {
	ts := f.lastLoaded.Load()
	if ts == 0 {
		return errors.New("feature flag snapshot has not loaded yet")
	}
	age := f.clock.Now().Sub(time.Unix(0, ts))
	if age > f.staleThreshold {
		return fmt.Errorf("feature flag snapshot is stale (%s old)", age.Truncate(time.Second))
	}
	return nil
}

// LogChange writes the one log line of a change that an operator or a client's administrator made:
// which flag, by whom, and for which client. The value is not in it. The admin section calls it after
// every change, whatever the driver; a page of the application's own that calls a [Manager] calls it too.
func (f *Flags) LogChange(ctx context.Context, cx fw.Context, operation, key, clientID string) {
	attrs := []slog.Attr{slog.String("operation", operation), slog.String("flag", key), slog.String("correlation_id", cx.Correlation().String())}
	if clientID != "" {
		attrs = append(attrs, slog.String("for_client", clientID))
	}
	if p, ok := cx.Principal(); ok {
		attrs = append(attrs, slog.String("principal", p.String()))
	}
	if a, ok := cx.Actor(); ok {
		attrs = append(attrs, slog.String("operator", a.ID))
	}
	f.logger.LogAttrs(ctx, slog.LevelInfo, "feature flag changed", attrs...)
}

// Refresh pulls the latest snapshot from the backing source. On error, the previous snapshot stays
// active (staleIfError) and the error is returned.
func (f *Flags) Refresh(ctx context.Context) error {
	f.refreshMu.Lock()
	defer f.refreshMu.Unlock()

	curRev := f.Revision()
	snap, changed, err := f.source.Load(ctx, curRev)
	if err != nil {
		if f.refCounter != nil {
			f.refCounter.With(f.driverName).Inc()
		}
		f.logger.WarnContext(ctx, "feature flag snapshot refresh failed; keeping previous snapshot",
			slog.String("driver", f.driverName), slog.Any("error", err))
		return err
	}
	if changed {
		f.snap.Store(indexSnapshot(snap))
	}
	f.lastLoaded.Store(f.clock.Now().UnixNano())
	return nil
}

// Start launches background watch + fallback polling loops until Stop is called or ctx ends.
func (f *Flags) Start(ctx context.Context) {
	f.stopMu.Lock()
	defer f.stopMu.Unlock()
	if f.cancel != nil {
		return
	}
	runCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	f.cancel = cancel
	f.done = done

	go func() {
		defer close(done)
		wake := make(chan struct{}, 1)
		trigger := func() {
			select {
			case wake <- struct{}{}:
			default:
			}
		}

		watchDone := make(chan struct{})
		go func() {
			defer close(watchDone)
			backoff := time.Second
			for runCtx.Err() == nil {
				err := f.source.Watch(runCtx, trigger)
				if errors.Is(err, ErrWatchUnsupported) || runCtx.Err() != nil {
					return
				}
				if err != nil {
					f.logger.Warn("feature flag watch ended; reconnecting",
						slog.String("driver", f.driverName), slog.Any("error", err))
				}
				// Catch-up refresh after reconnect.
				trigger()
				t := time.NewTimer(backoff)
				select {
				case <-runCtx.Done():
					t.Stop()
					return
				case <-t.C:
				}
				backoff = min(backoff*2, 30*time.Second)
			}
		}()

		ticker := time.NewTicker(f.pollInterval)
		defer ticker.Stop()
		for {
			select {
			case <-runCtx.Done():
				<-watchDone
				return
			case <-wake:
				_ = f.Refresh(runCtx)
			case <-ticker.C:
				_ = f.Refresh(runCtx)
			}
		}
	}()
}

// Stop halts background refresh loops and waits for them to exit.
func (f *Flags) Stop(ctx context.Context) error {
	f.stopMu.Lock()
	cancel := f.cancel
	done := f.done
	f.cancel = nil
	f.done = nil
	f.stopMu.Unlock()
	if cancel == nil {
		return nil
	}
	cancel()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Enabled is the common fast path for evaluating a boolean flag directly from fw.Context.
func (f *Flags) Enabled(cx fw.Context, flag BoolFlag) bool {
	return f.EvalBool(FromContext(cx), flag).Value
}

// EvalBool evaluates a boolean flag against evalCtx and returns the typed Result.
func (f *Flags) EvalBool(evalCtx EvalContext, flag BoolFlag) Result[bool] {
	res := f.evalRaw(flag.Definition(), evalCtx)
	v, ok := res.Value.(bool)
	if !ok {
		return Result[bool]{Value: flag.Default(), Reason: ReasonFallbackError}
	}
	return Result[bool]{Value: v, Reason: res.Reason, RuleID: res.RuleID}
}

// EvalEnum evaluates a closed-enum flag against evalCtx and returns the typed Result.
func EvalEnum[T ~string](f *Flags, evalCtx EvalContext, flag EnumFlag[T]) Result[T] {
	res := f.evalRaw(flag.Definition(), evalCtx)
	s, ok := res.Value.(string)
	if !ok {
		return Result[T]{Value: flag.Default(), Reason: ReasonFallbackError}
	}
	return Result[T]{Value: T(s), Reason: res.Reason, RuleID: res.RuleID}
}

// Variant is the common fast path for evaluating an enum flag directly from fw.Context.
func Variant[T ~string](f *Flags, cx fw.Context, flag EnumFlag[T]) T {
	return EvalEnum(f, FromContext(cx), flag).Value
}

// Simulate evaluates any registered flag by key against evalCtx (for admin testing UIs).
func (f *Flags) Simulate(key string, evalCtx EvalContext) (Result[any], bool) {
	def, ok := f.byKey[key]
	if !ok {
		return Result[any]{}, false
	}
	return f.evalRaw(def, evalCtx), true
}

// ClientExposedSnapshot is the flat, server-evaluated flag map safe to send to browsers and mobile
// devices (raw targeting rules and other clients' overrides are never exposed).
type ClientExposedSnapshot struct {
	Revision string         `json:"revision"`
	Flags    map[string]any `json:"flags"`
}

// EvaluateClientExposed evaluates every code-declared flag marked ExposeToClient against evalCtx.
func (f *Flags) EvaluateClientExposed(evalCtx EvalContext) ClientExposedSnapshot {
	snap := f.snap.Load()
	out := make(map[string]any)
	for _, def := range f.defs {
		if !def.ExposeToClient {
			continue
		}
		var idxFlag *indexedFlag
		if snap != nil {
			idxFlag = snap.byKey[def.Key]
		}
		res := evalIndexed(def, idxFlag, evalCtx)
		f.recordMetrics(def.Key, res.Reason)
		out[def.Key] = res.Value
	}
	rev := ""
	if snap != nil {
		rev = snap.revision
	}
	return ClientExposedSnapshot{Revision: rev, Flags: out}
}

func (f *Flags) evalRaw(def Definition, evalCtx EvalContext) Result[any] {
	snap := f.snap.Load()
	var idxFlag *indexedFlag
	if snap != nil {
		idxFlag = snap.byKey[def.Key]
	}
	res := evalIndexed(def, idxFlag, evalCtx)
	f.recordMetrics(def.Key, res.Reason)
	return res
}

func (f *Flags) recordMetrics(key string, reason EvalReason) {
	if f.evalCounter != nil {
		f.evalCounter.With(key, string(reason)).Inc()
	}
	if reason == ReasonFallbackError {
		if f.errCounter != nil {
			f.errCounter.With(key).Inc()
		}
		f.logger.Error("feature flag stored value invalid; falling back to code default",
			slog.String("flag", key))
	}
}
