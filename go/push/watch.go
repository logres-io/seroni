package push

import (
	"context"
	"errors"
	"fmt"

	"seroni.logres.io/go/fw"
)

// WatchOption configures [Pushes.Watch].
type WatchOption func(*watchConfig)

type watchConfig struct {
	onOpen func()
}

// OnOpen gives [Pushes.Watch] a function to call once the watch is open: its subscription is in the
// hub, so every push it may receive whose transaction commits after the call is passed to onEntry
// (push contract amendment 19). Watch calls it once, on its own goroutine, before the first entry,
// and not at all when it returns before opening (an error, or the server's drain). It is the signal
// a caller waits for before it reads the state it then keeps current (fwui.Live does): a change
// made after it is never missed.
func OnOpen(fn func()) WatchOption {
	return func(c *watchConfig) { c.onOpen = fn }
}

// Watch subscribes in-process to the given concrete topics for cx's client, enforcing the same
// client isolation, stream limits, principal revocation, and shutdown drain as /push/stream.
// onEntry is called in delivery order for each matching push until ctx is cancelled, the stream is
// revoked/drained, or onEntry returns a non-nil error. [OnOpen] says when the watch is open.
//
// Intended for server-side bridges such as fwui.Live (push -> Datastar SSE). Returns
// [ErrPlatformDriver] when push.driver=platform.
func (p *Pushes) Watch(ctx context.Context, cx fw.Context, topics []string, onEntry func(Entry) error, opts ...WatchOption) error {
	if p == nil || p.hub == nil {
		return ErrPlatformDriver
	}
	var cfg watchConfig
	for _, o := range opts {
		o(&cfg)
	}
	if len(topics) == 0 {
		return errors.New("push: Watch requires at least one topic")
	}
	if len(topics) > p.cfg.maxTopics {
		return fmt.Errorf("push: Watch accepts at most %d topics", p.cfg.maxTopics)
	}
	cleaned := make([]string, 0, len(topics))
	seen := make(map[string]struct{}, len(topics))
	for _, t := range topics {
		if err := CheckTopic(t); err != nil {
			return err
		}
		if _, dup := seen[t]; dup {
			continue
		}
		seen[t] = struct{}{}
		cleaned = append(cleaned, t)
	}

	var principal string
	if pr, ok := cx.Principal(); ok {
		principal = pr.String()
	}
	client := cx.Client().String()
	platform := cx.Client() == fw.PlatformClient
	sub := subscription{
		topics:    cleaned,
		client:    client,
		principal: principal,
	}
	s, _, err := p.hub.open(sub, platform, 0, false)
	if err != nil {
		return err
	}
	defer p.hub.close(s, endClient)
	// The stream is in the hub: every push the hub dispatches from now on, which is every push
	// logged after the highest id it has dispatched, reaches it. That holds for every log driver,
	// because the hub, not the driver, hands pushes to streams.
	if cfg.onOpen != nil {
		cfg.onOpen()
	}

	for {
		for {
			f := s.next()
			if f == nil {
				break
			}
			if err := onEntry(f.Entry); err != nil {
				return err
			}
			p.metrics.delivered.Inc()
		}
		select {
		case <-ctx.Done():
			return nil
		case <-s.done:
			return nil
		case <-s.ready:
		}
	}
}
