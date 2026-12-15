package concurrency

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"unicode/utf16"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/ratelimit"
)

const (
	sharedKey = "-"
	keyMax    = 200
)

// Option configures [Middleware].
type Option func(*mwConfig)

type mwConfig struct {
	keys     ratelimit.KeyFunc
	perKey   int
	registry *metrics.Registry
	log      *slog.Logger
	clock    fw.Clock
}

// PerKey caps what one key may hold, running and queued together (contract section 2.3), so one
// tenant cannot fill the permits or the queue. The key function is a rate-limiting one; a request
// with no key shares the bucket "-", a key longer than 200 characters is replaced by its SHA-256.
// max is 1 to MaxConcurrent + the queue size.
func PerKey(k ratelimit.KeyFunc, max int) Option {
	return func(c *mwConfig) { c.keys, c.perKey = k, max }
}

// WithMetrics records fw_http_concurrency_in_flight, fw_http_concurrency_queued,
// fw_http_concurrency_rejected_total and fw_http_concurrency_wait_seconds in the registry. Without
// it nothing is recorded.
func WithMetrics(r *metrics.Registry) Option { return func(c *mwConfig) { c.registry = r } }

// WithLogger sets the logger of the refusal warning (default: discard); it is logged when a limiter
// starts refusing, then at most once a minute per limiter.
func WithLogger(l *slog.Logger) Option { return func(c *mwConfig) { c.log = l } }

// WithClock sets the clock the once-a-minute warning and the wait timer are read from (default
// [fw.SystemClock]).
func WithClock(clock fw.Clock) Option { return func(c *mwConfig) { c.clock = clock } }

// Middleware builds the concurrency-limiting middleware (contract section 2). A request waits for a
// permit when none is free and the queue has room, first in first out; it is answered 503
// OVERLOADED (Retry-After: 1) when the queue is full or the wait ends, and 429 CONCURRENCY_LIMITED
// when [PerKey] is set and its key holds too much. The permit is held until next returns, panics
// included. A queued request whose context ends leaves the queue without an answer; when the server
// begins to drain, queued requests are answered 503 UNAVAILABLE.
func Middleware(l *Limiter, opts ...Option) (httpfw.Middleware, error) {
	if l == nil {
		return nil, errors.New("concurrency limiting needs a limiter")
	}
	cfg := mwConfig{}
	for _, o := range opts {
		o(&cfg)
	}
	if cfg.log == nil {
		cfg.log = slog.New(slog.DiscardHandler)
	}
	if cfg.clock == nil {
		cfg.clock = fw.SystemClock()
	}
	if cfg.keys != nil {
		if top := l.policy.MaxConcurrent + l.policy.MaxQueued; cfg.perKey < 1 || cfg.perKey > top {
			return nil, fmt.Errorf("the per-key cap must be 1 to MaxConcurrent + MaxQueued (%d)", top)
		}
	}
	if cfg.registry == nil {
		var err error
		if cfg.registry, err = metrics.NewRegistry(metrics.Noop()); err != nil {
			return nil, err
		}
	}
	m := &mw{cfg: cfg, l: l, held: map[string]int{}}
	if err := m.instruments(); err != nil {
		return nil, err
	}
	return m.wrap, nil
}

type mw struct {
	cfg mwConfig
	l   *Limiter

	rejected map[string]*metrics.CounterSeries
	waits    *metrics.TimerSeries

	mu   sync.Mutex
	held map[string]int // per-key: running + queued; an entry exists only while it holds something
}

func (m *mw) instruments() error {
	reg, name := m.cfg.registry, m.l.name
	inFlight, err := reg.Gauge("fw_http_concurrency_in_flight", "Requests running under a concurrency limiter.", "limiter")
	if err != nil {
		return err
	}
	queued, err := reg.Gauge("fw_http_concurrency_queued", "Requests waiting for a permit of a concurrency limiter.", "limiter")
	if err != nil {
		return err
	}
	rejected, err := reg.Counter("fw_http_concurrency_rejected_total",
		"Requests a concurrency limiter did not run, by reason (queue_full, wait_timeout, per_key, canceled).", "limiter", "reason")
	if err != nil {
		return err
	}
	waits, err := reg.Timer("fw_http_concurrency_wait_seconds", "How long queued requests that then ran waited for a permit.", "limiter")
	if err != nil {
		return err
	}
	m.rejected = map[string]*metrics.CounterSeries{}
	for _, reason := range []string{reasonQueue, reasonTimeout, reasonPerKey, reasonCanceled} {
		m.rejected[reason] = rejected.With(name, reason)
	}
	m.waits = waits.With(name)
	m.l.attach(gaugePair{inFlight: inFlight.With(name), queued: queued.With(name)})
	return nil
}

func (m *mw) wrap(next httpfw.HandlerFunc) httpfw.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) error {
		if m.cfg.keys != nil {
			key := resolveKey(m.cfg.keys, r)
			if !m.take(key) {
				return m.refuse(reasonPerKey, w, http.StatusTooManyRequests, "CONCURRENCY_LIMITED", "too many concurrent requests")
			}
			defer m.drop(key)
		}
		start := m.cfg.clock.Now()
		res, queued := m.l.acquire(r.Context(), httpfw.Draining(r))
		switch res {
		case ran:
			defer m.l.release()
			if queued {
				m.waits.Record(m.cfg.clock.Now().Sub(start))
			}
			return next(w, r)
		case queueFull:
			return m.refuse(reasonQueue, w, http.StatusServiceUnavailable, "OVERLOADED", "the service is busy, try again shortly")
		case waitTimeout:
			return m.refuse(reasonTimeout, w, http.StatusServiceUnavailable, "OVERLOADED", "the service is busy, try again shortly")
		case canceled:
			m.count(reasonCanceled)
			return context.Canceled // the caller is gone; no answer is written
		case drained:
			w.Header().Set("Connection", "close")
			return httpfw.NewError(http.StatusServiceUnavailable, "UNAVAILABLE", "the server is shutting down")
		}
		return errors.New("concurrency: unknown outcome")
	}
}

func (m *mw) refuse(reason string, w http.ResponseWriter, status int, code, message string) error {
	m.count(reason)
	m.l.refused(reason, m.cfg.clock.Now(), m.cfg.log)
	w.Header().Set("Retry-After", "1")
	return httpfw.NewError(status, code, message)
}

// count adds one to the rejected counter of a reason (every reason's series is made up front).
func (m *mw) count(reason string) {
	if c := m.rejected[reason]; c != nil {
		c.Inc()
	}
}

// take counts one more request for key; false when the key already holds the cap.
func (m *mw) take(key string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.held[key] >= m.cfg.perKey {
		return false
	}
	m.held[key]++
	return true
}

func (m *mw) drop(key string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.held[key] <= 1 {
		delete(m.held, key)
		return
	}
	m.held[key]--
}

// resolveKey applies the key function as rate limiting does: no key is the shared bucket "-", a key
// longer than 200 characters (UTF-16 units) is replaced by its SHA-256.
func resolveKey(keys ratelimit.KeyFunc, r *http.Request) string {
	key := keys(r)
	if key == "" {
		return sharedKey
	}
	if len(utf16.Encode([]rune(key))) > keyMax {
		sum := sha256.Sum256([]byte(key))
		return "sha256:" + hex.EncodeToString(sum[:])
	}
	return key
}
