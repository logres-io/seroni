package metering

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/javafmt"
	"seroni.logres.io/go/trace"
)

// WhenUnavailable is what a check answers when the platform cannot be asked (contract section 5).
// It is chosen at every check, in code, and has no default: allowing everything or refusing
// everything during an outage is a commercial decision, made where the work is.
type WhenUnavailable int

const (
	// AllowWhenUnavailable lets the work go ahead: the client is not stopped by the platform's
	// trouble, and some usage over quota is possible.
	AllowWhenUnavailable WhenUnavailable = iota + 1
	// RefuseWhenUnavailable refuses the work ([Unavailable], 503 from a route): for work whose cost
	// the business will not carry unbilled.
	RefuseWhenUnavailable
)

// Answer is what a check decided: [Allowed], [Exceeded] or [Unavailable].
//
//sumtype:decl
type Answer interface {
	// Refusal is nil when the work may go ahead, and otherwise the error a route returns: 429
	// QUOTA_EXCEEDED with Retry-After for [Exceeded], 503 UNAVAILABLE for [Unavailable].
	Refusal() error
	answer()
}

// Allowed is a check that lets the work go ahead. It grants nothing: the operation still checks
// the caller's permission.
type Allowed struct {
	// Limited is true when a quota is set for the client and meter: Remaining (what is left after
	// this quantity), Window and WindowEndsAt then describe the tightest window.
	Limited      bool
	Remaining    int64
	Window       Window
	WindowEndsAt time.Time
	// NotAsked is true when the platform could not be asked and the check was made with
	// [AllowWhenUnavailable].
	NotAsked bool
	// Cached is true when the answer came from the process's cache.
	Cached bool
}

// Exceeded is a check that would take the client over a quota: an expected outcome. From a route,
// return [Exceeded.Refusal] (429 QUOTA_EXCEEDED, Retry-After to the end of the window, the meter in
// the details); from a dispatch handler or a scheduled job, skip the work or ask to be run again
// after RetryAfter.
type Exceeded struct {
	Meter        string
	Quota, Used  int64
	Window       Window
	WindowEndsAt time.Time
	// RetryAfter is the wait from the check to the end of the window.
	RetryAfter time.Duration
	// Cached is true when the answer came from the process's cache.
	Cached bool
}

// Unavailable is a check the platform could not answer, made with [RefuseWhenUnavailable].
type Unavailable struct {
	Meter string
}

func (Allowed) answer()     {}
func (Exceeded) answer()    {}
func (Unavailable) answer() {}

// Refusal is nil: the work may go ahead.
func (Allowed) Refusal() error { return nil }

// Refusal is the *QuotaError a route returns: 429 QUOTA_EXCEEDED.
func (e Exceeded) Refusal() error { return &QuotaError{answer: e} }

// Refusal is the error a route returns: 503 UNAVAILABLE with Retry-After.
func (u Unavailable) Refusal() error { return &UnavailableError{Meter: u.Meter} }

// CodeQuotaExceeded is the error code of a check that would go over a quota.
const CodeQuotaExceeded = "QUOTA_EXCEEDED"

// QuotaError is an [Exceeded] answer as an HTTP failure: 429 QUOTA_EXCEEDED with the meter, the
// window and its end in the details, and Retry-After to the end of the window (it implements
// httpfw.ServiceError and httpfw.RetryAfterError). Neither the quota nor the usage is shown.
type QuotaError struct{ answer Exceeded }

func (e *QuotaError) Error() string {
	return "quota exceeded on " + e.answer.Meter + " for the " + string(e.answer.Window) + " window"
}

// Status is 429.
func (e *QuotaError) Status() int { return http.StatusTooManyRequests }

// Code is QUOTA_EXCEEDED.
func (e *QuotaError) Code() string { return CodeQuotaExceeded }

// Message is safe to show a caller.
func (e *QuotaError) Message() string {
	return "The quota for this is used up; try again when its window ends."
}

// Details name the meter, the window and the instant it ends.
func (e *QuotaError) Details() map[string]string {
	return map[string]string{
		"meter": e.answer.Meter, "window": string(e.answer.Window), "windowEndsAt": javafmt.Instant(e.answer.WindowEndsAt),
	}
}

// RetryAfter is the wait to the end of the window.
func (e *QuotaError) RetryAfter() time.Duration { return e.answer.RetryAfter }

// Answer returns the [Exceeded] answer.
func (e *QuotaError) Answer() Exceeded { return e.answer }

// UnavailableError is an [Unavailable] answer as an HTTP failure: 503 UNAVAILABLE with Retry-After
// (it implements httpfw.UnavailableError).
type UnavailableError struct{ Meter string }

func (e *UnavailableError) Error() string {
	return "the platform could not be asked for the quota of " + e.Meter
}

// Unavailable says the service is unavailable, with no known wait.
func (e *UnavailableError) Unavailable() (time.Duration, bool) { return 0, true }

// The outcomes of fw_usage_checks_total.
const (
	outcomeAllowed     = "allowed"
	outcomeExceeded    = "exceeded"
	outcomeUnavailable = "unavailable"
	cachedSuffix       = "_cached"
)

// Check asks whether the Context's client may use quantity of meter now (contract section 5). It
// is advisory, not a reservation: it reads the platform's counters as they are, so two checks at
// one moment may both be allowed and together go over, and usage is counted when its row is
// delivered, shortly after its commit. A limit that must hold exactly is state in the
// application's own aggregate, not a quota.
//
// The answer is cached in the process per client and meter for metering.check.cache-ttl (an
// exceeded answer at most until its window ends); a cached answer makes no request and no span.
// The platform is given metering.check.timeout; when it cannot answer, when is what the check
// does. With the log driver every check is allowed.
//
//	answer, err := meters.Check(ctx, cx, DocumentsRendered, int64(pages), metering.RefuseWhenUnavailable)
//	if err != nil {
//		return nil, err
//	}
//	if refusal := answer.Refusal(); refusal != nil {
//		return nil, refusal // 429 QUOTA_EXCEEDED or 503 UNAVAILABLE
//	}
//
// It fails, a bug in the application, for the zero Context, the platform's own context, a meter
// not given to [Declare], a quantity outside 1 to 1,000,000,000,000 and a when that is neither
// [AllowWhenUnavailable] nor [RefuseWhenUnavailable].
func (m *Meters) Check(ctx context.Context, cx fw.Context, meter Meter, quantity int64, when WhenUnavailable) (Answer, error) {
	if m == nil {
		return nil, errors.New("metering: Check on a nil *Meters (metering.Build)")
	}
	spec, err := m.declared(cx, meter)
	if err != nil {
		return nil, err
	}
	if quantity < MinQuantity || quantity > MaxQuantity {
		return nil, fmt.Errorf("metering: a quantity on '%s' is a whole number from %d to %d, not %d", spec.code, MinQuantity, MaxQuantity, quantity)
	}
	if when != AllowWhenUnavailable && when != RefuseWhenUnavailable {
		return nil, errors.New("metering: Check needs metering.AllowWhenUnavailable or metering.RefuseWhenUnavailable: what happens when the platform cannot be asked is chosen at each check")
	}
	ctx, span := trace.Start(ctx, "metering check",
		trace.String("fw.metering.meter", spec.code),
		trace.Int("fw.metering.quantity", quantity))
	defer span.End()
	if m.driver == DriverLog {
		m.count(spec.code, outcomeAllowed)
		return Allowed{}, nil
	}
	client := cx.Client().String()
	key := cacheKey{client: client, meter: spec.code}
	now := m.clock.Now()
	if a, ok := m.lookup(key, quantity, now); ok {
		m.answered(ctx, spec.code, client, a)
		return a, nil
	}
	reply, err := m.ask(ctx, Question{Meter: spec.code, Quantity: quantity, ClientCode: client})
	if err != nil {
		return m.unavailable(ctx, spec.code, client, when, err), nil
	}
	now = m.clock.Now()
	m.store(key, quantity, reply, now)
	a := answerOf(spec.code, reply, now, false)
	m.answered(ctx, spec.code, client, a)
	return a, nil
}

// ask calls the platform within metering.check.timeout.
func (m *Meters) ask(ctx context.Context, q Question) (Reply, error) {
	ctx, cancel := context.WithTimeout(ctx, m.timeout)
	defer cancel()
	return m.platform.Check(ctx, q)
}

func (m *Meters) unavailable(ctx context.Context, meter, client string, when WhenUnavailable, err error) Answer {
	m.count(meter, outcomeUnavailable)
	attrs := []any{slog.String("meter", meter), slog.String("client", client), slog.Bool("allowed", when == AllowWhenUnavailable)}
	if refused, ok := errors.AsType[*RefusedError](err); ok {
		// the platform does not hold the meter or will not check for this client: a bug, logged as one
		m.log.ErrorContext(ctx, "usage check refused by the platform; treated as unavailable",
			append(attrs, slog.Int("status", refused.Status), slog.String("code", refused.Code))...)
	} else {
		m.log.WarnContext(ctx, "usage check unavailable: the platform could not be asked",
			append(attrs, slog.String("error_type", fmt.Sprintf("%T", err)))...)
	}
	if when == AllowWhenUnavailable {
		return Allowed{NotAsked: true}
	}
	return Unavailable{Meter: meter}
}

// answered counts the answer and logs a refusal for quota at INFO, with the meter, the window and
// the client (never the reference: a check has none).
func (m *Meters) answered(ctx context.Context, meter, client string, a Answer) {
	switch a := a.(type) {
	case Allowed:
		m.count(meter, outcomeAllowed+suffix(a.Cached))
	case Exceeded:
		m.count(meter, outcomeExceeded+suffix(a.Cached))
		m.log.InfoContext(ctx, "usage check: quota exceeded", slog.String("meter", meter), slog.String("window", string(a.Window)),
			slog.String("client", client), slog.Bool("cached", a.Cached))
	case Unavailable:
		m.count(meter, outcomeUnavailable)
	}
}

func suffix(cached bool) string {
	if cached {
		return cachedSuffix
	}
	return ""
}

func (m *Meters) count(meter, outcome string) {
	if m.checks != nil {
		m.checks.With(meter, outcome).Inc()
	}
}

func answerOf(meter string, r Reply, now time.Time, cached bool) Answer {
	if r.Exceeded {
		return Exceeded{
			Meter: meter, Quota: r.Quota, Used: r.Used, Window: r.Window, WindowEndsAt: r.WindowEndsAt,
			RetryAfter: max(r.WindowEndsAt.Sub(now), 0), Cached: cached,
		}
	}
	if !r.Limited {
		return Allowed{Cached: cached}
	}
	return Allowed{Limited: true, Remaining: r.Remaining, Window: r.Window, WindowEndsAt: r.WindowEndsAt, Cached: cached}
}

// ---- the cache -------------------------------------------------------------------------------

// maxCacheEntries bounds the cache: when it is full, expired answers are dropped, then all.
const maxCacheEntries = 10_000

type cacheKey struct{ client, meter string }

// cached is a platform answer kept for a client and meter. headroom is what an allowed answer
// leaves for any quantity (quota minus used in the tightest window); an exceeded answer is kept
// with its window's quota and use.
type cached struct {
	until    time.Time
	reply    Reply
	headroom int64
}

// store keeps reply until the earlier of the time to live and, for an exceeded answer, the end of
// its window.
func (m *Meters) store(key cacheKey, quantity int64, r Reply, now time.Time) {
	if m.ttl <= 0 {
		return
	}
	until := now.Add(m.ttl)
	if r.Exceeded && r.WindowEndsAt.Before(until) {
		until = r.WindowEndsAt
	}
	if !until.After(now) {
		return
	}
	c := cached{until: until, reply: r}
	if !r.Exceeded && r.Limited {
		c.headroom = r.Remaining + quantity
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.cache) >= maxCacheEntries {
		for k, v := range m.cache {
			if !v.until.After(now) {
				delete(m.cache, k)
			}
		}
		if len(m.cache) >= maxCacheEntries {
			clear(m.cache)
		}
	}
	m.cache[key] = c
}

// lookup answers quantity from the cache when the kept answer decides it: an allowed answer with no
// quota, or with headroom for quantity; an exceeded answer whose window cannot take quantity
// either. Anything else is asked again.
func (m *Meters) lookup(key cacheKey, quantity int64, now time.Time) (Answer, bool) {
	if m.ttl <= 0 {
		return nil, false
	}
	m.mu.Lock()
	c, ok := m.cache[key]
	if ok && !c.until.After(now) {
		delete(m.cache, key)
		ok = false
	}
	m.mu.Unlock()
	if !ok {
		return nil, false
	}
	r := c.reply
	switch {
	case r.Exceeded:
		if r.Used > r.Quota-quantity {
			return answerOf(key.meter, r, now, true), true
		}
	case !r.Limited:
		return Allowed{Cached: true}, true
	case quantity <= c.headroom:
		return Allowed{Limited: true, Remaining: c.headroom - quantity, Window: r.Window, WindowEndsAt: r.WindowEndsAt, Cached: true}, true
	}
	return nil, false
}
