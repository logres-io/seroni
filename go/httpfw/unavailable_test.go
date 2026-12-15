package httpfw_test

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/httpclient"
	"seroni.logres.io/go/httpfw"
)

// unavail is an UnavailableError that is not a circuit refusal.
type unavail struct {
	wait time.Duration
	ok   bool
}

func (u unavail) Error() string                      { return "unavail" }
func (u unavail) Unavailable() (time.Duration, bool) { return u.wait, u.ok }

// both is a ServiceError that also says unavailable: the ServiceError wins.
type both struct{ unavail }

func (both) Status() int                { return 409 }
func (both) Code() string               { return "CONFLICT" }
func (both) Message() string            { return "conflict" }
func (both) Details() map[string]string { return nil }

// openCircuitError makes a real *httpclient.Error: a service that answers 500 trips a breaker of
// minimumAttempts 1, and the next request is refused.
func openCircuitError(t *testing.T, status int) error {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(status) }))
	t.Cleanup(srv.Close)
	clock := fwtest.NewClock(time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC))
	e, err := httpclient.NewEngine(httpclient.WithClock(clock))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.Close)
	p := httpclient.DefaultCircuitBreaker()
	p.MinimumAttempts, p.WindowSize = 1, 1
	u, _ := url.Parse(srv.URL)
	svc, err := e.Service("billing", u, httpclient.CircuitBreaker(p), httpclient.Retry(httpclient.NoRetry()))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Get("/x").Send(t.Context()); err != nil {
		t.Fatal(err)
	}
	clock.Advance(3200 * time.Millisecond) // 6.8 s left of the 10 s: rounds up to 7
	_, err = svc.Get("/x").Send(t.Context())
	if err == nil {
		t.Fatal("the breaker did not refuse")
	}
	return err
}

func TestAnUncaughtCircuitRefusalIsAnswered503UnavailableWithRetryAfter(t *testing.T) {
	t.Parallel()
	refusal := openCircuitError(t, 500)
	sink := &logSink{}
	rt := httpfw.NewRoutes("t")
	rt.Handle("GET /direct", func(http.ResponseWriter, *http.Request) error { return refusal })
	rt.Handle("GET /wrapped", func(http.ResponseWriter, *http.Request) error { return fmt.Errorf("loading the invoice: %w", refusal) })
	rt.Handle("GET /unknown", func(http.ResponseWriter, *http.Request) error { return unavail{ok: true} })
	rt.Handle("GET /sub-second", func(http.ResponseWriter, *http.Request) error { return unavail{wait: time.Millisecond, ok: true} })
	rt.Handle("GET /exact", func(http.ResponseWriter, *http.Request) error { return unavail{wait: 5 * time.Second, ok: true} })
	rt.Handle("GET /not-unavailable", func(http.ResponseWriter, *http.Request) error { return unavail{wait: time.Second} })
	rt.Handle("GET /service-error", func(http.ResponseWriter, *http.Request) error { return both{unavail{wait: time.Second, ok: true}} })
	d := compile(t, []httpfw.Option{httpfw.WithLogger(sink.logger())}, rt)

	const body = `{"error":"UNAVAILABLE","message":"a service this request needs is unavailable"}`
	for path, wantRetry := range map[string]string{"/direct": "7", "/wrapped": "7", "/unknown": "1", "/sub-second": "1", "/exact": "5"} {
		r := do(d, "GET", path, "")
		if r.status != 503 || r.body != body || r.header.Get("Retry-After") != wantRetry {
			t.Errorf("%s: %d %q Retry-After %q, want 503 %s %s", path, r.status, r.body, r.header.Get("Retry-After"), body, wantRetry)
		}
	}
	if logs := sink.String(); !strings.Contains(logs, "level=WARN") || !strings.Contains(logs, "correlation_id=") || !strings.Contains(logs, "circuit open") {
		t.Errorf("the cause is not logged at WARN with the correlation id:\n%s", logs)
	}
	if strings.Contains(sink.String(), "level=ERROR") {
		t.Errorf("an unavailable service is not an ERROR:\n%s", sink.String())
	}

	r := do(d, "GET", "/not-unavailable", "")
	if r.status != 500 || r.header.Get("Retry-After") != "" || !strings.Contains(r.body, `"INTERNAL"`) {
		t.Errorf("ok=false: %d %q", r.status, r.body)
	}
	r = do(d, "GET", "/service-error", "")
	if r.status != 409 || r.header.Get("Retry-After") != "" {
		t.Errorf("a ServiceError wins: %d %q", r.status, r.body)
	}
}

func TestOtherClientFailuresStay500Internal(t *testing.T) {
	t.Parallel()
	// a request that failed on its own (not refused) is an ordinary INTERNAL
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
	srv.Close() // nothing listens: a connect failure
	e, err := httpclient.NewEngine()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.Close)
	u, _ := url.Parse(srv.URL)
	svc, err := e.Service("billing", u, httpclient.Retry(httpclient.NoRetry()))
	if err != nil {
		t.Fatal(err)
	}
	_, connectErr := svc.Get("/x").Send(t.Context())
	if connectErr == nil {
		t.Fatal("expected a connect failure")
	}
	rt := httpfw.NewRoutes("t")
	rt.Handle("GET /connect", func(http.ResponseWriter, *http.Request) error { return connectErr })
	d := compile(t, nil, rt)
	r := do(d, "GET", "/connect", "")
	if r.status != 500 || r.header.Get("Retry-After") != "" || r.body != `{"error":"INTERNAL","message":"internal error"}` {
		t.Errorf("%d %q %q", r.status, r.header.Get("Retry-After"), r.body)
	}
}

func TestWriteErrorAnswersAnUnavailableErrorToo(t *testing.T) {
	t.Parallel()
	rec := newRecorder()
	httpfw.WriteError(rec, fmt.Errorf("wrapped: %w", unavail{wait: 2500 * time.Millisecond, ok: true}))
	if rec.Code != 503 || rec.Header().Get("Retry-After") != "3" ||
		rec.Body.String() != `{"error":"UNAVAILABLE","message":"a service this request needs is unavailable"}` {
		t.Errorf("%d %q %q", rec.Code, rec.Header().Get("Retry-After"), rec.Body.String())
	}
	rec = newRecorder()
	httpfw.WriteError(rec, unavail{})
	if rec.Code != 500 {
		t.Errorf("ok=false answered %d", rec.Code)
	}
	var _ httpfw.UnavailableError = (*httpclient.Error)(nil)
}

// later is a ServiceError that says when to try again (a quota used up until its window ends).
type later struct{ wait time.Duration }

func (later) Error() string               { return "later" }
func (later) Status() int                 { return 429 }
func (later) Code() string                { return "QUOTA_EXCEEDED" }
func (later) Message() string             { return "used up" }
func (later) Details() map[string]string  { return map[string]string{"meter": "orders:a:b:c"} }
func (l later) RetryAfter() time.Duration { return l.wait }

func TestARetryAfterErrorIsAnsweredWithItsEnvelopeAndRetryAfter(t *testing.T) {
	t.Parallel()
	rt := httpfw.NewRoutes("t")
	rt.Handle("GET /later", func(http.ResponseWriter, *http.Request) error {
		return fmt.Errorf("checking: %w", later{wait: 2669880 * time.Millisecond})
	})
	rt.Handle("GET /now", func(http.ResponseWriter, *http.Request) error { return later{} })
	d := compile(t, nil, rt)
	const body = `{"error":"QUOTA_EXCEEDED","message":"used up","details":{"meter":"orders:a:b:c"}}`
	for path, want := range map[string]string{"/later": "2670", "/now": "1"} {
		r := do(d, "GET", path, "")
		if r.status != 429 || r.body != body || r.header.Get("Retry-After") != want {
			t.Errorf("%s: %d %q Retry-After %q, want 429 %s %s", path, r.status, r.body, r.header.Get("Retry-After"), body, want)
		}
	}
	rec := newRecorder()
	httpfw.WriteError(rec, later{wait: 1500 * time.Millisecond})
	if rec.Code != 429 || rec.Header().Get("Retry-After") != "2" || rec.Body.String() != body {
		t.Errorf("WriteError: %d %q %q", rec.Code, rec.Header().Get("Retry-After"), rec.Body.String())
	}
}
