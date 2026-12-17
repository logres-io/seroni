package lockstest_test

import (
	"testing"
	"time"

	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/locks/lockstest"
)

// Run is the contract suite: a driver's own tests call it with a harness that makes a fresh
// store for each case. Shown here with the memory driver and the OffsetClock, whose Advance
// moves time without sleeping.
func ExampleRun() {
	var t *testing.T // inside a Test function
	lockstest.Run(t, lockstest.Harness{New: func(t *testing.T) lockstest.Env {
		clock := &lockstest.OffsetClock{}
		store := locks.NewMemoryStore(clock)
		return lockstest.Env{
			Lock:   locks.New(store, locks.WithClock(clock)),
			Expire: func(_ *testing.T, k locks.Key) { store.ExpireNow(k.Stored()) },
			Pass:   func(_ *testing.T, d time.Duration) { clock.Advance(d) },
		}
	}})
}

// OffsetClock is real time plus an offset that Advance moves.
func ExampleOffsetClock() {
	clock := &lockstest.OffsetClock{}
	before := clock.Now()
	clock.Advance(time.Hour)
	_ = clock.Now().Sub(before) >= time.Hour
}
