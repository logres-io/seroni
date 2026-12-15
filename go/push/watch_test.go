package push

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
)

// A push committed right after the watch said it is open is delivered, on every driver; one
// dispatched before it opened is not; OnOpen is called once, before the first entry.
func TestWatchSaysWhenItIsOpenAndMissesNothingAfter(t *testing.T) {
	t.Parallel()
	eachDriver(t, func(t *testing.T, b backend) {
		n := b.start(t, nodeConfig{})
		n.publish(acme, "test:order:1", "order.updated", map[string]any{"v": "before"})
		n.settle(1)

		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var calls, entriesAtOpen atomic.Int32
		var delivered atomic.Int32
		opened := make(chan struct{})
		entries := make(chan Entry, 8)
		done := make(chan error, 1)
		go func() {
			done <- n.p.Watch(ctx, fw.ContextFor(acme), []string{"test:order:1"}, func(e Entry) error {
				delivered.Add(1)
				entries <- e
				return nil
			}, OnOpen(func() {
				entriesAtOpen.Store(delivered.Load())
				if calls.Add(1) == 1 {
					close(opened)
				}
			}))
		}()
		select {
		case <-opened:
		case <-time.After(10 * time.Second):
			t.Fatal("the watch did not say it was open")
		}
		// no wait between the signal and the change: this is the change a bridge must not miss
		n.publish(acme, "test:order:1", "order.updated", map[string]any{"v": "after"})
		select {
		case e := <-entries:
			if !strings.Contains(e.Data, `"v":"after"`) {
				t.Fatalf("first entry %q, want the push made after the watch opened", e.Data)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("the push made right after the watch opened was not delivered")
		}
		cancel()
		if err := <-done; err != nil {
			t.Fatalf("Watch: %v", err)
		}
		if calls.Load() != 1 || entriesAtOpen.Load() != 0 {
			t.Fatalf("OnOpen called %d times, with %d entries before it; want once, before any", calls.Load(), entriesAtOpen.Load())
		}
	})
}

// A watch that cannot open never says it is open.
func TestWatchThatCannotOpenNeverSaysSo(t *testing.T) {
	t.Parallel()
	n := startNode(t, fwtest.NewDatabase(t).URL, nodeConfig{})
	var calls atomic.Int32
	onOpen := OnOpen(func() { calls.Add(1) })
	none := func(Entry) error { return nil }
	if err := n.p.Watch(t.Context(), fw.ContextFor(acme), nil, none, onOpen); err == nil {
		t.Fatal("a watch of no topics opened")
	}
	if err := n.p.Watch(t.Context(), fw.ContextFor(acme), []string{"Not A Topic"}, none, onOpen); err == nil {
		t.Fatal("a watch of a malformed topic opened")
	}
	n.p.Drain()
	if err := n.p.Watch(t.Context(), fw.ContextFor(acme), []string{"test:order:1"}, none, onOpen); err == nil {
		t.Fatal("a watch opened during the drain")
	}
	if calls.Load() != 0 {
		t.Fatalf("OnOpen called %d times by watches that did not open", calls.Load())
	}
	var platform *Pushes
	if err := platform.Watch(t.Context(), fw.ContextFor(acme), []string{"test:order:1"}, none, onOpen); !errors.Is(err, ErrPlatformDriver) {
		t.Fatalf("Watch without a hub: %v, want ErrPlatformDriver", err)
	}
	if calls.Load() != 0 {
		t.Fatal("OnOpen called without a hub")
	}
}
