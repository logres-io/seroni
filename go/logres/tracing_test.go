package logres_test

import (
	"context"
	"errors"
	"maps"
	"strconv"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/logres/fakeplatform"
	"seroni.logres.io/go/trace"
)

// A delivery is a CONSUMER span inside its request's span, and continues the producer's trace
// when the platform carried it (tracing contract sections 5 to 7).

const (
	producerTrace = "4bf92f3577b34da6a3ce929d0e0e4736"
	producerSpan  = "00f067aa0ba902b7"
)

type spanSink struct {
	mu    sync.Mutex
	spans []trace.SpanData
}

func (s *spanSink) Export(_ context.Context, spans []trace.SpanData) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.spans = append(s.spans, spans...)
	return nil
}

func (*spanSink) Shutdown(context.Context) error { return nil }

func (s *spanSink) all() []trace.SpanData {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]trace.SpanData{}, s.spans...)
}

func (s *spanSink) named(name string) (trace.SpanData, map[string]string, bool) {
	for _, sp := range s.all() {
		if sp.Name == name {
			attrs := map[string]string{}
			for _, a := range sp.Attrs {
				attrs[a.Key] = a.Str()
			}
			return sp, attrs, true
		}
	}
	return trace.SpanData{}, nil, false
}

// tracedRig is a rig whose application traces; ratio is tracing.sample-ratio.
func tracedRig(t *testing.T, ratio string, o rigOptions) (*rig, *spanSink) {
	t.Helper()
	sink := &spanSink{}
	env := map[string]string{"TRACING_SAMPLE_RATIO": ratio}
	maps.Copy(env, o.env)
	o.env, o.exporter = env, sink
	return startRig(t, o), sink
}

// producer is the trace context the platform carried from the row's writer, written age ago.
func producer(flags string, age time.Duration) map[string]string {
	return map[string]string{
		"traceparent": "00-" + producerTrace + "-" + producerSpan + "-" + flags,
		"tracestate":  "fw=t" + strconv.FormatInt(testNow.Add(-age).Unix(), 10),
	}
}

func TestASignedDeliveryContinuesTheProducersTraceAndItsHandlerIsAConsumerSpan(t *testing.T) {
	r, sink := tracedRig(t, "0", rigOptions{register: func(fc *logres.Platform) error {
		return logres.OnDispatch(fc.Receivers(), evt, ack)
	}})
	if got := r.dispatch(envelope, producer("01", time.Minute)); got.status != 200 {
		t.Fatalf("%d %s", got.status, got.body)
	}
	if err := r.run.Shutdown(); err != nil {
		t.Fatal(err)
	}
	root, rootAttrs, ok := sink.named("POST /fc/dispatch")
	if !ok {
		t.Fatalf("the delivery's part was not kept, though the platform's signature passed and the producer kept its trace: %+v", sink.all())
	}
	if root.TraceID.String() != producerTrace || root.Parent.String() != producerSpan || root.Kind != trace.Server {
		t.Errorf("request span %+v: want a child of the producer's span", root)
	}
	if rootAttrs["fw.client"] == "" || rootAttrs["fw.correlation_id"] == "" {
		t.Errorf("the request span lacks the run's Context: %v", rootAttrs)
	}
	h, attrs, ok := sink.named("dispatch " + evt)
	if !ok {
		t.Fatalf("no handler span among %+v", sink.all())
	}
	if h.Kind != trace.Consumer || h.Parent != root.SpanID || h.Status != trace.Unset {
		t.Errorf("handler span %+v", h)
	}
	if attrs["fw.dispatch.job_id"] != "dj_0HZXEQ5Y8JY5Z" || attrs["fw.dispatch.event_type"] != evt || attrs["fw.dispatch.result"] != "ack" {
		t.Errorf("handler attributes %v", attrs)
	}
}

func TestAnUnsignedDeliveryCannotTurnCapturingOn(t *testing.T) {
	r, sink := tracedRig(t, "0", rigOptions{
		env:      map[string]string{"FLOWCATALYST_RECEIVERS_REQUIRE_SIGNATURE": "false", "FLOWCATALYST_RECEIVERS_SIGNING_SECRET": ""},
		register: func(fc *logres.Platform) error { return logres.OnDispatch(fc.Receivers(), evt, ack) },
	})
	h := producer("01", time.Minute)
	h["X-Dispatch-Job-Id"], h["X-Event-Type"] = "dj_1", evt
	if got := r.post("/fc/dispatch", envelope, h); got.status != 200 {
		t.Fatalf("%d %s", got.status, got.body)
	}
	if err := r.run.Shutdown(); err != nil {
		t.Fatal(err)
	}
	if spans := sink.all(); len(spans) != 0 {
		t.Errorf("an unverified caller's sampled flag kept %d spans", len(spans))
	}
}

func TestAHandlerThatFailsIsAnErrorNamedByItsTypeAndKeepsThePart(t *testing.T) {
	r, sink := tracedRig(t, "0", rigOptions{register: func(fc *logres.Platform) error {
		return logres.OnDispatchNamed(fc.Receivers(), "billing", evt,
			func(context.Context, fw.Context, logres.Delivery[invoice]) (logres.DispatchResult, error) {
				return nil, errors.New("card 4111 1111 1111 1111 was declined")
			})
	}})
	if got := r.post("/fc/dispatch/billing", envelope, dispatchHeaders(envelope, evt, nil)); got.status != 503 {
		t.Fatalf("%d %s", got.status, got.body)
	}
	if err := r.run.Shutdown(); err != nil {
		t.Fatal(err)
	}
	h, attrs, ok := sink.named("dispatch billing " + evt)
	if !ok {
		t.Fatalf("the failed delivery was not kept: %+v", sink.all())
	}
	if h.Status != trace.Error || h.Message != "the handler failed" || attrs[trace.AttrErrorType] != "*errors.errorString" {
		t.Errorf("handler span: status %v, message %q, attributes %v", h.Status, h.Message, attrs)
	}
}

func TestAFiringIsARootOfItsOwnThatLinksToTheRequest(t *testing.T) {
	var ran recorderOf[string]
	r, sink := tracedRig(t, "1", rigOptions{register: func(fc *logres.Platform) error {
		return fc.Receivers().OnScheduledJob("orders-sweep", logres.JobOptions{AlwaysConcurrent: true},
			func(ctx context.Context, _ fw.Context, f *logres.Firing) (logres.JobResult, error) {
				sc, _ := trace.FromContext(ctx)
				ran.add(sc.TraceID.String())
				return logres.Success{}, nil
			})
	}})
	req, err := fakeplatform.Fire(t.Context(), receivers, signing, fakeplatform.Firing{
		JobCode: "orders-sweep", InstanceID: "si_1", Concurrent: true, TracksCompletion: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if res := r.postRequest(req); res.status != 202 {
		t.Fatalf("firing: %d %s", res.status, res.body)
	}
	waitFor(t, "the completion", func() bool { return len(r.platform.calls("complete")) == 1 })
	if err := r.run.Shutdown(); err != nil { // waits for the run and sends what the tracer holds
		t.Fatal(err)
	}
	job, attrs, ok := sink.named("job orders-sweep")
	if !ok {
		t.Fatalf("no job span among %+v", sink.all())
	}
	request, _, ok := sink.named("POST /fc/scheduled-jobs")
	if !ok {
		t.Fatal("no request span")
	}
	if job.Kind != trace.Consumer || !job.Parent.IsZero() || job.TraceID == request.TraceID || job.Status != trace.Unset {
		t.Errorf("job span %+v: want a root of a trace of its own", job)
	}
	if len(job.Links) != 1 || job.Links[0].TraceID != request.TraceID || job.Links[0].SpanID != request.SpanID {
		t.Errorf("links %+v: want the request that delivered the firing", job.Links)
	}
	if attrs["fw.job.instance_id"] != "si_1" || attrs["fw.job.outcome"] != "success" || attrs["fw.client"] == "" {
		t.Errorf("job attributes %v", attrs)
	}
	if got := ran.get(); len(got) != 1 || got[0] != job.TraceID.String() {
		t.Errorf("the handler ran in trace %v, the job span is %s", got, job.TraceID)
	}
}
