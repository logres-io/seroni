package fwui

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/push"
	"seroni.logres.io/go/ui/views"
)

// Default timings for [Live].
const (
	DefaultLiveDebounce     = 150 * time.Millisecond
	DefaultLiveFallbackPoll = 15 * time.Second
	DefaultLiveHeartbeat    = 25 * time.Second
)

// liveOpenWait bounds how long [Live] waits for its watch to say it is open before the first render.
// Opening is an in-memory subscription, so the wait is short; past it the render goes ahead, and a
// change made before the watch opens shows with the next push.
const liveOpenWait = 2 * time.Second

// LiveOption configures [Live].
type LiveOption func(*liveConfig)

type liveConfig struct {
	debounce      time.Duration
	fallbackPoll  time.Duration
	heartbeat     time.Duration
	initialRender bool
}

// WithDebounce sets how long [Live] coalesces burst push signals before re-rendering (default 150ms).
// Setting a small positive duration prevents re-render storms when a bulk command publishes hundreds
// of pushes in a single batch.
func WithDebounce(d time.Duration) LiveOption {
	return func(c *liveConfig) {
		if d >= 0 {
			c.debounce = d
		}
	}
}

// WithFallbackPoll sets the periodic refresh interval used when pushes is nil or running with
// push.driver=platform (default 15s). Set to 0 to disable fallback polling.
func WithFallbackPoll(d time.Duration) LiveOption {
	return func(c *liveConfig) {
		if d >= 0 {
			c.fallbackPoll = d
		}
	}
}

// WithHeartbeat sets how long an idle live SSE stream waits before sending a ": ping" comment so
// load balancers (such as AWS ALB's 60s idle timeout) keep it open and disconnected clients are
// detected (default 25s). Set to 0 to disable heartbeats.
func WithHeartbeat(d time.Duration) LiveOption {
	return func(c *liveConfig) {
		if d >= 0 {
			c.heartbeat = d
		}
	}
}

// WithoutInitialRender skips the immediate render on connect and only patches when a push arrives
// (or a fallback poll fires).
func WithoutInitialRender() LiveOption {
	return func(c *liveConfig) { c.initialRender = false }
}

// Live bridges pushes to a Datastar SSE response using this module's [views.Views]. See [Live].
func (m *Module) Live(
	w http.ResponseWriter,
	r *http.Request,
	pushes *push.Pushes,
	cx fw.Context,
	topics []string,
	render func(ctx context.Context, p *views.Patches) error,
	opts ...LiveOption,
) error {
	return Live(w, r, m.views, pushes, cx, topics, render, opts...)
}

// Live bridges [push.Pushes] to a Datastar SSE response (server-rendered live updates without
// browser polling):
//
//  1. Clears the HTTP server's write deadline for the long-lived SSE stream.
//  2. Watches topics in-process on pushes for cx's client (enforcing client isolation, stream
//     limits, principal revocation, and graceful shutdown drain), and waits until the watch is open
//     ([push.OnOpen], for at most a couple of seconds) before the first render, so a change made
//     after that render's read is always followed by another render.
//  3. Renders initial fragments via render(ctx, patches) unless [WithoutInitialRender] is set.
//  4. Coalesces burst pushes over a short debounce window (default 150ms) and invokes render once
//     per burst to emit Datastar HTML morph patches.
//  5. Falls back transparently to periodic polling (default 15s) when pushes is nil or uses
//     push.driver=platform.
func Live(
	w http.ResponseWriter,
	r *http.Request,
	v *views.Views,
	pushes *push.Pushes,
	cx fw.Context,
	topics []string,
	render func(ctx context.Context, p *views.Patches) error,
	opts ...LiveOption,
) error {
	cfg := liveConfig{
		debounce:      DefaultLiveDebounce,
		fallbackPoll:  DefaultLiveFallbackPoll,
		heartbeat:     DefaultLiveHeartbeat,
		initialRender: true,
	}
	for _, o := range opts {
		o(&cfg)
	}
	_ = http.NewResponseController(w).SetWriteDeadline(time.Time{})

	return v.Stream(w, r, func(p *views.Patches) error {
		ctx := v.Context(r)

		// Start in-process push watch when a local hub is available, and wait until it is open
		// before the first render: a change between that render's read and the watch would
		// otherwise not be shown until the next push. A push that arrives during the first render
		// only causes one more render.
		watchCtx, cancelWatch := context.WithCancel(ctx)
		defer cancelWatch()

		dirty := make(chan struct{}, 1)
		watchErr := make(chan error, 1)
		useFallback := pushes == nil || pushes.UsesPlatform()
		if !useFallback {
			opened := make(chan struct{})
			go func() {
				defer func() {
					if r := recover(); r != nil {
						watchErr <- fmt.Errorf("fwui: push watch panicked: %v", r)
					}
				}()
				err := pushes.Watch(watchCtx, cx, topics, func(push.Entry) error {
					select {
					case dirty <- struct{}{}:
					default:
					}
					return nil
				}, push.OnOpen(func() { close(opened) }))
				watchErr <- err
			}()
			wait := time.NewTimer(liveOpenWait)
			select {
			case <-opened:
			case err := <-watchErr:
				// it ended before opening: the loop below handles the end as it always has
				watchErr <- err
			case <-wait.C: // not open in time: render anyway, as before the watch could say so
			case <-ctx.Done():
				wait.Stop()
				return nil
			}
			wait.Stop()
		}
		if cfg.initialRender {
			if err := render(ctx, p); err != nil {
				return err
			}
		}

		var fallbackC <-chan time.Time
		var fallbackTicker *time.Ticker
		startFallback := func() {
			if cfg.fallbackPoll > 0 && fallbackTicker == nil {
				fallbackTicker = time.NewTicker(cfg.fallbackPoll)
				fallbackC = fallbackTicker.C
			}
		}
		defer func() {
			if fallbackTicker != nil {
				fallbackTicker.Stop()
			}
		}()
		if useFallback {
			startFallback()
		}

		var debounceTimer *time.Timer
		var debounceC <-chan time.Time
		stopDebounce := func() {
			if debounceTimer != nil {
				debounceTimer.Stop()
				debounceTimer = nil
				debounceC = nil
			}
		}
		defer stopDebounce()

		var heartbeatTicker *time.Ticker
		var heartbeatC <-chan time.Time
		if cfg.heartbeat > 0 {
			heartbeatTicker = time.NewTicker(cfg.heartbeat)
			heartbeatC = heartbeatTicker.C
			defer heartbeatTicker.Stop()
		}
		resetHeartbeat := func() {
			if heartbeatTicker != nil {
				heartbeatTicker.Reset(cfg.heartbeat)
			}
		}

		draining := httpfw.Draining(r)
		for {
			select {
			case <-ctx.Done():
				return nil
			case <-draining:
				return nil
			case err := <-watchErr:
				if errors.Is(err, push.ErrPlatformDriver) {
					startFallback()
					watchErr = nil
					continue
				}
				// Hub drained, stream revoked, or watch ended cleanly -> close SSE so browser reconnects.
				return err
			case <-dirty:
				if cfg.debounce == 0 {
					if err := render(ctx, p); err != nil {
						return err
					}
					resetHeartbeat()
					continue
				}
				if debounceTimer == nil {
					debounceTimer = time.NewTimer(cfg.debounce)
					debounceC = debounceTimer.C
				}
			case <-debounceC:
				stopDebounce()
				if err := render(ctx, p); err != nil {
					return err
				}
				resetHeartbeat()
			case <-fallbackC:
				if err := render(ctx, p); err != nil {
					return err
				}
				resetHeartbeat()
			case <-heartbeatC:
				if err := p.Ping(); err != nil {
					return err
				}
			}
		}
	})
}
