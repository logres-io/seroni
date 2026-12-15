package concurrency

import (
	"container/list"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"sync"
	"time"

	"seroni.logres.io/go/metrics"
)

// NoQueue is the [Policy.MaxQueued] that means "no queue": a request that finds no free permit is
// answered 503 at once. The zero value of MaxQueued means the default (MaxConcurrent), because a Go
// zero value cannot tell "unset" from "0".
const NoQueue = -1

const (
	maxPermits     = 100_000
	defaultWait    = time.Second
	minWait        = time.Millisecond
	maxWaitLimit   = 60 * time.Second
	warnEvery      = time.Minute
	reasonQueue    = "queue_full"
	reasonTimeout  = "wait_timeout"
	reasonPerKey   = "per_key"
	reasonCanceled = "canceled"
)

// ErrInvalidPolicy is wrapped by every error [New] returns for a bad policy.
var ErrInvalidPolicy = errors.New("invalid concurrency policy")

// Policy is a limiter's numbers (contract section 2.1).
type Policy struct {
	// MaxConcurrent is the requests running at once, 1 to 100 000 (required).
	MaxConcurrent int
	// MaxQueued is the requests waiting for a permit, 0 to 100 000. Zero means the default,
	// MaxConcurrent; use [NoQueue] for no queue.
	MaxQueued int
	// MaxWait is how long a queued request waits, 1ms to 60s; zero means the default, 1s. It is
	// ignored when there is no queue.
	MaxWait time.Duration
}

var limiterName = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,62}$`)

// Limiter holds a number of permits and a FIFO queue of requests waiting for one. Build it with
// [New]; it is safe for concurrent use.
type Limiter struct {
	name   string
	policy Policy // resolved: MaxQueued 0..max, MaxWait set

	mu      sync.Mutex
	running int
	queue   list.List // of *waiter, oldest first
	gauges  []gaugePair

	warnMu     sync.Mutex
	warned     bool
	lastWarn   time.Time
	sinceWarn  map[string]int
	sinceTotal int
}

type gaugePair struct{ inFlight, queued *metrics.GaugeSeries }

type waiter struct {
	ready   chan struct{} // closed when the permit is handed over
	granted bool
	elem    *list.Element
}

// New builds a limiter. The name is [a-z][a-z0-9_-]*, at most 63 characters (as for rate
// limiters); the policy is checked against the contract's ranges and its defaults filled in.
func New(name string, p Policy) (*Limiter, error) {
	if !limiterName.MatchString(name) {
		return nil, fmt.Errorf("a concurrency limiter name must match [a-z][a-z0-9_-]* (at most 63 characters): %q", name)
	}
	if p.MaxConcurrent < 1 || p.MaxConcurrent > maxPermits {
		return nil, fmt.Errorf("%w: MaxConcurrent must be 1 to %d", ErrInvalidPolicy, maxPermits)
	}
	switch {
	case p.MaxQueued == 0:
		p.MaxQueued = p.MaxConcurrent
	case p.MaxQueued == NoQueue:
		p.MaxQueued = 0
	case p.MaxQueued < 0 || p.MaxQueued > maxPermits:
		return nil, fmt.Errorf("%w: MaxQueued must be 0 (the default, MaxConcurrent), NoQueue or 1 to %d", ErrInvalidPolicy, maxPermits)
	}
	if p.MaxQueued > 0 {
		if p.MaxWait == 0 {
			p.MaxWait = defaultWait
		}
		if p.MaxWait < minWait || p.MaxWait > maxWaitLimit {
			return nil, fmt.Errorf("%w: MaxWait must be 1ms to 60s", ErrInvalidPolicy)
		}
	} else {
		p.MaxWait = 0
	}
	return &Limiter{name: name, policy: p, sinceWarn: map[string]int{}}, nil
}

// Name returns the limiter's name, the value of the limiter label of its metrics.
func (l *Limiter) Name() string { return l.name }

// Policy returns the policy with its defaults filled in: MaxQueued is the real queue size (0 for
// [NoQueue]) and MaxWait is 0 when there is no queue.
func (l *Limiter) Policy() Policy { return l.policy }

type outcome int

const (
	ran outcome = iota
	queueFull
	waitTimeout
	canceled
	drained
)

// acquire takes a permit for a request. queued says the request had to wait (whatever came of it).
// On ran the caller holds a permit and must call release.
func (l *Limiter) acquire(ctx context.Context, drain <-chan struct{}) (res outcome, queued bool) {
	l.mu.Lock()
	if l.running < l.policy.MaxConcurrent && l.queue.Len() == 0 {
		l.running++
		l.syncLocked()
		l.mu.Unlock()
		return ran, false
	}
	if l.queue.Len() >= l.policy.MaxQueued {
		l.mu.Unlock()
		return queueFull, false
	}
	w := &waiter{ready: make(chan struct{})}
	w.elem = l.queue.PushBack(w)
	l.syncLocked()
	l.mu.Unlock()

	timer := time.NewTimer(l.policy.MaxWait)
	defer timer.Stop()
	select {
	case <-w.ready:
		return ran, true
	case <-ctx.Done():
		res = canceled
	case <-drain:
		res = drained
	case <-timer.C:
		res = waitTimeout
	}
	l.mu.Lock()
	if w.granted { // the permit arrived as the wait ended
		if res == waitTimeout {
			l.mu.Unlock()
			return ran, true
		}
		l.releaseLocked()
	} else {
		l.queue.Remove(w.elem)
		l.syncLocked()
	}
	l.mu.Unlock()
	return res, true
}

// release gives a permit back: to the oldest waiter when there is one, else to the pool.
func (l *Limiter) release() {
	l.mu.Lock()
	l.releaseLocked()
	l.mu.Unlock()
}

func (l *Limiter) releaseLocked() {
	if front := l.queue.Front(); front != nil {
		w := l.queue.Remove(front).(*waiter) //nolint:forcetypeassert // the queue holds only *waiter
		w.granted = true
		close(w.ready)
	} else {
		l.running--
	}
	l.syncLocked()
}

// syncLocked publishes the counts to the attached gauges.
func (l *Limiter) syncLocked() {
	for _, g := range l.gauges {
		g.inFlight.Set(float64(l.running))
		g.queued.Set(float64(l.queue.Len()))
	}
}

// attach adds the gauges a middleware registered and gives them the current counts.
func (l *Limiter) attach(g gaugePair) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.gauges = append(l.gauges, g)
	g.inFlight.Set(float64(l.running))
	g.queued.Set(float64(l.queue.Len()))
}

// refused counts a refusal and warns when the limiter starts refusing and then at most once a
// minute, with the counts since the last warning.
func (l *Limiter) refused(reason string, now time.Time, log *slog.Logger) {
	l.warnMu.Lock()
	l.sinceWarn[reason]++
	l.sinceTotal++
	if l.warned && now.Sub(l.lastWarn) < warnEvery {
		l.warnMu.Unlock()
		return
	}
	l.warned, l.lastWarn = true, now
	total, q, to, pk := l.sinceTotal, l.sinceWarn[reasonQueue], l.sinceWarn[reasonTimeout], l.sinceWarn[reasonPerKey]
	l.sinceWarn = map[string]int{}
	l.sinceTotal = 0
	l.warnMu.Unlock()
	log.Warn(fmt.Sprintf("concurrency limiter %s is refusing requests: %d since the last warning (queue full %d, wait timeout %d, per key %d); max concurrent %d, max queued %d",
		l.name, total, q, to, pk, l.policy.MaxConcurrent, l.policy.MaxQueued))
}
