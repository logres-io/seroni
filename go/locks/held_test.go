package locks_test

import (
	"context"
	"errors"
	"runtime/debug"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/locks"
)

const heldLease = 300 * time.Millisecond

// hungStore is a memory store whose refresh or release does not answer for an hour, whatever its
// context says (a driver stuck in a system call).
type hungStore struct {
	*locks.MemoryStore
	refresh, release bool
}

func (s hungStore) Refresh(ctx context.Context, key, owner string, fence, ms int64) (bool, error) {
	if s.refresh {
		time.Sleep(time.Hour)
	}
	return s.MemoryStore.Refresh(ctx, key, owner, fence, ms)
}

func (s hungStore) Release(ctx context.Context, key, owner string, fence int64) (bool, error) {
	if s.release {
		time.Sleep(time.Hour)
	}
	return s.MemoryStore.Release(ctx, key, owner, fence)
}

func TestAHangingRefreshLosesTheLockAtItsDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		defer time.Sleep(2 * time.Hour) // a bubble ends with its goroutines: let the hanging call answer
		l := locks.New(hungStore{MemoryStore: locks.NewMemoryStore(fw.SystemClock()), refresh: true})
		start := time.Now()
		res, err := locks.With(t.Context(), l, locks.MustServiceKey("hung"), heldLease, 0, func(ctx context.Context, _ locks.Lease) (string, error) {
			select {
			case <-ctx.Done():
				return "", ctx.Err()
			case <-time.After(time.Minute):
				return "ran on", nil
			}
		})
		if err != nil || res.Outcome != locks.Lost {
			t.Fatalf("%+v %v, want Lost without an error", res, err)
		}
		if took := time.Since(start); took != heldLease {
			t.Errorf("the action was cancelled after %v, want at the lease's deadline, %v", took, heldLease)
		}
	})
}

func TestAnActionThatOutlivesItsLeaseIsNeverCompleted(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		defer time.Sleep(2 * time.Hour) // a bubble ends with its goroutines: let the hanging call answer
		l := locks.New(hungStore{MemoryStore: locks.NewMemoryStore(fw.SystemClock()), refresh: true})
		res, err := locks.With(t.Context(), l, locks.MustServiceKey("hung"), heldLease, 0, func(context.Context, locks.Lease) (string, error) {
			time.Sleep(2 * heldLease) // it ignores its context
			return "x", nil
		})
		if err != nil || res.Outcome != locks.Lost || res.Value != "x" {
			t.Fatalf("%+v %v, want Lost with the value", res, err)
		}
	})
}

func TestAnActionThatEndsWhileARefreshHangsDoesNotWaitForIt(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		defer time.Sleep(2 * time.Hour) // a bubble ends with its goroutines: let the hanging call answer
		l := locks.New(hungStore{MemoryStore: locks.NewMemoryStore(fw.SystemClock()), refresh: true})
		start := time.Now()
		res, err := locks.With(t.Context(), l, locks.MustServiceKey("hung"), heldLease, 0, func(context.Context, locks.Lease) (string, error) {
			time.Sleep(heldLease / 2)
			return "x", nil
		})
		if err != nil || res.Outcome != locks.Completed {
			t.Fatalf("%+v %v, want Completed", res, err)
		}
		if took := time.Since(start); took != heldLease/2 {
			t.Errorf("With took %v, want %v", took, heldLease/2)
		}
	})
}

func TestAHangingReleaseIsBoundedAndTheResultStands(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		defer time.Sleep(2 * time.Hour) // a bubble ends with its goroutines: let the hanging call answer
		l := locks.New(hungStore{MemoryStore: locks.NewMemoryStore(fw.SystemClock()), release: true})
		start := time.Now()
		res, err := locks.With(t.Context(), l, locks.MustServiceKey("hung"), heldLease, 0, func(context.Context, locks.Lease) (string, error) {
			return "x", nil
		})
		if err != nil || res.Outcome != locks.Completed || res.Value != "x" {
			t.Fatalf("%+v %v, want Completed", res, err)
		}
		if took := time.Since(start); took > heldLease {
			t.Errorf("With took %v: the release is not bounded by the lease", took)
		}
	})
}

func TestAReleaseThatFindsTheLeaseGoneIsLost(t *testing.T) {
	store := locks.NewMemoryStore(fw.SystemClock())
	boom := errors.New("boom")
	for name, fail := range map[string]error{"success": nil, "failure": boom} {
		t.Run(name, func(t *testing.T) {
			res, err := locks.With(t.Context(), locks.New(store), locks.MustServiceKey("gone-"+name), time.Minute, 0,
				func(_ context.Context, lease locks.Lease) (string, error) {
					store.ExpireNow(lease.Key().Stored())
					return "x", fail
				})
			if !errors.Is(err, fail) || res.Outcome != locks.Lost || res.Value != "x" {
				t.Fatalf("%+v %v, want Lost with the value and the action's own error", res, err)
			}
		})
	}
}

func actionThatPanics(context.Context, locks.Lease) (string, error) { panic("the action's own panic") }

func TestAPanicOfTheActionKeepsItsStackAndReleasesTheLock(t *testing.T) {
	l := locks.New(locks.NewMemoryStore(fw.SystemClock()))
	k := locks.MustServiceKey("panics")
	func() {
		defer func() {
			if p := recover(); p != "the action's own panic" {
				t.Errorf("recovered %v", p)
			}
			if !strings.Contains(string(debug.Stack()), "actionThatPanics") {
				t.Error("the stack no longer holds the function that panicked")
			}
		}()
		_, _ = locks.With(t.Context(), l, k, time.Minute, 0, actionThatPanics)
	}()
	if a, err := l.TryAcquire(t.Context(), k, time.Second); err != nil || a == (locks.Busy{}) {
		t.Fatalf("%v %v: the lock was not released", a, err)
	}
}
