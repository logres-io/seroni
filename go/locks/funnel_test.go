package locks_test

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/locks"
)

func newMem() *locks.Lock { return locks.New(locks.NewMemoryStore(fw.SystemClock())) }

func TestFunnelRandomStartSpreads(t *testing.T) {
	t.Parallel()
	l := newMem()
	k := locks.MustServiceKey("spread")
	seen := map[string]int{}
	for range 200 {
		res, err := l.TryAcquireFunnel(t.Context(), k, 10, time.Second)
		if err != nil {
			t.Fatal(err)
		}
		a := res.(locks.Acquired)
		seen[a.Lease.Key().Name()]++
		if _, err := l.Release(t.Context(), a.Lease); err != nil {
			t.Fatal(err)
		}
	}
	// a fixed start would always be one slot; 200 draws over 10 slots leave a vanishing chance of
	// fewer than 5 distinct ones
	if len(seen) < 5 {
		t.Errorf("only %d distinct slots over 200 tries: %v", len(seen), seen)
	}
}

func TestFunnelConcurrentNeverExceeds(t *testing.T) {
	t.Parallel()
	l := newMem()
	k := locks.MustServiceKey("cap")
	const slots = 4
	var inside, peak atomic.Int32
	var wg sync.WaitGroup
	for range 40 {
		wg.Go(func() {
			res, err := locks.WithFunnel(t.Context(), l, k, slots, 5*time.Second, 30*time.Second,
				func(context.Context, locks.Lease) (int, error) {
					n := inside.Add(1)
					for {
						p := peak.Load()
						if n <= p || peak.CompareAndSwap(p, n) {
							break
						}
					}
					time.Sleep(10 * time.Millisecond)
					inside.Add(-1)
					return 0, nil
				})
			if err != nil || res.Outcome != locks.Completed {
				t.Errorf("%+v %v", res, err)
			}
		})
	}
	wg.Wait()
	if p := peak.Load(); p > slots || p < 2 {
		t.Errorf("peak %d, want 2..%d", p, slots)
	}
}

func TestFunnelSlotKeyLimits(t *testing.T) {
	t.Parallel()
	k := locks.MustServiceKey("x")
	if _, err := locks.FunnelSlotKey(k, 7); err != nil {
		t.Fatal(err)
	}
	if kk, _ := locks.FunnelSlotKey(k, 7); kk.Stored() != "svc:x:slot:7" {
		t.Errorf("got %s", kk)
	}
	if _, err := locks.FunnelSlotKey(locks.Key{}, 0); err == nil {
		t.Error("zero key accepted")
	}
}

func TestWithFunnelLostLikeWith(t *testing.T) {
	t.Parallel()
	store := locks.NewMemoryStore(fw.SystemClock())
	l := locks.New(store)
	k := locks.MustServiceKey("lost")
	started := make(chan struct{})
	done := make(chan struct{})
	var res locks.WithResult[string]
	var err error
	go func() {
		defer close(done)
		res, err = locks.WithFunnel(t.Context(), l, k, 1, 300*time.Millisecond, 0,
			func(ctx context.Context, lease locks.Lease) (string, error) {
				store.ExpireNow(lease.Key().Stored())
				close(started)
				<-ctx.Done()
				return "", ctx.Err()
			})
	}()
	<-started
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("action's context was not cancelled on loss")
	}
	if err != nil || res.Outcome != locks.Lost {
		t.Fatalf("%+v %v, want Lost without error", res, err)
	}
}
