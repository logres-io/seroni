package background_test

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"seroni.logres.io/go/background"
)

func TestJitterSpreadsTheWaitsAroundTheInterval(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		e := newEnv(t)
		const interval, jitter = time.Minute, 20 * time.Second
		var mu sync.Mutex
		var starts []time.Time
		e.register(t, "spread", background.Options{Interval: interval, Jitter: jitter, InitialDelay: time.Second},
			func(context.Context, background.Tick) error {
				mu.Lock()
				starts = append(starts, time.Now())
				mu.Unlock()
				return nil
			})
		begun := time.Now()
		e.loops.Start(t.Context())
		settle(40 * time.Minute)
		e.loops.Stop(time.Second)
		mu.Lock()
		defer mu.Unlock()
		if len(starts) < 30 {
			t.Fatalf("runs %d in 40 minutes of waits of at most 80s", len(starts))
		}
		if d := starts[0].Sub(begun); d != time.Second {
			t.Fatalf("the initial delay is not spread: first run after %v", d)
		}
		distinct := map[time.Duration]bool{}
		for i := 1; i < len(starts); i++ {
			gap := starts[i].Sub(starts[i-1])
			if gap < interval-jitter || gap > interval+jitter {
				t.Fatalf("gap %v outside %v to %v", gap, interval-jitter, interval+jitter)
			}
			distinct[gap] = true
		}
		if len(distinct) < 2 {
			t.Fatalf("every gap was the same (%v): the waits are not spread", distinct)
		}
	})
}

func TestJitterMustBeLessThanTheInterval(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		e := newEnv(t)
		noop := func(context.Context, background.Tick) error { return nil }
		const want = "loop jitter must be zero or more and less than the interval"
		mustErr(t, e.loops.Register("a", background.Options{Interval: time.Second, Jitter: time.Second}, noop), want)
		mustErr(t, e.loops.Register("b", background.Options{Interval: time.Second, Jitter: -1}, noop), want)
		if err := e.loops.Register("c", background.Options{Interval: time.Second, Jitter: time.Second - 1}, noop); err != nil {
			t.Fatal(err)
		}
	})
}

type importError struct{ file string }

func (e *importError) Error() string { return "import of " + e.file + " failed" }

func TestAFailedRunIsLoggedWithTheErrorsTypeBeneathItsContext(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		e := newEnv(t)
		e.register(t, "importer", every(time.Hour), func(context.Context, background.Tick) error {
			return fmt.Errorf("nightly import: %w", &importError{file: "rates.csv"})
		})
		e.loops.Start(t.Context())
		settle(0)
		e.loops.Stop(time.Second)
		out := e.log.String()
		for _, want := range []string{
			`msg="loop run failed"`, "loop=importer", "run=1",
			`error="nightly import: import of rates.csv failed"`, "error_type=*background_test.importError",
		} {
			if !strings.Contains(out, want) {
				t.Errorf("the line lacks %s:\n%s", want, out)
			}
		}
	})
}
