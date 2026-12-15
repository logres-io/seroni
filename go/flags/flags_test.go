package flags_test

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/metrics"
)

type solverMode string

const (
	solverStandard solverMode = "standard"
	solverIntegral solverMode = "integral"
	solverVroom    solverMode = "vroom"
)

var (
	flagLocating = flags.Bool("locating.enabled", false).
			Description("Resolve locations via Pinpoint").
			Lifecycle(flags.LifecyclePermanent).
			Governance(flags.GovernanceOperatorsOnly)
	flagSolver = flags.Enum("routing.solver", solverStandard, solverStandard, solverIntegral, solverVroom).
			Lifecycle(flags.LifecycleRelease).
			ReviewAfter("2027-06-01").
			ExposeToClient()
)

func TestFakeAndTypedEvaluators(t *testing.T) {
	f, fake := flags.NewFakeFlags(flagLocating.Definition(), flagSolver.Definition())
	acme := fw.MustClientID("acme")
	beta := fw.MustClientID("beta")

	if f.Enabled(fw.ContextFor(acme), flagLocating) {
		t.Fatal("expected code default false")
	}
	if got := flags.Variant(f, fw.ContextFor(acme), flagSolver); got != solverStandard {
		t.Fatalf("expected standard, got %q", got)
	}

	fake.SetBoolForClient(flagLocating, acme, true)
	fake.SetEnum(flagSolver.Definition(), string(solverVroom))
	if err := f.Refresh(t.Context()); err != nil {
		t.Fatalf("refresh: %v", err)
	}

	if !f.Enabled(fw.ContextFor(acme), flagLocating) {
		t.Fatal("expected true for acme")
	}
	if f.Enabled(fw.ContextFor(beta), flagLocating) {
		t.Fatal("expected false for beta")
	}
	if got := flags.Variant(f, fw.ContextFor(beta), flagSolver); got != solverVroom {
		t.Fatalf("expected vroom, got %q", got)
	}

	// Master kill switch beats client override.
	fake.Kill(flagLocating.Key(), true)
	if err := f.Refresh(t.Context()); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	res := f.EvalBool(flags.FromContext(fw.ContextFor(acme)), flagLocating)
	if res.Value || res.Reason != flags.ReasonKilled {
		t.Fatalf("expected killed false, got %+v", res)
	}
}

type failingSource struct {
	fail atomic.Bool
	snap flags.Snapshot
}

func (s *failingSource) Load(_ context.Context, since string) (flags.Snapshot, bool, error) {
	if s.fail.Load() {
		return flags.Snapshot{}, false, errors.New("platform unreachable")
	}
	if since != "" && since == s.snap.Revision {
		return flags.Snapshot{}, false, nil
	}
	return s.snap, true, nil
}

func (*failingSource) Watch(_ context.Context, _ func()) error { return flags.ErrWatchUnsupported }

type funcClock func() time.Time

func (c funcClock) Now() time.Time { return c() }

func TestStaleIfErrorHealthAndMetrics(t *testing.T) {
	now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	clock := funcClock(func() time.Time { return now })
	reg, err := metrics.NewRegistry()
	if err != nil {
		t.Fatalf("metrics: %v", err)
	}

	src := &failingSource{
		snap: flags.Snapshot{
			Revision: "1",
			Flags: []flags.FlagState{{
				Key:          flagLocating.Key(),
				ValueType:    flags.ValueBool,
				DefaultValue: true,
			}},
		},
	}

	f, err := flags.New([]flags.Definition{flagLocating.Definition()}, src,
		flags.WithClock(clock),
		flags.WithMetrics(reg),
		flags.WithDriverName("platform"),
		flags.WithStaleThreshold(5*time.Minute),
	)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	// Unloaded health check is degraded.
	if err := f.HealthCheck(t.Context()); err == nil {
		t.Fatal("expected unhealthy before initial refresh")
	}

	if err := f.Refresh(t.Context()); err != nil {
		t.Fatalf("initial refresh: %v", err)
	}
	if err := f.HealthCheck(t.Context()); err != nil {
		t.Fatalf("expected healthy after refresh, got %v", err)
	}

	// Backing store goes down: last snapshot keeps serving (staleIfError).
	src.fail.Store(true)
	if err := f.Refresh(t.Context()); err == nil {
		t.Fatal("expected refresh error")
	}
	if !f.Enabled(fw.ContextFor(fw.MustClientID("acme")), flagLocating) {
		t.Fatal("expected stale snapshot to keep serving true")
	}

	// Advance clock past stale threshold -> health degrades.
	now = now.Add(6 * time.Minute)
	if err := f.HealthCheck(t.Context()); err == nil {
		t.Fatal("expected stale health error")
	}
	if age := f.SnapshotAgeSeconds(); age < 359 || age > 361 {
		t.Fatalf("unexpected snapshot age: %v", age)
	}
}

func TestModuleColdStartPoliciesAndDuplicateKeyRefusal(t *testing.T) {
	t.Run("duplicate key fails app start", func(t *testing.T) {
		app := fw.New("dup-test")
		d := flags.Declare(app, flagLocating.Definition(), flagLocating.Definition())
		_, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
			_, err := flags.Build(ctx, b, d, flags.WithDriver(flags.Memory(nil)))
			return nil, err
		})
		if err == nil {
			t.Fatal("expected startup error for duplicate flag key")
		}
	})

	t.Run("missing driver fails app start", func(t *testing.T) {
		app := fw.New("no-driver-test")
		d := flags.Declare(app, flagLocating.Definition())
		_, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
			_, err := flags.Build(ctx, b, d)
			return nil, err
		})
		if err == nil || !strings.Contains(err.Error(), "flags.WithDriver") {
			t.Fatalf("expected startup error naming flags.WithDriver, got %v", err)
		}
	})

	t.Run("UseDefaultsAndRetry starts cleanly when source fails", func(t *testing.T) {
		src := &failingSource{}
		src.fail.Store(true)
		app := fw.New("cold-default")
		d := flags.Declare(app, flagLocating.Definition())
		var built *flags.Flags
		running, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
			f, err := flags.Build(ctx, b, d,
				flags.WithDriver(func(_ context.Context, _ *fw.Boot, _ []flags.Definition) (flags.DriverResult, error) {
					return flags.DriverResult{Source: src, Name: "test"}, nil
				}),
				flags.OnBootError(flags.UseDefaultsAndRetry),
			)
			if err != nil {
				return nil, err
			}
			built = f
			return nil, nil
		})
		if err != nil {
			t.Fatalf("expected UseDefaultsAndRetry to start cleanly, got %v", err)
		}
		defer func() { _ = running.Shutdown() }()
		if built.Enabled(fw.ContextFor(fw.MustClientID("acme")), flagLocating) {
			t.Fatal("expected safe default false")
		}
	})

	t.Run("FailBoot aborts startup when source fails", func(t *testing.T) {
		src := &failingSource{}
		src.fail.Store(true)
		app := fw.New("cold-fail")
		d := flags.Declare(app, flagLocating.Definition())
		_, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
			_, err := flags.Build(ctx, b, d,
				flags.WithDriver(func(_ context.Context, _ *fw.Boot, _ []flags.Definition) (flags.DriverResult, error) {
					return flags.DriverResult{Source: src, Name: "test"}, nil
				}),
				flags.OnBootError(flags.FailBoot),
			)
			return nil, err
		})
		if err == nil {
			t.Fatal("expected FailBoot to abort startup")
		}
	})
}
