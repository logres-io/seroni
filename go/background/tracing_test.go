package background_test

import (
	"context"
	"errors"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"seroni.logres.io/go/background"
	"seroni.logres.io/go/trace"
)

// A loop run is the root span of a trace of its own; a run its gate skipped makes none (tracing
// contract section 6.1).

func TestARunIsARootSpanAndASkippedRunMakesNone(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		e := newEnv(t)
		var mu sync.Mutex
		var spans []trace.SpanData
		tracer, err := trace.New(trace.Options{
			Now: time.Now, Ratio: 1, IDs: trace.NewSeededIDs([32]byte{7}),
			Sink: func(s []trace.SpanData) { mu.Lock(); defer mu.Unlock(); spans = append(spans, s...) },
		})
		if err != nil {
			t.Fatal(err)
		}
		e.loops.Trace(tracer)
		gate := &fakeGate{decide: func(n int, run func(context.Context, int64, bool) error) (background.Outcome, error) {
			if n == 2 {
				return background.Skipped{Reason: "someone else"}, nil
			}
			return background.Ran{}, run(context.Background(), 0, false)
		}}
		var seen []string
		e.register(t, "sweep", background.Options{Interval: 10 * time.Millisecond, Gate: gate, DownAfter: 1000},
			func(ctx context.Context, tick background.Tick) error {
				sc, _ := trace.FromContext(ctx)
				mu.Lock()
				seen = append(seen, sc.TraceID.String())
				mu.Unlock()
				if tick.Run == 3 {
					return errors.New("the ledger of client acme at 10.1.2.3 is locked")
				}
				return nil
			})
		e.loops.Start(t.Context())
		settle(25 * time.Millisecond) // runs 1, 2 (skipped) and 3
		e.loops.Stop(time.Second)
		mu.Lock()
		defer mu.Unlock()
		if len(spans) != 2 || len(seen) != 2 {
			t.Fatalf("%d spans for %d runs of the task: %+v", len(spans), len(seen), spans)
		}
		for i, s := range spans {
			if s.Name != "loop sweep" || s.Kind != trace.Internal || !s.Parent.IsZero() || s.TraceID.String() != seen[i] {
				t.Errorf("run %d: %+v, the task saw trace %s", i, s, seen[i])
			}
		}
		if spans[0].TraceID == spans[1].TraceID {
			t.Error("two runs share a trace")
		}
		if spans[0].Status != trace.Unset || spans[1].Status != trace.Error || spans[1].Message != "the run failed" {
			t.Errorf("statuses %v %q, %v %q", spans[0].Status, spans[0].Message, spans[1].Status, spans[1].Message)
		}
	})
}
