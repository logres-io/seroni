package locks_test

import (
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/trace"
)

// An acquire that waits is a span; one that gets the key at once makes none (tracing contract
// section 6.1).

func TestOnlyAnAcquireThatWaitsIsASpan(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var spans []trace.SpanData
	tracer, err := trace.New(trace.Options{
		Now: fw.SystemClock().Now, Ratio: 1, IDs: trace.NewSeededIDs([32]byte{8}),
		Sink: func(s []trace.SpanData) { mu.Lock(); defer mu.Unlock(); spans = append(spans, s...) },
	})
	if err != nil {
		t.Fatal(err)
	}
	l := newMem()
	key, err := locks.ClientKey(fw.MustClientID("acme"), "invoice-run")
	if err != nil {
		t.Fatal(err)
	}
	ctx, root := tracer.Root(t.Context(), trace.Internal, "loop invoices")
	first, err := l.Acquire(ctx, key, time.Minute, time.Second) // free: taken at once
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := first.(locks.Acquired); !ok {
		t.Fatalf("first acquire: %T", first)
	}
	second, err := l.Acquire(ctx, key, time.Minute, 30*time.Millisecond) // held: waits, then gives up
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := second.(locks.Busy); !ok {
		t.Fatalf("second acquire: %T", second)
	}
	root.End()
	mu.Lock()
	defer mu.Unlock()
	var waits []trace.SpanData
	for _, s := range spans {
		if s.Name == "lock client" {
			waits = append(waits, s)
		}
	}
	if len(waits) != 1 || len(spans) != 2 {
		t.Fatalf("%d lock spans among %d: want one, for the acquire that waited", len(waits), len(spans))
	}
	attrs := map[string]string{}
	for _, a := range waits[0].Attrs {
		attrs[a.Key] = a.Str()
		if a.Key == "fw.lock.acquired" && a.IsTrue() {
			t.Error("the wait that gave up says it acquired")
		}
	}
	if attrs["fw.lock.key"] != "invoice-run" || waits[0].Status != trace.Unset || waits[0].End.Sub(waits[0].Start) < 20*time.Millisecond {
		t.Errorf("wait span %+v, attributes %v", waits[0], attrs)
	}
}
