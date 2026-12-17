package background_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"time"

	"seroni.logres.io/go/background"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/metrics"
)

func newLoops() *background.Loops {
	reg, _ := metrics.NewRegistry()
	loops, err := background.NewLoops(slog.New(slog.NewTextHandler(io.Discard, nil)), reg, fw.SystemClock())
	if err != nil {
		panic(err)
	}
	return loops
}

// In an application a loop is registered with fw.Boot.Loop, which also adds its health check. This
// is what that does: Register a named task with options, Start the loops, Stop them at shutdown.
// The Interval is the wait after a run ends before the next starts.
func ExampleLoops_Register() {
	loops := newLoops()
	ran := make(chan uint64, 1)

	err := loops.Register("expire-quotes", background.Options{Interval: 10 * time.Millisecond},
		func(_ context.Context, tick background.Tick) error {
			if tick.Run <= 2 {
				ran <- tick.Run
			}
			return nil
		})
	fmt.Println(err)

	loops.Start(context.Background())
	fmt.Println("run", <-ran)
	fmt.Println("run", <-ran)
	loops.Stop(time.Second)
	// Output:
	// <nil>
	// run 1
	// run 2
}

// A run that returns an error is logged and the loop continues; Check is the loop's health check,
// which reports down after DownAfter failed runs in a row (3 by default) and names the count and
// the error's type, never its message.
func ExampleLoops_Check() {
	loops := newLoops()
	failed := make(chan struct{}, 8)
	_ = loops.Register("sync-rates", background.Options{Interval: 10 * time.Millisecond, DownAfter: 2},
		func(context.Context, background.Tick) error {
			failed <- struct{}{}
			return errors.New("rates service unreachable")
		})
	loops.Start(context.Background())
	<-failed
	<-failed
	loops.Stop(time.Second)

	err := loops.Check("sync-rates")(context.Background())
	fmt.Println(err != nil)
	// Output: true
}

// Jitter spreads the waits so replicas started together do not run in step; Critical makes the
// loop's health check decide readiness; StuckAfter makes it down while one run lasts too long;
// InitialDelay waits before the first run.
func ExampleOptions() {
	loops := newLoops()
	_ = loops.Register("reconcile-ledger", background.Options{
		InitialDelay: 5 * time.Second,
		Interval:     time.Minute,
		Jitter:       10 * time.Second,
		Critical:     true,
		DownAfter:    5,
		StuckAfter:   10 * time.Minute,
	}, func(ctx context.Context, tick background.Tick) error {
		<-ctx.Done() // a long task checks ctx and returns when the application shuts down
		return ctx.Err()
	})
	fmt.Println(loops.Check("reconcile-ledger")(context.Background()))
	// Output: <nil>
}

// singleReplica is a Gate: it admits the run on the leader and skips it elsewhere.
type singleReplica struct{ leader bool }

func (g singleReplica) Enter(ctx context.Context, _ string, run func(context.Context, int64, bool) error) (background.Outcome, error) {
	if !g.leader {
		return background.Skipped{Reason: "another replica holds the lock"}, nil
	}
	return background.Ran{}, run(ctx, 17, true)
}

// A Gate decides before each run whether it may run: locks.Gate lets one replica run it at a time.
// An implementation calls run when admitted and reports Ran, Skipped or Lost; Tick.Fence gives the
// fencing token of the lock that admitted the run.
func ExampleGate() {
	loops := newLoops()
	fence := make(chan int64, 1)
	_ = loops.Register("send-reminders", background.Options{Interval: 10 * time.Millisecond, Gate: singleReplica{leader: true}},
		func(_ context.Context, tick background.Tick) error {
			if f, ok := tick.Fence(); ok {
				select {
				case fence <- f:
				default:
				}
			}
			return nil
		})
	loops.Start(context.Background())
	fmt.Println("fence", <-fence)
	loops.Stop(time.Second)
	// Output: fence 17
}
