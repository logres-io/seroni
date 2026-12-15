package httpclient_test

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/httpclient"
)

// tripAfter is the default policy with a breaker that judges a single attempt, so one failure
// opens it; the open period is the default 10 s, read from the harness's pinned clock.
func tripAfter(n int) httpclient.CircuitBreakerPolicy {
	p := httpclient.DefaultCircuitBreaker()
	p.MinimumAttempts, p.WindowSize = n, n
	return p
}

type circuitLog struct {
	mu      sync.Mutex
	changes []httpclient.CircuitChange
	refused int
}

func (c *circuitLog) CircuitChanged(ch httpclient.CircuitChange) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.changes = append(c.changes, ch)
}

func (c *circuitLog) CircuitRefused(string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.refused++
}

func circuitOpenError(t *testing.T, err error) *httpclient.Error {
	t.Helper()
	he, ok := errors.AsType[*httpclient.Error](err)
	if !ok || he.Kind != httpclient.KindCircuitOpen {
		t.Fatalf("expected a circuit_open error, got %v", err)
	}
	return he
}

func TestAFailingServiceTripsTheBreakerAndLaterAttemptsAreRefusedWithoutAConnection(t *testing.T) {
	h := newHarness(t)
	h.f.on("/v1/a", status(500, ""))
	obs := &circuitLog{}
	s := h.service(httpclient.Retry(httpclient.NoRetry()), httpclient.CircuitBreaker(tripAfter(1)), httpclient.WithCircuitObserver(obs))

	if got := send(t, s.Get("/a")).Status(); got != 500 {
		t.Fatalf("status %d", got)
	}
	if s.Circuit().State() != httpclient.CircuitOpen {
		t.Fatalf("state %v", s.Circuit().State())
	}
	h.clock.Advance(4 * time.Second)
	_, err := s.Get("/a").Send(t.Context())
	he := circuitOpenError(t, err)
	if wait, ok := he.RetryAfter(); !ok || wait != 6*time.Second {
		t.Errorf("RetryAfter %v %v", wait, ok)
	}
	if wait, ok := he.Unavailable(); !ok || wait != 6*time.Second {
		t.Errorf("Unavailable %v %v", wait, ok)
	}
	if he.Error() != "orders GET /a: circuit open" || he.Kind.String() != "circuit_open" {
		t.Errorf("message %q kind %q", he.Error(), he.Kind)
	}
	if n := h.f.count("/v1/a"); n != 1 {
		t.Errorf("the server saw %d requests, want 1", n)
	}
	// ReceiveJSON raises it unchanged, and the refusal is not an observed attempt
	_, err = httpclient.ReceiveJSON[order](t.Context(), s.Get("/a"))
	_ = circuitOpenError(t, err)
	if got := h.seen.get(); len(got) != 1 {
		t.Errorf("attempts observed: %v", got)
	}
	if obs.refused != 2 || len(obs.changes) != 1 || obs.changes[0].To != httpclient.CircuitOpen ||
		obs.changes[0].Attempts != 1 || obs.changes[0].Failures != 1 || obs.changes[0].OpenFor != 10*time.Second {
		t.Errorf("observer: refused %d changes %+v", obs.refused, obs.changes)
	}
	// an ordinary error is not a circuit refusal
	if _, ok := (&httpclient.Error{Kind: httpclient.KindTimeout}).RetryAfter(); ok {
		t.Error("RetryAfter ok for a timeout")
	}
	if _, ok := (&httpclient.Error{Kind: httpclient.KindTimeout}).Unavailable(); ok {
		t.Error("Unavailable ok for a timeout")
	}
}

func TestRetriesStopAtTheRefusalAndReturnTheLastResponse(t *testing.T) {
	h := newHarness(t)
	h.f.on("/v1/a", status(503, "down"))
	s := h.service(httpclient.CircuitBreaker(tripAfter(2))) // default retry: three attempts on 503
	resp := send(t, s.Get("/a"))
	if resp.Status() != 503 || string(resp.Bytes()) != "down" {
		t.Fatalf("the caller sees the service's own answer: %d %q", resp.Status(), resp.Bytes())
	}
	if n := h.f.count("/v1/a"); n != 2 {
		t.Errorf("the server saw %d requests, want 2 (the third attempt was refused)", n)
	}
	if len(h.waited()) != 2 {
		t.Errorf("the backoff before the refused attempt is kept: waits %v", h.waited())
	}
	// the next request starts refused
	_ = circuitOpenError(t, errOf(s.Get("/a").Send(t.Context())))
}

func errOf(_ *httpclient.Response, err error) error { return err }

func TestRetriesStopAtTheRefusalAndReturnTheLastFailure(t *testing.T) {
	h := newHarness(t)
	h.f.srv.Close() // nothing listens: connect failures
	s := h.service(httpclient.CircuitBreaker(tripAfter(2)))
	_, err := s.Get("/a").Send(t.Context())
	if he, ok := errors.AsType[*httpclient.Error](err); !ok || he.Kind != httpclient.KindConnect {
		t.Fatalf("the caller sees the last failure, not a breaker error: %v", err)
	}
	if got := len(h.seen.get()); got != 2 {
		t.Errorf("attempts %d, want 2", got)
	}
	_ = circuitOpenError(t, errOf(s.Get("/a").Send(t.Context())))
}

func TestARefusalIsNeverRetried(t *testing.T) {
	h := newHarness(t)
	h.f.on("/v1/a", status(500, ""))
	s := h.service(httpclient.CircuitBreaker(tripAfter(1)))
	send(t, s.Get("/a"))
	_ = circuitOpenError(t, errOf(s.Get("/a").Send(t.Context())))
	if len(h.waited()) != 0 {
		t.Errorf("a refusal waited: %v", h.waited())
	}
}

func TestA401RepeatTakesAPermitToo(t *testing.T) {
	h := newHarness(t)
	h.f.onScript("/v1/a", func(_ recorded, n int) answer {
		if n == 3 { // the request after the trip: 401 then 200
			return status(401, "")
		}
		if n == 1 {
			return status(500, "")
		}
		return ok("{}")
	})
	p := tripAfter(1)
	p.SuccessesToClose = 2
	s := h.service(httpclient.CircuitBreaker(p), httpclient.Retry(httpclient.NoRetry()),
		httpclient.WithAuth(httpclient.BearerRefreshing(httpclient.Static("t"), func() {})))
	send(t, s.Get("/a")) // 500: open
	h.clock.Advance(11 * time.Second)
	send(t, s.Get("/a")) // probe 1: 200, one success of two
	if s.Circuit().State() != httpclient.CircuitHalfOpen {
		t.Fatalf("state %v", s.Circuit().State())
	}
	if got := send(t, s.Get("/a")).Status(); got != 200 { // probe 2 is the 401, the repeat is the 200
		t.Fatalf("status %d", got)
	}
	// one request, two exchanges, two permits: the second success closed it
	if s.Circuit().State() != httpclient.CircuitClosed {
		t.Fatalf("the repeat did not take a permit: %v", s.Circuit().State())
	}
	if n := h.f.count("/v1/a"); n != 4 {
		t.Errorf("server saw %d", n)
	}
}

func TestA429AndACallersCancellationAreNeutral(t *testing.T) {
	h := newHarness(t)
	h.f.on("/v1/limited", status(429, ""))
	h.f.on("/v1/slow", ok("{}").delayed(2*time.Second))
	h.f.on("/v1/fine", ok("{}"))
	s := h.service(httpclient.CircuitBreaker(tripAfter(1)), httpclient.Retry(httpclient.NoRetry()))
	for range 5 {
		if send(t, s.Get("/limited")).Status() != 429 {
			t.Fatal("not 429")
		}
	}
	if s.Circuit().State() != httpclient.CircuitClosed {
		t.Fatalf("429 tripped it: %v", s.Circuit().State())
	}
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	_, err := s.Get("/slow").Send(ctx)
	if he, ok := errors.AsType[*httpclient.Error](err); !ok || he.Kind != httpclient.KindCanceled {
		t.Fatalf("expected canceled: %v", err)
	}
	if s.Circuit().State() != httpclient.CircuitClosed {
		t.Fatalf("cancellation tripped it: %v", s.Circuit().State())
	}
	if send(t, s.Get("/fine")).Status() != 200 {
		t.Fatal("not 200")
	}
	// a client error is the service answering
	h.f.on("/v1/missing", status(404, ""))
	send(t, s.Get("/missing"))
	if s.Circuit().State() != httpclient.CircuitClosed {
		t.Fatalf("404 tripped it: %v", s.Circuit().State())
	}
}

func TestHalfOpenAdmitsOneProbeUnderConcurrency(t *testing.T) {
	h := newHarness(t)
	release := make(chan struct{})
	arrived := make(chan struct{}, 64)
	h.f.on("/v1/boom", status(500, ""))
	h.f.onScript("/v1/probe", func(recorded, int) answer {
		arrived <- struct{}{}
		<-release
		return ok("{}")
	})
	s := h.service(httpclient.CircuitBreaker(tripAfter(1)), httpclient.Retry(httpclient.NoRetry()))
	send(t, s.Get("/boom"))
	h.clock.Advance(11 * time.Second)

	const callers = 20
	type res struct {
		status int
		err    error
	}
	results := make(chan res, callers)
	var wg sync.WaitGroup
	for range callers {
		wg.Go(func() {
			resp, err := s.Get("/probe").Send(t.Context())
			if err != nil {
				results <- res{err: err}
				return
			}
			results <- res{status: resp.Status()}
		})
	}
	<-arrived // the probe is at the server
	refused := 0
	for range callers - 1 {
		r := <-results // the others are refused at once, while the probe is held
		he := circuitOpenError(t, r.err)
		if _, ok := he.RetryAfter(); ok {
			t.Error("a refusal with every probe slot taken knows no wait")
		}
		refused++
	}
	close(release)
	wg.Wait()
	if r := <-results; r.err != nil || r.status != 200 {
		t.Errorf("the probe: %+v", r)
	}
	if n := h.f.count("/v1/probe"); n != 1 || refused != callers-1 {
		t.Errorf("server saw %d probes, %d refused", n, refused)
	}
}

func TestItClosesAfterSuccessesToCloseAndOpensAgainOnAProbeFailure(t *testing.T) {
	h := newHarness(t)
	var mu sync.Mutex
	healthy := false
	h.f.onScript("/v1/a", func(recorded, int) answer {
		mu.Lock()
		defer mu.Unlock()
		if healthy {
			return ok("{}")
		}
		return status(502, "")
	})
	obs := &circuitLog{}
	s := h.service(httpclient.CircuitBreaker(tripAfter(1)), httpclient.Retry(httpclient.NoRetry()), httpclient.WithCircuitObserver(obs))
	send(t, s.Get("/a"))
	h.clock.Advance(11 * time.Second)
	send(t, s.Get("/a")) // probe fails: open again, for 20 s
	_ = circuitOpenError(t, errOf(s.Get("/a").Send(t.Context())))
	mu.Lock()
	healthy = true
	mu.Unlock()
	h.clock.Advance(19 * time.Second)
	_ = circuitOpenError(t, errOf(s.Get("/a").Send(t.Context())))
	h.clock.Advance(2 * time.Second)
	for i, want := range []httpclient.CircuitState{httpclient.CircuitHalfOpen, httpclient.CircuitHalfOpen, httpclient.CircuitClosed} {
		send(t, s.Get("/a"))
		if got := s.Circuit().State(); got != want {
			t.Fatalf("after probe %d: %v, want %v", i+1, got, want)
		}
	}
	var seq []string
	for _, c := range obs.changes {
		seq = append(seq, c.From.String()+">"+c.To.String())
	}
	if got := strings.Join(seq, " "); got != "CLOSED>OPEN OPEN>HALF_OPEN HALF_OPEN>OPEN OPEN>HALF_OPEN HALF_OPEN>CLOSED" {
		t.Errorf("changes: %s", got)
	}
	if obs.changes[2].OpenFor != 20*time.Second {
		t.Errorf("second open period %v", obs.changes[2].OpenFor)
	}
}

func TestResetClosesAnOpenBreakerAndIgnoresOutstandingPermits(t *testing.T) {
	h := newHarness(t)
	h.f.on("/v1/a", status(500, ""))
	obs := &circuitLog{}
	s := h.service(httpclient.CircuitBreaker(tripAfter(1)), httpclient.Retry(httpclient.NoRetry()), httpclient.WithCircuitObserver(obs))
	send(t, s.Get("/a"))
	s.Circuit().Reset()
	if s.Circuit().State() != httpclient.CircuitClosed {
		t.Fatal("reset did not close")
	}
	if last := obs.changes[len(obs.changes)-1]; !last.Reset || last.To != httpclient.CircuitClosed {
		t.Errorf("reset not observed: %+v", last)
	}
	if got := send(t, s.Get("/a")).Status(); got != 500 { // reached the server again
		t.Fatalf("status %d", got)
	}
}

func TestNoCircuitBreakerNeverRefuses(t *testing.T) {
	h := newHarness(t)
	h.f.on("/v1/a", status(500, ""))
	for _, s := range []*httpclient.Service{
		h.service(httpclient.Retry(httpclient.NoRetry())),
		h.service(httpclient.Retry(httpclient.NoRetry()), httpclient.CircuitBreaker(httpclient.NoCircuitBreaker())),
	} {
		for range 30 {
			if send(t, s.Get("/a")).Status() != 500 {
				t.Fatal("not 500")
			}
		}
		if s.Circuit().State() != httpclient.CircuitClosed {
			t.Fatalf("state %v", s.Circuit().State())
		}
		s.Circuit().Reset()
	}
	if n := h.f.count("/v1/a"); n != 60 {
		t.Errorf("server saw %d", n)
	}
}

func TestACircuitBreakerPolicyOutOfRangeFailsWhenTheClientIsBuilt(t *testing.T) {
	h := newHarness(t)
	for name, mutate := range map[string]func(*httpclient.CircuitBreakerPolicy){
		"failureRateThreshold": func(p *httpclient.CircuitBreakerPolicy) { p.FailureRateThreshold = 101 },
		"minimumAttempts":      func(p *httpclient.CircuitBreakerPolicy) { p.MinimumAttempts = 0 },
		"windowSize":           func(p *httpclient.CircuitBreakerPolicy) { p.WindowSize = 5 },
		"windowAge":            func(p *httpclient.CircuitBreakerPolicy) { p.WindowAge = time.Millisecond },
		"openDuration":         func(p *httpclient.CircuitBreakerPolicy) { p.OpenDuration = time.Millisecond },
		"maxOpenDuration":      func(p *httpclient.CircuitBreakerPolicy) { p.MaxOpenDuration = time.Second },
		"halfOpenProbes":       func(p *httpclient.CircuitBreakerPolicy) { p.HalfOpenProbes = 101 },
		"successesToClose":     func(p *httpclient.CircuitBreakerPolicy) { p.SuccessesToClose = 0 },
		"failureStatuses":      func(p *httpclient.CircuitBreakerPolicy) { p.FailureStatuses = []int{404} },
	} {
		p := httpclient.DefaultCircuitBreaker()
		mutate(&p)
		_, err := h.engine.Service("orders", h.f.base("/v1"), httpclient.CircuitBreaker(p))
		if err == nil || !strings.Contains(err.Error(), name) || !strings.Contains(err.Error(), "service orders") {
			t.Errorf("%s: %v", name, err)
		}
	}
	// the zero value is not a policy
	if _, err := h.engine.Service("orders", h.f.base("/v1"), httpclient.CircuitBreaker(httpclient.CircuitBreakerPolicy{})); err == nil {
		t.Error("the zero policy was accepted")
	}
	if _, err := h.engine.Service("orders", h.f.base("/v1"), httpclient.CircuitBreaker(httpclient.DefaultCircuitBreaker())); err != nil {
		t.Error(err)
	}
}

func TestAnAuthFailureNeverReachesTheBreaker(t *testing.T) {
	h := newHarness(t)
	h.f.on("/v1/a", ok("{}"))
	obs := &circuitLog{}
	failing := httpclient.Bearer(func(context.Context) (string, error) { return "", errors.New("no token") })
	s := h.service(httpclient.CircuitBreaker(tripAfter(1)), httpclient.WithAuth(failing), httpclient.WithCircuitObserver(obs))
	for range 3 {
		if _, err := s.Get("/a").Send(t.Context()); kindOf(err) != httpclient.KindAuth {
			t.Fatalf("expected an auth failure: %v", err)
		}
	}
	if s.Circuit().State() != httpclient.CircuitClosed || obs.refused != 0 || len(obs.changes) != 0 {
		t.Errorf("state %v refused %d changes %v", s.Circuit().State(), obs.refused, obs.changes)
	}
}
