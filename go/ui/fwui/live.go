package fwui

import (
	"context"
	"net/http"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/push"
	"seroni.logres.io/go/ui/views"
)

// Default timings for [Live].
const (
	DefaultLiveFallbackPoll = 15 * time.Second
	DefaultLiveHeartbeat    = 25 * time.Second
)

// LiveOption configures [Live].
type LiveOption func(*liveConfig)

type liveConfig struct {
	fallbackPoll  time.Duration
	heartbeat     time.Duration
	initialRender bool
}

// WithFallbackPoll sets how often [Live] renders again (default 15s): a service does not host push
// streams (push contract section 18), so this poll is what refreshes the page. Set to 0 to disable
// it; the page then renders on connect only.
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

// WithoutInitialRender skips the immediate render on connect and only patches when the poll fires.
func WithoutInitialRender() LiveOption {
	return func(c *liveConfig) { c.initialRender = false }
}

// Live streams server-rendered live updates to a Datastar SSE response using this module's
// [views.Views]. See [Live].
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

// Live streams server-rendered live updates to a Datastar SSE response (no browser polling):
//
//  1. Clears the HTTP server's write deadline for the long-lived SSE stream.
//  2. Renders initial fragments via render(ctx, patches) unless [WithoutInitialRender] is set.
//  3. Renders again every [WithFallbackPoll] (default 15s) to emit Datastar HTML morph patches.
//  4. Sends a ": ping" comment when idle ([WithHeartbeat]).
//
// A service does not host push streams (push contract section 18; the Logres push gateway delivers
// pushes to browsers), so there is no in-process stream to follow and the poll is the refresh.
// pushes, cx and topics name what the page follows and are kept for the callers that pass them: the
// poll renders whatever they name. The stream ends when the request ends or the server drains.
func Live(
	w http.ResponseWriter,
	r *http.Request,
	v *views.Views,
	_ *push.Pushes,
	_ fw.Context,
	_ []string,
	render func(ctx context.Context, p *views.Patches) error,
	opts ...LiveOption,
) error {
	cfg := liveConfig{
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
		if cfg.initialRender {
			if err := render(ctx, p); err != nil {
				return err
			}
		}

		var pollC <-chan time.Time
		if cfg.fallbackPoll > 0 {
			poll := time.NewTicker(cfg.fallbackPoll)
			defer poll.Stop()
			pollC = poll.C
		}

		var heartbeatTicker *time.Ticker
		var heartbeatC <-chan time.Time
		if cfg.heartbeat > 0 {
			heartbeatTicker = time.NewTicker(cfg.heartbeat)
			heartbeatC = heartbeatTicker.C
			defer heartbeatTicker.Stop()
		}

		draining := httpfw.Draining(r)
		for {
			select {
			case <-ctx.Done():
				return nil
			case <-draining:
				return nil
			case <-pollC:
				if err := render(ctx, p); err != nil {
					return err
				}
				if heartbeatTicker != nil {
					heartbeatTicker.Reset(cfg.heartbeat)
				}
			case <-heartbeatC:
				if err := p.Ping(); err != nil {
					return err
				}
			}
		}
	})
}
