package trace_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/trace"
)

// Spans, local parts and the keep rule (tracing contract sections 1, 6 and 7).

// rig is a tracer with a clock the test moves and everything it handed over.
type rig struct {
	*trace.Tracer

	mu        sync.Mutex
	now       time.Time
	kept      [][]trace.SpanData
	decisions []trace.Decision
	logs      strings.Builder
}

func newRig(t *testing.T, set func(*trace.Options)) *rig {
	t.Helper()
	r := &rig{now: time.Date(2026, 12, 3, 9, 0, 0, 0, time.UTC)}
	o := trace.Options{
		Now:  func() time.Time { r.mu.Lock(); defer r.mu.Unlock(); return r.now },
		IDs:  trace.NewSeededIDs([32]byte{1}),
		Sink: func(s []trace.SpanData) { r.mu.Lock(); defer r.mu.Unlock(); r.kept = append(r.kept, s) },
		Decided: func(d trace.Decision) {
			r.mu.Lock()
			defer r.mu.Unlock()
			r.decisions = append(r.decisions, d)
		},
		Logger: slog.New(slog.NewTextHandler(&lockedWriter{r: r}, nil)),
	}
	if set != nil {
		set(&o)
	}
	tr, err := trace.New(o)
	if err != nil {
		t.Fatal(err)
	}
	r.Tracer = tr
	return r
}

type lockedWriter struct{ r *rig }

func (w *lockedWriter) Write(p []byte) (int, error) {
	w.r.mu.Lock()
	defer w.r.mu.Unlock()
	return w.r.logs.Write(p)
}

func (r *rig) advance(d time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.now = r.now.Add(d)
}

// only returns the one decision made and the spans kept with it, none when it was not kept.
func (r *rig) only(t *testing.T) (trace.Decision, []trace.SpanData) {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.decisions) != 1 || len(r.kept) > 1 {
		t.Fatalf("%d decisions and %d kept parts, want one decision", len(r.decisions), len(r.kept))
	}
	if len(r.kept) == 0 {
		return r.decisions[0], []trace.SpanData{}
	}
	return r.decisions[0], r.kept[0]
}

func named(spans []trace.SpanData, name string) trace.SpanData {
	for _, s := range spans {
		if s.Name == name {
			return s
		}
	}
	return trace.SpanData{}
}

func attr(s trace.SpanData, key string) (trace.Attr, bool) {
	for _, a := range s.Attrs {
		if a.Key == key {
			return a, true
		}
	}
	return trace.Attr{}, false
}

func TestAPartThatEndedWellAndIsOutsideTheShareIsNotKept(t *testing.T) {
	t.Parallel()
	r := newRig(t, nil)
	ctx, root := r.Root(t.Context(), trace.Server, "GET /orders")
	_, child := trace.Start(ctx, "price order")
	child.End()
	if root.Context().Sampled {
		t.Error("a part nobody is keeping says sampled")
	}
	root.End()
	d, spans := r.only(t)
	if d.Reason != trace.KeptNo || d.Spans != 2 || len(spans) != 0 {
		t.Errorf("decision %+v, kept %d spans", d, len(spans))
	}
}

func TestAPartWithAnErrorIsKeptWhole(t *testing.T) {
	t.Parallel()
	r := newRig(t, nil)
	ctx, root := r.Root(t.Context(), trace.Server, "POST /orders", trace.WithAttrs(trace.String("http.route", "/orders")))
	ctx, uc := trace.Start(ctx, "usecase place-order")
	_, db := trace.StartKind(ctx, trace.Client, "db InsertOrder", trace.String(trace.AttrQueryText, "INSERT INTO orders (id) VALUES ($1)"))
	r.advance(3 * time.Millisecond)
	db.Fail(errors.New("connection reset"))
	db.End()
	uc.End()
	root.End()
	d, spans := r.only(t)
	if d.Reason != trace.KeptError || len(spans) != 3 {
		t.Fatalf("decision %+v, %d spans", d, len(spans))
	}
	if spans[0].Name != "db InsertOrder" || spans[2].Name != "POST /orders" {
		t.Errorf("order %s, %s, %s: want the order they ended in", spans[0].Name, spans[1].Name, spans[2].Name)
	}
	failed := spans[0]
	if failed.Status != trace.Error || failed.Message != "connection reset" || failed.Kind != trace.Client {
		t.Errorf("the failed span: %+v", failed)
	}
	if failed.End.Sub(failed.Start) != 3*time.Millisecond {
		t.Errorf("it lasted %v", failed.End.Sub(failed.Start))
	}
	if failed.Parent != spans[1].SpanID || spans[1].Parent != spans[2].SpanID || !spans[2].Parent.IsZero() {
		t.Error("the parents do not form the chain db -> use case -> request")
	}
	if spans[0].TraceID != spans[2].TraceID || spans[2].Status != trace.Unset {
		t.Error("one trace id for the part, and only the failed span is an error")
	}
	if a, ok := attr(spans[2], "http.route"); !ok || a.Str() != "/orders" {
		t.Errorf("the root's attribute: %+v %v", a, ok)
	}
}

func TestASlowPartIsKept(t *testing.T) {
	t.Parallel()
	r := newRig(t, func(o *trace.Options) { o.SlowThreshold = 2 * time.Second })
	_, root := r.Root(t.Context(), trace.Server, "GET /report")
	r.advance(2 * time.Second)
	root.End()
	if d, spans := r.only(t); d.Reason != trace.KeptSlow || len(spans) != 1 {
		t.Errorf("decision %+v, %d spans", d, len(spans))
	}

	quick := newRig(t, func(o *trace.Options) { o.SlowThreshold = 2 * time.Second })
	_, root = quick.Root(t.Context(), trace.Server, "GET /report")
	quick.advance(2*time.Second - time.Nanosecond)
	root.End()
	if d, _ := quick.only(t); d.Reason != trace.KeptNo {
		t.Errorf("just under the threshold: %+v", d)
	}
}

func TestTheShareIsAFunctionOfTheTraceID(t *testing.T) {
	t.Parallel()
	tenth := newRig(t, func(o *trace.Options) { o.Ratio = 0.1 })
	again := newRig(t, func(o *trace.Options) { o.Ratio = 0.1; o.IDs = trace.NewSeededIDs([32]byte{9}) })
	ids := trace.NewSeededIDs([32]byte{7})
	in := 0
	const n = 20000
	for range n {
		id := ids.TraceID()
		if tenth.InShare(id) != again.InShare(id) {
			t.Fatal("two tracers with the same ratio disagree on one trace id")
		}
		if tenth.InShare(id) {
			in++
		}
	}
	if in < n/10-300 || in > n/10+300 {
		t.Errorf("%d of %d trace ids are in a share of 0.1", in, n)
	}
	all := newRig(t, func(o *trace.Options) { o.Ratio = 1 })
	none := newRig(t, nil)
	for range 100 {
		id := ids.TraceID()
		if !all.InShare(id) || none.InShare(id) {
			t.Fatal("ratio 1 keeps every trace and ratio 0 none")
		}
	}
}

func TestAPartInTheShareSaysSoToTheNextProcess(t *testing.T) {
	t.Parallel()
	r := newRig(t, func(o *trace.Options) { o.Ratio = 1 })
	ctx, root := r.Root(t.Context(), trace.Server, "GET /orders")
	c, ok := trace.FromContext(ctx)
	if !ok || !c.Sampled || c != root.Context() {
		t.Errorf("context %+v %v", c, ok)
	}
	root.End()
	if d, spans := r.only(t); d.Reason != trace.KeptShare || len(spans) != 1 {
		t.Errorf("decision %+v", d)
	}
}

func TestACallersSampledFlagIsHonouredOnlyWhenTheCallerIsVerified(t *testing.T) {
	t.Parallel()
	caller, _ := trace.ParseTraceparent("00-" + traceHex + "-" + spanHex + "-01")
	caller.State = "vendor=a"
	for _, verified := range []bool{true, false} {
		r := newRig(t, nil)
		ctx, root := r.Root(t.Context(), trace.Consumer, "dispatch orders", trace.ChildOf(caller, verified))
		c, _ := trace.FromContext(ctx)
		if c.TraceID != caller.TraceID || c.SpanID == caller.SpanID || c.State != "vendor=a" {
			t.Errorf("verified %v: the root's context %+v does not continue the caller's trace", verified, c)
		}
		if c.Sampled != verified {
			t.Errorf("verified %v: sampled %v", verified, c.Sampled)
		}
		root.End()
		d, spans := r.only(t)
		if want := map[bool]trace.KeepReason{true: trace.KeptCaller, false: trace.KeptNo}[verified]; d.Reason != want {
			t.Errorf("verified %v: decision %+v", verified, d)
		}
		if verified && (len(spans) != 1 || spans[0].Parent != caller.SpanID || spans[0].State != "vendor=a") {
			t.Errorf("the root is %+v, want one span whose parent is the caller's", spans)
		}
	}
}

func TestALateDeliveryStartsANewTraceThatLinksBack(t *testing.T) {
	t.Parallel()
	producer, _ := trace.ParseTraceparent("00-" + traceHex + "-" + spanHex + "-01")
	producer.State = "fw=t1796290200"
	r := newRig(t, nil)
	_, root := r.Root(t.Context(), trace.Consumer, "dispatch reminders", trace.LinkedTo(producer, true))
	c := root.Context()
	if c.TraceID == producer.TraceID || c.State != "" || !c.Sampled {
		t.Errorf("context %+v: want a new trace, no state, kept because the producer's was", c)
	}
	root.End()
	_, spans := r.only(t)
	if len(spans) != 1 || !spans[0].Parent.IsZero() || len(spans[0].Links) != 1 ||
		spans[0].Links[0] != (trace.Link{TraceID: producer.TraceID, SpanID: producer.SpanID}) {
		t.Errorf("the root: %+v", spans)
	}
}

func TestAnOperatorOrAPermittedCallerKeepsAPartWhileItRuns(t *testing.T) {
	t.Parallel()
	for _, reason := range []trace.KeepReason{trace.KeptCapture, trace.KeptAsked} {
		r := newRig(t, nil)
		ctx, root := r.Root(t.Context(), trace.Server, "GET /orders")
		_, child := trace.Start(ctx, "inside")
		child.Keep(reason)
		if !root.Context().Sampled {
			t.Errorf("%v: the part does not say sampled after Keep", reason)
		}
		child.Keep(trace.KeptShare)
		child.End()
		root.End()
		if d, spans := r.only(t); d.Reason != reason || len(spans) != 2 {
			t.Errorf("%v: decision %+v", reason, d)
		}
	}
	r := newRig(t, nil)
	_, root := r.Root(t.Context(), trace.Server, "GET /orders")
	root.Keep(trace.KeptError)
	root.Keep(trace.KeptSlow)
	root.End()
	if d, _ := r.only(t); d.Reason != trace.KeptNo {
		t.Errorf("Keep accepted a reason that is known only at the end: %+v", d)
	}
}

func TestAnErrorOutranksEveryOtherReason(t *testing.T) {
	t.Parallel()
	r := newRig(t, func(o *trace.Options) { o.Ratio = 1; o.SlowThreshold = time.Second })
	_, root := r.Root(t.Context(), trace.Server, "GET /orders")
	root.Keep(trace.KeptCapture)
	root.Fail(errors.New("boom"))
	r.advance(time.Minute)
	root.End()
	if d, _ := r.only(t); d.Reason != trace.KeptError {
		t.Errorf("decision %+v", d)
	}
}

func TestAStreamIsNotSlowAndASpanCanBeRenamed(t *testing.T) {
	t.Parallel()
	r := newRig(t, func(o *trace.Options) { o.SlowThreshold = time.Second })
	ctx, root := r.Root(t.Context(), trace.Server, "GET <unmatched>")
	_, inner := trace.Start(ctx, "inside")
	inner.Stream()
	inner.End()
	root.SetName("GET /orders/{id}/events")
	r.advance(time.Hour)
	root.End()
	root.SetName("too late")
	if d, _ := r.only(t); d.Reason != trace.KeptNo {
		t.Errorf("a stream that lasted an hour was kept as slow: %+v", d)
	}

	kept := newRig(t, func(o *trace.Options) { o.Ratio = 1 })
	_, root = kept.Root(t.Context(), trace.Server, "GET <unmatched>")
	root.SetName("GET /orders/{id}")
	root.End()
	if _, spans := kept.only(t); len(spans) != 1 || spans[0].Name != "GET /orders/{id}" {
		t.Errorf("spans %+v", spans)
	}
}

type notFoundError struct{ id string }

func (e *notFoundError) Error() string { return "no order " + e.id }

func TestAFailedSpanCarriesTheTypeOfItsError(t *testing.T) {
	t.Parallel()
	r := newRig(t, nil)
	_, root := r.Root(t.Context(), trace.Server, "GET /orders")
	root.Fail(fmt.Errorf("loading order 7: %w", &notFoundError{id: "7"}))
	root.End()
	_, spans := r.only(t)
	if len(spans) != 1 {
		t.Fatalf("%d spans", len(spans))
	}
	if a, ok := attr(spans[0], trace.AttrErrorType); !ok || a.Str() != "*trace_test.notFoundError" || spans[0].Message != "loading order 7: no order 7" {
		t.Errorf("error.type %q, message %q", a.Str(), spans[0].Message)
	}
}

func TestStartWithoutASpanDoesNothing(t *testing.T) {
	t.Parallel()
	ctx, span := trace.Start(t.Context(), "nobody is tracing")
	span.SetAttr(trace.String("k", "v"))
	span.Event("e")
	span.Fail(errors.New("x"))
	span.Keep(trace.KeptCapture)
	span.End()
	if _, ok := trace.FromContext(ctx); ok || span.Context().IsValid() {
		t.Error("a span that does nothing has a context")
	}
	if got := trace.LogAttrs(ctx); got != nil {
		t.Errorf("log fields %v", got)
	}
	var none *trace.Tracer
	ctx, span = none.Root(t.Context(), trace.Server, "no tracer")
	span.End()
	if _, ok := trace.FromContext(ctx); ok {
		t.Error("a nil tracer made a context")
	}
	var nilSpan *trace.Span
	nilSpan.End()
	nilSpan.Fail(errors.New("x"))
	nilSpan.SetAttr()
	nilSpan.Event("e")
	nilSpan.Keep(trace.KeptAsked)
	_ = nilSpan.Context()
}

func TestWithoutASinkIdsAreMadeAndNothingIsRecorded(t *testing.T) {
	t.Parallel()
	r := newRig(t, func(o *trace.Options) { o.Sink = nil; o.Ratio = 1 })
	ctx, root := r.Root(t.Context(), trace.Server, "GET /orders")
	ctx, child := trace.Start(ctx, "inside")
	c, ok := trace.FromContext(ctx)
	if !ok || c.TraceID != root.Context().TraceID || c.SpanID == root.Context().SpanID || !c.Sampled {
		t.Errorf("context %+v %v: want the root's trace, the child's own id, and the share still told", c, ok)
	}
	child.Fail(errors.New("x"))
	child.End()
	root.End()
	if len(r.decisions) != 0 || len(r.kept) != 0 {
		t.Errorf("%d decisions, %d kept without a sink", len(r.decisions), len(r.kept))
	}
}

func TestASpanLeftOpenIsEndedWithItsParentAndLoggedOncePerName(t *testing.T) {
	t.Parallel()
	r := newRig(t, func(o *trace.Options) { o.Ratio = 1 })
	for range 2 {
		ctx, root := r.Root(t.Context(), trace.Server, "GET /orders")
		ctx, outer := trace.Start(ctx, "outer")
		_, inner := trace.Start(ctx, "forgotten")
		r.advance(time.Second)
		outer.End()
		inner.SetAttr(trace.String("late", "x"))
		inner.End()
		root.End()
	}
	if len(r.kept) != 2 || len(r.kept[0]) != 3 {
		t.Fatalf("kept %d parts, the first of %d spans", len(r.kept), len(r.kept[0]))
	}
	forgotten, outer := named(r.kept[0], "forgotten"), named(r.kept[0], "outer")
	if !forgotten.End.Equal(outer.End) || forgotten.End.Sub(forgotten.Start) != time.Second {
		t.Errorf("the forgotten span ended %v, its parent %v", forgotten.End, outer.End)
	}
	if _, ok := attr(forgotten, "late"); ok {
		t.Error("an attribute was set on an ended span")
	}
	if n := strings.Count(r.logs.String(), "span=forgotten"); n != 1 {
		t.Errorf("logged %d times, want once per span name:\n%s", n, r.logs.String())
	}
	if !strings.Contains(r.logs.String(), "level=WARN") {
		t.Errorf("not a warning:\n%s", r.logs.String())
	}
}

func TestASpanStartedAfterTheRootEndedRecordsNothing(t *testing.T) {
	t.Parallel()
	r := newRig(t, func(o *trace.Options) { o.Ratio = 1 })
	ctx, root := r.Root(t.Context(), trace.Server, "GET /orders")
	root.End()
	root.End()
	lateCtx, late := trace.Start(ctx, "a goroutine that outlived the request")
	late.Fail(errors.New("x"))
	late.End()
	if c, ok := trace.FromContext(lateCtx); !ok || c.TraceID != root.Context().TraceID {
		t.Error("the late span does not carry the trace's id for its log lines")
	}
	if d, spans := r.only(t); d.Spans != 1 || len(spans) != 1 {
		t.Errorf("decision %+v, %d spans: want the root alone, decided once", d, len(spans))
	}
}

func TestAttributesAndEventsAreLimited(t *testing.T) {
	t.Parallel()
	r := newRig(t, func(o *trace.Options) { o.Ratio = 1 })
	_, root := r.Root(t.Context(), trace.Server, "GET /orders")
	root.SetAttr(trace.String("long", strings.Repeat("é", 150)), trace.String(trace.AttrQueryText, strings.Repeat("x", 5000)))
	root.SetAttr(trace.Int("n", 1), trace.Bool("b", true), trace.Float("f", 1.5), trace.String("", "no key"))
	root.SetAttr(trace.Int("n", 2))
	for i := range 40 {
		root.SetAttr(trace.Int("k"+string(rune('A'+i)), int64(i)))
		root.Event("retry", trace.Int("attempt", int64(i)))
	}
	root.Fail(errors.New(strings.Repeat("m", 300)))
	root.End()
	_, spans := r.only(t)
	if len(spans) != 1 {
		t.Fatalf("%d spans kept", len(spans))
	}
	s := spans[0]
	if long, _ := attr(s, "long"); len(long.Str()) != 200 || !strings.HasSuffix(long.Str(), "é") {
		t.Errorf("the long value is %d bytes, want 200 on a character boundary", len(long.Str()))
	}
	if q, _ := attr(s, trace.AttrQueryText); len(q.Str()) != 4000 {
		t.Errorf("the statement text is %d bytes, want 4000", len(q.Str()))
	}
	n, _ := attr(s, "n")
	b, _ := attr(s, "b")
	f, _ := attr(s, "f")
	if n.Int64() != 2 || n.Type() != trace.TypeInt || !b.IsTrue() || f.Float64() != 1.5 {
		t.Errorf("typed values: n %d, b %v, f %v", n.Int64(), b.IsTrue(), f.Float64())
	}
	if len(s.Attrs) != 32 || s.DroppedAttrs != 14 { // 13 over the limit, and the failure's error.type
		t.Errorf("%d attributes, %d dropped: want 32 and 14", len(s.Attrs), s.DroppedAttrs)
	}
	if len(s.Events) != 32 || s.DroppedEvents != 8 || s.Events[1].Attrs[0].Int64() != 1 {
		t.Errorf("%d events, %d dropped", len(s.Events), s.DroppedEvents)
	}
	if len(s.Message) != 200 {
		t.Errorf("the error message is %d bytes", len(s.Message))
	}
}

func TestAPartHoldsALimitedNumberOfSpans(t *testing.T) {
	t.Parallel()
	r := newRig(t, func(o *trace.Options) { o.Ratio = 1; o.MaxSpans = 3 })
	ctx, root := r.Root(t.Context(), trace.Server, "GET /orders")
	for range 5 {
		_, s := trace.Start(ctx, "step")
		s.End()
	}
	root.End()
	d, spans := r.only(t)
	if d.Spans != 4 || d.Dropped != 2 || len(spans) != 4 {
		t.Fatalf("decision %+v, %d spans: want three steps and the root, two dropped", d, len(spans))
	}
	if a, ok := attr(spans[3], trace.AttrTruncated); !ok || !a.IsTrue() || spans[3].Name != "GET /orders" {
		t.Errorf("the root is not marked truncated: %+v", spans[3])
	}
}

func TestALongPartIsDecidedInGroups(t *testing.T) {
	t.Parallel()
	r := newRig(t, func(o *trace.Options) { o.MaxPartAge = 10 * time.Minute })
	ctx, root := r.Root(t.Context(), trace.Consumer, "job nightly-export")
	_, a := trace.Start(ctx, "page 1")
	r.advance(9 * time.Minute)
	a.End()
	if len(r.decisions) != 0 {
		t.Fatal("decided before the age limit")
	}
	_, b := trace.Start(ctx, "page 2")
	r.advance(time.Minute)
	b.End()
	if len(r.decisions) != 1 || r.decisions[0] != (trace.Decision{Reason: trace.KeptNo, Spans: 2}) || len(r.kept) != 0 {
		t.Fatalf("at the age limit: %+v, %d kept", r.decisions, len(r.kept))
	}
	_, c := trace.Start(ctx, "page 3")
	c.Fail(errors.New("disk full"))
	c.End()
	root.End()
	if len(r.decisions) != 2 || r.decisions[1].Reason != trace.KeptError || len(r.kept) != 1 || len(r.kept[0]) != 2 {
		t.Errorf("at the end: %+v, kept %d", r.decisions, len(r.kept))
	}
}

func TestLogLinesCarryTheTraceAndThePlacedFields(t *testing.T) {
	t.Parallel()
	r := newRig(t, nil)
	ctx, root := r.Root(t.Context(), trace.Server, "GET /orders")
	ctx = trace.ContextWithLogAttrs(ctx, slog.String("client", "acme"), slog.String("correlation_id", "c-1"))
	ctx, child := trace.Start(ctx, "inside")
	got := trace.LogAttrs(ctx)
	want := []slog.Attr{
		slog.String("trace_id", root.Context().TraceID.String()),
		slog.String("span_id", child.Context().SpanID.String()),
		slog.String("client", "acme"), slog.String("correlation_id", "c-1"),
	}
	if len(got) != len(want) {
		t.Fatalf("fields %v", got)
	}
	for i := range want {
		if !got[i].Equal(want[i]) {
			t.Errorf("field %d is %v, want %v", i, got[i], want[i])
		}
	}
	turn := trace.ContextWithLogAttrs(ctx, slog.String("client", "globex"))
	if got := trace.LogAttrs(turn); len(got) != 3 || got[2].Value.String() != "globex" {
		t.Errorf("placing again does not replace: %v", got)
	}
	if got := trace.LogAttrs(trace.ContextWithLogAttrs(context.WithoutCancel(t.Context()), slog.String("client", "acme"))); len(got) != 1 {
		t.Errorf("placed fields without a span: %v", got)
	}
}

func TestTheOptionsAreChecked(t *testing.T) {
	t.Parallel()
	now := func() time.Time { return time.Time{} }
	for want, o := range map[string]trace.Options{
		"trace: Options.Now is required":                    {},
		"trace: Options.Ratio must be between 0 and 1":      {Now: now, Ratio: 1.5},
		"trace: Options.SlowThreshold must not be negative": {Now: now, SlowThreshold: -1},
		"trace: Options.MaxSpans must not be negative":      {Now: now, MaxSpans: -1},
		"trace: Options.MaxPartAge must not be negative":    {Now: now, MaxPartAge: -1},
	} {
		if _, err := trace.New(o); err == nil || err.Error() != want {
			t.Errorf("error %v, want %q", err, want)
		}
	}
	if _, err := trace.New(trace.Options{Now: now}); err != nil {
		t.Errorf("the smallest options were refused: %v", err)
	}
}

func TestSpansOfOnePartMayEndOnManyGoroutines(t *testing.T) {
	t.Parallel()
	r := newRig(t, func(o *trace.Options) { o.Ratio = 1; o.MaxSpans = 1000 })
	ctx, root := r.Root(t.Context(), trace.Server, "GET /fan-out")
	var wg sync.WaitGroup
	for range 50 {
		wg.Go(func() {
			c, s := trace.StartKind(ctx, trace.Client, "GET inventory")
			s.SetAttr(trace.Int("attempt", 1))
			s.Event("sent")
			_, inner := trace.Start(c, "decode")
			inner.End()
			s.End()
			_ = root.Context()
		})
	}
	wg.Wait()
	root.End()
	if d, spans := r.only(t); d.Spans != 101 || len(spans) != 101 {
		t.Errorf("decision %+v, %d spans", d, len(spans))
	}
}

func TestIdsAreNeverZeroAndRepeatForASeed(t *testing.T) {
	t.Parallel()
	a, b := trace.NewSeededIDs([32]byte{3}), trace.NewSeededIDs([32]byte{3})
	seen := map[trace.SpanID]bool{}
	for range 1000 {
		ta, sa := a.TraceID(), a.SpanID()
		if ta != b.TraceID() || sa != b.SpanID() {
			t.Fatal("the same seed made different ids")
		}
		if ta.IsZero() || sa.IsZero() || seen[sa] {
			t.Fatal("a zero or repeated id")
		}
		seen[sa] = true
	}
	if x, y := trace.NewIDs().TraceID(), trace.NewIDs().TraceID(); x == y || len(x.String()) != 32 {
		t.Errorf("two generators from the system's source made %s and %s", x, y)
	}
	if got := trace.Consumer.String() + " " + trace.Internal.String() + " " + trace.KeptCapture.String(); got != "CONSUMER INTERNAL capture" {
		t.Errorf("names: %s", got)
	}
}

func TestFailScrubsKnownDataLeakingErrors(t *testing.T) {
	t.Parallel()
	var dst map[string]any
	syntaxErr := json.Unmarshal([]byte(`{"secret":"hunter2"`), &dst)
	if syntaxErr == nil {
		t.Fatal("expected syntax error")
	}

	cases := []struct {
		name      string
		err       error
		wantMsg   string
		forbidden string
	}{
		{
			name:      "url.Error",
			err:       fmt.Errorf("calling upstream: %w", &url.Error{Op: "Get", URL: "https://user:hunter2@api.example.com/v1?token=secret", Err: errors.New("eof")}),
			wantMsg:   "URL Get error",
			forbidden: "hunter2",
		},
		{
			name:      "net.OpError",
			err:       &net.OpError{Op: "dial", Net: "tcp", Addr: &net.TCPAddr{IP: net.IPv4(10, 0, 1, 9), Port: 5432}, Err: errors.New("refused")},
			wantMsg:   "network dial error",
			forbidden: "10.0.1.9",
		},
		{
			name:      "os.PathError",
			err:       &os.PathError{Op: "open", Path: "/etc/secrets/master.key", Err: os.ErrPermission},
			wantMsg:   "file open error",
			forbidden: "master.key",
		},
		{
			name:      "json.SyntaxError",
			err:       fmt.Errorf("decoding body: %w", syntaxErr),
			wantMsg:   "invalid JSON syntax",
			forbidden: "hunter2",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			r := newRig(t, func(o *trace.Options) { o.Ratio = 1 })
			_, root := r.Root(t.Context(), trace.Server, "GET /test")
			root.Fail(tc.err)
			root.End()
			_, spans := r.only(t)
			if len(spans) != 1 {
				t.Fatalf("spans = %d, want 1", len(spans))
			}
			if spans[0].Message != tc.wantMsg {
				t.Errorf("message = %q, want %q", spans[0].Message, tc.wantMsg)
			}
			if strings.Contains(spans[0].Message, tc.forbidden) {
				t.Errorf("message %q leaked %q", spans[0].Message, tc.forbidden)
			}
		})
	}
}
