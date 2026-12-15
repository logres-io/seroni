package concurrency

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/ratelimit"
)

var epoch = time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)

const (
	overloaded = `{"error":"OVERLOADED","message":"the service is busy, try again shortly"}`
	perKeyBody = `{"error":"CONCURRENCY_LIMITED","message":"too many concurrent requests"}`
)

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

type reply struct {
	status int
	h      http.Header
	body   string
}

// rig serves GET /x behind the middleware; the handler reports its entry on entered and then
// blocks until a token arrives on gate (or the test closes it).
type rig struct {
	t       *testing.T
	l       *Limiter
	d       *httpfw.Dispatcher
	entered chan string
	gate    chan struct{}
}

func newRig(t *testing.T, p Policy, drain <-chan struct{}, opts ...Option) *rig {
	t.Helper()
	l := must(New("api", p))
	mw := must(Middleware(l, opts...))
	g := &rig{t: t, l: l, entered: make(chan string, 1000), gate: make(chan struct{}, 1000)}
	rt := httpfw.NewRoutes("test")
	rt.Handle("GET /x", func(w http.ResponseWriter, r *http.Request) error {
		id := r.URL.Query().Get("id")
		g.entered <- id
		if id == "boom" {
			panic("boom")
		}
		<-g.gate
		httpfw.Text(w, 200, "ok")
		return nil
	}, httpfw.With(mw))
	dopts := []httpfw.Option{}
	if drain != nil {
		dopts = append(dopts, httpfw.WithDrain(drain))
	}
	g.d = must(httpfw.Compile([]*httpfw.Routes{rt}, dopts...))
	t.Cleanup(func() { close(g.gate) }) // lets any handler still blocked finish
	return g
}

// start sends a request on a goroutine and returns the channel its reply arrives on.
func (g *rig) start(ctx context.Context, id string, headers ...string) <-chan reply {
	out := make(chan reply, 1)
	r := httptest.NewRequestWithContext(ctx, http.MethodGet, "/x?id="+id, nil)
	for i := 0; i+1 < len(headers); i += 2 {
		r.Header.Set(headers[i], headers[i+1])
	}
	go func() {
		rec := httptest.NewRecorder()
		g.d.ServeHTTP(rec, r)
		b, _ := io.ReadAll(rec.Result().Body)
		out <- reply{rec.Code, rec.Result().Header, string(b)}
	}()
	return out
}

// waitEntered waits for the handler of the named request to start.
func (g *rig) waitEntered(want string) {
	g.t.Helper()
	select {
	case got := <-g.entered:
		if got != want {
			g.t.Fatalf("handler entered by %q, want %q", got, want)
		}
	case <-time.After(5 * time.Second):
		g.t.Fatalf("handler of %q never ran", want)
	}
}

func (g *rig) counts() (running, queued int) {
	g.l.mu.Lock()
	defer g.l.mu.Unlock()
	return g.l.running, g.l.queue.Len()
}

// waitCounts waits until the limiter holds exactly these counts.
func (g *rig) waitCounts(running, queued int) {
	g.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		r, q := g.counts()
		if r == running && q == queued {
			return
		}
		if time.Now().After(deadline) {
			g.t.Fatalf("counts running=%d queued=%d, want %d and %d", r, q, running, queued)
		}
		time.Sleep(time.Millisecond)
	}
}

func recv(t *testing.T, c <-chan reply) reply {
	t.Helper()
	select {
	case r := <-c:
		return r
	case <-time.After(5 * time.Second):
		t.Fatal("no reply")
		return reply{}
	}
}

func noReply(t *testing.T, c <-chan reply) {
	t.Helper()
	select {
	case r := <-c:
		t.Fatalf("unexpected reply %d %s", r.status, r.body)
	default:
	}
}

func counterValue(reg *metrics.Registry, name string, labels ...string) float64 {
	return sample(reg, name, labels...).Value
}

func sample(reg *metrics.Registry, name string, labels ...string) metrics.Sample {
	for _, f := range reg.Snapshot().Families {
		if f.Name != name {
			continue
		}
		for _, s := range f.Samples {
			if strings.Join(s.LabelValues, ",") == strings.Join(labels, ",") {
				return s
			}
		}
	}
	return metrics.Sample{}
}

func TestMaxConcurrentRunMaxQueuedWaitAndTheNextIs503AtOnce(t *testing.T) {
	g := newRig(t, Policy{MaxConcurrent: 2, MaxQueued: 2, MaxWait: time.Minute / 2}, nil)
	var all []<-chan reply
	for _, id := range []string{"r1", "r2"} {
		all = append(all, g.start(t.Context(), id))
		g.waitEntered(id)
	}
	g.waitCounts(2, 0)
	for i, id := range []string{"q1", "q2"} {
		all = append(all, g.start(t.Context(), id))
		g.waitCounts(2, i+1)
	}
	over := recv(t, g.start(t.Context(), "over"))
	if over.status != 503 || over.body != overloaded || over.h.Get("Retry-After") != "1" {
		t.Fatalf("overflow: %d %s %v", over.status, over.body, over.h)
	}
	if over.h.Get("Content-Type") != "application/json" {
		t.Fatalf("content type %q", over.h.Get("Content-Type"))
	}
	for _, c := range all {
		noReply(t, c)
	}
	for range 4 {
		g.gate <- struct{}{}
	}
	for _, c := range all {
		if r := recv(t, c); r.status != 200 {
			t.Fatalf("status %d", r.status)
		}
	}
	g.waitCounts(0, 0)
}

func TestQueuedRequestsRunInFirstInFirstOutOrder(t *testing.T) {
	g := newRig(t, Policy{MaxConcurrent: 1, MaxQueued: 5, MaxWait: time.Minute / 2}, nil)
	first := g.start(t.Context(), "r")
	g.waitEntered("r")
	order := []string{"a", "b", "c", "d", "e"}
	var cs []<-chan reply
	for i, id := range order {
		cs = append(cs, g.start(t.Context(), id))
		g.waitCounts(1, i+1)
	}
	g.gate <- struct{}{}
	recv(t, first)
	for _, id := range order {
		g.waitEntered(id)
		g.gate <- struct{}{}
	}
	for _, c := range cs {
		recv(t, c)
	}
}

func TestAQueuedRequestWaitingPastMaxWaitIs503(t *testing.T) {
	reg := must(metrics.NewRegistry())
	g := newRig(t, Policy{MaxConcurrent: 1, MaxQueued: 1, MaxWait: 20 * time.Millisecond}, nil, WithMetrics(reg))
	g.start(t.Context(), "r")
	g.waitEntered("r")
	late := recv(t, g.start(t.Context(), "late"))
	if late.status != 503 || late.body != overloaded || late.h.Get("Retry-After") != "1" {
		t.Fatalf("late: %d %s %v", late.status, late.body, late.h)
	}
	g.waitCounts(1, 0)
	if n := counterValue(reg, "fw_http_concurrency_rejected_total", "api", "wait_timeout"); n != 1 {
		t.Fatalf("wait_timeout = %v", n)
	}
	// the handler never ran for it
	select {
	case id := <-g.entered:
		t.Fatalf("handler ran for %q", id)
	default:
	}
}

func TestNoQueueRefusesAtOnceAndZeroMeansTheDefault(t *testing.T) {
	g := newRig(t, Policy{MaxConcurrent: 1, MaxQueued: NoQueue}, nil)
	g.start(t.Context(), "r")
	g.waitEntered("r")
	if r := recv(t, g.start(t.Context(), "x")); r.status != 503 {
		t.Fatalf("status %d", r.status)
	}
	if p := must(New("a", Policy{MaxConcurrent: 7})).Policy(); p.MaxQueued != 7 || p.MaxWait != time.Second {
		t.Fatalf("defaults: %+v", p)
	}
	if p := must(New("a", Policy{MaxConcurrent: 7, MaxQueued: NoQueue})).Policy(); p.MaxQueued != 0 || p.MaxWait != 0 {
		t.Fatalf("no queue: %+v", p)
	}
}

func TestPolicyAndNameValidation(t *testing.T) {
	bad := []Policy{
		{},
		{MaxConcurrent: -1},
		{MaxConcurrent: 100_001},
		{MaxConcurrent: 1, MaxQueued: -2},
		{MaxConcurrent: 1, MaxQueued: 100_001},
		{MaxConcurrent: 1, MaxWait: -time.Second},
		{MaxConcurrent: 1, MaxWait: 61 * time.Second},
		{MaxConcurrent: 1, MaxWait: time.Microsecond},
	}
	for _, p := range bad {
		if _, err := New("api", p); err == nil {
			t.Errorf("policy %+v accepted", p)
		}
	}
	if _, err := New("api", Policy{MaxConcurrent: 100_000, MaxQueued: 100_000, MaxWait: 60 * time.Second}); err != nil {
		t.Errorf("limits rejected: %v", err)
	}
	if _, err := New("api", Policy{MaxConcurrent: 1, MaxQueued: NoQueue, MaxWait: time.Hour}); err != nil {
		t.Errorf("maxWait must be ignored without a queue: %v", err)
	}
	for _, n := range []string{"", "Api", "1a", "a b", strings.Repeat("a", 64)} {
		if _, err := New(n, Policy{MaxConcurrent: 1}); err == nil {
			t.Errorf("name %q accepted", n)
		}
	}
	if _, err := New(strings.Repeat("a", 63), Policy{MaxConcurrent: 1}); err != nil {
		t.Errorf("63 characters rejected: %v", err)
	}
}

func TestPerKeyCapAnswers429WhileOtherKeysStillRun(t *testing.T) {
	reg := must(metrics.NewRegistry())
	keys := ratelimit.Header("X-Tenant")
	g := newRig(t, Policy{MaxConcurrent: 2, MaxQueued: 2, MaxWait: time.Minute / 2}, nil, PerKey(keys, 2), WithMetrics(reg))
	var cs []<-chan reply
	cs = append(cs, g.start(t.Context(), "a1", "X-Tenant", "a"))
	g.waitEntered("a1")
	cs = append(cs, g.start(t.Context(), "a2", "X-Tenant", "a"))
	g.waitEntered("a2")
	cs = append(cs, g.start(t.Context(), "b1", "X-Tenant", "b")) // queued: permits are taken
	g.waitCounts(2, 1)
	// tenant a holds two (running), so a third is 429 even though the queue has room
	r := recv(t, g.start(t.Context(), "a3", "X-Tenant", "a"))
	if r.status != 429 || r.body != perKeyBody || r.h.Get("Retry-After") != "1" {
		t.Fatalf("a3: %d %s %v", r.status, r.body, r.h)
	}
	// tenant b's second (queued) is fine, its third is not: the cap counts running and queued
	cs = append(cs, g.start(t.Context(), "b2", "X-Tenant", "b"))
	g.waitCounts(2, 2)
	if r := recv(t, g.start(t.Context(), "b3", "X-Tenant", "b")); r.status != 429 {
		t.Fatalf("b3: %d", r.status)
	}
	if n := counterValue(reg, "fw_http_concurrency_rejected_total", "api", "per_key"); n != 2 {
		t.Fatalf("per_key = %v", n)
	}
	for range 4 {
		g.gate <- struct{}{}
	}
	for _, c := range cs {
		recv(t, c)
	}
	g.waitCounts(0, 0)
}

func TestAKeysEntryExistsOnlyWhileItHoldsSomething(t *testing.T) {
	m := &mw{cfg: mwConfig{perKey: 2}, held: map[string]int{}}
	first, second, third := m.take("a"), m.take("a"), m.take("a")
	if !first || !second || third {
		t.Fatal("cap of 2 not enforced")
	}
	m.drop("a")
	m.drop("a")
	if len(m.held) != 0 {
		t.Fatalf("entries left: %v", m.held)
	}
}

func TestAKeylessRequestSharesTheBucketAndALongKeyIsHashed(t *testing.T) {
	none := func(*http.Request) string { return "" }
	r := httptest.NewRequest(http.MethodGet, "/x", nil)
	if got := resolveKey(none, r); got != "-" {
		t.Fatalf("empty key = %q", got)
	}
	long := strings.Repeat("k", 201)
	got := resolveKey(func(*http.Request) string { return long }, r)
	if !strings.HasPrefix(got, "sha256:") || len(got) != len("sha256:")+64 {
		t.Fatalf("long key = %q", got)
	}
	if got := resolveKey(func(*http.Request) string { return strings.Repeat("k", 200) }, r); len(got) != 200 {
		t.Fatalf("200-char key changed: %q", got)
	}
	// two keyless requests share the "-" bucket: with a cap of 1 the second is refused
	g := newRig(t, Policy{MaxConcurrent: 5}, nil, PerKey(none, 1))
	g.start(t.Context(), "a")
	g.waitEntered("a")
	if r := recv(t, g.start(t.Context(), "b")); r.status != 429 {
		t.Fatalf("second keyless request: %d", r.status)
	}
}

func TestPerKeyCapMustBeInRange(t *testing.T) {
	l := must(New("api", Policy{MaxConcurrent: 2, MaxQueued: 3}))
	for _, n := range []int{0, -1, 6} {
		if _, err := Middleware(l, PerKey(ratelimit.ClientAddress(), n)); err == nil {
			t.Errorf("cap %d accepted", n)
		}
	}
	if _, err := Middleware(l, PerKey(ratelimit.ClientAddress(), 5)); err != nil {
		t.Errorf("cap 5 rejected: %v", err)
	}
	if _, err := Middleware(nil); err == nil {
		t.Error("nil limiter accepted")
	}
}

func TestAPanickingHandlerReleasesItsPermit(t *testing.T) {
	g := newRig(t, Policy{MaxConcurrent: 1, MaxQueued: NoQueue}, nil, PerKey(ratelimit.ClientAddress(), 1))
	r := recv(t, g.start(t.Context(), "boom"))
	if r.status != 500 { // httpfw's own recovery answers 500 INTERNAL once the panic has passed the limiter
		t.Fatalf("panic answered %d", r.status)
	}
	g.waitEntered("boom")
	g.waitCounts(0, 0)
	ok := g.start(t.Context(), "after")
	g.waitEntered("after")
	g.gate <- struct{}{}
	if r := recv(t, ok); r.status != 200 {
		t.Fatalf("after the panic: %d", r.status)
	}
}

func TestACancelledQueuedRequestLeavesTheQueueAndIsCounted(t *testing.T) {
	reg := must(metrics.NewRegistry())
	g := newRig(t, Policy{MaxConcurrent: 1, MaxQueued: 2, MaxWait: time.Minute / 2}, nil, WithMetrics(reg))
	first := g.start(t.Context(), "r")
	g.waitEntered("r")
	ctx, cancel := context.WithCancel(t.Context())
	gone := g.start(ctx, "gone")
	g.waitCounts(1, 1)
	later := g.start(t.Context(), "later")
	g.waitCounts(1, 2)
	cancel()
	g.waitCounts(1, 1)
	r := recv(t, gone)
	if r.body != "" || r.status == 429 || r.status == 503 {
		t.Fatalf("a cancelled request was answered: %d %s", r.status, r.body)
	}
	if n := counterValue(reg, "fw_http_concurrency_rejected_total", "api", "canceled"); n != 1 {
		t.Fatalf("canceled = %v", n)
	}
	g.gate <- struct{}{}
	recv(t, first)
	g.waitEntered("later") // the survivor is next, not the cancelled one
	g.gate <- struct{}{}
	recv(t, later)
	select {
	case id := <-g.entered:
		t.Fatalf("the cancelled request ran: %q", id)
	default:
	}
}

func TestTheDrainAnswersQueuedRequestsAndNoneRunsAfterwards(t *testing.T) {
	drain := make(chan struct{})
	g := newRig(t, Policy{MaxConcurrent: 1, MaxQueued: 2, MaxWait: time.Minute / 2}, drain)
	first := g.start(t.Context(), "r")
	g.waitEntered("r")
	q1 := g.start(t.Context(), "q1")
	g.waitCounts(1, 1)
	q2 := g.start(t.Context(), "q2")
	g.waitCounts(1, 2)
	close(drain)
	for _, c := range []<-chan reply{q1, q2} {
		r := recv(t, c)
		if r.status != 503 || r.body != `{"error":"UNAVAILABLE","message":"the server is shutting down"}` {
			t.Fatalf("drained: %d %s", r.status, r.body)
		}
		if r.h.Get("Connection") != "close" {
			t.Fatalf("headers %v", r.h)
		}
	}
	g.waitCounts(1, 0)
	g.gate <- struct{}{}
	recv(t, first)
	g.waitCounts(0, 0)
	select {
	case id := <-g.entered:
		t.Fatalf("a drained request ran: %q", id)
	default:
	}
}

func TestMetrics(t *testing.T) {
	reg := must(metrics.NewRegistry())
	clock := fwtest.NewClock(epoch)
	g := newRig(t, Policy{MaxConcurrent: 1, MaxQueued: 1, MaxWait: time.Minute / 2}, nil, WithMetrics(reg), WithClock(clock))
	inFlight := func() float64 { return counterValue(reg, "fw_http_concurrency_in_flight", "api") }
	queued := func() float64 { return counterValue(reg, "fw_http_concurrency_queued", "api") }
	if inFlight() != 0 || queued() != 0 {
		t.Fatalf("idle gauges %v %v", inFlight(), queued())
	}
	first := g.start(t.Context(), "r")
	g.waitEntered("r")
	second := g.start(t.Context(), "q")
	g.waitCounts(1, 1)
	if inFlight() != 1 || queued() != 1 {
		t.Fatalf("gauges %v %v, want 1 1", inFlight(), queued())
	}
	recv(t, g.start(t.Context(), "over"))
	if n := counterValue(reg, "fw_http_concurrency_rejected_total", "api", "queue_full"); n != 1 {
		t.Fatalf("queue_full = %v", n)
	}
	clock.Advance(250 * time.Millisecond)
	g.gate <- struct{}{}
	recv(t, first)
	g.waitEntered("q")
	if inFlight() != 1 || queued() != 0 {
		t.Fatalf("after hand-off gauges %v %v, want 1 0", inFlight(), queued())
	}
	g.gate <- struct{}{}
	recv(t, second)
	g.waitCounts(0, 0)
	if inFlight() != 0 || queued() != 0 {
		t.Fatalf("final gauges %v %v", inFlight(), queued())
	}
	w := sample(reg, "fw_http_concurrency_wait_seconds", "api")
	if w.Count != 1 || w.Value < 0.249 || w.Value > 0.251 {
		t.Fatalf("wait timer count %d sum %v, want 1 and 0.25", w.Count, w.Value)
	}
	for _, reason := range []string{"queue_full", "wait_timeout", "per_key", "canceled"} {
		found := false
		for _, f := range reg.Snapshot().Families {
			if f.Name == "fw_http_concurrency_rejected_total" {
				for _, s := range f.Samples {
					found = found || s.LabelValues[1] == reason
				}
			}
		}
		if !found {
			t.Errorf("no series for reason %s", reason)
		}
	}
}

type lockedBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuf) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuf) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

func TestTheRefusalWarningIsLoggedOnceAMinuteWithTheCountsSinceTheLast(t *testing.T) {
	var buf lockedBuf
	log := slog.New(slog.NewTextHandler(&buf, nil))
	clock := fwtest.NewClock(epoch)
	g := newRig(t, Policy{MaxConcurrent: 1, MaxQueued: NoQueue}, nil, WithLogger(log), WithClock(clock))
	g.start(t.Context(), "r")
	g.waitEntered("r")
	refuse := func(n int) {
		for range n {
			recv(t, g.start(t.Context(), "x"))
		}
	}
	warns := func() int { return strings.Count(buf.String(), "level=WARN") }
	refuse(3)
	if warns() != 1 || !strings.Contains(buf.String(), "1 since the last warning") || !strings.Contains(buf.String(), "concurrency limiter api") {
		t.Fatalf("after 3 refusals: %q", buf.String())
	}
	clock.Advance(59 * time.Second)
	refuse(2)
	if warns() != 1 {
		t.Fatalf("warned again inside the minute: %q", buf.String())
	}
	clock.Advance(2 * time.Second)
	refuse(1)
	if warns() != 2 || !strings.Contains(buf.String(), "5 since the last warning") {
		t.Fatalf("after the minute: %q", buf.String())
	}
}
