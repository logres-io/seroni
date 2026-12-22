package locks

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"seroni.logres.io/go/errlog"
)

// Outcome is how [With] ended.
type Outcome int

const (
	// Completed means the action returned and the lock was held throughout.
	Completed Outcome = iota + 1
	// NotAcquired means the lock could not be had within the wait; the action did not run.
	NotAcquired
	// Lost means the lock was lost while the action ran; treat the work as having run without
	// exclusion.
	Lost
)

func (o Outcome) String() string {
	switch o {
	case Completed:
		return "completed"
	case NotAcquired:
		return "not acquired"
	case Lost:
		return "lost"
	}
	return "unknown"
}

// WithResult is the result of [With]: the outcome and, for Completed and Lost, the action's
// value (Lost carries it when the action still returned without an error).
type WithResult[T any] struct {
	Outcome Outcome
	Value   T
}

// With runs action while holding the key (locks contract section 4): it acquires with
// Acquire(k, lease, maxWait); runs the action with a context that is cancelled when the lease is
// lost; refreshes the lease every lease/3 meanwhile; and releases it afterwards unless it was
// lost (a release failure is logged and does not change the result).
//
// The lease is lost when a refresh finds it gone, when its local deadline passes without a refresh
// that succeeded (they failed, or the store did not answer), or when the release finds it gone.
// Every call to the store is bounded in time. An action that ignores its context keeps running, as a Java thread that
// ignores interrupts does; the result is then Lost.
//
// An error from the action is returned beside the outcome, unwrapped; except that the action's
// context error caused by the loss is not an error: the result is Lost.
func With[T any](ctx context.Context, l *Lock, k Key, lease, maxWait time.Duration,
	action func(ctx context.Context, lease Lease) (T, error),
) (WithResult[T], error) {
	acq, err := l.Acquire(ctx, k, lease, maxWait)
	if err != nil {
		return WithResult[T]{}, err
	}
	a, ok := acq.(Acquired)
	if !ok {
		return WithResult[T]{Outcome: NotAcquired}, nil
	}
	return runHeld(ctx, l, a.Lease, lease, action)
}

// WithVoid is [With] for an action that returns no value.
func WithVoid(ctx context.Context, l *Lock, k Key, lease, maxWait time.Duration,
	action func(ctx context.Context, lease Lease) error,
) (WithResult[struct{}], error) {
	return With(ctx, l, k, lease, maxWait, func(ctx context.Context, lease Lease) (struct{}, error) {
		return struct{}{}, action(ctx, lease)
	})
}

// releaseTimeout bounds the release; the rest of the lease bounds it too, since the lock is free by
// itself after that.
const releaseTimeout = 10 * time.Second

type held struct {
	mu      sync.Mutex
	current Lease
	lost    bool
	done    bool
	cancel  context.CancelFunc
}

func (h *held) lease() Lease {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.current
}

func (h *held) refreshed(next Lease) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.current = next
}

func (h *held) signalLoss() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.done && !h.lost {
		h.lost = true
		h.cancel()
	}
}

// endAction ends the action's part and returns the lease it ended with and whether the action was
// cancelled because the lock was lost.
func (h *held) endAction() (Lease, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.done = true
	return h.current, h.lost
}

func runHeld[T any](ctx context.Context, l *Lock, first Lease, leaseLength time.Duration,
	action func(ctx context.Context, lease Lease) (T, error),
) (WithResult[T], error) {
	actionCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	h := &held{current: first, cancel: cancel}
	refreshCtx, stopRefresh := context.WithCancel(context.WithoutCancel(ctx))
	refresherDone := make(chan struct{})
	go func() {
		defer close(refresherDone)
		l.refreshLoop(refreshCtx, h, leaseLength)
	}()

	// end stops the refresher and gives the lock back. It is deferred for an action that panics,
	// which is not recovered here: the panic goes on with the stack it happened on.
	var cancelled, lost, ended bool
	end := func() {
		if ended {
			return
		}
		ended = true
		var last Lease
		last, cancelled = h.endAction()
		expired := !l.clock.Now().Before(last.deadline)
		stopRefresh()
		<-refresherDone
		lost = cancelled || expired || !l.giveBack(ctx, last)
	}
	defer end()
	value, actionErr := action(actionCtx, first)
	end()

	switch {
	case cancelled && actionErr != nil && errors.Is(actionErr, context.Canceled) && ctx.Err() == nil:
		return WithResult[T]{Outcome: Lost}, nil
	case lost:
		return WithResult[T]{Outcome: Lost, Value: value}, actionErr
	default:
		return WithResult[T]{Outcome: Completed, Value: value}, actionErr
	}
}

// giveBack releases the lease and reports whether it was still held. A release that failed or was
// not answered says nothing about that: it is logged, and the lease runs out by itself.
func (l *Lock) giveBack(ctx context.Context, lease Lease) bool {
	limit := min(releaseTimeout, lease.deadline.Sub(l.clock.Now()))
	released, err := bounded(context.WithoutCancel(ctx), limit, func(ctx context.Context) (bool, error) {
		return l.Release(ctx, lease)
	})
	if err != nil {
		l.log.WarnContext(ctx, "could not release lock",
			append([]any{slog.String("key", lease.key.Stored())}, errlog.Args(err)...)...)
		return true
	}
	if !released {
		l.log.WarnContext(ctx, "lock lost: it was not held any more when it was released", slog.String("key", lease.key.Stored()))
	}
	return released
}

// refreshLoop refreshes the lease until ctx ends or the lock is lost. It never waits past the
// lease's deadline, neither between two tries nor for the store.
func (l *Lock) refreshLoop(ctx context.Context, h *held, leaseLength time.Duration) {
	type refreshed struct {
		lease Lease
		ok    bool
	}
	period := max(time.Millisecond, leaseLength/3)
	retry := max(10*time.Millisecond, min(period, 250*time.Millisecond))
	wait := period
	for {
		current := h.lease()
		timer := time.NewTimer(min(wait, current.deadline.Sub(l.clock.Now())))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		next, err := bounded(ctx, current.deadline.Sub(l.clock.Now()), func(ctx context.Context) (refreshed, error) {
			lease, ok, err := l.Refresh(ctx, current, leaseLength)
			return refreshed{lease, ok}, err
		})
		switch {
		case ctx.Err() != nil:
			return
		case err != nil:
			attrs := append([]any{slog.String("key", current.key.Stored())}, errlog.Args(err)...)
			if !l.clock.Now().Before(current.deadline) {
				l.log.WarnContext(ctx, "lock lost: no refresh succeeded until the lease deadline", attrs...)
				h.signalLoss()
				return
			}
			l.log.WarnContext(ctx, "refreshing lock failed; will retry until its deadline", attrs...)
			wait = retry
		case !next.ok:
			h.signalLoss()
			return
		default:
			h.refreshed(next.lease)
			wait = period
		}
	}
}

// bounded runs one call to the store and waits for its answer no longer than limit, nor after ctx
// has ended, even when the driver does not watch its context: the call is then left behind.
func bounded[T any](ctx context.Context, limit time.Duration, call func(ctx context.Context) (T, error)) (T, error) {
	type answer struct {
		value T
		err   error
	}
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	answered := make(chan answer, 1)
	go func() {
		var a answer
		defer func() {
			if p := recover(); p != nil {
				a.err = fmt.Errorf("%w: %w", ErrStoreUnavailable, errlog.Recovered(p))
			}
			answered <- a
		}()
		a.value, a.err = call(ctx)
	}()
	select {
	case a := <-answered:
		return a.value, a.err
	case <-ctx.Done():
		var zero T
		return zero, fmt.Errorf("%w: no answer in time: %w", ErrStoreUnavailable, ctx.Err())
	}
}
