package trace_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"seroni.logres.io/go/trace"
)

// The export queue and the OTLP exporter (tracing contract section 8).

// fakeExporter records the batches it is given and fails the first failures of them.
type fakeExporter struct {
	mu       sync.Mutex
	failures int
	batches  [][]trace.SpanData
	calls    int
	shut     bool
}

func (f *fakeExporter) Export(ctx context.Context, spans []trace.SpanData) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	if err := ctx.Err(); err != nil {
		return err
	}
	if f.failures > 0 {
		f.failures--
		return errors.New("collector down")
	}
	f.batches = append(f.batches, spans)
	return nil
}

func (f *fakeExporter) Shutdown(context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.shut = true
	return nil
}

func (f *fakeExporter) sizes() []int {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]int, 0, len(f.batches))
	for _, b := range f.batches {
		out = append(out, len(b))
	}
	return out
}

// counts collects what a queue reports.
type counts struct {
	mu     sync.Mutex
	by     map[string]int
	timed  int
	warned strings.Builder
}

func (c *counts) options(e trace.Exporter) trace.QueueOptions {
	c.by = map[string]int{}
	return trace.QueueOptions{
		Exporter: e,
		Now:      func() time.Time { return time.Date(2026, 12, 3, 9, 0, 0, 0, time.UTC) },
		Backoff:  time.Millisecond,
		Counted:  func(r string, n int) { c.mu.Lock(); defer c.mu.Unlock(); c.by[r] += n },
		Timed:    func(time.Duration) { c.mu.Lock(); defer c.mu.Unlock(); c.timed++ },
		Logger:   slog.New(slog.NewTextHandler(&c.warned, nil)),
	}
}

func (c *counts) get(result string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.by[result]
}

func spansOf(n int) []trace.SpanData {
	out := make([]trace.SpanData, n)
	for i := range out {
		out[i].Name = "span"
	}
	return out
}

func mustQueue(t *testing.T, o trace.QueueOptions) *trace.Queue {
	t.Helper()
	q, err := trace.NewQueue(o)
	if err != nil {
		t.Fatal(err)
	}
	return q
}

func equalInts(a []int, b ...int) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func TestTheQueueSendsBatchesOfALimitedSize(t *testing.T) {
	t.Parallel()
	var c counts
	e := &fakeExporter{}
	o := c.options(e)
	o.BatchSize = 4
	q := mustQueue(t, o)
	q.Keep(spansOf(3))
	q.Keep(spansOf(7))
	q.Flush(t.Context())
	if got := e.sizes(); !equalInts(got, 4, 4, 2) {
		t.Errorf("batches of %v, want 4, 4 and 2", got)
	}
	if c.get(trace.ResultExported) != 10 || c.timed != 3 || q.Failing() {
		t.Errorf("exported %d, timed %d exports", c.get(trace.ResultExported), c.timed)
	}
}

func TestAFullQueueDropsAndCounts(t *testing.T) {
	t.Parallel()
	var c counts
	e := &fakeExporter{}
	o := c.options(e)
	o.Size = 5
	q := mustQueue(t, o)
	q.Keep(spansOf(3))
	q.Keep(spansOf(4))
	q.Keep(spansOf(1))
	q.Flush(t.Context())
	if c.get(trace.ResultDroppedQueue) != 3 || c.get(trace.ResultExported) != 5 {
		t.Errorf("dropped %d, exported %d: want 3 and 5", c.get(trace.ResultDroppedQueue), c.get(trace.ResultExported))
	}
}

func TestAFailedExportIsTriedTwiceMore(t *testing.T) {
	t.Parallel()
	var c counts
	e := &fakeExporter{failures: 2}
	q := mustQueue(t, c.options(e))
	q.Keep(spansOf(2))
	q.Flush(t.Context())
	if e.calls != 3 || c.get(trace.ResultExported) != 2 || c.get(trace.ResultDroppedSend) != 0 {
		t.Errorf("%d calls, exported %d, dropped %d", e.calls, c.get(trace.ResultExported), c.get(trace.ResultDroppedSend))
	}
}

func TestABatchThatCannotBeSentIsDroppedAndThreeInARowAreAFailingQueue(t *testing.T) {
	t.Parallel()
	var c counts
	e := &fakeExporter{failures: 9}
	q := mustQueue(t, c.options(e))
	for i := range 3 {
		if q.Failing() {
			t.Fatalf("failing after %d dropped batches", i)
		}
		q.Keep(spansOf(2))
		q.Flush(t.Context())
	}
	if e.calls != 9 || c.get(trace.ResultDroppedSend) != 6 || !q.Failing() {
		t.Errorf("%d calls, %d dropped, failing %v", e.calls, c.get(trace.ResultDroppedSend), q.Failing())
	}
	if n := strings.Count(c.warned.String(), "level=WARN"); n != 3 || !strings.Contains(c.warned.String(), "spans=2") {
		t.Errorf("%d warnings:\n%s", n, c.warned.String())
	}
	q.Keep(spansOf(1))
	q.Flush(t.Context())
	if q.Failing() {
		t.Error("still failing after a batch was sent")
	}
}

func TestCloseSendsWhatIsLeftAndRefusesTheRest(t *testing.T) {
	t.Parallel()
	var c counts
	e := &fakeExporter{}
	q := mustQueue(t, c.options(e))
	q.Keep(spansOf(3))
	if err := q.Close(t.Context()); err != nil {
		t.Fatal(err)
	}
	q.Keep(spansOf(2))
	q.Flush(t.Context())
	if !e.shut || c.get(trace.ResultExported) != 3 || c.get(trace.ResultDroppedQueue) != 2 {
		t.Errorf("shut %v, exported %d, dropped %d", e.shut, c.get(trace.ResultExported), c.get(trace.ResultDroppedQueue))
	}
}

func TestCloseDropsWhatCannotBeSentInTime(t *testing.T) {
	t.Parallel()
	var c counts
	e := &fakeExporter{}
	q := mustQueue(t, c.options(e))
	q.Keep(spansOf(3))
	ended, cancel := context.WithCancel(t.Context())
	cancel()
	if err := q.Close(ended); err != nil {
		t.Fatal(err)
	}
	if e.calls != 1 || c.get(trace.ResultDroppedSend) != 3 {
		t.Errorf("%d calls, %d dropped: want one try and no waiting", e.calls, c.get(trace.ResultDroppedSend))
	}
}

func TestRunSendsEveryIntervalAndSoonerWhenABatchFills(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		var c counts
		e := &fakeExporter{}
		o := c.options(e)
		o.BatchSize = 4
		q := mustQueue(t, o)
		ctx, stop := context.WithCancel(t.Context())
		done := make(chan struct{})
		go func() { q.Run(ctx); close(done) }()

		q.Keep(spansOf(1))
		synctest.Wait()
		if len(e.sizes()) != 0 {
			t.Fatal("sent before the interval")
		}
		time.Sleep(trace.DefaultInterval)
		synctest.Wait()
		if got := e.sizes(); !equalInts(got, 1) {
			t.Fatalf("after the interval: %v", got)
		}
		q.Keep(spansOf(4))
		synctest.Wait()
		if got := e.sizes(); !equalInts(got, 1, 4) {
			t.Fatalf("after a batch filled: %v", got)
		}
		q.Keep(spansOf(2))
		stop()
		<-done
		if got := e.sizes(); !equalInts(got, 1, 4) {
			t.Fatalf("Run sent what was left: %v", got)
		}
		if err := q.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
		if got := e.sizes(); !equalInts(got, 1, 4, 2) {
			t.Errorf("after Close: %v", got)
		}
	})
}

func TestTheQueuesOptionsAreChecked(t *testing.T) {
	t.Parallel()
	now := func() time.Time { return time.Time{} }
	for want, o := range map[string]trace.QueueOptions{
		"trace: QueueOptions.Exporter is required":                     {Now: now},
		"trace: QueueOptions.Now is required":                          {Exporter: &fakeExporter{}},
		"trace: QueueOptions sizes and durations must not be negative": {Exporter: &fakeExporter{}, Now: now, Size: -1},
	} {
		if _, err := trace.NewQueue(o); err == nil || err.Error() != want {
			t.Errorf("error %v, want %q", err, want)
		}
	}
}

// onePart makes a part with everything the encoding has to carry.
func onePart(t *testing.T) []trace.SpanData {
	t.Helper()
	r := newRig(t, func(o *trace.Options) { o.Ratio = 1 })
	producer, _ := trace.ParseTraceparent("00-" + traceHex + "-" + spanHex + "-01")
	ctx, root := r.Root(t.Context(), trace.Consumer, "dispatch orders \"placed\"", trace.LinkedTo(producer, true),
		trace.WithAttrs(trace.String("fw.client", "acme"), trace.Int("fw.dispatch.attempt", 2), trace.Bool("fw.data_only", false), trace.Float("ratio", 0.5)))
	_, db := trace.StartKind(ctx, trace.Client, "db InsertOrder")
	r.advance(1500 * time.Microsecond)
	db.Event("retry", trace.Int("attempt", 1))
	db.Fail(errors.New("deadlock detected"))
	db.End()
	root.End()
	_, spans := r.only(t)
	return spans
}

func TestTheOTLPBodyIsPinned(t *testing.T) {
	t.Parallel()
	spans := onePart(t)
	if len(spans) != 2 {
		t.Fatalf("%d spans", len(spans))
	}
	trc, child, root := spans[0].TraceID.String(), spans[0].SpanID.String(), spans[1].SpanID.String()
	want := `{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"orders"}}]},` +
		`"scopeSpans":[{"scope":{"name":"github.com/flowcatalyst/framework"},"spans":[` +
		`{"traceId":"` + trc + `","spanId":"` + child + `","parentSpanId":"` + root + `","name":"db InsertOrder","kind":3,` +
		`"startTimeUnixNano":"1796288400000000000","endTimeUnixNano":"1796288400001500000",` +
		`"attributes":[{"key":"error.type","value":{"stringValue":"*errors.errorString"}}],` +
		`"events":[{"timeUnixNano":"1796288400001500000","name":"retry","attributes":[{"key":"attempt","value":{"intValue":"1"}}]}],` +
		`"status":{"code":2,"message":"deadlock detected"}},` +
		`{"traceId":"` + trc + `","spanId":"` + root + `","name":"dispatch orders \"placed\"","kind":5,` +
		`"startTimeUnixNano":"1796288400000000000","endTimeUnixNano":"1796288400001500000",` +
		`"attributes":[{"key":"fw.client","value":{"stringValue":"acme"}},{"key":"fw.dispatch.attempt","value":{"intValue":"2"}},` +
		`{"key":"fw.data_only","value":{"boolValue":false}},{"key":"ratio","value":{"doubleValue":0.5}}],` +
		`"links":[{"traceId":"` + traceHex + `","spanId":"` + spanHex + `"}]}` +
		`]}]}]}`
	got := string(trace.EncodeOTLP([]trace.Attr{trace.String("service.name", "orders")}, spans))
	if got != want {
		t.Errorf("body\n got %s\nwant %s", got, want)
	}
}

func TestTheOTLPExporterPostsToTheCollector(t *testing.T) {
	t.Parallel()
	var (
		mu   sync.Mutex
		seen []*http.Request
		body []byte
	)
	status := http.StatusOK
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		seen = append(seen, r)
		body, _ = io.ReadAll(r.Body)
		w.WriteHeader(status)
	}))
	defer srv.Close()
	resource := []trace.Attr{trace.String("service.name", "orders")}
	e, err := trace.NewOTLP(trace.OTLPOptions{Endpoint: srv.URL, Headers: map[string]string{"X-Collector-Key": "k"}, Resource: resource})
	if err != nil {
		t.Fatal(err)
	}
	spans := onePart(t)
	if err := e.Export(t.Context(), spans); err != nil {
		t.Fatal(err)
	}
	if err := e.Export(t.Context(), nil); err != nil || len(seen) != 1 {
		t.Fatalf("an empty batch: error %v, %d requests", err, len(seen))
	}
	r := seen[0]
	if r.Method != http.MethodPost || r.URL.Path != "/v1/traces" || r.Header.Get("Content-Type") != "application/json" ||
		r.Header.Get("X-Collector-Key") != "k" || r.Header.Get("traceparent") != "" {
		t.Errorf("request %s %s %v", r.Method, r.URL.Path, r.Header)
	}
	if string(body) != string(trace.EncodeOTLP(resource, spans)) {
		t.Errorf("body %s", body)
	}
	mu.Lock()
	status = http.StatusServiceUnavailable
	mu.Unlock()
	if err := e.Export(t.Context(), spans); err == nil || err.Error() != "trace: the collector answered 503" {
		t.Errorf("error %v", err)
	}
	if err := e.Shutdown(t.Context()); err != nil {
		t.Error(err)
	}
}

func TestAnUnreachableCollectorIsAnErrorWithoutTheEndpoint(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.NotFoundHandler())
	endpoint := srv.URL + "/collect/secret-path"
	srv.Close()
	e, err := trace.NewOTLP(trace.OTLPOptions{Endpoint: endpoint})
	if err != nil {
		t.Fatal(err)
	}
	err = e.Export(t.Context(), onePart(t))
	if err == nil || !strings.HasPrefix(err.Error(), "trace: the collector could not be reached") || strings.Contains(err.Error(), "secret-path") {
		t.Errorf("error %v", err)
	}
}

func TestTheOTLPEndpointIsChecked(t *testing.T) {
	t.Parallel()
	for endpoint, want := range map[string]string{
		"":                                  "trace: the OTLP endpoint must be an absolute http or https URL",
		"collector:4318":                    "trace: the OTLP endpoint must be an absolute http or https URL",
		"grpc://collector:4317":             "trace: the OTLP endpoint must be an absolute http or https URL",
		"https://user:pw@collector.example": "trace: the OTLP endpoint must carry no user, query or fragment",
		"https://collector.example/?key=1":  "trace: the OTLP endpoint must carry no user, query or fragment",
	} {
		if _, err := trace.NewOTLP(trace.OTLPOptions{Endpoint: endpoint}); err == nil || err.Error() != want {
			t.Errorf("%q: error %v, want %q", endpoint, err, want)
		}
	}
	for _, endpoint := range []string{"http://collector:4318", "https://collector.example/", "https://collector.example/otlp/v1/traces"} {
		if _, err := trace.NewOTLP(trace.OTLPOptions{Endpoint: endpoint}); err != nil {
			t.Errorf("%q was refused: %v", endpoint, err)
		}
	}
}
