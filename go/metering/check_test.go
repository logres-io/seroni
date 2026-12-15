package metering_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/metering"
	"seroni.logres.io/go/metering/meteringtest"
)

// The check (contract section 5): advisory, cached per client and meter, the failure policy chosen
// at each call.

var monthEnd = time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)

func check(t *testing.T, e *env, meter metering.Meter, qty int64, when metering.WhenUnavailable) metering.Answer {
	t.Helper()
	a, err := e.meters.Check(t.Context(), e.cx, meter, qty, when)
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func TestCheckWithoutAQuotaIsAllowed(t *testing.T) {
	t.Parallel()
	e := newEnv(t, envOptions{})
	a := check(t, e, dispatched, 2, metering.RefuseWhenUnavailable)
	if a != (metering.Allowed{}) || a.Refusal() != nil {
		t.Fatalf("answer %+v", a)
	}
	q := e.platform.Questions()
	if len(q) != 1 || q[0] != (metering.Question{Meter: dispatched.Code(), Quantity: 2, ClientCode: "acme"}) {
		t.Fatalf("questions %+v", q)
	}
	if n := e.counter("fw_usage_checks_total", dispatched.Code(), "allowed"); n != 1 {
		t.Errorf("allowed checks %v", n)
	}
}

func TestCheckWithAQuotaReportsWhatRemains(t *testing.T) {
	t.Parallel()
	e := newEnv(t, envOptions{})
	e.platform.Answer("acme", dispatched.Code(), metering.Reply{Limited: true, Remaining: 259, Window: metering.WindowMonth, WindowEndsAt: monthEnd})
	a := check(t, e, dispatched, 1, metering.RefuseWhenUnavailable)
	want := metering.Allowed{Limited: true, Remaining: 259, Window: metering.WindowMonth, WindowEndsAt: monthEnd}
	if a != want {
		t.Fatalf("answer %+v, want %+v", a, want)
	}
}

func TestExceededIsA429WithRetryAfterToTheWindowsEnd(t *testing.T) {
	t.Parallel()
	e := newEnv(t, envOptions{})
	hourEnd := testNow.Truncate(time.Hour).Add(time.Hour) // 44m29.88s after the check
	e.platform.Answer("acme", dispatched.Code(), metering.Reply{Exceeded: true, Quota: 1000, Used: 1000, Window: metering.WindowHour, WindowEndsAt: hourEnd})
	a := check(t, e, dispatched, 1, metering.AllowWhenUnavailable)
	ex, ok := a.(metering.Exceeded)
	if !ok || ex.Quota != 1000 || ex.Used != 1000 || ex.Window != metering.WindowHour || ex.RetryAfter != hourEnd.Sub(testNow) {
		t.Fatalf("answer %+v", a)
	}
	w := httptest.NewRecorder()
	httpfw.WriteError(w, a.Refusal())
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") != "2670" {
		t.Errorf("status %d, Retry-After %q", w.Code, w.Header().Get("Retry-After"))
	}
	body := w.Body.String()
	for _, part := range []string{`"error":"QUOTA_EXCEEDED"`, `"meter":"orders:fulfilment:shipment:dispatched"`, `"window":"HOUR"`, `"windowEndsAt":"2026-12-04T11:00:00Z"`} {
		if !strings.Contains(body, part) {
			t.Errorf("body %s lacks %s", body, part)
		}
	}
	if strings.Contains(body, "1000") {
		t.Errorf("the quota or the use is shown: %s", body)
	}
	if !strings.Contains(e.logs.String(), "usage check: quota exceeded") || !strings.Contains(e.logs.String(), "window=HOUR") {
		t.Errorf("no INFO line for the refusal:\n%s", e.logs.String())
	}
}

func TestTheAnswerIsCachedPerClientAndMeter(t *testing.T) {
	t.Parallel()
	e := newEnv(t, envOptions{})
	e.platform.Answer("acme", dispatched.Code(), metering.Reply{Limited: true, Remaining: 9, Window: metering.WindowDay, WindowEndsAt: monthEnd})
	check(t, e, dispatched, 1, metering.RefuseWhenUnavailable) // headroom 10
	a := check(t, e, dispatched, 4, metering.RefuseWhenUnavailable)
	if a != (metering.Allowed{Limited: true, Remaining: 6, Window: metering.WindowDay, WindowEndsAt: monthEnd, Cached: true}) {
		t.Fatalf("cached answer %+v", a)
	}
	if n := len(e.platform.Questions()); n != 1 {
		t.Fatalf("%d questions, want 1 (the second was cached)", n)
	}
	// more than the cached answer leaves: asked again
	check(t, e, dispatched, 11, metering.RefuseWhenUnavailable)
	// another client and another meter: asked
	other := e.cx.ForClient(fw.MustClientID("globex"))
	if _, err := e.meters.Check(t.Context(), other, dispatched, 1, metering.RefuseWhenUnavailable); err != nil {
		t.Fatal(err)
	}
	check(t, e, rendered, 1, metering.RefuseWhenUnavailable)
	if n := len(e.platform.Questions()); n != 4 {
		t.Fatalf("%d questions, want 4", n)
	}
	// after the ten seconds of metering.check.cache-ttl: asked again
	e.clock.Advance(10 * time.Second)
	check(t, e, rendered, 1, metering.RefuseWhenUnavailable)
	if n := len(e.platform.Questions()); n != 5 {
		t.Fatalf("%d questions after the TTL, want 5", n)
	}
	if n := e.counter("fw_usage_checks_total", dispatched.Code(), "allowed_cached"); n != 1 {
		t.Errorf("allowed_cached %v", n)
	}
}

func TestAnExceededAnswerIsCachedAtMostUntilItsWindowEnds(t *testing.T) {
	t.Parallel()
	e := newEnv(t, envOptions{})
	ends := testNow.Add(3 * time.Second)
	e.platform.Answer("acme", dispatched.Code(), metering.Reply{Exceeded: true, Quota: 10, Used: 8, Window: metering.WindowHour, WindowEndsAt: ends})
	check(t, e, dispatched, 5, metering.RefuseWhenUnavailable)
	if a, ok := check(t, e, dispatched, 3, metering.RefuseWhenUnavailable).(metering.Exceeded); !ok || !a.Cached {
		t.Fatalf("3 more is over 10 too, from the cache: %+v", a)
	}
	check(t, e, dispatched, 2, metering.RefuseWhenUnavailable) // 8 + 2 fits the window: asked
	if n := len(e.platform.Questions()); n != 2 {
		t.Fatalf("%d questions, want 2", n)
	}
	e.clock.Advance(3 * time.Second) // the window has ended, well before the TTL
	check(t, e, dispatched, 5, metering.RefuseWhenUnavailable)
	if n := len(e.platform.Questions()); n != 3 {
		t.Fatalf("%d questions, want 3", n)
	}
	if n := e.counter("fw_usage_checks_total", dispatched.Code(), "exceeded_cached"); n != 1 {
		t.Errorf("exceeded_cached %v", n)
	}
}

func TestACacheTTLOfZeroKeepsNothing(t *testing.T) {
	t.Parallel()
	e := newEnv(t, envOptions{env: map[string]string{"METERING_CHECK_CACHE_TTL": "0s"}})
	check(t, e, dispatched, 1, metering.RefuseWhenUnavailable)
	check(t, e, dispatched, 1, metering.RefuseWhenUnavailable)
	if n := len(e.platform.Questions()); n != 2 {
		t.Fatalf("%d questions, want 2", n)
	}
}

func TestUnavailableIsDecidedByEachCheck(t *testing.T) {
	t.Parallel()
	e := newEnv(t, envOptions{})
	e.platform.Fail(errors.New("connection refused"))
	if a := check(t, e, dispatched, 1, metering.AllowWhenUnavailable); a != (metering.Allowed{NotAsked: true}) || a.Refusal() != nil {
		t.Fatalf("allow: %+v", a)
	}
	a := check(t, e, dispatched, 1, metering.RefuseWhenUnavailable)
	if a != (metering.Unavailable{Meter: dispatched.Code()}) {
		t.Fatalf("refuse: %+v", a)
	}
	w := httptest.NewRecorder()
	httpfw.WriteError(w, a.Refusal())
	if w.Code != http.StatusServiceUnavailable || !strings.Contains(w.Body.String(), `"error":"UNAVAILABLE"`) || w.Header().Get("Retry-After") == "" {
		t.Errorf("refusal answered %d %s", w.Code, w.Body.String())
	}
	if n := e.counter("fw_usage_checks_total", dispatched.Code(), "unavailable"); n != 2 {
		t.Errorf("unavailable %v, want 2", n)
	}
	if !strings.Contains(e.logs.String(), "level=WARN msg=\"usage check unavailable") {
		t.Errorf("no WARN line:\n%s", e.logs.String())
	}
	// an unavailable answer is not cached
	e.platform.Fail(nil)
	if a := check(t, e, dispatched, 1, metering.RefuseWhenUnavailable); a != (metering.Allowed{}) {
		t.Fatalf("after the outage: %+v", a)
	}
}

func TestARefusalByThePlatformIsUnavailableAndLoggedAsABug(t *testing.T) {
	t.Parallel()
	e := newEnv(t, envOptions{})
	e.platform.Fail(&metering.RefusedError{Status: 404, Code: "METER_NOT_FOUND"})
	if a := check(t, e, dispatched, 1, metering.AllowWhenUnavailable); a != (metering.Allowed{NotAsked: true}) {
		t.Fatalf("answer %+v", a)
	}
	if logs := e.logs.String(); !strings.Contains(logs, "level=ERROR") || !strings.Contains(logs, "code=METER_NOT_FOUND") {
		t.Errorf("no ERROR line naming the code:\n%s", logs)
	}
}

// blocking is a platform that never answers: the check gives up after metering.check.timeout.
type blocking struct{ *meteringtest.Platform }

func (blocking) Check(ctx context.Context, _ metering.Question) (metering.Reply, error) {
	<-ctx.Done()
	return metering.Reply{}, ctx.Err()
}

func TestACheckThatTakesLongerThanTheTimeoutIsUnavailable(t *testing.T) {
	t.Parallel()
	e := newEnv(t, envOptions{env: map[string]string{"METERING_CHECK_TIMEOUT": "50ms"}, platform: blocking{meteringtest.New("orders")}})
	start := time.Now()
	if a := check(t, e, dispatched, 1, metering.RefuseWhenUnavailable); a != (metering.Unavailable{Meter: dispatched.Code()}) {
		t.Fatalf("answer %+v", a)
	}
	if took := time.Since(start); took > 5*time.Second {
		t.Errorf("the check took %v", took)
	}
}

func TestCheckRefusesWhatIsABug(t *testing.T) {
	t.Parallel()
	e := newEnv(t, envOptions{})
	for name, tc := range map[string]struct {
		cx    fw.Context
		meter metering.Meter
		qty   int64
		when  metering.WhenUnavailable
		want  string
	}{
		"no policy":        {cx: e.cx, meter: dispatched, qty: 1, want: "chosen at each check"},
		"unknown policy":   {cx: e.cx, meter: dispatched, qty: 1, when: 7, want: "chosen at each check"},
		"platform context": {cx: fw.ContextFor(fw.PlatformClient), meter: dispatched, qty: 1, when: metering.AllowWhenUnavailable, want: "always for a client"},
		"zero quantity":    {cx: e.cx, meter: dispatched, qty: 0, when: metering.AllowWhenUnavailable, want: "from 1 to"},
		"undeclared meter": {cx: e.cx, meter: metering.NewMeter("orders:a:b:c", "count", "C", ""), qty: 1, when: metering.AllowWhenUnavailable, want: "not given"},
	} {
		t.Run(name, func(t *testing.T) {
			if a, err := e.meters.Check(t.Context(), tc.cx, tc.meter, tc.qty, tc.when); err == nil || a != nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("Check = %v, %v; want an error containing %q", a, err, tc.want)
			}
		})
	}
	if n := len(e.platform.Questions()); n != 0 {
		t.Errorf("%d questions asked", n)
	}
}
